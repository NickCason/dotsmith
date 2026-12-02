#!/usr/bin/env node
// Ask Cloudflare's authoritative check about every hack candidate the web app can show,
// and save which ones are premium or reserved. The public site can't call Cloudflare
// (no token in a browser), so it reads this snapshot instead.
//
//   node scripts/cf-snapshot.mjs [--max-len 8] [--count-only]
//
// Needs the Registrar Domains Read token (see README). Paced at Cloudflare's limit of
// 30 checks a minute (20 names each); progress goes to stderr; resumable via the
// partial file in ~/.cache/dotsmith/.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadData, ROOT } from '../src/node/env.js';
import { generate } from '../src/core/search.js';
import { loadCfConfig, cfCheck } from '../src/node/cf.js';

const args = process.argv.slice(2);
const maxLen = Number(args[args.indexOf('--max-len') + 1]) || 8;
const countOnly = args.includes('--count-only');
const PARTIAL = path.join(os.homedir(), '.cache', 'dotsmith', 'cf-snapshot.partial.json');

const data = await loadData();
const gen = generate(data, { mode: 'hacks', wordLen: [3, maxLen], labelLen: [1, 30], minZipf: 0, extras: true, maxPrice: null, adult: false, restricted: true, limit: 1e7 });
const names = [...new Set(gen.items.map((i) => i.domain))].sort();
console.error(`${names.length} candidates (words of 3-${maxLen} letters on ${gen.tlds.length} extensions)`);
if (countOnly) process.exit(0);

const cfg = await loadCfConfig({ quiet: false });
if (!cfg) process.exit(1);

let done = {};
try {
  done = JSON.parse(await readFile(PARTIAL, 'utf8'));
} catch {}
const todo = names.filter((n) => !(n in done));
console.error(`${Object.keys(done).length} already checked, ${todo.length} to go (~${Math.ceil(todo.length / 560)} min)`);

await mkdir(path.dirname(PARTIAL), { recursive: true });
// Three calls in flight: each takes a second or two, and cfCheck's limiter keeps the
// starts under Cloudflare's 30 a minute.
const batches = [];
for (let i = 0; i < todo.length; i += 20) batches.push(todo.slice(i, i + 20));
let next = 0;
let failed = null;
let since = 0;
async function worker() {
  while (!failed && next < batches.length) {
    const batch = batches[next++];
    try {
      const rows = await cfCheck(cfg, batch);
      for (const r of rows) done[r.name] = r.registrable ? 'a' : r.reason === 'domain_premium' ? 'p' : r.reason === 'domain_unavailable' ? 'u' : 'x';
      for (const n of batch) if (!(n in done)) done[n] = 'x'; // Cloudflare silently drops names it considers malformed
    } catch (err) {
      if (/not valid|none of the provided/i.test(err.message)) {
        for (const n of batch) done[n] = 'x';
        continue;
      }
      failed = err;
      return;
    }
    if ((since += batch.length) >= 400) {
      since = 0;
      await writeFile(PARTIAL, JSON.stringify(done));
      process.stderr.write(`\r${Object.keys(done).length}/${names.length} checked   `);
    }
  }
}
await Promise.all([worker(), worker(), worker()]);
await writeFile(PARTIAL, JSON.stringify(done));
if (failed) {
  console.error(`\nstopped: ${failed.message}. Progress saved; run again to resume.`);
  process.exit(1);
}

// Group by extension to keep it small: { premium: { ing: "be cl fl ..." }, reserved: {...} }
const group = (code) => {
  const out = {};
  for (const [name, c] of Object.entries(done)) {
    if (c !== code) continue;
    const dot = name.indexOf('.');
    (out[name.slice(dot + 1)] ||= []).push(name.slice(0, dot));
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)).map(([t, l]) => [t, l.sort().join(' ')]));
};
const snapshot = {
  checked: new Date().toISOString().slice(0, 10),
  source: 'Cloudflare Registrar domain-check (authoritative). Premium names: price only at Cloudflare checkout.',
  scope: `hack candidates, words of 3-${maxLen} letters, every Cloudflare extension`,
  counts: Object.fromEntries(['a', 'p', 'u', 'x'].map((c) => [{ a: 'available', p: 'premium', u: 'unavailable', x: 'other' }[c], Object.values(done).filter((v) => v === c).length])),
  available: group('a'),
  premium: group('p'),
  unavailable: group('u'),
};
await writeFile(path.join(ROOT, 'data', 'cf-status.json'), JSON.stringify(snapshot) + '\n');
console.error(`\nwrote data/cf-status.json: ${JSON.stringify(snapshot.counts)}`);
