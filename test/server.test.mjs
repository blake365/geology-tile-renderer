import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createTileServer } from '../src/server.mjs';
import { cachedSource } from '../src/stack.mjs';
import { EXTENT, box, mvt } from './helpers/mvt.mjs';

// A z3 tile all gneiss, a z4 child with a red unit over its west half, and
// nothing anywhere else.
const tiles = new Map([
  ['3/0/0', { mvt: mvt([{ name: 'Granitic gneiss', color: '#d2d2d2', ring: box(0, 0, EXTENT, EXTENT) }]), sources: ['154'] }],
  ['4/0/0', { mvt: mvt([{ name: 'Basalt', color: '#ff0000', ring: box(0, 0, EXTENT / 2, EXTENT) }]), sources: ['30'] }],
]);
let fetched = [];
let failing = false;
const getMvt = cachedSource(async ({ z, x, y }) => {
  const key = `${z}/${x}/${y}`;
  fetched.push(key);
  if (failing) throw new Error('upstream down');
  return tiles.get(key) ?? { mvt: new Uint8Array(0), sources: [] };
});

const server = createTileServer({ getMvt, maxZoom: 16 });
await new Promise((resolve) => server.listen(0, resolve));
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

const pixel = async (png, x, y) => {
  const { data } = await sharp(png).ensureAlpha().extract({ left: x, top: y, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
  return [...data];
};

test('a tile is drawn from its stack, finer data over coarser', async () => {
  const res = await fetch(`${base}/carto/4/0/0.png`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal(res.headers.get('x-tile-stack'), '3,4');
  assert.equal(res.headers.get('x-macrostrat-sources'), '30,154');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const png = Buffer.from(await res.arrayBuffer());
  assert.deepEqual(await pixel(png, 100, 256), [255, 0, 0, 255]);
  assert.deepEqual(await pixel(png, 400, 256), [210, 210, 210, 255]);
});

test('neighbouring tiles share the cached ancestors', async () => {
  fetched = [];
  await fetch(`${base}/5/0/0.png`);
  await fetch(`${base}/5/1/0.png`);
  assert.deepEqual(fetched, ['5/0/0', '5/1/0']);
});

test('a tile with nothing mapped is a blank PNG, marked as such', async () => {
  const res = await fetch(`${base}/4/15/15.png`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-tile-blank'), '1');
  const { data } = await sharp(Buffer.from(await res.arrayBuffer())).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.ok(data.every((v, i) => i % 4 !== 3 || v === 0));
});

test('paths that are not tiles, and tiles out of range, are 404s', async () => {
  for (const path of ['/', '/carto/4/0/0', '/4/16/0.png', '/17/0/0.png']) {
    const res = await fetch(`${base}${path}`);
    assert.equal(res.status, 404, path);
    await res.arrayBuffer();
  }
});

test('an upstream failure is a 502', async () => {
  failing = true;
  try {
    const res = await fetch(`${base}/6/40/40.png`);
    assert.equal(res.status, 502);
    assert.match(await res.text(), /upstream down/);
  } finally {
    failing = false;
  }
});

test('?style= picks a style for one request, and an unknown one is a 400', async () => {
  const plain = await fetch(`${base}/4/0/0.png`);
  assert.equal(plain.headers.get('x-tile-style'), 'default');
  await plain.arrayBuffer();
  const macrostrat = await fetch(`${base}/4/0/0.png?style=macrostrat`);
  assert.equal(macrostrat.status, 200);
  assert.equal(macrostrat.headers.get('x-tile-style'), 'macrostrat');
  await macrostrat.arrayBuffer();
  for (const name of ['mapnik', 'toString', '__proto__']) {
    const res = await fetch(`${base}/4/0/0.png?style=${name}`);
    assert.equal(res.status, 400, name);
    await res.arrayBuffer();
  }
  assert.throws(() => createTileServer({ getMvt, style: 'mapnik' }), /unknown style/);
});

test('HEAD answers the headers without a body, and /health says ok', async () => {
  const head = await fetch(`${base}/4/0/0.png`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.ok(Number(head.headers.get('content-length')) > 0);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const health = await fetch(`${base}/health`);
  assert.equal(await health.text(), 'ok\n');
  const post = await fetch(`${base}/4/0/0.png`, { method: 'POST' });
  assert.equal(post.status, 405);
  await post.arrayBuffer();
});
