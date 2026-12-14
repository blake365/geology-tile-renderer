import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stackNodes, buildStack, cachedSource, makeUpstreamSource } from '../src/stack.mjs';
import { EXTENT, box, mvt } from './helpers/mvt.mjs';

const land = mvt([{ name: 'Granitic gneiss', color: '#d2d2d2', ring: box(0, 0, EXTENT, EXTENT) }]);

test('a deep tile is drawn from z3 down to z12', () => {
  const nodes = stackNodes({ z: 14, x: 3206, y: 6288 });
  assert.deepEqual(nodes.map((n) => n.z), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(nodes[0], { z: 3, x: 1, y: 3 });
  assert.deepEqual(nodes.at(-1), { z: 12, x: 801, y: 1572 });
});

test('a tile above the floor is drawn from itself alone', () => {
  assert.deepEqual(stackNodes({ z: 2, x: 1, y: 3 }), [{ z: 2, x: 1, y: 3 }]);
  assert.deepEqual(stackNodes({ z: 3, x: 1, y: 3 }), [{ z: 3, x: 1, y: 3 }]);
});

test('buildStack keeps order, drops empty layers and ones the upstream cannot build', async () => {
  const layers = await buildStack({ z: 5, x: 0, y: 0 }, async ({ z }) => {
    if (z === 4) return { mvt: new Uint8Array(0), sources: [] };
    if (z === 5) throw Object.assign(new Error('GEOS'), { unbuildable: true });
    return { mvt: land, sources: ['154'] };
  });
  assert.deepEqual(layers.map((l) => l.z), [3]);
  assert.deepEqual(layers[0].sources, ['154']);
});

test('buildStack passes on any other failure', async () => {
  await assert.rejects(
    buildStack({ z: 4, x: 0, y: 0 }, async () => { throw new Error('connection reset'); }),
    /connection reset/
  );
});

test('cachedSource asks once per tile, however many renders want it', async () => {
  let calls = 0;
  const get = cachedSource(async () => { calls++; return { mvt: land, sources: [] }; });
  await Promise.all([get({ z: 3, x: 1, y: 1 }), get({ z: 3, x: 1, y: 1 }), get({ z: 3, x: 1, y: 1 })]);
  assert.equal(calls, 1);
});

test('cachedSource forgets the least recently used tile first', async () => {
  const asked = [];
  const get = cachedSource(async ({ x }) => { asked.push(x); return { mvt: land, sources: [] }; }, { maxEntries: 2 });
  await get({ z: 3, x: 1, y: 0 });
  await get({ z: 3, x: 2, y: 0 });
  await get({ z: 3, x: 1, y: 0 });
  await get({ z: 3, x: 3, y: 0 }); // pushes out x 2, the least recently used
  await get({ z: 3, x: 1, y: 0 });
  await get({ z: 3, x: 2, y: 0 });
  assert.deepEqual(asked, [1, 2, 3, 2]);
});

test('cachedSource retries a failed fetch but remembers an unbuildable tile', async () => {
  let calls = 0;
  const flaky = cachedSource(async () => { calls++; throw new Error('timeout'); });
  await assert.rejects(flaky({ z: 3, x: 0, y: 0 }));
  await assert.rejects(flaky({ z: 3, x: 0, y: 0 }));
  assert.equal(calls, 2);
  let broken = 0;
  const geos = cachedSource(async () => { broken++; throw Object.assign(new Error('GEOS'), { unbuildable: true }); });
  await assert.rejects(geos({ z: 3, x: 0, y: 0 }));
  await assert.rejects(geos({ z: 3, x: 0, y: 0 }));
  assert.equal(broken, 1);
});

// A fetch stand-in answering every URL with one response.
const answering = (status, body, headers = {}) => async (url, init) => {
  answering.last = { url, init };
  return new Response(status === 204 ? null : body, { status, headers });
};

test('makeUpstreamSource fills the template and reads the source list', async () => {
  const get = makeUpstreamSource({
    template: 'https://tiles.example/carto/{z}/{x}/{y}',
    userAgent: 'test-agent',
    fetch: answering(200, land, { 'X-Macrostrat-Sources': '154, 1082' }),
  });
  const { mvt: bytes, sources } = await get({ z: 10, x: 899, y: 404 });
  assert.equal(answering.last.url, 'https://tiles.example/carto/10/899/404');
  assert.equal(answering.last.init.headers['User-Agent'], 'test-agent');
  assert.equal(bytes.length, land.length);
  assert.deepEqual(sources, ['154', '1082']);
});

test('makeUpstreamSource reads 204 and 404 as an empty tile', async () => {
  for (const status of [204, 404]) {
    const get = makeUpstreamSource({ template: '/{z}/{x}/{y}', fetch: answering(status, 'nothing') });
    assert.equal((await get({ z: 3, x: 0, y: 0 })).mvt.length, 0);
  }
});

test('makeUpstreamSource marks a GEOS failure or a garbled tile unbuildable, and nothing else', async () => {
  const geos = makeUpstreamSource({ template: '/{z}/{x}/{y}', fetch: answering(500, 'GEOSException: TopologyException') });
  await assert.rejects(geos({ z: 12, x: 0, y: 0 }), (err) => err.unbuildable === true);
  const garbled = makeUpstreamSource({ template: '/{z}/{x}/{y}', fetch: answering(200, new Uint8Array([0x0f, 0xff, 0xff])) });
  await assert.rejects(garbled({ z: 12, x: 0, y: 0 }), (err) => err.unbuildable === true);
  const busy = makeUpstreamSource({ template: '/{z}/{x}/{y}', fetch: answering(503, 'too many clients') });
  await assert.rejects(busy({ z: 12, x: 0, y: 0 }), (err) => !err.unbuildable && err.status === 503);
});

test('makeUpstreamSource refuses a template without {z}, {x} and {y}', () => {
  assert.throws(() => makeUpstreamSource({ template: 'https://tiles.example/carto/{z}/{x}' }), /needs \{z\}/);
});
