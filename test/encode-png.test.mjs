import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  encodeRgbaTile,
  reencodePng,
  isPalettePng,
  paletteGuard,
  TILE_SIZE,
} from '../src/encode-png.mjs';

// Paints a tile that looks like a geology render: a grid of flat polygons in
// `colours`, with one-pixel blended seams between them so the encoder sees
// the same anti-aliasing spray a real tile has.
function syntheticTile(colours, { cell = 32, size = TILE_SIZE } = {}) {
  const px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const c = colours[((y / cell | 0) * (size / cell) + (x / cell | 0)) % colours.length];
      const seam = x % cell === 0 || y % cell === 0;
      px[i] = seam ? (c[0] + 255) >> 1 : c[0];
      px[i + 1] = seam ? (c[1] + 255) >> 1 : c[1];
      px[i + 2] = seam ? (c[2] + 255) >> 1 : c[2];
      px[i + 3] = seam ? 200 : 255;
    }
  }
  return px;
}

function distinctColours(n) {
  const out = [];
  for (let k = 0; k < n; k++) {
    // spread across the cube so no two are within 16 of each other
    out.push([(k * 37) % 256, (k * 91 + 40) % 256, (k * 151 + 80) % 256]);
  }
  return out;
}

test('a flat-colour tile encodes to a palette PNG that decodes to the same polygons', async () => {
  const src = syntheticTile(distinctColours(24));
  const { png, encoding, reason } = await encodeRgbaTile(src);
  assert.equal(encoding, 'palette', reason ?? '');
  assert.ok(isPalettePng(png));

  const rgba = await sharp(src, { raw: { width: TILE_SIZE, height: TILE_SIZE, channels: 4 } })
    .png()
    .toBuffer();
  assert.ok(png.length < rgba.length / 2, `palette ${png.length} should be well under rgba ${rgba.length}`);

  const back = await sharp(png).ensureAlpha().raw().toBuffer();
  const verdict = paletteGuard(src, back);
  assert.equal(verdict.ok, true, verdict.reason ?? '');
});

test('reencodePng accepts an RGBA PNG and returns a palette one', async () => {
  const src = syntheticTile(distinctColours(8));
  const rgbaPng = await sharp(src, { raw: { width: TILE_SIZE, height: TILE_SIZE, channels: 4 } })
    .png()
    .toBuffer();
  assert.equal(isPalettePng(rgbaPng), false);
  const { png, encoding } = await reencodePng(rgbaPng);
  assert.equal(encoding, 'palette');
  assert.ok(isPalettePng(png));
});

test('the guard rejects two distinct units folded into one colour', () => {
  const a = [200, 40, 40];
  const b = [200, 72, 40]; // 32 apart on green: a different unit
  const src = syntheticTile([a, b]);
  const out = Buffer.from(src);
  for (let i = 0; i < out.length; i += 4) {
    if (out[i + 3] === 255) out[i + 1] = 56; // both land on the midpoint: 16 drift each, 32 apart
  }
  const verdict = paletteGuard(src, out);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /merged two units/);
});

test('the guard tolerates folding two shades of the same unit', () => {
  const a = [200, 40, 40];
  const b = [200, 46, 40]; // 6 apart: a blending artefact, not a unit
  const src = syntheticTile([a, b]);
  const out = Buffer.from(src);
  for (let i = 0; i < out.length; i += 4) {
    if (out[i + 3] === 255 && out[i + 1] === 46) out[i + 1] = 40;
  }
  const verdict = paletteGuard(src, out);
  assert.equal(verdict.ok, true, verdict.reason ?? '');
  assert.ok(verdict.merges >= 1);
});

test('the guard rejects a polygon whose colour drifted', () => {
  const src = syntheticTile([[10, 200, 10]]);
  const out = Buffer.from(src);
  for (let i = 0; i < out.length; i += 4) {
    if (out[i + 3] === 255) out[i] = 40; // red channel +30
  }
  const verdict = paletteGuard(src, out);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /drifted/);
});

test('the guard ignores anti-aliasing pixels and transparent areas', () => {
  const src = syntheticTile([[10, 200, 10]]);
  const out = Buffer.from(src);
  for (let i = 0; i < out.length; i += 4) {
    if (out[i + 3] !== 255) {
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
      out[i + 3] = 0; // seams may change freely
    }
  }
  assert.equal(paletteGuard(src, out).ok, true);
});

test('a tile with more real units than palette slots keeps every boundary or falls back', async () => {
  // 320 distinct 16-px-cell polygons cannot all fit in 256 slots. Either
  // libimagequant finds a fit the guard accepts, or the encoder returns RGBA.
  // What may not happen is a palette result that erased a boundary.
  const src = syntheticTile(distinctColours(320), { cell: 16 });
  const { png, encoding } = await encodeRgbaTile(src);
  if (encoding === 'palette') {
    const back = await sharp(png).ensureAlpha().raw().toBuffer();
    assert.equal(paletteGuard(src, back).ok, true);
  } else {
    assert.equal(isPalettePng(png), false);
  }
});

test('isPalettePng needs only the IHDR bytes', async () => {
  const src = syntheticTile(distinctColours(4));
  const { png } = await encodeRgbaTile(src);
  assert.ok(isPalettePng(png.subarray(0, 33)));
  assert.equal(isPalettePng(png.subarray(0, 20)), false);
  assert.equal(isPalettePng(Buffer.from('not a png at all, definitely not one')), false);
});

test('a palette encoding exactly avoidLength bytes long keeps RGBA', async () => {
  const src = syntheticTile(distinctColours(4));
  const plain = await encodeRgbaTile(src);
  assert.equal(plain.encoding, 'palette');
  const avoided = await encodeRgbaTile(src, { avoidLength: plain.png.length });
  assert.equal(avoided.encoding, 'rgba');
  assert.equal(avoided.reason, 'avoided-length');
  assert.notEqual(avoided.png.length, plain.png.length);
});
