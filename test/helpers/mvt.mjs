// Builds Mapbox Vector Tiles in memory for the tests.
import Pbf from 'pbf';

export const EXTENT = 4096;

// Minimal MVT encoder: a `units` layer of polygons, each a single ring given
// as [x, y] corners in tile coordinates (0..4096), and an optional `lines`
// layer of linestrings given as `path` points the same way.
export function mvt(features, lines = []) {
  const pbf = new Pbf();
  writeLayer(pbf, 'units', 3, features.map(({ ring, ...props }) => ({ points: ring, closed: true, props })));
  if (lines.length > 0) {
    writeLayer(pbf, 'lines', 2, lines.map(({ path, ...props }) => ({ points: path, closed: false, props })));
  }
  return pbf.finish();
}

function writeLayer(pbf, name, geomType, features) {
  const keys = [];
  const values = [];
  const index = (list, v) => {
    const i = list.indexOf(v);
    return i >= 0 ? i : list.push(v) - 1;
  };
  const encoded = features.map(({ points, closed, props }) => {
    const tags = [];
    for (const [k, v] of Object.entries(props)) tags.push(index(keys, k), index(values, v));
    const zz = (n) => (n << 1) ^ (n >> 31);
    const geometry = [(1 & 7) | (1 << 3), zz(points[0][0]), zz(points[0][1]), (2 & 7) | ((points.length - 1) << 3)];
    for (let i = 1; i < points.length; i++) {
      geometry.push(zz(points[i][0] - points[i - 1][0]), zz(points[i][1] - points[i - 1][1]));
    }
    if (closed) geometry.push((7 & 7) | (1 << 3));
    return { tags, geometry };
  });
  pbf.writeMessage(3, (_, p) => {
    p.writeVarintField(15, 2);
    p.writeStringField(1, name);
    for (const f of encoded) {
      p.writeMessage(2, (__, q) => {
        q.writePackedVarint(2, f.tags);
        q.writeVarintField(3, geomType);
        q.writePackedVarint(4, f.geometry);
      });
    }
    for (const k of keys) p.writeStringField(3, k);
    for (const v of values) p.writeMessage(4, (__, q) => q.writeStringField(1, String(v)));
    p.writeVarintField(5, EXTENT);
  });
}

export const box = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
