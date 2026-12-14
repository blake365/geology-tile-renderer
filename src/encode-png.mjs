// Palette PNG encoder for carto tiles, with a guard that keeps the map honest.
//
// The renderer produces 512px RGBA tiles that weigh 300–500 KB at z9–z11
// because anti-aliased polygon edges spray tens of thousands of blended
// colours across the image. A 256-colour palette (libimagequant via sharp)
// brings the same tile to 25–40% of the size and is visually identical on a
// flat-colour geology map. The one thing that can go wrong is semantic, not
// cosmetic: two distinct rock units with near-identical colours collapsing
// into one palette slot, which would erase a boundary. `paletteGuard` checks
// for exactly that and the encoder falls back to RGBA when it trips.

import sharp from 'sharp';

export const TILE_SIZE = 512;

// A solid colour covering at least this many pixels is treated as a real
// polygon rather than an anti-aliasing artefact. 400 px on a 512² tile is a
// 20×20 blob — small enough to catch thin units, big enough to ignore edges.
const MIN_POLYGON_PX = 400;

// Two source colours whose channels differ by more than this may not share
// an output colour, and a polygon's output may not drift further than this
// from its source. Below 16/255 the eye does not separate the shades anyway.
const MAX_CHANNEL_GAP = 16;

// Macrostrat's empty tile is a 1096-byte PNG, and a proxy in front of it may
// treat any body of that length as "no tile here". A real tile that happens
// to encode to exactly that size would then be served as a blank. Pass the
// length as `avoidLength` and such a tile keeps its RGBA encoding instead.
export const MACROSTRAT_EMPTY_TILE_BYTES = 1096;

// Raw RGBA pixels -> PNG bytes. Returns the palette encoding when it survives
// the guard (and isn't `avoidLength` bytes long), the RGBA encoding
// otherwise. `encoding` and `reason` say which and why, for stats and logs.
export async function encodeRgbaTile(rgba, { width = TILE_SIZE, height = TILE_SIZE, avoidLength = null } = {}) {
  if (rgba.length !== width * height * 4) {
    throw new Error(`encodeRgbaTile: expected ${width * height * 4} bytes, got ${rgba.length}`);
  }
  const base = () => sharp(rgba, { raw: { width, height, channels: 4 } });

  const palette = await base()
    .png({ palette: true, colours: 256, quality: 100, dither: 0, effort: 7, compressionLevel: 9 })
    .toBuffer();

  const decoded = await sharp(palette).ensureAlpha().raw().toBuffer();
  const verdict = paletteGuard(rgba, decoded);

  if (verdict.ok && palette.length !== avoidLength) {
    return { png: palette, encoding: 'palette', reason: null, merges: verdict.merges };
  }

  const rgbaPng = await base().png({ compressionLevel: 9 }).toBuffer();
  const reason = verdict.ok ? 'avoided-length' : verdict.reason;
  return { png: rgbaPng, encoding: 'rgba', reason, merges: verdict.merges };
}

// PNG bytes (any colour type) -> re-encoded PNG, for shrinking tiles that
// were stored as RGBA.
export async function reencodePng(png, { avoidLength = null } = {}) {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return encodeRgbaTile(data, { width: info.width, height: info.height, avoidLength });
}

// @napi-rs/canvas -> PNG bytes. getImageData hands back unpremultiplied RGBA,
// which is what both sharp and the guard expect.
export async function encodeCanvas(canvas, { avoidLength = null } = {}) {
  const { width, height } = canvas;
  const { data } = canvas.getContext('2d').getImageData(0, 0, width, height);
  return encodeRgbaTile(Buffer.from(data.buffer, data.byteOffset, data.byteLength), { width, height, avoidLength });
}

// True when the PNG's IHDR declares colour type 3 (indexed). Needs only the
// first 26 bytes, so a ranged read can answer it without the body.
export function isPalettePng(bytes) {
  if (bytes.length < 26) return false;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) return false;
  return bytes[25] === 3;
}

// Compares source pixels to the quantised result. Every opaque source colour
// that covers a polygon's worth of pixels must (a) land within
// MAX_CHANNEL_GAP of itself and (b) not share its output colour with another
// polygon colour further than MAX_CHANNEL_GAP away. Returns
// { ok, reason, merges } where `merges` counts polygon-colour pairs that were
// folded together within tolerance — useful as a health metric.
export function paletteGuard(src, out) {
  if (src.length !== out.length) {
    return { ok: false, reason: `size mismatch ${src.length} vs ${out.length}`, merges: 0 };
  }
  // A map tile is long runs of one colour, so both passes deal with a run at a
  // time: a pixel the same as the one before it can't change the answer. Done
  // per pixel, the Map lookups took more of the main thread than drawing did.
  const counts = new Map();
  let runKey = -1;
  let runLength = 0;
  for (let i = 0; i < src.length; i += 4) {
    if (src[i + 3] !== 255) continue;
    const key = (src[i] << 16) | (src[i + 1] << 8) | src[i + 2];
    if (key === runKey) {
      runLength++;
      continue;
    }
    if (runLength > 0) counts.set(runKey, (counts.get(runKey) ?? 0) + runLength);
    runKey = key;
    runLength = 1;
  }
  if (runLength > 0) counts.set(runKey, (counts.get(runKey) ?? 0) + runLength);
  const polygons = new Set();
  for (const [key, n] of counts) if (n >= MIN_POLYGON_PX) polygons.add(key);
  if (polygons.size === 0) return { ok: true, reason: null, merges: 0 };

  // output colour -> set of polygon source colours that map onto it
  const outToSrc = new Map();
  let lastKey = -1;
  let lastOutKey = 0;
  for (let i = 0; i < src.length; i += 4) {
    if (src[i + 3] !== 255) continue;
    const key = (src[i] << 16) | (src[i + 1] << 8) | src[i + 2];
    const outKey = (out[i] << 24) | (out[i + 1] << 16) | (out[i + 2] << 8) | out[i + 3];
    if (key === lastKey && outKey === lastOutKey) continue;
    lastKey = key;
    lastOutKey = outKey;
    if (!polygons.has(key)) continue;
    const drift = Math.max(
      Math.abs(src[i] - out[i]),
      Math.abs(src[i + 1] - out[i + 1]),
      Math.abs(src[i + 2] - out[i + 2]),
      Math.abs(src[i + 3] - out[i + 3])
    );
    if (drift > MAX_CHANNEL_GAP) {
      return { ok: false, reason: `polygon colour drifted ${drift}/255`, merges: 0 };
    }
    let set = outToSrc.get(outKey);
    if (!set) outToSrc.set(outKey, (set = new Set()));
    set.add(key);
  }

  let merges = 0;
  for (const set of outToSrc.values()) {
    if (set.size < 2) continue;
    const colours = [...set];
    for (let a = 0; a < colours.length; a++) {
      for (let b = a + 1; b < colours.length; b++) {
        const gap = channelGap(colours[a], colours[b]);
        if (gap > MAX_CHANNEL_GAP) {
          return { ok: false, reason: `merged two units ${gap}/255 apart`, merges };
        }
        merges++;
      }
    }
  }
  return { ok: true, reason: null, merges };
}

function channelGap(a, b) {
  return Math.max(
    Math.abs(((a >> 16) & 0xff) - ((b >> 16) & 0xff)),
    Math.abs(((a >> 8) & 0xff) - ((b >> 8) & 0xff)),
    Math.abs((a & 0xff) - (b & 0xff))
  );
}
