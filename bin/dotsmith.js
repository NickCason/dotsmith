#!/usr/bin/env node
// dotsmith CLI - find domain hacks where the extension finishes the word.

import { nodeChecker, loadData } from '../src/node/env.js';
import { runSearch, LEGEND } from '../src/node/run.js';
import { selectTlds, normalize } from '../src/core/search.js';
import { isPromo } from '../src/core/tlds.js';

const HELP = `dotsmith - domain hacks where the extension finishes the word (ga.me, ta.co)

Usage
  dotsmith hacks [options]           words whose ending is an extension
  dotsmith browse <ext> [options]    what's open on one extension
  dotsmith ideas "<text>" [options]  turn a phrase, keywords, a brand or initials into names
  dotsmith check <names...>          check names; a bare word expands to every split ("-" = stdin)
  dotsmith tlds [options]            Cloudflare extensions and prices
  dotsmith serve [--port 8765] [--host 127.0.0.1]   web app + Cloudflare live mode
  dotsmith mcp                       MCP server on stdio (for Claude)

Filters
  -w, --word 4-6        word length (hacks; browse --source hacks)
  -l, --label 1-4       label length, the part before the dot
  -e, --ext ing,art     extensions to use (default: every Cloudflare extension)
      --add-ext art     extra extensions Cloudflare doesn't sell (availability only)
      --ext-len 2-3     extension length
  -p, --max-price 250   max first-year price, USD (0 = no limit)
      --max-renew 50    max renewal price
  -z, --min-zipf 2.5    how common the word is: 4 everyday, 3 common, 2 familiar, 0 any
      --extras          include names, places, brands and slang
      --contains x  --starts x  --regex re
      --adult           include adult extensions
      --no-restricted   hide extensions with eligibility rules (.us nexus, .ca presence)
  -s, --source hacks|words|letters|pattern    (browse) where labels come from
      --pattern CVCV    (browse) C consonant, V vowel, ? letter, # digit, * either
      --kinds hack,split  (ideas) hack, split, family, word, acronym, affix, short (default: all)

Output
  -n, --limit 50        results to show
      --sort best|common|short|price|popular|say|alpha|tld|random
      --all             include taken names
      --premium         include registry-premium names (skipped by default: they cost far more)
      --no-check        list candidates without checking
      --max-checks 400  most candidates to check   --budget 60  seconds to spend
      --json            machine-readable output
      --no-cf           don't use the Cloudflare Registrar API even if a token exists
      --fresh           ignore cached results

Statuses
${Object.entries(LEGEND).map(([k, v]) => `  ${k.padEnd(10)}${v}`).join('\n')}

Examples
  dotsmith hacks -w 4-5 -p 250
  dotsmith browse ing -w 5-7 -z 3
  dotsmith browse dev -s words -l 3-5
  dotsmith browse ing -s pattern --pattern CC
  dotsmith check ga.me spr.ing taco
  dotsmith ideas "diagnostic code"
  dotsmith ideas "DIY home repair" --kinds hack,split,family
`;

const ALIASES = { w: 'word', l: 'label', e: 'ext', p: 'max-price', z: 'min-zipf', n: 'limit', s: 'source', h: 'help' };
const BOOLS = new Set(['extras', 'adult', 'restricted', 'all', 'check', 'json', 'cf', 'fresh', 'help', 'color', 'premium']);

function parseArgs(argv) {
  const pos = [];
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-') {
      pos.push(a);
      continue;
    }
    if (!a.startsWith('-')) {
      pos.push(a);
      continue;
    }
    let [k, v] = a.replace(/^--?/, '').split(/=(.*)/s);
    k = ALIASES[k] || k;
    if (k.startsWith('no-') && BOOLS.has(k.slice(3))) {
      o[k.slice(3)] = false;
      continue;
    }
    if (BOOLS.has(k)) {
      o[k] = v === undefined ? true : !/^(0|false|no)$/i.test(v);
      continue;
    }
    if (v === undefined) v = argv[++i];
    if (v === undefined) throw new Error(`--${k} needs a value`);
    o[k] = v;
  }
  return { pos, o };
}

function toSearch(cmd, pos, o) {
  const maxPrice = o['max-price'] === undefined ? 250 : Number(o['max-price']) || null;
  const s = {
    mode: cmd === 'check' ? 'list' : cmd,
    kinds: o.kinds,
    seed: (Date.now() & 0x7fffffff) || 1,
    wordLen: o.word,
    labelLen: o.label,
    tlds: o.ext,
    extraTlds: o['add-ext'],
    tldLen: o['ext-len'],
    maxPrice,
    maxRenew: o['max-renew'],
    minZipf: o['min-zipf'],
    extras: o.extras,
    contains: o.contains,
    startsWith: o.starts,
    regex: o.regex,
    adult: o.adult,
    restricted: o.restricted,
    source: o.source,
    pattern: o.pattern,
    sort: o.sort,
    limit: 100000,
    want: Number(o.limit) || 50,
    showTaken: !!o.all,
    premium: !!o.premium,
    check: o.check !== false,
    maxChecks: o['max-checks'] ?? 400,
    budgetMs: (Number(o.budget) || 60) * 1000,
  };
  if (cmd === 'browse') {
    s.tld = pos[0];
    if (!s.tld) throw new Error('browse needs an extension: dotsmith browse ing');
    if (!o.word && (o.source || 'hacks') === 'hacks') s.wordLen = [3, 10];
    if (!o.label && o.source && o.source !== 'hacks') s.labelLen = o.source === 'letters' ? [1, 2] : [2, 8];
    if (o['max-price'] === undefined) s.maxPrice = null;
  }
  if (cmd === 'ideas') {
    s.text = pos.join(' ');
    if (!s.text.trim()) throw new Error('ideas needs some text: dotsmith ideas "diagnostic code"');
    s.want = Number(o.limit) || 60;
    s.maxChecks = o['max-checks'] ?? 600;
  }
  if (cmd === 'check') {
    s.text = pos.join(' ');
    s.maxPrice = o['max-price'] === undefined ? null : maxPrice;
    s.showTaken = o.all !== false;
    s.maxChecks = o['max-checks'] ?? 2000;
    s.want = Number(o.limit) || 1000;
  }
  return s;
}

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code, s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const COLOR = { available: 32, open: 32, likely: 36, premium: 33, reserved: 35, taken: 90, blocked: 90, unknown: 31 };

function printTable(out) {
  const rows = out.results;
  if (!rows.length) {
    console.log(c(90, 'nothing found - loosen the filters (word length, --min-zipf, --max-price) or add --all'));
  }
  const w = Math.max(8, ...rows.map((r) => r.domain.length));
  for (const r of rows) {
    const [label, ...rest] = r.domain.split('.');
    const dom = `${label}${c(1, '.')}${c(36, rest.join('.'))}`;
    const pad = ' '.repeat(Math.max(1, w - r.domain.length + 2));
    const word = { open: 'unregistered', likely: 'probably' }[r.status] || r.status;
    const st = r.status ? c(COLOR[r.status] || 0, word.padEnd(12)) : c(90, 'unchecked'.padEnd(12));
    const price = typeof r.price === 'string' ? c(33, 'at checkout') : r.price ? `$${fmt(r.price.first_year)}${r.price.renewal !== r.price.first_year ? `/$${fmt(r.price.renewal)}` : ''}${r.price.promo ? '*' : ''}` : c(90, 'no CF price');
    const extra = [r.idea ? c(36, r.idea) : '', r.idea ? '' : r.commonness ? c(90, r.commonness) : '', r.kind ? c(90, r.kind) : '', r.cloudflare ? c(33, r.cloudflare) : '', r.eligibility ? c(33, r.eligibility) : '', r.hint ? c(35, r.hint) : '', r.note ? c(90, r.note) : '']
      .filter(Boolean)
      .join('  ');
    console.log(`${dom}${pad}${st} ${price.padEnd(tty ? 14 : 14)} ${extra}`);
  }
  const bits = [`${out.candidates.toLocaleString()} candidates on ${out.extensions} extension${out.extensions === 1 ? '' : 's'}`, `${out.checked} checked`, `${out.found} unregistered`];
  if (out.premium_skipped) bits.push(`${out.premium_skipped} premium skipped (--premium to list)`);
  if (out.timedOut) bits.push('stopped at time budget');
  if (out.cloudflareLive) bits.push('Cloudflare live');
  console.error(c(90, `\n${bits.join(' · ')}${rows.some((r) => r.price?.promo) ? ' · * first-year promo' : ''}`));
  for (const wmsg of out.warnings) console.error(c(33, `! ${wmsg}`));
  if (!out.cloudflareLive && rows.some((r) => r.status === 'open')) {
    console.error(c(90, '"open" = no registration at the registry. Short names can still be premium; only the signed-in Cloudflare cart shows the real price.'));
  }
}

const fmt = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2));

async function cmdTlds(o) {
  const data = await loadData();
  const s = normalize({ mode: 'browse', tlds: o.ext, tldLen: o['ext-len'] || [1, 30], maxPrice: o['max-price'] === undefined ? null : Number(o['max-price']) || null, maxRenew: o['max-renew'], adult: o.adult, restricted: o.restricted });
  let list = selectTlds(data, s);
  const sort = o.sort || 'price';
  list.sort(sort === 'alpha' ? (a, b) => a.tld.localeCompare(b.tld) : (a, b) => (a.reg ?? 1e9) - (b.reg ?? 1e9) || a.tld.localeCompare(b.tld));
  if (o.contains) list = list.filter((t) => t.tld.includes(o.contains));
  if (o.json) {
    console.log(JSON.stringify({ count: list.length, source: data.tlds.meta, tlds: list.map((t) => ({ tld: t.tld, first_year: t.reg, renewal: t.renew, ...(isPromo(t) ? { promo: true } : {}), ...(t.note ? { eligibility: t.note } : {}), rdap: !!t.rdap })) }, null, 1));
    return;
  }
  for (const t of list) console.log(`.${t.tld.padEnd(14)} $${fmt(t.reg).padStart(7)}  renew $${fmt(t.renew).padStart(7)}${isPromo(t) ? c(33, '  promo') : ''}${t.note ? c(33, `  ${t.note}`) : ''}`);
  console.error(c(90, `${list.length} extensions · prices: ${data.tlds.meta.sources.prices} (generated ${data.tlds.meta.generated.slice(0, 10)})`));
}

async function readStdin() {
  let s = '';
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(HELP);
    return;
  }
  const { pos, o } = parseArgs(rest);
  if (o.help) {
    console.log(HELP);
    return;
  }
  if (cmd === 'mcp') return (await import('../src/node/mcp.js')).startMcp();
  if (cmd === 'serve') return (await import('../src/node/serve.js')).startServer({ port: Number(o.port) || 8765, host: o.host || '127.0.0.1' });
  if (cmd === 'tlds') return cmdTlds(o);
  if (!['hacks', 'browse', 'check', 'ideas'].includes(cmd)) throw new Error(`unknown command "${cmd}" (try: dotsmith help)`);
  if (cmd === 'check' && (pos.length === 0 || pos[0] === '-')) pos.splice(0, pos.length, await readStdin());

  const env = await nodeChecker({ cf: o.cf === false ? 'off' : 'auto', useCache: !o.fresh });
  const search = toSearch(cmd, pos, o);
  let last = 0;
  const out = await runSearch(env, search, {
    onProgress: ({ checked, good, total }) => {
      if (!process.stderr.isTTY || o.json || Date.now() - last < 250) return;
      last = Date.now();
      process.stderr.write(`\r${c(90, `checking ${checked}/${total} · ${good} open`)}   `);
    },
  });
  if (process.stderr.isTTY && !o.json) process.stderr.write('\r\x1b[2K');
  await env.cache?.flush?.();
  if (o.json) console.log(JSON.stringify(out, null, 1));
  else printTable(out);
}

main().catch((err) => {
  console.error(`dotsmith: ${err.message}`);
  process.exit(1);
});
