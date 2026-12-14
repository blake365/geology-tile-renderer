// MVT -> PNG renderer for Macrostrat's `carto` layer.
// Polygons in the `units` layer carry their fill color inline (the `color`
// property is a hex string). The `lines` layer carries fault/contact lines.

import { VectorTile } from '@mapbox/vector-tile';
import Pbf from 'pbf';
import { createCanvas } from '@napi-rs/canvas';
import { encodeCanvas } from './encode-png.mjs';

const TILE_SIZE = 512;
const MVT_EXTENT = 4096;

// Unit edges, and anything we have no style for.
const FAINT_LINE = { color: '#444444', width: 0.5 };

// Loosely mirrors Macrostrat's published symbology. The data carries the type
// inline but not the style, so this is our local opinion. Widths and dash
// lengths are tile pixels. Null means the line isn't drawn.
//
// Since Macrostrat's compilation build (2026-11) the lines layer carries every
// contact between map units, not just structures. Macrostrat's image tiles
// draw those in solid black; we keep them faint so the map reads as fills
// with structures on top.
const FAULT = { color: '#7a1212', width: 1.0 };
const FOLD = { color: '#5b2d8f', width: 0.8 };
const INTRUSION = { color: '#6b4423', width: 0.6 };
const LINE_STYLES = new Map([
  ['fault', FAULT],
  ['normal fault', FAULT],
  ['thrust fault', FAULT],
  ['strike-slip fault', FAULT],
  ['anticline', FOLD],
  ['syncline', FOLD],
  ['monocline', FOLD],
  ['dike', INTRUSION],
  ['vein', INTRUSION],
  ['moraine', { color: '#2c6e9b', width: 1.0, dash: [1, 3] }],
  ['lineament', { color: '#444444', width: 0.6, dash: [10, 4, 2, 4] }],
  ['contact', FAINT_LINE],
  ['internal contact', FAINT_LINE],
  ['map unit line', FAINT_LINE],
  ['shoreline', FAINT_LINE],
  // Where the source map ends and where its cross-section runs: marks on the
  // map, not features of the ground. Macrostrat's web map hides them too. The
  // Geological Survey of Japan's 1:50,000 sheets name them 'map frame' and
  // 'cross-section'.
  ['map boundary', null],
  ['line of section', null],
  ['map frame', null],
  ['cross-section', null],
]);

function strokeStyleForLineType(type) {
  return LINE_STYLES.has(type) ? LINE_STYLES.get(type) : FAINT_LINE;
}

// Macrostrat's carto vector tiles stand this grey in for a legend with no
// colour (`coalesce(l.color, '#777777')` in tile_layers.carto), and its image
// tiles leave those units out (tile_layers.carto_image_units).
const MISSING_COLOUR = '#777777';

// A unit Macrostrat ships without a colour of its own: water (an empty
// colour, e.g. `water`) and units whose legend has none (the grey stand-in,
// e.g. Switzerland's "Gewässer, Seen", the Moab map's nameless river, "Not
// Mapped", ice). They're mapped, they just have no fill. Skipping them is
// wrong in a stacked render: the coarser layers underneath show through, so
// a lake fills with small-scale bedrock that the detailed map says isn't
// there. Painting the stand-in draws them grey. So each one cuts out what
// lies beneath it and paints nothing, as Macrostrat's own image tiles show
// them. The odd rock unit whose legend lacks a colour goes the same way.
function isUnfilled(properties) {
  const fill = properties.color;
  if (typeof fill !== 'string' || !fill.startsWith('#')) return true;
  return fill.toLowerCase() === MISSING_COLOUR;
}

// How far outside the target a feature's bounding box can reach and still put
// a pixel on it, in tile pixels: half the widest stroke (round caps and joins
// reach no further; a miter join would) plus a pixel of antialiasing, doubled
// for slack. Taken from the styles so a wider line can't outgrow it.
const WIDEST_STROKE_PX = Math.max(FAINT_LINE.width, ...[...LINE_STYLES.values()].filter(Boolean).map((s) => s.width));
const CULL_MARGIN_PX = 2 * (WIDEST_STROKE_PX / 2 + 1);

// MVTs indexed for rendering, keyed by the buffer they came from. A stacked
// render paints every ancestor from z3 down, and neighbouring tiles share
// those ancestors, so callers that keep their buffers (the server's MVT
// cache does) index each ancestor once rather than once per tile. An entry
// goes when its buffer does.
const indexedMvts = new WeakMap();

// Each layer with its features' bounding boxes, in tile coordinates. A feature
// is decoded only when a render needs it: decoded, every feature of a tile
// takes about 13 times the buffer's size, and the callers' caches hold
// thousands of buffers (the CONUS z3-z8 ancestors alone are 200 MB raw).
function indexMvt(mvtBuffer) {
  let indexed = indexedMvts.get(mvtBuffer);
  if (indexed) return indexed;
  const vt = new VectorTile(new Pbf(mvtBuffer));
  indexed = { units: indexLayer(vt.layers.units), lines: indexLayer(vt.layers.lines) };
  indexedMvts.set(mvtBuffer, indexed);
  return indexed;
}

// The layer, and four numbers a feature (minX, minY, maxX, maxY).
function indexLayer(layer) {
  if (!layer) return null;
  const boxes = new Float64Array(layer.length * 4);
  for (let i = 0; i < layer.length; i++) boxes.set(layer.feature(i).bbox(), i * 4);
  return { layer, boxes };
}

// Paint the portion of `mvtBuffer` (a tile at src z/x/y) that overlaps the
// target tile (dst z/x/y) onto `ctx`. The source must be the target itself
// (srcZ === dstZ) or an ancestor of it. Empty buffers are a no-op. Features
// whose bounding box misses the target's footprint are skipped, and canvas
// clipping trims the rest: a z16 tile drawn from its z3–z12 ancestors touches
// about 2% of their geometry.
//
// `coverage: true` paints every mapped polygon, unfilled ones included, in
// solid black and skips lines: the result answers "how much of this footprint
// does the source map?" rather than "what does the tile look like?".
//
// `cutWater: false` draws unfilled units as the renderer did before the
// cut-outs: the grey stand-in painted grey, every other colourless unit
// skipped. It's for diffing against tiles drawn before the cut-outs, to find
// which pixels they change.
function paintMvtForTarget(ctx, mvtBuffer, { srcZ, srcX, srcY, dstZ, dstX, dstY, coverage = false, cutWater = true }) {
  if (!mvtBuffer || mvtBuffer.length === 0) return;
  if (dstZ < srcZ) {
    throw new Error(`source z${srcZ} is below target z${dstZ} — sources must be ancestors`);
  }
  // The target occupies a (1/scale × 1/scale) sub-region of the source.
  const scale = 1 << (dstZ - srcZ);
  const subX = dstX - srcX * scale;
  const subY = dstY - srcY * scale;
  if (subX < 0 || subX >= scale || subY < 0 || subY >= scale) {
    throw new Error(
      `target (${dstZ}/${dstX}/${dstY}) is not a descendant of source (${srcZ}/${srcX}/${srcY})`
    );
  }
  // In the source's MVT coordinate space, the target's sub-region is a
  // (MVT_EXTENT/scale) box offset by sub{X,Y} * (MVT_EXTENT/scale). Map that
  // box to [0, TILE_SIZE] pixels.
  const subExtent = MVT_EXTENT / scale;
  const subScale = TILE_SIZE / subExtent;

  ctx.save();
  ctx.scale(subScale, subScale);
  ctx.translate(-subX * subExtent, -subY * subExtent);

  const { units, lines } = indexMvt(mvtBuffer);
  const margin = CULL_MARGIN_PX / subScale;
  const minX = subX * subExtent - margin;
  const minY = subY * subExtent - margin;
  const maxX = (subX + 1) * subExtent + margin;
  const maxY = (subY + 1) * subExtent + margin;
  const misses = (boxes, i) =>
    boxes[i * 4 + 2] < minX || boxes[i * 4] > maxX || boxes[i * 4 + 3] < minY || boxes[i * 4 + 1] > maxY;

  if (units) {
    for (let i = 0; i < units.layer.length; i++) {
      if (misses(units.boxes, i)) continue;
      const feature = units.layer.feature(i);
      const fill = feature.properties.color;
      const unfilled = isUnfilled(feature.properties);
      const greyStandIn = typeof fill === 'string' && fill.toLowerCase() === MISSING_COLOUR;
      if (unfilled && !cutWater && !coverage && !greyStandIn) continue;
      ctx.beginPath();
      for (const ring of feature.loadGeometry()) {
        if (ring.length === 0) continue;
        ctx.moveTo(ring[0].x, ring[0].y);
        for (let j = 1; j < ring.length; j++) {
          ctx.lineTo(ring[j].x, ring[j].y);
        }
        ctx.closePath();
      }
      if (coverage) {
        ctx.fillStyle = '#000';
        ctx.fill('evenodd');
      } else if (unfilled && cutWater) {
        // Cut the unit out of everything painted beneath it. Clip + clearRect
        // rather than a destination-out fill: @napi-rs/canvas silently draws
        // nothing for destination-out under the scale transform above.
        ctx.save();
        ctx.clip('evenodd');
        ctx.clearRect(subX * subExtent, subY * subExtent, subExtent, subExtent);
        ctx.restore();
      } else {
        ctx.fillStyle = fill;
        ctx.fill('evenodd');
      }
    }
  }

  if (lines && !coverage) {
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    // Line widths are in user-space units; the ctx.scale above multiplies
    // them by subScale, which would make lines absurdly thick at high zooms.
    // Counteract by dividing the configured width.
    for (let i = 0; i < lines.layer.length; i++) {
      if (misses(lines.boxes, i)) continue;
      const feature = lines.layer.feature(i);
      const style = strokeStyleForLineType(feature.properties.type);
      if (!style) continue;
      ctx.strokeStyle = style.color;
      ctx.lineWidth = style.width / subScale;
      ctx.setLineDash(style.dash ? style.dash.map((d) => d / subScale) : []);
      ctx.beginPath();
      for (const line of feature.loadGeometry()) {
        if (line.length === 0) continue;
        ctx.moveTo(line[0].x, line[0].y);
        for (let j = 1; j < line.length; j++) {
          ctx.lineTo(line[j].x, line[j].y);
        }
      }
      ctx.stroke();
    }
  }

  ctx.restore();
}

function makeCanvas(background) {
  const canvas = createCanvas(TILE_SIZE, TILE_SIZE);
  const ctx = canvas.getContext('2d');
  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, TILE_SIZE, TILE_SIZE);
  }
  return canvas;
}

// Render the MVT into a canvas. Default background is transparent so that
// areas not covered by a polygon (oceans, mapping gaps) let the basemap show
// through — matching what Macrostrat's own PNG renderer does. Pass an explicit
// `background` (e.g. '#f3efe6') to opt into an opaque fill.
export function renderTileToCanvas(mvtBuffer, { background = null } = {}) {
  const canvas = makeCanvas(background);
  paintMvtForTarget(canvas.getContext('2d'), mvtBuffer, {
    srcZ: 0, srcX: 0, srcY: 0, dstZ: 0, dstX: 0, dstY: 0,
  });
  return canvas;
}

// The `render*` wrappers below hand the canvas to the palette encoder, so
// every PNG the pipeline uploads is small by construction. They resolve to
// PNG bytes; callers that need the encoding decision use encodeCanvas directly.
export async function renderTile(mvtBuffer, opts) {
  return (await encodeCanvas(renderTileToCanvas(mvtBuffer, opts))).png;
}

// Render a child tile from a parent MVT. Used to fill zoom gaps where
// Macrostrat's source has features at zoom `parentZ` but no data at the
// requested `childZ` (most of Europe past z8). The output covers the same
// geographic footprint as the actual childZ/childX/childY tile, but feature
// detail tops out at whatever the parent gives us — vector-sharp but no
// finer than the parent's geometry.
//
// Both parent and child must use the same TMS scheme. Returns a canvas.
export function renderChildTileFromParent(
  mvtBuffer,
  { parentZ, parentX, parentY, childZ, childX, childY, background = null }
) {
  if (childZ <= parentZ) {
    throw new Error(`childZ (${childZ}) must be greater than parentZ (${parentZ})`);
  }
  const canvas = makeCanvas(background);
  paintMvtForTarget(canvas.getContext('2d'), mvtBuffer, {
    srcZ: parentZ, srcX: parentX, srcY: parentY,
    dstZ: childZ, dstX: childX, dstY: childY,
  });
  return canvas;
}

export async function renderChildTile(mvtBuffer, params) {
  return (await encodeCanvas(renderChildTileFromParent(mvtBuffer, params))).png;
}

// Render a tile by stacking multiple MVT sources, coarsest first. Each layer
// paints on top of the previous one, so finer data occludes coarser data
// exactly where the finer source has features and the coarse data stays
// visible everywhere else — "best available everywhere". `layers` is an
// array of { mvt, z, x, y } ordered coarsest -> finest; entries may include
// the target tile itself. Returns a canvas.
//
// Before each layer paints, the holes its map surrounds (enclosedHoleMask)
// are cleared of what the coarser layers drew. `cutWater: false` skips that
// along with the unfilled cut-out.
export function renderStackedTileToCanvas(layers, { z, x, y, background = null, cutWater = true }) {
  const canvas = makeCanvas(background);
  const ctx = canvas.getContext('2d');
  let painted = false;
  for (const layer of layers) {
    if (!layer.mvt || layer.mvt.length === 0) continue;
    if (cutWater && painted) cutEnclosedHoles(ctx, layer, { z, x, y });
    paintMvtForTarget(ctx, layer.mvt, {
      srcZ: layer.z, srcX: layer.x, srcY: layer.y,
      dstZ: z, dstX: x, dstY: y,
      cutWater,
    });
    painted = true;
  }
  return canvas;
}

// A hole in a layer's map is a gap the coarser layers beneath fill, which is
// how a stacked render reaches past the edge of a detailed map. But a hole
// the map surrounds on every side is the map saying there's no rock to draw
// there, usually a lake: the Japan 1:200,000 map leaves Lake Biwa and
// Kasumigaura empty, EGDI leaves Lake Garda empty, and the global map under
// them paints bedrock across all three. Macrostrat's compilation draws
// nothing there.
//
// Returns { bits, minX, minY, maxX, maxY }: a bit mask over the layer's own
// tile, TILE_SIZE pixels square, of the holes no path of unmapped pixels joins
// to the tile's edge, grown by a pixel so the cut reaches under the
// shoreline's antialiasing, and the box the set bits lie in. Null when the
// layer has none. A hole the tile's edge cuts stays a gap: telling a lake on
// the edge from the open edge of the map would take the neighbouring tiles.
// Holes smaller than MIN_HOLE_PX are seams between polygons that don't quite
// meet, not ground the map leaves out.
const MIN_HOLE_PX = 4;
const enclosedHoleMasks = new WeakMap();

// Scratch canvas for coverage renders. Renders are synchronous, so one serves
// every call.
let coverageScratch = null;

// RGBA of `mvtBuffer`'s coverage of the target, painted on the scratch canvas.
function coverageData(mvtBuffer, { srcZ, srcX, srcY, dstZ, dstX, dstY }) {
  coverageScratch ??= makeCanvas(null);
  const ctx = coverageScratch.getContext('2d');
  ctx.clearRect(0, 0, TILE_SIZE, TILE_SIZE);
  paintMvtForTarget(ctx, mvtBuffer, { srcZ, srcX, srcY, dstZ, dstX, dstY, coverage: true });
  return ctx.getImageData(0, 0, TILE_SIZE, TILE_SIZE).data;
}

// `ownCoverage`, when the caller has it, is the layer's coverage of its own
// tile, saving a second render of the same thing.
function enclosedHoleMask(mvtBuffer, ownCoverage = null) {
  if (enclosedHoleMasks.has(mvtBuffer)) return enclosedHoleMasks.get(mvtBuffer);
  const data = ownCoverage ?? coverageData(mvtBuffer, { srcZ: 0, srcX: 0, srcY: 0, dstZ: 0, dstX: 0, dstY: 0 });
  const n = TILE_SIZE;
  // 0 mapped (any coverage at all), 1 unmapped and joined to the edge,
  // 2 unmapped and not reached yet, 3 an enclosed hole.
  //
  // A partly covered pixel counts as mapped, so a channel narrower than a
  // pixel doesn't join a hole to the edge. That's deliberate. The seams
  // between neighbouring polygons are partly covered too, and letting the
  // flood through them cut along seams wherever a hole is near (on a sample of
  // real tiles, up to 5% of a z6 tile instead of 0.5%), leaving the
  // part-transparent hairlines Macrostrat's own PNGs have. And a lake's
  // outlet river is usually under a pixel wide at the zoom where the lake
  // first shows as a hole. A gap that really does reach the edge only through
  // such a channel loses its coarse fill and shows clear, as Macrostrat shows
  // every gap.
  const state = new Uint8Array(n * n);
  let mapped = 0;
  for (let i = 0; i < n * n; i++) {
    if (data[i * 4 + 3] === 0) state[i] = 2;
    else mapped++;
  }
  let mask = null;
  if (mapped > 0 && mapped < n * n) {
    const queue = new Int32Array(n * n);
    // Marks the unmapped pixels joined to `start` with `to`, leaving them in
    // queue[0, returned count).
    const flood = (start, to) => {
      let head = 0;
      let tail = 0;
      state[start] = to;
      queue[tail++] = start;
      while (head < tail) {
        const i = queue[head++];
        const px = i % n;
        if (px > 0 && state[i - 1] === 2) { state[i - 1] = to; queue[tail++] = i - 1; }
        if (px < n - 1 && state[i + 1] === 2) { state[i + 1] = to; queue[tail++] = i + 1; }
        if (i >= n && state[i - n] === 2) { state[i - n] = to; queue[tail++] = i - n; }
        if (i < n * (n - 1) && state[i + n] === 2) { state[i + n] = to; queue[tail++] = i + n; }
      }
      return tail;
    };
    for (let k = 0; k < n; k++) {
      if (state[k] === 2) flood(k, 1);
      if (state[n * (n - 1) + k] === 2) flood(n * (n - 1) + k, 1);
      if (state[k * n] === 2) flood(k * n, 1);
      if (state[k * n + n - 1] === 2) flood(k * n + n - 1, 1);
    }
    for (let i = 0; i < n * n; i++) {
      if (state[i] !== 2) continue;
      const size = flood(i, 3);
      if (size < MIN_HOLE_PX) continue;
      mask ??= { bits: new Uint8Array((n * n) / 8), minX: n, minY: n, maxX: -1, maxY: -1 };
      for (let q = 0; q < size; q++) {
        const j = queue[q];
        const px = j % n;
        const py = (j - px) / n;
        const x0 = Math.max(0, px - 1);
        const x1 = Math.min(n - 1, px + 1);
        const y0 = Math.max(0, py - 1);
        const y1 = Math.min(n - 1, py + 1);
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) {
            const b = y * n + x;
            mask.bits[b >> 3] |= 1 << (b & 7);
          }
        }
        if (x0 < mask.minX) mask.minX = x0;
        if (y0 < mask.minY) mask.minY = y0;
        if (x1 > mask.maxX) mask.maxX = x1;
        if (y1 > mask.maxY) mask.maxY = y1;
      }
    }
  }
  enclosedHoleMasks.set(mvtBuffer, mask);
  return mask;
}

// Clear what the coarser layers painted inside `layer`'s enclosed holes, at
// the target's resolution: only pixels the layer doesn't fully cover there,
// so the cut follows the layer's own shoreline rather than the mask's
// coarser pixels.
function cutEnclosedHoles(ctx, layer, { z, x, y }) {
  // A layer finer than the target is an error paintMvtForTarget reports.
  if (layer.z > z) return;
  const target = { srcZ: layer.z, srcX: layer.x, srcY: layer.y, dstZ: z, dstX: x, dstY: y };
  // The target's own layer covers the target exactly as it covers its own
  // tile, so one coverage render serves both the mask and the cut.
  let covered = null;
  if (layer.z === z && !enclosedHoleMasks.has(layer.mvt)) covered = coverageData(layer.mvt, target);
  const mask = enclosedHoleMask(layer.mvt, covered);
  if (!mask) return;
  const scale = 2 ** (z - layer.z);
  const subX = x - layer.x * scale;
  const subY = y - layer.y * scale;
  // The target's square inside the layer's tile, in the mask's pixels,
  // trimmed to the box the holes lie in.
  const span = TILE_SIZE / scale;
  const lx0 = Math.max(mask.minX, Math.floor(subX * span));
  const ly0 = Math.max(mask.minY, Math.floor(subY * span));
  const lx1 = Math.min(mask.maxX, Math.ceil((subX + 1) * span) - 1);
  const ly1 = Math.min(mask.maxY, Math.ceil((subY + 1) * span) - 1);
  if (lx0 > lx1 || ly0 > ly1) return;
  const holeAt = (lx, ly) => {
    const b = ly * TILE_SIZE + lx;
    return (mask.bits[b >> 3] >> (b & 7)) & 1;
  };
  let touches = false;
  for (let ly = ly0; ly <= ly1 && !touches; ly++) {
    for (let lx = lx0; lx <= lx1; lx++) {
      if (holeAt(lx, ly)) {
        touches = true;
        break;
      }
    }
  }
  if (!touches) return;

  // The same box in the target's pixels: mask pixel lx spans target pixels
  // [lx * scale - subX * TILE_SIZE, (lx + 1) * scale - subX * TILE_SIZE).
  const tx0 = Math.max(0, lx0 * scale - subX * TILE_SIZE);
  const ty0 = Math.max(0, ly0 * scale - subY * TILE_SIZE);
  const tx1 = Math.min(TILE_SIZE - 1, (lx1 + 1) * scale - subX * TILE_SIZE - 1);
  const ty1 = Math.min(TILE_SIZE - 1, (ly1 + 1) * scale - subY * TILE_SIZE - 1);
  const w = tx1 - tx0 + 1;
  const h = ty1 - ty0 + 1;

  covered ??= coverageData(layer.mvt, target);
  const painted = ctx.getImageData(tx0, ty0, w, h).data;
  // Clear in runs along each row; clearRect leaves every other pixel's bytes
  // exactly as they were, where a putImageData round trip would not.
  for (let py = ty0; py <= ty1; py++) {
    const ly = Math.floor((subY * TILE_SIZE + py + 0.5) / scale);
    const row = (py - ty0) * w;
    let runStart = -1;
    for (let px = tx0; px <= tx1 + 1; px++) {
      let cut = false;
      if (px <= tx1) {
        if (painted[(row + px - tx0) * 4 + 3] > 0 && covered[(py * TILE_SIZE + px) * 4 + 3] < 255) {
          cut = holeAt(Math.floor((subX * TILE_SIZE + px + 0.5) / scale), ly) === 1;
        }
      }
      if (cut && runStart < 0) runStart = px;
      if (!cut && runStart >= 0) {
        ctx.clearRect(runStart, py, px - runStart, 1);
        runStart = -1;
      }
    }
  }
}

export async function renderStackedTile(layers, params) {
  return (await encodeCanvas(renderStackedTileToCanvas(layers, params))).png;
}

// Fraction of the target footprint that `layers` map, counting water and the
// other unfilled units as mapped. Use this, not opaqueFraction of a render,
// for coverage decisions: a fully mapped tile with a lake in it renders
// partly transparent, yet nothing underneath should show through.
export function coverageFraction(layers, { z, x, y }) {
  const canvas = makeCanvas(null);
  const ctx = canvas.getContext('2d');
  for (const layer of layers) {
    paintMvtForTarget(ctx, layer.mvt, {
      srcZ: layer.z, srcX: layer.x, srcY: layer.y,
      dstZ: z, dstX: x, dstY: y,
      coverage: true,
    });
  }
  return opaqueFraction(canvas);
}

// Fraction of the canvas with meaningful alpha. Samples every 4th pixel in
// both dimensions (16k samples on a 512px tile) — plenty for coverage
// decisions like "is this tile partial?" or "did compositing add anything?".
export function opaqueFraction(canvas) {
  const ctx = canvas.getContext('2d');
  const { data } = ctx.getImageData(0, 0, TILE_SIZE, TILE_SIZE);
  const step = 4;
  let sampled = 0;
  let opaque = 0;
  for (let y = 0; y < TILE_SIZE; y += step) {
    for (let x = 0; x < TILE_SIZE; x += step) {
      sampled++;
      if (data[(y * TILE_SIZE + x) * 4 + 3] > 16) opaque++;
    }
  }
  return opaque / sampled;
}
