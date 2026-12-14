# geology-tile-renderer

Draws geologic map vector tiles as 512 px PNG map tiles. It's written for the `carto` layer of [Macrostrat](https://macrostrat.org), where every polygon carries its legend colour and every line says what kind of line it is. It started as the renderer behind the geology layer in the Backseat Geologist app. This repo is that code on its own, with a small HTTP server around it.

![Four z12 tiles around Moab, Utah](docs/moab-z12.png)

*Four z12 tiles around Moab, Utah. Geology from Macrostrat and the Utah Geological Survey, CC-BY 4.0.*

## What a tile looks like

Each unit is filled with its legend colour, fully opaque. The lines come from the `lines` layer and are drawn after the fills. How each line looks depends on its `type` and the style. There are two styles.

The **default** style is Backseat Geologist's. Units get no outline. Lines keep the same width at every zoom, in pixels on a 512 px tile, with round caps and joins.

| Line type | Colour | Width | Pattern |
| --- | --- | --- | --- |
| any type containing "fault", and shear zones | `#7a1212` | 1.0 | solid |
| anticline, syncline, monocline, antiform, synform, flexure, fold | `#5b2d8f` | 0.8 | solid |
| dike, vein | `#6b4423` | 0.6 | solid |
| moraine | `#2c6e9b` | 1.0 | dotted, 1 on 3 off |
| lineament | `#444444` | 0.6 | dash-dot, 10 4 2 4 |
| map boundary, line of section, map frame, cross-section | | | not drawn |
| contact, shoreline and any other type | `#444444` | 0.5 | solid |

Contacts stay faint so the map reads as colour first, with structures on top. Map boundaries and lines of section mark the paper map, not the ground, and so do the "map frame" and "cross-section" lines on the Geological Survey of Japan's 1:50,000 sheets. Faults have no teeth, because the lines don't say which side the teeth go on.

Faults and folds are matched by pattern because the data names them many ways. A sample of 151 carto tiles had "detachment fault", "growth fault", "low-angle normal fault", "strike-slip fault, right lateral offset", "plunging antiform" and more, about 1% of all faults.

The **macrostrat** style reproduces Macrostrat's own image tiles as of [UW-Macrostrat/macrostrat#465](https://github.com/UW-Macrostrat/macrostrat/pull/465). It's transcribed from their `style.mss` and from the line types their image query selects. Their tiles are drawn at 2x, so every width here is doubled.

- No contacts. Only structures are drawn. Faults are black, folds `#F012BE`, dikes, sills, veins and flows `#FF4136`, moraines `#3498DB`.
- Widths grow with zoom. A fault is 1 px at z8, 2.2 px at z12, 5 px at z14 and 8 px at z16.
- From z12, every unit gets a 2 px `#888888` outline at 40% opacity.
- Butt caps and miter joins, Mapnik's defaults.

It differs from Macrostrat's tiles in one deliberate way: it matches faults and folds by pattern too. Macrostrat's query names line types exactly, so its tiles leave out detachment faults, low-angle normal faults, the "right/left lateral offset" strike-slip faults, shear zones and antiforms.

Checked against Macrostrat's PNGs on four tiles, the black and magenta line pixels agree to within 2%. The remaining differences come from how each tile is drawn, below, not from the style.

Both styles live in `src/styles.mjs`. A style is a list of line rules plus an optional unit outline, so adding a third is a matter of writing the table.

## How a tile is drawn

A tile is drawn from a stack of vector tiles. The stack holds every ancestor from z3 down to the tile itself, and the renderer paints them coarsest first. Where a finer map has a polygon, it covers the coarser ones. Where it has nothing, the coarser geology stays visible. So a tile past the edge of a detailed map still shows the regional map around it, and a tile at a zoom where Macrostrat has no data at all still shows the coarser geology above it. Macrostrat's small-scale maps (all of South America, much of the Arctic) stop at z8, so this matters past there.

Past z12 the stack stops at z12 and the tile is drawn from that data, scaled up as vectors. A 512 px tile shows almost nothing more from Macrostrat's deeper data.

Two rules keep coarse geology out of places a finer map says have no rock.

**Units without a colour are cut out.** Macrostrat gives water an empty colour and fills a missing legend colour with `#777777`. Those units are lakes, rivers, ice and "Not Mapped" areas, and the odd rock unit whose legend has no colour. They paint nothing and clear what the coarser layers painted beneath them. Macrostrat's own image tiles leave them out too.

**Holes a finer map surrounds are cleared.** Some maps leave a lake as a hole with nothing in it. The Japan 1:200,000 map does this with Lake Biwa, and the European 1:1M map does it with Lake Garda. The global map underneath paints bedrock straight across. So before each layer draws, the renderer finds the holes that layer's own polygons surround within its tile and clears the coarser paint in them. The cut follows the layer's shoreline at the tile's own resolution.

The hole rule has two limits.

- A hole is judged inside the finer layer's own tile. A lake that tile's edge cuts through keeps the coarse fill. Reading the neighbouring tiles would fix that.
- A channel narrower than a pixel doesn't join a hole to the edge. Seams between polygons are partly covered pixels too, and letting the search through them clears coarse paint along every seam near a hole. It also keeps a lake with a thin outlet river cleared. The cost is that a gap reaching the edge only through such a channel shows clear instead of filled.

## PNG encoding

Tiles are 256-colour palette PNGs from libimagequant (through sharp), with no dithering. They come out at 25 to 40% of the RGBA size and look the same, since a geology map is flat colour plus antialiased edges.

The one thing a palette can get wrong is a boundary. Two units with close colours can fold into one palette entry, and the line between them disappears. A guard checks every colour that covers at least 400 pixels. If two of them more than 16/255 apart on any channel would share an entry, or one drifts more than 16/255, the tile is written as RGBA instead.

## Running it

Node 20.10 or later.

```sh
npm install
npm start
```

Tiles are then at `http://localhost:8080/carto/{z}/{x}/{y}.png`. Any path ending in `/{z}/{x}/{y}.png` works. The server reads these environment variables.

| Variable | Default |
| --- | --- |
| `PORT` | `8080` |
| `UPSTREAM_TEMPLATE` | `https://tiles.macrostrat.org/carto/{z}/{x}/{y}` |
| `USER_AGENT` | `geology-tile-renderer/<version> (+repo URL)` |
| `MVT_CACHE_ENTRIES` | `4096` vector tiles kept in memory |
| `MAX_ZOOM` | `16` |
| `CACHE_CONTROL` | `public, max-age=86400` |
| `STYLE` | `default` (or `macrostrat`) |

Neighbouring tiles share their ancestors, so the in-memory cache answers most of a stack after the first few tiles of an area, and each vector tile is fetched once however many renders want it at the same time. The server keeps no PNG cache. Put a CDN or Varnish in front for that.

Add `?style=macrostrat` (or `?style=default`) to a tile URL to pick the style for that request. Every tile response carries `X-Tile-Style` and `X-Tile-Stack`, the zooms the tile was drawn from. A tile with nothing mapped is a transparent PNG with `X-Tile-Blank: 1`. When the upstream can't build a vector tile (Macrostrat answers a 500 naming GEOS for a few tiles with broken source polygons), the rest of the stack draws the tile. Any other upstream failure is a 502.

With Docker:

```sh
docker build -t geology-tile-renderer .
docker run -p 8080:8080 geology-tile-renderer
```

To render tiles to files, or set them beside another server's PNG of the same tile:

```sh
node bin/render-tile.mjs 12/800/1571 10/899/404 --out=out
node bin/render-tile.mjs 10/899/404 --out=out --compare --style=macrostrat
```

`--compare` fetches Macrostrat's own PNG by default. Pass `--compare=<url with {z}/{x}/{y}>` for another server.

As a library:

```js
import { MACROSTRAT_STYLE, buildStack, cachedSource, makeUpstreamSource, renderStackedTile } from 'geology-tile-renderer';

const getMvt = cachedSource(makeUpstreamSource({ template: 'https://tiles.macrostrat.org/carto/{z}/{x}/{y}' }));
const tile = { z: 10, x: 899, y: 404 };
const png = await renderStackedTile(await buildStack(tile, getMvt), { ...tile, style: MACROSTRAT_STYLE });
```

Leave `style` out for the default style. `getMvt` can be anything that takes `{ z, x, y }` and resolves to `{ mvt, sources }`. A database query or a local MBTiles file would do.

## Speed

On an Apple M-series laptop, once a tile's ancestors are cached, drawing it takes about 3.5 ms at z16 and 11 to 15 ms at z12. Encoding the PNG adds about 30 ms on sharp's thread pool, off the main thread. A cold tile waits on its vector tiles. Against tiles.macrostrat.org that was 150 ms to 1.6 s in testing.

## Data and credit

Tiles drawn from Macrostrat data carry Macrostrat's licence, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/). Credit Macrostrat and the maps it compiles. The server passes on the source map ids its upstream sent, in `X-Macrostrat-Sources`. That list covers every vector tile in the stack, so it can name a map that doesn't reach the tile itself. `https://macrostrat.org/api/v3/sources/{id}` gives each map's name and reference.

## Tests

```sh
npm test
```

The tests build vector tiles in memory and need no network.

## Licence

MIT, for the code. Map data keeps its own licence.
