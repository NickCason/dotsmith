// Local server: the web app plus a check API that runs server-side (DNS + RDAP + the
// Cloudflare Registrar API when a token is configured). The page detects /api/config
// and routes its checks here; on GitHub Pages that URL 404s and the page checks from
// the browser instead.

import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { ROOT, nodeChecker } from './env.js';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.dat': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};

/** URL path -> file on disk (same layout the Pages build produces). */
export function resolvePath(urlPath) {
  const p = decodeURIComponent(urlPath.split('?')[0]);
  const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
  if (rel.includes('..')) return null;
  if (rel.startsWith('core/')) return path.join(ROOT, 'src', rel);
  if (rel.startsWith('data/')) return path.join(ROOT, rel);
  return path.join(ROOT, 'web', rel);
}

export async function startServer({ port = 8765, host = '127.0.0.1' } = {}) {
  const env = await nodeChecker({ cf: 'auto' });
  let currentRun = 0;
  const server = http.createServer(async (req, res) => {
    try {
      if (req.url.startsWith('/api/config')) {
        return json(res, 200, { server: true, cloudflareLive: !!env.cf });
      }
      if (req.url.startsWith('/api/check') && req.method === 'POST') {
        const body = await readBody(req, 64 * 1024);
        const domains = (JSON.parse(body).domains || []).slice(0, 100).map(String);
        // A newer run from the page means its old queue is stale: drop it.
        const run = Number(req.headers['x-dotsmith-run']) || 0;
        if (run > currentRun) {
          if (currentRun) env.checker.cancel();
          currentRun = run;
        }
        // Stream one JSON line per answer: DNS partials first, registry finals after.
        res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache' });
        const write = (obj) => {
          if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(obj)}\n`);
        };
        await Promise.all(
          domains.map((d) =>
            env.checker.check(d, { onPartial: (p) => write({ ...p, pending: true }) }).then(write, (e) => write({ domain: d, status: 'unknown', note: e.message, cancelled: /cancel/.test(e.message) })),
          ),
        );
        return res.end();
      }
      const file = resolvePath(req.url);
      if (!file) return json(res, 400, { error: 'bad path' });
      const st = await stat(file).catch(() => null);
      if (!st?.isFile()) return json(res, 404, { error: 'not found' });
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(await readFile(file));
    } catch (err) {
      json(res, 500, { error: err.message });
    }
  });
  await new Promise((r) => server.listen(port, host, r));
  console.error(`dotsmith: http://${host}:${port}/  (Cloudflare live: ${env.cf ? 'on' : 'off - no registrar token'})`);
  const flush = () => env.cache?.flush?.().finally(() => process.exit(0));
  process.on('SIGINT', flush);
  process.on('SIGTERM', flush);
  return server;
}

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (c) => {
      s += c;
      if (s.length > max) reject(new Error('body too large'));
    });
    req.on('end', () => resolve(s));
    req.on('error', reject);
  });
}
