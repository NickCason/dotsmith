// Candidate generation: turn settings into a list of domains worth checking.
//
// Modes
//   hacks  - words whose ending is an extension ("game" -> ga.me, "taco" -> ta.co)
//   browse - one extension, labels drawn from: hacks | words | letters | pattern
//   list   - names typed or pasted; bare words expand to every hack split
//   ideas  - free text (phrases, keywords, a brand, initials) -> names seven ways (ideas.js)

import { EXTRA_TIER } from './words.js';
import { tldInfo, splitDomain } from './tlds.js';
import { makeItem } from './item.js';
import { brainstorm } from './ideas.js';
import { tldRank, sayScore, bestScore } from './rank.js';

export const DEFAULTS = Object.freeze({
  mode: 'hacks',
  wordLen: [4, 6],
  labelLen: [1, 12],
  tldLen: [2, 12],
  minZipf: 2,
  extras: false,
  contains: '',
  startsWith: '',
  regex: '',
  tlds: null, // null = every Cloudflare extension
  extraTlds: [], // extensions Cloudflare doesn't sell, added by hand
  maxPrice: 250,
  maxRenew: null,
  adult: false,
  restricted: false, // show extensions most people can't qualify for (.ngo, .ong, .ca)
  tld: 'ing',
  source: 'hacks',
  pattern: 'CVC',
  text: '',
  kinds: null, // ideas mode: which kinds of idea (null = all)
  sort: 'common',
  limit: 5000,
});

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const VOWELS = 'aeiou';
const CONSONANTS = 'bcdfghjklmnpqrstvwxyz';
const DIGITS = '0123456789';
export const MAX_EXPANSION = 30000;

export function normalize(o = {}) {
  const n = { ...DEFAULTS, ...strip(o) };
  n.wordLen = range(n.wordLen, DEFAULTS.wordLen);
  n.labelLen = range(n.labelLen, DEFAULTS.labelLen);
  n.tldLen = range(n.tldLen, DEFAULTS.tldLen);
  n.tlds = n.tlds == null ? null : list(n.tlds); // [] = none picked
  n.extraTlds = list(n.extraTlds);
  n.kinds = list(n.kinds);
  n.tld = String(n.tld || '').toLowerCase().replace(/^\./, '');
  n.maxPrice = num(n.maxPrice);
  n.maxRenew = num(n.maxRenew);
  n.minZipf = Number(n.minZipf) || 0;
  n.limit = Math.max(1, Number(n.limit) || DEFAULTS.limit);
  return n;
}

const strip = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const num = (v) => (v === null || v === '' || v === undefined || v === Infinity || Number.isNaN(Number(v)) ? null : Number(v));
function range(v, d) {
  if (typeof v === 'string') v = v.split(/[-:,]/).map(Number);
  if (typeof v === 'number') v = [v, v];
  const [a, b] = Array.isArray(v) ? v : d;
  const lo = Number.isFinite(+a) ? +a : d[0];
  const hi = Number.isFinite(+b) ? +b : lo;
  return [Math.min(lo, hi), Math.max(lo, hi)];
}
function list(v) {
  if (!v) return [];
  const arr = Array.isArray(v) ? v : String(v).split(/[\s,]+/);
  return [...new Set(arr.map((s) => String(s).toLowerCase().trim().replace(/^\./, '')).filter(Boolean))];
}

/** Build the word/label predicate from contains / startsWith / regex. */
function textFilter(o) {
  const tests = [];
  if (o.contains) tests.push((s) => s.includes(o.contains.toLowerCase()));
  if (o.startsWith) tests.push((s) => s.startsWith(o.startsWith.toLowerCase()));
  if (o.regex) {
    let re = null;
    try {
      re = new RegExp(o.regex, 'i');
    } catch {
      throw new Error(`bad regex: ${o.regex}`);
    }
    tests.push((s) => re.test(s));
  }
  return tests.length ? (s) => tests.every((t) => t(s)) : null;
}

/** Extensions in play for hacks mode (and the price/flag gate for every mode). */
export function selectTlds(data, o) {
  const names = o.tlds ?? [...data.tlds.keys()];
  const out = [];
  for (const name of [...names, ...o.extraTlds]) {
    const t = tldInfo(data, name);
    if (!t || out.some((x) => x.tld === t.tld)) continue;
    if (!passesTld(t, o, !!o.tlds?.includes(t.tld) || o.extraTlds.includes(t.tld))) continue;
    out.push(t);
  }
  return out;
}

/** Price, length and flag gates. Extensions the user named explicitly skip the adult/eligibility gates. */
export function passesTld(t, o, explicit = false) {
  if (t.tld.includes('.') && o.mode === 'hacks') return false;
  if (t.tld.length < o.tldLen[0] || t.tld.length > o.tldLen[1]) return false;
  if (o.maxPrice != null && t.reg != null && t.reg > o.maxPrice) return false;
  if (o.maxRenew != null && t.renew != null && t.renew > o.maxRenew) return false;
  if (!explicit && t.adult && !o.adult) return false;
  if (!explicit && t.gate && !o.restricted) return false;
  return true;
}

const item = makeItem;

/**
 * @returns {{items: object[], tlds: object[], total: number, truncated: boolean, warnings: string[]}}
 */
export function generate(data, input) {
  const o = normalize(input);
  const warnings = [];
  let items;
  let tlds;
  if (o.mode === 'browse') {
    const t = tldInfo(data, o.tld);
    if (!t) throw new Error(`unknown extension: .${o.tld}`);
    if (!t.cf) warnings.push(`.${t.tld} isn't in Cloudflare's price list - availability only, no price`);
    tlds = [t];
    items = browse(data, o, t, warnings);
  } else if (o.mode === 'list') {
    ({ items, tlds } = fromList(data, o, warnings));
  } else if (o.mode === 'ideas') {
    tlds = selectTlds(data, { ...o, mode: 'hacks' }).filter((t) => !t.tld.includes('.'));
    items = brainstorm(data, o, tlds);
    if (!input.sort || input.sort === 'common') o.sort = 'best';
  } else {
    tlds = selectTlds(data, o).filter((t) => !t.tld.includes('.'));
    items = hacks(data, o, tlds);
  }
  sortItems(items, o.sort, o.seed);
  const total = items.length;
  const truncated = total > o.limit;
  if (truncated) items = items.slice(0, o.limit);
  return { items, tlds, total, truncated, warnings, options: o };
}

function hacks(data, o, tlds) {
  const W = data.words;
  const byTld = new Map(tlds.map((t) => [t.tld, t]));
  const lens = [...new Set(tlds.map((t) => t.tld.length))].sort((a, b) => a - b);
  const minZ = Math.round(o.minZipf * 10);
  const keep = textFilter(o);
  const out = [];
  for (let i = 0; i < W.size; i++) {
    const w = W.words[i];
    if (w.length < o.wordLen[0] || w.length > o.wordLen[1]) continue;
    if (W.zipf[i] < minZ) continue;
    if (W.tier[i] === EXTRA_TIER && !o.extras) continue;
    if (keep && !keep(w)) continue;
    for (const L of lens) {
      const labelLen = w.length - L;
      if (labelLen < o.labelLen[0]) break;
      if (labelLen > o.labelLen[1]) continue;
      const t = byTld.get(w.slice(labelLen));
      if (t) out.push(item(t, w.slice(0, labelLen), w, W.zipf[i], W.tier[i]));
    }
  }
  return out;
}

function browse(data, o, t, warnings) {
  const W = data.words;
  const minZ = Math.round(o.minZipf * 10);
  const keep = textFilter(o);
  const out = [];
  const [lo, hi] = o.labelLen;
  if (o.source === 'hacks' || o.source === 'words') {
    for (let i = 0; i < W.size; i++) {
      const w = W.words[i];
      if (W.zipf[i] < minZ) continue;
      if (W.tier[i] === EXTRA_TIER && !o.extras) continue;
      if (o.source === 'hacks') {
        if (w.length <= t.tld.length || !w.endsWith(t.tld)) continue;
        if (w.length < o.wordLen[0] || w.length > o.wordLen[1]) continue;
        const label = w.slice(0, w.length - t.tld.length);
        if (label.length < lo || label.length > hi) continue;
        if (keep && !keep(w)) continue;
        out.push(item(t, label, w, W.zipf[i], W.tier[i]));
      } else {
        if (w.length < lo || w.length > hi) continue;
        if (keep && !keep(w)) continue;
        out.push(item(t, w, w, W.zipf[i], W.tier[i]));
      }
    }
    return out;
  }
  const labels = o.source === 'pattern' ? expandPattern(o.pattern, warnings) : letterLabels(lo, hi, warnings);
  for (const label of labels) {
    if (keep && !keep(label)) continue;
    const idx = W.index.get(label);
    out.push(item(t, label, idx == null ? null : label, idx == null ? null : W.zipf[idx], idx == null ? null : W.tier[idx]));
  }
  return out;
}

function letterLabels(lo, hi, warnings) {
  const out = [];
  for (let n = Math.max(1, lo); n <= hi; n++) {
    if (out.length + 26 ** n > MAX_EXPANSION) {
      warnings.push(`stopped at ${n - 1} letters: all ${n}-letter combos is ${(26 ** n).toLocaleString()} names - use a pattern instead`);
      break;
    }
    expand(Array(n).fill(LETTERS), out);
  }
  return out;
}

/**
 * Pattern alphabet: C consonant, V vowel, ? any letter, # digit, * letter-or-digit;
 * anything else (a-z, 0-9, -) is literal. "CVCV", "?ing", "s??", "go#".
 */
export function expandPattern(pattern, warnings = []) {
  const p = String(pattern || '').trim();
  if (!p) return [];
  const slots = [...p].map((ch) => {
    if (ch === 'C') return CONSONANTS;
    if (ch === 'V') return VOWELS;
    if (ch === '?') return LETTERS;
    if (ch === '#') return DIGITS;
    if (ch === '*') return LETTERS + DIGITS;
    const c = ch.toLowerCase();
    if (/[a-z0-9-]/.test(c)) return c;
    throw new Error(`pattern character not allowed: "${ch}"`);
  });
  const size = slots.reduce((n, s) => n * s.length, 1);
  if (size > MAX_EXPANSION) {
    warnings.push(`pattern "${p}" makes ${size.toLocaleString()} names; showing the first ${MAX_EXPANSION.toLocaleString()}`);
  }
  return expand(slots, [], MAX_EXPANSION).filter((s) => !s.startsWith('-') && !s.endsWith('-'));
}

function expand(slots, out = [], cap = Infinity) {
  const walk = (prefix, i) => {
    if (out.length >= cap) return;
    if (i === slots.length) {
      out.push(prefix);
      return;
    }
    for (const ch of slots[i]) walk(prefix + ch, i + 1);
  };
  walk('', 0);
  return out;
}

function fromList(data, o, warnings) {
  const W = data.words;
  const tokens = String(o.text || '').toLowerCase().split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  const items = [];
  const seen = new Set();
  const tlds = new Map();
  const push = (it, t) => {
    if (seen.has(it.domain)) return;
    seen.add(it.domain);
    it.order = items.length;
    items.push(it);
    tlds.set(t.tld, t);
  };
  for (const tok of tokens) {
    if (tok.includes('.')) {
      const s = splitDomain(data, tok);
      const t = s && tldInfo(data, s.tld);
      if (!s || !t || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(s.label)) {
        warnings.push(`skipped "${tok}" (not a valid name on a real extension)`);
        continue;
      }
      const idx = W.index.get(s.label + s.tld.replace('.', ''));
      push(item(t, s.label, idx == null ? null : W.words[idx], idx == null ? null : W.zipf[idx], idx == null ? null : W.tier[idx]), t);
      continue;
    }
    if (!/^[a-z]+$/.test(tok)) {
      warnings.push(`skipped "${tok}"`);
      continue;
    }
    // Bare word: every way an extension can finish it. Cloudflare's list first, then other real TLDs.
    const idx = W.index.get(tok);
    let found = 0;
    for (let L = 2; L < tok.length; L++) {
      const ext = tok.slice(tok.length - L);
      const t = tldInfo(data, ext);
      if (!t) continue;
      push(item(t, tok.slice(0, tok.length - L), tok, idx == null ? null : W.zipf[idx], idx == null ? null : W.tier[idx]), t);
      found++;
    }
    if (!found) warnings.push(`no extension finishes "${tok}"`);
  }
  if (o.sort === 'common') o.sort = 'input';
  return { items, tlds: [...tlds.values()] };
}

const SORTS = {
  input: (a, b) => (a.order ?? 0) - (b.order ?? 0),
  common: (a, b) => (b.z ?? -1) - (a.z ?? -1) || a.domain.length - b.domain.length || price(a) - price(b) || a.domain.localeCompare(b.domain),
  short: (a, b) => a.domain.length - b.domain.length || (b.z ?? -1) - (a.z ?? -1) || a.domain.localeCompare(b.domain),
  price: (a, b) => price(a) - price(b) || (b.z ?? -1) - (a.z ?? -1) || a.domain.localeCompare(b.domain),
  alpha: (a, b) => a.domain.localeCompare(b.domain),
  tld: (a, b) => a.tld.localeCompare(b.tld) || (b.z ?? -1) - (a.z ?? -1) || a.domain.localeCompare(b.domain),
  // Blended: idea relevance, familiar word, familiar extension, short, cheap.
  best: (a, b) => bestScore(b) - bestScore(a) || a.domain.localeCompare(b.domain),
  // Best-known extensions first (.com, .co, .io, .app...).
  popular: (a, b) => tldRank(a.tld) - tldRank(b.tld) || (b.z ?? -1) - (a.z ?? -1) || a.domain.length - b.domain.length,
  // Easiest to say out loud.
  say: (a, b) => sayScore(b.domain) - sayScore(a.domain) || a.domain.length - b.domain.length,
};
const price = (x) => (x.reg == null ? 1e9 : x.reg);

/** Stable shuffle: the same order until the seed changes. */
function shuffle(items, seed) {
  let h = seed >>> 0 || 1;
  const rnd = () => ((h = Math.imul(h ^ (h >>> 15), 2246822507) ^ Math.imul(h ^ (h >>> 13), 3266489909)), (h >>>= 0), h / 4294967296);
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

export function sortItems(items, how = 'common', seed = 1) {
  if (how === 'random') return shuffle(items, seed);
  return items.sort(SORTS[how] || SORTS.common);
}
