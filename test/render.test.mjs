import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderStackedTileToCanvas, coverageFraction, opaqueFraction } from '../src/render.mjs';
import { encodeCanvas } from '../src/encode-png.mjs';
import { EXTENT, box, mvt } from './helpers/mvt.mjs';

const FULL = box(0, 0, EXTENT, EXTENT);
const LEFT = box(0, 0, EXTENT / 2, EXTENT);
const RIGHT = box(EXTENT / 2, 0, EXTENT, EXTENT);

const layer = (features, z = 0, x = 0, y = 0) => ({ mvt: mvt(features), z, x, y });
const pixel = (canvas, x, y) => [...canvas.getContext('2d').getImageData(x, y, 1, 1).data];

const coarse = layer([{ name: 'Cambrian sedimentary', color: '#089d59', ring: FULL }]);
const detailed = layer([
  { name: 'Granitic gneiss', color: '#d2d2d2', ring: LEFT },
  { name: 'water', color: '', ring: RIGHT },
]);

test('colourless water cuts out the coarser geology beneath it', () => {
  const canvas = renderStackedTileToCanvas([coarse, detailed], { z: 0, x: 0, y: 0 });
  assert.deepEqual(pixel(canvas, 100, 256), [210, 210, 210, 255]);
  assert.equal(pixel(canvas, 400, 256)[3], 0);
});

test('coverage counts water as mapped even though it renders transparent', () => {
  const target = { z: 0, x: 0, y: 0 };
  assert.ok(Math.abs(opaqueFraction(renderStackedTileToCanvas([detailed], target)) - 0.5) < 0.01);
  assert.equal(coverageFraction([detailed], target), 1);
});

test('water that carries a colour is painted, not cut', () => {
  const blue = layer([{ name: 'water', color: '#0000ff', ring: FULL }]);
  const canvas = renderStackedTileToCanvas([coarse, blue], { z: 0, x: 0, y: 0 });
  assert.deepEqual(pixel(canvas, 256, 256), [0, 0, 255, 255]);
});

test('a finer layer paints land back over coarser water', () => {
  const lake = layer([{ name: 'water', color: '', ring: FULL }]);
  const land = layer([{ name: 'Granitic gneiss', color: '#d2d2d2', ring: FULL }]);
  const canvas = renderStackedTileToCanvas([coarse, lake, land], { z: 0, x: 0, y: 0 });
  assert.deepEqual(pixel(canvas, 256, 256), [210, 210, 210, 255]);
});

test('ancestor water cuts only its own part of a child tile', () => {
  const ancestorLake = layer([{ name: 'water', color: '', ring: LEFT }]);
  const west = renderStackedTileToCanvas([coarse, ancestorLake], { z: 1, x: 0, y: 0 });
  const east = renderStackedTileToCanvas([coarse, ancestorLake], { z: 1, x: 1, y: 0 });
  assert.equal(opaqueFraction(west), 0);
  assert.equal(opaqueFraction(east), 1);
});

test('a unit drawn in Macrostrat\'s stand-in grey is cut like water, not painted grey', () => {
  const river = layer([
    { name: 'Granitic gneiss', color: '#d2d2d2', ring: LEFT },
    { name: '', color: '#777777', ring: RIGHT },
  ]);
  const canvas = renderStackedTileToCanvas([coarse, river], { z: 0, x: 0, y: 0 });
  assert.deepEqual(pixel(canvas, 100, 256), [210, 210, 210, 255]);
  assert.equal(pixel(canvas, 400, 256)[3], 0);
  assert.equal(coverageFraction([river], { z: 0, x: 0, y: 0 }), 1);
});

test('any other unit without a colour of its own is cut too', () => {
  const unnamed = layer([{ name: 'Unmapped', color: '', ring: FULL }]);
  const canvas = renderStackedTileToCanvas([coarse, unnamed], { z: 0, x: 0, y: 0 });
  assert.equal(pixel(canvas, 256, 256)[3], 0);
  assert.equal(coverageFraction([unnamed], { z: 0, x: 0, y: 0 }), 1);
});

test('cutWater: false reproduces the old skip, for diffing against stored tiles', () => {
  const canvas = renderStackedTileToCanvas([coarse, detailed], { z: 0, x: 0, y: 0, cutWater: false });
  assert.deepEqual(pixel(canvas, 400, 256), [8, 157, 89, 255]);
});

test('cutWater: false paints the grey stand-in as the old renderer did', () => {
  // A diff of stored tiles against this render finds what the cut-outs change:
  // with nothing underneath, a skipped grey unit would look unchanged.
  const river = layer([{ name: '', color: '#777777', ring: RIGHT }]);
  assert.deepEqual(pixel(renderStackedTileToCanvas([river], { z: 0, x: 0, y: 0, cutWater: false }), 400, 256), [119, 119, 119, 255]);
  assert.equal(pixel(renderStackedTileToCanvas([river], { z: 0, x: 0, y: 0 }), 400, 256)[3], 0);
});

// A detailed map with a hole in it and nothing mapped there, the way the Japan
// 1:200,000 map leaves Lake Biwa: four polygons framing the square [a, b] in
// tile units (8 to a pixel).
const framing = ([a, b], name = 'Granitic gneiss', color = '#d2d2d2') => [
  { name, color, ring: box(0, 0, EXTENT, a) },
  { name, color, ring: box(0, b, EXTENT, EXTENT) },
  { name, color, ring: box(0, a, a, b) },
  { name, color, ring: box(b, a, EXTENT, b) },
];
const lakeland = layer(framing([1500, 2600]));
const near = (actual, expected) => actual.every((v, i) => Math.abs(v - expected[i]) <= 2);

test('a hole the finer map surrounds is cleared of the coarser geology', () => {
  const canvas = renderStackedTileToCanvas([coarse, lakeland], { z: 0, x: 0, y: 0 });
  assert.equal(pixel(canvas, 256, 256)[3], 0);
  assert.deepEqual(pixel(canvas, 100, 100), [210, 210, 210, 255]);
});

test('the cut follows the shoreline, with no coarse fringe under its antialiasing', () => {
  // The hole starts at 1500 units, 187.5 px: pixel 187 is half shore.
  const canvas = renderStackedTileToCanvas([coarse, lakeland], { z: 0, x: 0, y: 0 });
  const [r, g, b, a] = pixel(canvas, 187, 256);
  assert.ok(a > 0 && a < 255, `alpha ${a}`);
  assert.ok(near([r, g, b], [210, 210, 210]), `colour ${[r, g, b]}`);
  assert.deepEqual(pixel(canvas, 186, 256), [210, 210, 210, 255]);
});

test('a lake whose outlet is narrower than a pixel is still cleared', () => {
  // The bottom of the frame split by a 6-unit (0.75 px) channel from the hole
  // to the tile's edge, as a river might leave a lake.
  const [top, , left, right] = framing([1500, 2600]);
  const outlet = layer([
    top, left, right,
    { name: 'Granitic gneiss', color: '#d2d2d2', ring: box(0, 2600, 2048, EXTENT) },
    { name: 'Granitic gneiss', color: '#d2d2d2', ring: box(2054, 2600, EXTENT, EXTENT) },
  ]);
  const canvas = renderStackedTileToCanvas([coarse, outlet], { z: 0, x: 0, y: 0 });
  assert.equal(pixel(canvas, 256, 256)[3], 0);
});

test('a hole open to the tile edge stays a gap the coarser layer fills', () => {
  const bay = layer(framing([1500, 2600]).filter((_, i) => i !== 1));
  const canvas = renderStackedTileToCanvas([coarse, bay], { z: 0, x: 0, y: 0 });
  assert.deepEqual(pixel(canvas, 256, 256), [8, 157, 89, 255]);
});

test('an ancestor\'s hole clears child tiles that lie wholly inside it', () => {
  // 3/3/3 spans 1536-2048 units of the z0 tile, and 12/2000/2000 is one unit
  // square: both inside the hole, where the hole touches all four edges.
  assert.equal(opaqueFraction(renderStackedTileToCanvas([coarse, lakeland], { z: 3, x: 3, y: 3 })), 0);
  assert.equal(opaqueFraction(renderStackedTileToCanvas([coarse, lakeland], { z: 12, x: 2000, y: 2000 })), 0);
  assert.equal(opaqueFraction(renderStackedTileToCanvas([coarse, lakeland], { z: 3, x: 0, y: 0 })), 1);
});

test('a finer layer still paints an island inside the hole', () => {
  const island = layer([{ name: 'Basalt', color: '#ff0000', ring: box(1900, 1900, 2200, 2200) }]);
  const canvas = renderStackedTileToCanvas([coarse, lakeland, island], { z: 0, x: 0, y: 0 });
  assert.deepEqual(pixel(canvas, 256, 256), [255, 0, 0, 255]);
  assert.equal(pixel(canvas, 200, 200)[3], 0);
});

test('a pinhole where polygons fail to meet keeps the coarser fill', () => {
  // One pixel, 2048-2056 units: under MIN_HOLE_PX.
  const pinholed = layer(framing([2048, 2056]));
  const canvas = renderStackedTileToCanvas([coarse, pinholed], { z: 0, x: 0, y: 0 });
  assert.deepEqual(pixel(canvas, 256, 256), [8, 157, 89, 255]);
});

test('cutWater: false leaves enclosed holes filled, as before', () => {
  const canvas = renderStackedTileToCanvas([coarse, lakeland], { z: 0, x: 0, y: 0, cutWater: false });
  assert.deepEqual(pixel(canvas, 256, 256), [8, 157, 89, 255]);
});

// A horizontal line through the centre of pixel row 256 (8 tile units a pixel).
const ACROSS = [[0, 2052], [EXTENT, 2052]];
const rowChanges = (canvas, background) => {
  const row = canvas.getContext('2d').getImageData(0, 256, 512, 1).data;
  let changed = 0;
  for (let i = 0; i < row.length; i += 4) {
    if (row[i] !== background[0] || row[i + 1] !== background[1] || row[i + 2] !== background[2]) changed++;
  }
  return changed;
};
const GREEN = [8, 157, 89];
const withLine = (type) =>
  ({ mvt: mvt([{ name: 'Cambrian sedimentary', color: '#089d59', ring: FULL }], [{ type, path: ACROSS }]), z: 0, x: 0, y: 0 });

test('contacts are drawn along their whole length', () => {
  const canvas = renderStackedTileToCanvas([withLine('contact')], { z: 0, x: 0, y: 0 });
  assert.ok(rowChanges(canvas, GREEN) > 500);
});

test('map boundaries and section lines are not drawn', () => {
  for (const type of ['map boundary', 'line of section', 'map frame', 'cross-section']) {
    const canvas = renderStackedTileToCanvas([withLine(type)], { z: 0, x: 0, y: 0 });
    assert.equal(rowChanges(canvas, GREEN), 0, type);
  }
});

test('lineaments are dashed', () => {
  const changed = rowChanges(renderStackedTileToCanvas([withLine('lineament')], { z: 0, x: 0, y: 0 }), GREEN);
  assert.ok(changed > 100 && changed < 450, `${changed} of 512 pixels painted`);
});

test('a dash pattern does not leak onto the lines drawn after it', () => {
  const tile = mvt([{ name: 'Cambrian sedimentary', color: '#089d59', ring: FULL }], [
    { type: 'lineament', path: [[0, 1028], [EXTENT, 1028]] },
    { type: 'contact', path: ACROSS },
  ]);
  const canvas = renderStackedTileToCanvas([{ mvt: tile, z: 0, x: 0, y: 0 }], { z: 0, x: 0, y: 0 });
  assert.ok(rowChanges(canvas, GREEN) > 500);
});

// Child 1/0/0 spans x 0..2048 of its z0 parent, 4 parent units a pixel. A
// fault at x = 2049 sits a quarter pixel past the child's east edge, and its
// 1 px stroke still covers part of the last column.
test('a line just outside the tile still paints what its stroke reaches', () => {
  const parent = { mvt: mvt([], [{ type: 'fault', path: [[2049, 0], [2049, EXTENT]] }]), z: 0, x: 0, y: 0 };
  const canvas = renderStackedTileToCanvas([parent], { z: 1, x: 0, y: 0 });
  assert.ok(pixel(canvas, 511, 128)[3] > 0);
  assert.equal(pixel(canvas, 509, 128)[3], 0);
});

// A caller can skip storing a render that matches its stored copy byte for
// byte only if the same stack always renders and encodes to the same bytes.
test('the same stack renders and encodes to the same bytes every time', async () => {
  const diagonal = (dx) => layer([
    { name: 'Granitic gneiss', color: '#d2d2d2', ring: [[0, 0], [EXTENT, 0], [EXTENT - dx, EXTENT]] },
    { name: 'Cambrian sedimentary', color: '#089d59', ring: [[0, 0], [EXTENT - dx, EXTENT], [0, EXTENT]] },
  ], 3, 2, 3);
  const target = { z: 4, x: 4, y: 6 };
  const encode = async (layers) => (await encodeCanvas(renderStackedTileToCanvas(layers, target))).png;
  const first = await encode([coarse, diagonal(0)]);
  const second = await encode([coarse, diagonal(0)]);
  assert.ok(Buffer.from(first).equals(Buffer.from(second)));
  // Move one vertex a little and the render is a different file.
  const moved = await encode([coarse, diagonal(40)]);
  assert.ok(!Buffer.from(first).equals(Buffer.from(moved)));
});
