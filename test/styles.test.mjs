import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_STYLE, MACROSTRAT_STYLE, atZoom, byZoom, cullMarginPx, lineRuleFor } from '../src/styles.mjs';
import { renderStackedTileToCanvas } from '../src/render.mjs';
import { EXTENT, box, mvt } from './helpers/mvt.mjs';

const colorOf = (style, type) => lineRuleFor(style, type)?.strokes[0].color ?? null;
const width = (style, type, z, props = {}) => {
  const stroke = lineRuleFor(style, type).strokes[0];
  return atZoom(props.direction && stroke.directedWidth != null ? stroke.directedWidth : stroke.width, z);
};

test('the default style draws faults and folds under any of their names', () => {
  for (const type of ['fault', 'detachment fault', 'low-angle normal fault', 'strike-slip fault, right lateral offset',
    'reverse fault', 'growth fault', 'overturned thrust fault', 'active fault', 'shear zone']) {
    assert.equal(colorOf(DEFAULT_STYLE, type), '#7a1212', type);
  }
  for (const type of ['anticline', 'fold', 'antiform', 'plunging synform', 'overturned syncline', 'active flexure']) {
    assert.equal(colorOf(DEFAULT_STYLE, type), '#5b2d8f', type);
  }
});

test('the default style hides map marks and draws everything else as a faint contact', () => {
  for (const type of ['map boundary', 'line of section', 'map frame', 'cross-section']) {
    assert.equal(lineRuleFor(DEFAULT_STYLE, type), null, type);
  }
  for (const type of ['contact', 'shoreline', 'isopach', 'scratch boundary', undefined]) {
    assert.equal(colorOf(DEFAULT_STYLE, type), '#444444', String(type));
  }
  // 'fold' as a word, not inside another one
  assert.equal(colorOf(DEFAULT_STYLE, 'scaffolding'), '#444444');
});

test('the Macrostrat preset draws only structures, in its colors', () => {
  assert.equal(colorOf(MACROSTRAT_STYLE, 'fault'), '#000000');
  assert.equal(colorOf(MACROSTRAT_STYLE, 'detachment fault'), '#000000');
  assert.equal(colorOf(MACROSTRAT_STYLE, 'zone'), '#000000');
  assert.equal(colorOf(MACROSTRAT_STYLE, 'anticline'), '#F012BE');
  assert.equal(colorOf(MACROSTRAT_STYLE, 'antiform'), '#F012BE');
  assert.equal(colorOf(MACROSTRAT_STYLE, 'dike'), '#FF4136');
  assert.equal(colorOf(MACROSTRAT_STYLE, 'sill'), '#FF4136');
  assert.equal(colorOf(MACROSTRAT_STYLE, 'moraine'), '#3498DB');
  assert.equal(colorOf(MACROSTRAT_STYLE, 'marker bed'), '#333333');
  for (const type of ['contact', 'shoreline', 'map boundary', 'line of section', 'isopach']) {
    assert.equal(lineRuleFor(MACROSTRAT_STYLE, type), null, type);
  }
});

test('Macrostrat widths are its stylesheet\'s, doubled for its 2x render', () => {
  // [zoom=8] { line-width: 0.5 } ... [zoom=16] { line-width: 4 }
  assert.equal(width(MACROSTRAT_STYLE, 'fault', 8), 1.0);
  assert.equal(width(MACROSTRAT_STYLE, 'fault', 12), 2.2);
  assert.equal(width(MACROSTRAT_STYLE, 'fault', 14), 5);
  assert.equal(width(MACROSTRAT_STYLE, 'fault', 16), 8);
  assert.equal(width(MACROSTRAT_STYLE, 'fault', 8, { direction: 'plunging' }), 1.4);
  // Folds take their own widths from z7 and the plain ones above it.
  assert.equal(width(MACROSTRAT_STYLE, 'anticline', 6), 0.5);
  assert.equal(width(MACROSTRAT_STYLE, 'anticline', 6, { direction: 'plunging' }), 0.9);
  assert.equal(width(MACROSTRAT_STYLE, 'anticline', 12), 2.8);
  assert.equal(width(MACROSTRAT_STYLE, 'anticline', 12, { direction: 'plunging' }), 2.8);
  assert.equal(width(MACROSTRAT_STYLE, 'dike', 12), 1.8);
  // No unit outlines until z12.
  assert.equal(atZoom(MACROSTRAT_STYLE.unitOutline.width, 11), 0);
  assert.equal(atZoom(MACROSTRAT_STYLE.unitOutline.width, 12), 2);
  assert.equal(atZoom(MACROSTRAT_STYLE.unitOutline.width, 16), 2);
});

test('a zoom past the end of a byZoom list takes its last value', () => {
  assert.equal(atZoom(byZoom([1, 2, 3]), 0), 1);
  assert.equal(atZoom(byZoom([1, 2, 3]), 9), 3);
  assert.equal(atZoom(4, 9), 4);
});

test('the cull margin covers the widest stroke, and a miter join\'s spike', () => {
  assert.equal(cullMarginPx(DEFAULT_STYLE, 12), 3);
  // z16: the widest Macrostrat stroke is a fold at 8.8 px with a miter join
  // limited to 4, reaching 17.6 px past its line.
  assert.ok(Math.abs(cullMarginPx(MACROSTRAT_STYLE, 16) - 2 * (17.6 + 1)) < 1e-9);
});

// One unit filling the tile, with a vertical line through x = 2052 units
// (pixel 256.5) when a type is given. The unit runs 16 units past the tile's
// edges, as Macrostrat's tiles do, so a unit outline stays out of sight.
const GRAY = [180, 180, 180];
const tileWith = (z, type, x = 2052) => [{
  mvt: mvt([{ name: 'Granitic gneiss', color: '#b4b4b4', ring: box(-16, -16, EXTENT + 16, EXTENT + 16) }],
    type ? [{ type, path: [[x, 0], [x, EXTENT]] }] : []),
  z, x: 0, y: 0,
}];
const rowChanges = (canvas, row = 300) => {
  const data = canvas.getContext('2d').getImageData(0, row, 512, 1).data;
  let changed = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (Math.abs(data[i] - GRAY[0]) + Math.abs(data[i + 1] - GRAY[1]) + Math.abs(data[i + 2] - GRAY[2]) > 30) changed++;
  }
  return changed;
};
const draw = (z, type, style, x) => renderStackedTileToCanvas(tileWith(z, type, x), { z, x: 0, y: 0, style });

// How wide a black line across row 300 is, in pixels: the darkening summed
// across the row, so antialiased edge pixels count for what they cover.
const ink = (canvas, row = 300) => {
  const data = canvas.getContext('2d').getImageData(0, row, 512, 1).data;
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) sum += (GRAY[0] - data[i]) / GRAY[0];
  return sum;
};

test('the Macrostrat preset leaves contacts out and widens faults with zoom', () => {
  assert.ok(rowChanges(draw(8, 'contact', DEFAULT_STYLE)) > 0);
  assert.equal(rowChanges(draw(8, 'contact', MACROSTRAT_STYLE)), 0);
  for (const [z, expected] of [[8, 1], [12, 2.2], [14, 5], [16, 8]]) {
    const width = ink(draw(z, 'fault', MACROSTRAT_STYLE));
    assert.ok(Math.abs(width - expected) < 0.15, `z${z} fault ${width.toFixed(2)} px, expected ${expected}`);
  }
  // A line with a direction (a plunging fold, say) is drawn a little wider.
  const directed = renderStackedTileToCanvas([{
    mvt: mvt([{ name: 'Granitic gneiss', color: '#b4b4b4', ring: box(-16, -16, EXTENT + 16, EXTENT + 16) }],
      [{ type: 'fault', direction: 'plunging', path: [[2052, 0], [2052, EXTENT]] }]),
    z: 8, x: 0, y: 0,
  }], { z: 8, x: 0, y: 0, style: MACROSTRAT_STYLE });
  assert.ok(Math.abs(ink(directed) - 1.4) < 0.15, `directed z8 fault ${ink(directed).toFixed(2)} px`);
  // The default style's fault is the same width at every zoom.
  assert.ok(Math.abs(ink(draw(8, 'fault', DEFAULT_STYLE)) - ink(draw(14, 'fault', DEFAULT_STYLE))) < 0.05);
});

test('a wide Macrostrat line just outside the tile still paints what it reaches', () => {
  // 3.5 px past the east edge; at z16 a fault is 8 px wide, so its stroke
  // covers half of the last column.
  const canvas = draw(16, 'fault', MACROSTRAT_STYLE, EXTENT + 28);
  assert.ok(canvas.getContext('2d').getImageData(511, 300, 1, 1).data[0] < GRAY[0] - 40);
});

test('the Macrostrat preset outlines units in translucent gray from z12', () => {
  // Two units meeting at x = 2048 units, exactly between pixels 255 and 256.
  const pair = (z) => renderStackedTileToCanvas([{
    mvt: mvt([
      { name: 'Red unit', color: '#ff0000', ring: box(0, 0, EXTENT / 2, EXTENT) },
      { name: 'Blue unit', color: '#0000ff', ring: box(EXTENT / 2, 0, EXTENT, EXTENT) },
    ]),
    z, x: 0, y: 0,
  }], { z, x: 0, y: 0, style: MACROSTRAT_STYLE });
  const at = (canvas, x) => [...canvas.getContext('2d').getImageData(x, 300, 1, 1).data];
  assert.deepEqual(at(pair(11), 255), [255, 0, 0, 255]);
  assert.deepEqual(at(pair(11), 256), [0, 0, 255, 255]);
  const outlined = pair(12);
  const [r, , b] = at(outlined, 256);
  assert.ok(r > 40 && b < 240, `edge pixel ${at(outlined, 256)}`);
  assert.deepEqual(at(outlined, 100), [255, 0, 0, 255]);
  // The default style draws no unit outlines.
  const plain = renderStackedTileToCanvas([{
    mvt: mvt([
      { name: 'Red unit', color: '#ff0000', ring: box(0, 0, EXTENT / 2, EXTENT) },
      { name: 'Blue unit', color: '#0000ff', ring: box(EXTENT / 2, 0, EXTENT, EXTENT) },
    ]),
    z: 12, x: 0, y: 0,
  }], { z: 12, x: 0, y: 0 });
  assert.deepEqual(at(plain, 256), [0, 0, 255, 255]);
});
