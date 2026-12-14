#!/usr/bin/env node
// Render tiles to files, optionally beside another server's PNG of the same tile.
//
//   node bin/render-tile.mjs 12/800/1571 10/899/404 --out=out
//   node bin/render-tile.mjs 12/800/1571 --out=out --compare
//   node bin/render-tile.mjs 12/800/1571 --out=out --compare=https://example.org/carto/{z}/{x}/{y}.png
//
// Flags:
//   --out=<dir>          where PNGs go (default ./out)
//   --upstream=<url>     vector tiles to draw from, with {z}/{x}/{y} (default Macrostrat's carto)
//   --style=<name>       default or macrostrat (default: default)
//   --compare[=<url>]    also fetch this PNG of each tile (default Macrostrat's own render) and
//                        write <z>-<x>-<y>.compare.png with the two side by side

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { renderStackedTileToCanvas } from '../src/render.mjs';
import { encodeCanvas, TILE_SIZE } from '../src/encode-png.mjs';
import { buildStack, cachedSource, makeUpstreamSource } from '../src/stack.mjs';
import { DEFAULT_UPSTREAM, DEFAULT_USER_AGENT } from '../src/server.mjs';
import { STYLES } from '../src/styles.mjs';

const DEFAULT_COMPARE = 'https://tiles.macrostrat.org/carto/{z}/{x}/{y}.png';

const flags = {};
const tiles = [];
for (const arg of process.argv.slice(2)) {
  const flag = /^--([^=]+)(?:=(.*))?$/.exec(arg);
  if (flag) flags[flag[1]] = flag[2] ?? true;
  else tiles.push(arg);
}
if (tiles.length === 0) {
  console.error('usage: render-tile.mjs z/x/y [z/x/y ...] [--out=dir] [--upstream=url] [--style=name] [--compare[=url]]');
  process.exit(2);
}
const styleName = typeof flags.style === 'string' ? flags.style : 'default';
if (!Object.hasOwn(STYLES, styleName)) {
  console.error(`unknown style ${styleName}; expected one of ${Object.keys(STYLES).join(', ')}`);
  process.exit(2);
}
const outDir = typeof flags.out === 'string' ? flags.out : 'out';
mkdirSync(outDir, { recursive: true });
const compareTemplate = flags.compare === true ? DEFAULT_COMPARE : flags.compare;
const getMvt = cachedSource(makeUpstreamSource({
  template: typeof flags.upstream === 'string' ? flags.upstream : DEFAULT_UPSTREAM,
  userAgent: DEFAULT_USER_AGENT,
}));

for (const spec of tiles) {
  const parts = spec.split('/').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
    console.error(`not a tile: ${spec}`);
    process.exitCode = 1;
    continue;
  }
  const [z, x, y] = parts;
  const name = `${z}-${x}-${y}`;
  const layers = await buildStack({ z, x, y }, getMvt);
  const canvas = renderStackedTileToCanvas(layers, { z, x, y, style: STYLES[styleName] });
  const { png, encoding } = await encodeCanvas(canvas);
  writeFileSync(join(outDir, `${name}.png`), png);
  console.log(`${spec}: ${png.length} B ${encoding}, drawn from z${layers.map((l) => l.z).join(',') || ' nothing'}`);

  if (compareTemplate) {
    const url = compareTemplate.replace('{z}', z).replace('{x}', x).replace('{y}', y);
    const res = await fetch(url, { headers: { 'User-Agent': DEFAULT_USER_AGENT } });
    if (!res.ok) {
      console.error(`  compare: ${res.status} from ${url}`);
      continue;
    }
    const theirs = await loadImage(Buffer.from(await res.arrayBuffer()));
    const gap = 16;
    const header = 32;
    const sheet = createCanvas(TILE_SIZE * 2 + gap, TILE_SIZE + header);
    const ctx = sheet.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, sheet.width, sheet.height);
    ctx.fillStyle = '#000000';
    ctx.font = '16px sans-serif';
    ctx.fillText(`${spec}: geology-tile-renderer, ${styleName} style`, 6, 21);
    ctx.fillText(new URL(url).host, TILE_SIZE + gap + 6, 21);
    ctx.drawImage(canvas, 0, header);
    ctx.drawImage(theirs, TILE_SIZE + gap, header, TILE_SIZE, TILE_SIZE);
    writeFileSync(join(outDir, `${name}.compare.png`), await sheet.encode('png'));
  }
}
