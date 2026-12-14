// HTTP tile server: GET /{z}/{x}/{y}.png (any path prefix, so /carto/... works
// too) draws the tile from its vector tile stack and answers a PNG.
// `?style=macrostrat` picks another style (styles.mjs) for one request.
//
//   UPSTREAM_TEMPLATE=https://tiles.macrostrat.org/carto/{z}/{x}/{y} PORT=8080 node src/server.mjs
//
// Environment:
//   PORT               listen port (default 8080)
//   UPSTREAM_TEMPLATE  vector tile URL with {z}/{x}/{y} (default Macrostrat's carto layer)
//   USER_AGENT         sent upstream (default names this project)
//   MVT_CACHE_ENTRIES  vector tiles kept in memory (default 4096)
//   MAX_ZOOM           deepest tile served (default 16)
//   CACHE_CONTROL      Cache-Control on tile responses (default public, max-age=86400)
//   STYLE              default or macrostrat (default: default)

import http from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';
import { renderStackedTileToCanvas, opaqueFraction } from './render.mjs';
import { encodeCanvas, TILE_SIZE } from './encode-png.mjs';
import { buildStack, cachedSource, makeUpstreamSource } from './stack.mjs';
import { STYLES } from './styles.mjs';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
export const DEFAULT_UPSTREAM = 'https://tiles.macrostrat.org/carto/{z}/{x}/{y}';
export const DEFAULT_USER_AGENT = `geology-tile-renderer/${version} (+https://github.com/blake365/geology-tile-renderer)`;

// A render with less than this fraction of its pixels painted is answered
// with the shared blank tile.
const BLANK_RENDER = 0.0005;
const TILE_PATH = /\/(\d+)\/(\d+)\/(\d+)\.png$/;

/// An http.Server answering tiles drawn from `getMvt` (see stack.mjs).
export function createTileServer({
  getMvt,
  maxZoom = 16,
  cacheControl = 'public, max-age=86400',
  style = 'default',
  floor,
  maxSourceZoom,
  log = () => {},
}) {
  if (!Object.hasOwn(STYLES, style)) throw new Error(`unknown style ${style}; expected one of ${Object.keys(STYLES).join(', ')}`);
  let blankPng = null;
  const blank = async () => (blankPng ??= (await encodeCanvas(createCanvas(TILE_SIZE, TILE_SIZE))).png);

  return http.createServer(async (req, res) => {
    const reply = (status, headers, body) => {
      res.writeHead(status, headers);
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return reply(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain' }, 'method not allowed\n');
    }
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    if (pathname === '/health') return reply(200, { 'Content-Type': 'text/plain' }, 'ok\n');
    const match = TILE_PATH.exec(pathname);
    if (!match) return reply(404, { 'Content-Type': 'text/plain' }, 'not a tile path\n');
    const [z, x, y] = match.slice(1).map(Number);
    if (z > maxZoom || x >= 2 ** z || y >= 2 ** z) {
      return reply(404, { 'Content-Type': 'text/plain' }, 'no such tile\n');
    }
    const styleName = searchParams.get('style') ?? style;
    if (!Object.hasOwn(STYLES, styleName)) {
      return reply(400, { 'Content-Type': 'text/plain' }, `unknown style; expected one of ${Object.keys(STYLES).join(', ')}\n`);
    }

    const started = performance.now();
    let layers;
    try {
      layers = await buildStack({ z, x, y }, getMvt, { floor, maxSourceZoom });
    } catch (err) {
      log(`${z}/${x}/${y} upstream failed: ${err.message}`);
      return reply(502, { 'Content-Type': 'text/plain' }, `upstream failed: ${err.message}\n`);
    }
    const canvas = layers.length > 0 ? renderStackedTileToCanvas(layers, { z, x, y, style: STYLES[styleName] }) : null;
    const isBlank = !canvas || opaqueFraction(canvas) <= BLANK_RENDER;
    const png = isBlank ? await blank() : (await encodeCanvas(canvas)).png;

    const headers = {
      'Content-Type': 'image/png',
      'Content-Length': png.length,
      'Cache-Control': cacheControl,
      'Access-Control-Allow-Origin': '*',
      // The zooms the tile was drawn from, coarsest first.
      'X-Tile-Stack': layers.map((l) => l.z).join(',') || 'none',
      'X-Tile-Style': styleName,
    };
    const sources = [...new Set(layers.flatMap((l) => l.sources))].sort((a, b) => Number(a) - Number(b));
    if (sources.length > 0) headers['X-Macrostrat-Sources'] = sources.join(',');
    if (isBlank) headers['X-Tile-Blank'] = '1';
    log(`${z}/${x}/${y} ${isBlank ? 'blank' : `${png.length} B`} in ${(performance.now() - started).toFixed(0)} ms`);
    return reply(200, headers, png);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const getMvt = cachedSource(
    makeUpstreamSource({
      template: env.UPSTREAM_TEMPLATE ?? DEFAULT_UPSTREAM,
      userAgent: env.USER_AGENT ?? DEFAULT_USER_AGENT,
    }),
    { maxEntries: Number(env.MVT_CACHE_ENTRIES ?? 4096) }
  );
  const server = createTileServer({
    getMvt,
    maxZoom: Number(env.MAX_ZOOM ?? 16),
    cacheControl: env.CACHE_CONTROL ?? 'public, max-age=86400',
    style: env.STYLE ?? 'default',
    log: (line) => console.log(line),
  });
  const port = Number(env.PORT ?? 8080);
  server.listen(port, () => console.log(`geology-tile-renderer ${version} on :${port}, ${env.STYLE ?? 'default'} style, drawing from ${env.UPSTREAM_TEMPLATE ?? DEFAULT_UPSTREAM}`));
}
