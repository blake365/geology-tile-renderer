// Which vector tiles a PNG tile is drawn from, and where they come from.
//
// A tile is drawn from a stack: every ancestor from ANCESTOR_FLOOR down to
// the tile itself, coarsest first (render.mjs paints them in that order).
// Deeper than MAX_SOURCE_ZOOM the stack stops there and the tile is drawn
// from that zoom's data, scaled up: past z12 Macrostrat's carto layer adds
// little detail a 512 px tile can show.

import { VectorTile } from '@mapbox/vector-tile';
import Pbf from 'pbf';

// Macrostrat's `small` scale starts at z3 and covers every continent, so a
// stack that reaches down to it has geology under every gap a finer map
// leaves.
export const ANCESTOR_FLOOR = 3;
export const MAX_SOURCE_ZOOM = 12;

/// The {z, x, y} nodes a tile is drawn from, coarsest first. A tile above
/// the floor is drawn from itself alone.
export function stackNodes({ z, x, y }, { floor = ANCESTOR_FLOOR, maxSourceZoom = MAX_SOURCE_ZOOM } = {}) {
  if (z < floor) return [{ z, x, y }];
  const nodes = [];
  for (let k = floor; k <= Math.min(z, maxSourceZoom); k++) {
    const f = 2 ** (z - k);
    nodes.push({ z: k, x: Math.floor(x / f), y: Math.floor(y / f) });
  }
  return nodes;
}

/// The layers render.mjs takes ({ mvt, z, x, y, sources }), from `getMvt`.
/// Empty tiles are left out. So is a tile the upstream can't build (an
/// error with `unbuildable` set): the rest of the stack still draws.
export async function buildStack(tile, getMvt, opts) {
  const nodes = stackNodes(tile, opts);
  const results = await Promise.all(nodes.map(async (node) => {
    try {
      return { node, ...(await getMvt(node)) };
    } catch (err) {
      if (err.unbuildable) return null;
      throw err;
    }
  }));
  return results
    .filter((r) => r && r.mvt.length > 0)
    .map(({ node, mvt, sources }) => ({ mvt, ...node, sources: sources ?? [] }));
}

/// True when every feature's geometry in the MVT reads cleanly, the way
/// render.mjs reads it.
export function decodes(buf) {
  try {
    const vt = new VectorTile(new Pbf(buf));
    for (const layer of Object.values(vt.layers)) {
      for (let i = 0; i < layer.length; i++) layer.feature(i).loadGeometry();
    }
    return true;
  } catch {
    return false;
  }
}

/// getMvt(node) for a vector tile server. `template` has {z}, {x} and {y}
/// placeholders. Resolves to { mvt, sources }: the bytes (empty for a 204 or
/// 404), and the source map ids from an `X-Macrostrat-Sources` header, for
/// attribution. Throws an error with `unbuildable` set when the server can't
/// build the tile (a 500 naming GEOS, Macrostrat's answer for a few tiles
/// whose source polygons are broken) or sends one that won't decode.
export function makeUpstreamSource({ template, userAgent, fetch = globalThis.fetch, timeoutMs = 30_000 }) {
  if (!/\{z\}/.test(template) || !/\{x\}/.test(template) || !/\{y\}/.test(template)) {
    throw new Error(`upstream template needs {z}, {x} and {y}: ${template}`);
  }
  return async function getMvt({ z, x, y }) {
    const url = template.replace('{z}', z).replace('{x}', x).replace('{y}', y);
    const res = await fetch(url, {
      headers: userAgent ? { 'User-Agent': userAgent } : {},
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 204 || res.status === 404) return { mvt: new Uint8Array(0), sources: [] };
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const err = new Error(`upstream ${res.status} for ${z}/${x}/${y}: ${body.slice(0, 200)}`);
      err.unbuildable = res.status === 500 && /GEOS/i.test(body);
      err.status = res.status;
      throw err;
    }
    const mvt = new Uint8Array(await res.arrayBuffer());
    if (mvt.length > 0 && !decodes(mvt)) {
      const err = new Error(`upstream MVT ${z}/${x}/${y} won't decode`);
      err.unbuildable = true;
      throw err;
    }
    const header = res.headers.get('x-macrostrat-sources');
    const sources = header ? header.split(',').map((s) => s.trim()).filter(Boolean) : [];
    return { mvt, sources };
  };
}

/// Wraps getMvt with a cache of the last `maxEntries` tiles fetched, and one
/// request per tile at a time however many renders ask for it. Neighbouring
/// tiles share every ancestor, so the cache holds most of a stack after the
/// first few tiles of an area. A failure isn't kept, except "unbuildable",
/// which won't change on a retry.
export function cachedSource(getMvt, { maxEntries = 4096 } = {}) {
  const entries = new Map();
  const cached = function getCachedMvt(node) {
    const key = `${node.z}/${node.x}/${node.y}`;
    const hit = entries.get(key);
    if (hit) {
      entries.delete(key);
      entries.set(key, hit);
      return hit;
    }
    const promise = getMvt(node).catch((err) => {
      if (!err.unbuildable) entries.delete(key);
      throw err;
    });
    entries.set(key, promise);
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    return promise;
  };
  cached.size = () => entries.size;
  return cached;
}
