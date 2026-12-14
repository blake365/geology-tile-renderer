// Line and outline styles.
//
// A style is a list of line rules, checked in order against each line's
// `type`, plus an optional outline drawn around every coloured unit. The
// first rule that matches a type decides how that line is drawn.
//
//   { match, strokes }  draw the line with each stroke in turn
//   { match, hidden: true }  don't draw it
//
// `match` is a type string (exact), a RegExp, or an array of them. A stroke
// is { color, width, directedWidth, dash, opacity, cap, join }. Widths and
// dash lengths are pixels on a 512 px tile. Any of width, directedWidth, dash
// and opacity can be byZoom([...]): an array indexed by the tile's zoom, its
// last entry holding for deeper tiles. A width of 0 draws nothing at that
// zoom. `directedWidth` replaces `width` for a line whose `direction`
// property isn't empty.

/// A value that changes with the tile's zoom: values[z], or the last one.
export function byZoom(values) {
  return { byZoom: values };
}

/// `value` at zoom `z`.
export function atZoom(value, z) {
  if (value && value.byZoom) return value.byZoom[Math.min(z, value.byZoom.length - 1)];
  return value;
}

// Which rule draws a type, per style: the rule list is walked once per type.
const ruleCache = new WeakMap();

/// The rule that draws lines of `type` in `style`, or null when none does
/// (then the line isn't drawn).
export function lineRuleFor(style, type) {
  let cache = ruleCache.get(style);
  if (!cache) ruleCache.set(style, (cache = new Map()));
  const key = type ?? '';
  if (cache.has(key)) return cache.get(key);
  const rule = style.lines.find((r) => matches(r.match, key)) ?? null;
  const drawn = rule && !rule.hidden ? rule : null;
  cache.set(key, drawn);
  return drawn;
}

function matches(match, type) {
  if (Array.isArray(match)) return match.some((m) => matches(m, type));
  if (match instanceof RegExp) return match.test(type);
  if (typeof match === 'function') return match(type);
  return match === type;
}

const marginCache = new WeakMap();

/// How far outside the tile a feature's bounding box can reach and still put
/// a pixel on it, at zoom `z`: as far as the style's widest stroke there
/// reaches past its line (half its width, or the miter limit times that at a
/// miter join's sharpest corner) plus a pixel of antialiasing, doubled for
/// slack. Taken from the style so a wider line can't outgrow it.
export function cullMarginPx(style, z) {
  let cache = marginCache.get(style);
  if (!cache) marginCache.set(style, (cache = new Map()));
  if (cache.has(z)) return cache.get(z);
  const reach = (stroke, width) => {
    const join = stroke.join ?? style.join ?? 'round';
    return (width ?? 0) / 2 * (join === 'miter' ? style.miterLimit ?? 10 : 1);
  };
  let furthest = style.unitOutline ? reach(style.unitOutline, atZoom(style.unitOutline.width, z)) : 0;
  for (const rule of style.lines) {
    for (const stroke of rule.strokes ?? []) {
      furthest = Math.max(furthest, reach(stroke, atZoom(stroke.width, z)), reach(stroke, atZoom(stroke.directedWidth, z)));
    }
  }
  const margin = 2 * (furthest + 1);
  cache.set(z, margin);
  return margin;
}

// The default style, Backseat Geologist's: faint contacts so the map reads
// as colour first, structures on top in dark tones, widths that hold at
// every zoom.
const FAULT_TYPES = [/fault/, /\bshear zone\b/];
const FOLD_TYPES = [/anticline|syncline|monocline|antiform|synform|flexure/, /\bfold\b/];
const FAINT = { color: '#444444', width: 0.5 };

export const DEFAULT_STYLE = {
  name: 'default',
  cap: 'round',
  join: 'round',
  unitOutline: null,
  lines: [
    // Where the source map ends and where its cross-section runs: marks on
    // the map, not features of the ground. The Geological Survey of Japan's
    // 1:50,000 sheets name them 'map frame' and 'cross-section'.
    { match: ['map boundary', 'line of section', 'map frame', 'cross-section'], hidden: true },
    // Faults and folds come under many names ("detachment fault",
    // "strike-slip fault, right lateral offset", "overturned anticline"), so
    // they're matched by pattern rather than by the exact type.
    { match: FAULT_TYPES, strokes: [{ color: '#7a1212', width: 1.0 }] },
    { match: FOLD_TYPES, strokes: [{ color: '#5b2d8f', width: 0.8 }] },
    { match: ['dike', 'vein'], strokes: [{ color: '#6b4423', width: 0.6 }] },
    { match: 'moraine', strokes: [{ color: '#2c6e9b', width: 1.0, dash: [1, 3] }] },
    { match: 'lineament', strokes: [{ color: '#444444', width: 0.6, dash: [10, 4, 2, 4] }] },
    // Contacts, shorelines, and any type without a rule of its own.
    { match: () => true, strokes: [FAINT] },
  ],
};

// Macrostrat's image tile style, as UW-Macrostrat/macrostrat#465 left it
// (services/legacy-tileserver/.../image_tiles/style.mss, with the line types
// tile_layers.carto_image_lines selects). Mapnik draws those tiles at scale
// factor 2, so every width and dash length here is the stylesheet's doubled.
//
// One deliberate difference: faults and folds are matched by pattern, as in
// the default style. Macrostrat's list names the types exactly, so it leaves
// out detachment faults, low-angle normal faults, the "right/left lateral
// offset" strike-slip faults, shear zones, antiforms and others.
const x2 = (values) => byZoom(values.map((v) => v * 2));
const dashes = (byZ) => byZoom(byZ.map((d) => (d ? d.map((v) => v * 2) : null)));
// zoom:            0    1    2    3     4     5    6     7    8    9    10   11   12   13   14   15   16
const LINE = [0.3, 0.3, 0.3, 0.4, 0.35, 0.4, 0.25, 0.3, 0.5, 0.7, 0.6, 0.9, 1.1, 1.5, 2.5, 3, 4];
const DIRECTED = [0.3, 0.3, 0.5, 0.6, 0.55, 0.6, 0.45, 0.4, 0.7, 0.8, 0.8, 1.1, 1.3, 1.7, 2.7, 3.2, 4.2];
const DIKE = [0.3, 0.3, 0.25, 0.35, 0.3, 0.35, 0.2, 0.25, 0.45, 0.65, 0.55, 0.85, 0.9, 1.3, 2.3, 2.5, 3.5];
// A type with widths of its own from some zoom takes the plain line widths
// above it, the way the stylesheet's later, more specific rules do.
const from = (zoom, own, base = LINE) => base.map((w, z) => (z < zoom ? w : own[z - zoom]));
const FOLD = from(7, [0.5, 0.8, 0.9, 0.9, 1.2, 1.4, 1.8, 2.8, 3.5, 4.4]);
const MORAINE = from(10, [0.5, 0.8, 0.8, 1.1, 2.1, 3.5, 4.1]);
const VEIN = from(10, [0.5, 0.8, 0.8, 1, 1.5, 2, 2.5]);
const FLOW = from(12, [1.3, 1.5, 2, 2.5, 3]);
const MARKER_BED = from(13, [2, 3, 3.5, 4]);
const none = (n) => Array(n).fill(null);
const BLACK = '#000000';
const RED = '#FF4136';
const MAGENTA = '#F012BE';
const plain = (color) => ({ color, width: x2(LINE), directedWidth: x2(DIRECTED) });

export const MACROSTRAT_STYLE = {
  name: 'macrostrat',
  // Mapnik's defaults for line-cap, line-join and line-miterlimit.
  cap: 'butt',
  join: 'miter',
  miterLimit: 4,
  // `.units[zoom>=12] { line-color: #888; line-width: 1; line-opacity: 0.4 }`
  unitOutline: { color: '#888888', width: byZoom([...Array(12).fill(0), 2]), opacity: 0.4 },
  lines: [
    { match: FOLD_TYPES, strokes: [{ color: MAGENTA, width: x2(FOLD), directedWidth: x2(from(7, FOLD.slice(7), DIRECTED)) }] },
    { match: [...FAULT_TYPES, /\bzone\b/], strokes: [plain(BLACK)] },
    { match: ['dike', 'sill'], strokes: [{ color: RED, width: x2(DIKE) }] },
    {
      match: 'vein',
      strokes: [
        { color: RED, width: x2(VEIN), directedWidth: x2(from(10, VEIN.slice(10), DIRECTED)) },
        // From z10 the stylesheet adds two attachments: `::line`, which sets
        // only a colour and so draws at Mapnik's default width of 1, and
        // `::hatch`, short round dashes that read as beads along the vein.
        { color: RED, width: x2([...Array(10).fill(0), 1]) },
        {
          color: RED,
          width: x2([...Array(10).fill(0), 1.5, 2.5, 4, 5, 6, 7, 8]),
          dash: dashes([...none(10), [1, 20], [1, 18], [1, 22], [1, 27], [1, 35], [1, 45], [1, 48]]),
          cap: 'round',
          join: 'round',
        },
      ],
    },
    {
      match: 'flow',
      strokes: [{
        color: RED,
        width: x2(FLOW),
        directedWidth: x2(from(12, FLOW.slice(12), DIRECTED)),
        dash: dashes([...none(12), [3, 3], [3, 3], [3, 3], [5, 5], [7, 7]]),
      }],
    },
    {
      match: 'moraine',
      strokes: [{
        color: '#3498DB',
        width: x2(MORAINE),
        directedWidth: x2(from(10, MORAINE.slice(10), DIRECTED)),
        dash: dashes([...none(10), [1, 1], [1, 2], [1, 3], [1, 5], [1, 9], [1, 10], [1, 15]]),
        cap: 'round',
        join: 'round',
      }],
    },
    {
      match: 'lineament',
      strokes: [{
        ...plain(BLACK),
        dash: dashes([...none(7), [2, 1, 7, 1], [2, 1, 7, 1], [3, 2, 11, 2], [3, 3, 8, 3], [4, 2, 14, 2],
          [5, 3, 18, 3], [6, 4, 22, 4], [8, 5, 29, 5], [8, 5, 29, 5], [10, 6, 36, 6]]),
      }],
    },
    {
      match: 'marker bed',
      strokes: [{
        color: '#333333',
        width: x2(MARKER_BED),
        directedWidth: x2(from(13, MARKER_BED.slice(13), DIRECTED)),
        dash: dashes([...none(13), [5, 5], [5, 5], [5, 5], [5, 5]]),
      }],
    },
    { match: ['esker', 'bed', 'crater', 'impact structure'], strokes: [plain(BLACK)] },
    // Contacts, shorelines, map boundaries and every other type: not drawn.
    { match: () => true, hidden: true },
  ],
};

export const STYLES = { default: DEFAULT_STYLE, macrostrat: MACROSTRAT_STYLE };
