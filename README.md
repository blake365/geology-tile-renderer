# geology-tile-renderer

Renders geologic map vector tiles, such as Macrostrat's `carto` layer, as 512 px PNG map tiles. It comes from the tile pipeline behind the Backseat Geologist app.

![Four z12 tiles around Moab, Utah](docs/moab-z12.png)

*Moab, Utah at z12. Geology from Macrostrat and the Utah Geological Survey, CC-BY 4.0.*

## Run it

Needs Node 20.10 or later.

```sh
npm install
npm start
```

Tiles are then served at `http://localhost:8080/carto/{z}/{x}/{y}.png`, drawn from Macrostrat's carto vector tiles. Add `?style=macrostrat` to a URL to switch styles for that request.

| Variable | Default |
| --- | --- |
| `PORT` | `8080` |
| `UPSTREAM_TEMPLATE` | `https://tiles.macrostrat.org/carto/{z}/{x}/{y}` |
| `STYLE` | `default` |
| `MAX_ZOOM` | `16` |
| `MVT_CACHE_ENTRIES` | `4096` |
| `CACHE_CONTROL` | `public, max-age=86400` |

There's a Dockerfile too:

```sh
docker build -t geology-tile-renderer .
docker run -p 8080:8080 geology-tile-renderer
```

To render tiles to files, with `--compare` putting each one beside Macrostrat's own PNG:

```sh
node bin/render-tile.mjs 12/800/1571 --out=out --compare
```

Or use it as a library:

```js
import { buildStack, cachedSource, makeUpstreamSource, renderStackedTile } from 'geology-tile-renderer';

const getMvt = cachedSource(makeUpstreamSource({ template: 'https://tiles.macrostrat.org/carto/{z}/{x}/{y}' }));
const tile = { z: 12, x: 800, y: 1571 };
const png = await renderStackedTile(await buildStack(tile, getMvt), tile);
```

## Styles

`default` is Backseat Geologist's style. Contacts are faint grey, faults dark red, folds purple, and line widths stay the same at every zoom.

`macrostrat` matches Macrostrat's own PNG tiles as of [#465](https://github.com/UW-Macrostrat/macrostrat/pull/465). It draws no contacts, black faults, magenta folds and red intrusions, with lines that widen as you zoom in and grey unit outlines from z12.

Both match faults and folds by pattern, so "detachment fault" or "plunging antiform" draw as faults and folds rather than contacts. The styles are tables in `src/styles.mjs`.

## How tiles are drawn

Each tile is drawn from its own vector tile and every ancestor up to z3, coarsest first. A detailed map covers the coarser ones where it has data, and coarser geology shows wherever it doesn't. So the map carries on past the edge of a detailed map, and past z8 where Macrostrat's small-scale maps stop. Tiles deeper than z12 are drawn from z12 data.

Coarse geology is kept out of two kinds of place: units without a colour (water and Macrostrat's `#777777` placeholders), and holes a detailed map fully surrounds, which are usually lakes.

Tiles are saved as 256-colour palette PNGs, 25 to 40% of the RGBA size. A tile stays RGBA if two different units would end up sharing a palette colour.

## Credit

Macrostrat's map data is [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/). Credit Macrostrat and the source maps. Each tile response lists the source map ids in `X-Macrostrat-Sources`.

## Development

`npm test` runs the tests, which need no network.

## Licence

MIT for the code. Map data keeps its own licence.
