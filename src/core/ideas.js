// Ideas mode: turn whatever someone types (a phrase, keywords, a brand, initials) into
// candidate domains, seven ways. Every idea carries its kind and a relevance score
// that the Best match sort uses.

import { makeItem, validLabel } from './item.js';
import { tldBonus, popularTlds } from './rank.js';

export const KINDS = {
  hack: { name: 'hack', title: 'The extension finishes your word or phrase', weight: 100 },
  split: { name: 'phrase split', title: 'Your last word is the extension', weight: 95 },
  family: { name: 'word family', title: 'Dictionary words built on yours, as hacks', weight: 70 },
  word: { name: 'your word', title: 'Your words on an extension', weight: 60 },
  acronym: { name: 'initials', title: 'Initials of your phrase', weight: 52 },
  affix: { name: 'prefix/suffix', title: 'get…, try…, …hq, …labs', weight: 40 },
  short: { name: 'short form', title: 'Shortened or vowels dropped', weight: 32 },
};
export const ALL_KINDS = Object.keys(KINDS);

const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'or', 'for', 'to', 'in', 'on', 'at', 'by', 'with', 'is', 'are', 'my', 'our', 'your']);
const PREFIXES = ['get', 'try', 'use', 'my', 'go', 'the', 'hey', 'join', 'hello', 'meet', 'its'];
const SUFFIXES = ['hq', 'app', 'labs', 'hub', 'kit', 'co', 'now', 'ly', 'ify', 'io', 'works', 'base', 'studio', 'club'];
const ENDINGS = ['s', 'es', 'ing', 'er', 'ers', 'ed', 'ly', 'y', 'ist', 'ism', 'ery', 'ish', 'ness', 'ion', 'ions'];
const MAX_FAMILY = 600;

/** "Diagnostic Code, NCE" -> [{tokens: ['diagnostic','code'], acronyms: []}, {tokens: ['nce'], acronyms: ['nce']}] */
export function parsePhrases(text) {
  return String(text || '')
    .split(/[\n,;]+/)
    .map((p) => p.trim())
    .filter(Boolean)
    .slice(0, 8)
    .map((p) => {
      const raw = p.split(/[^A-Za-z0-9]+/).filter(Boolean).slice(0, 6);
      return {
        tokens: raw.map((t) => t.toLowerCase()),
        // Typed in capitals (NCE, DIY) = meant as initials.
        acronyms: raw.filter((t) => t.length >= 2 && t.length <= 6 && t === t.toUpperCase() && /[A-Z]/.test(t)).map((t) => t.toLowerCase()),
      };
    })
    .filter((p) => p.tokens.length);
}

/** Dictionary forms of a word: dash -> dashing, dashes, dasher... (only real words). */
function forms(W, t) {
  const out = new Set();
  const stems = [t];
  if (t.endsWith('e') && !t.endsWith('ee')) stems.push(t.slice(0, -1)); // make -> making
  if (/[^aeiou][aeiou][bdgklmnprt]$/.test(t)) stems.push(t + t.at(-1)); // run -> running
  if (t.endsWith('y')) stems.push(`${t.slice(0, -1)}i`); // happy -> happiness
  for (const s of stems) for (const e of ENDINGS) if (W.index.has(s + e)) out.add(s + e);
  out.delete(t);
  return [...out];
}

/**
 * @param data loaded data (words, tlds, rdap)
 * @param o normalized options: text, kinds, plus the usual extension/price gates
 * @param tlds the extensions in play (single-label, already price/flag filtered)
 */
export function brainstorm(data, o, tlds) {
  const W = data.words;
  const kinds = new Set(o.kinds?.length ? o.kinds : ALL_KINDS);
  const byTld = new Map(tlds.map((t) => [t.tld, t]));
  const lens = [...new Set(tlds.map((t) => t.tld.length))].sort((a, b) => a - b);
  const popular = popularTlds(14).map((t) => byTld.get(t)).filter(Boolean);
  const out = new Map();

  const add = (t, label, kind, source, bonus = 0) => {
    if (!t || !validLabel(label) || label.length > 40) return;
    const idx = W.index.get(source);
    const z = idx == null ? null : W.zipf[idx];
    // Familiar words help a hack read well; they don't make "your word on an extension" better.
    const familiar = kind === 'hack' || kind === 'family' ? ((z ?? 0) / 10) * 2 : 0;
    const score = KINDS[kind].weight + bonus + tldBonus(t.tld) * 0.6 + familiar;
    const domain = `${label}.${t.tld}`;
    const prev = out.get(domain);
    if (prev && prev.score >= score) return;
    out.set(domain, makeItem(t, label, source, z, idx == null ? null : W.tier[idx], { kind, source, score }));
  };

  // Every way an extension can finish a string: "dashing" -> dash.ing
  const hacksOf = (s, kind, bonus = 0) => {
    for (const L of lens) {
      if (L >= s.length) break;
      const t = byTld.get(s.slice(s.length - L));
      if (t) add(t, s.slice(0, s.length - L), kind, s, bonus);
    }
  };

  for (const { tokens, acronyms } of parsePhrases(o.text)) {
    const n = tokens.length;
    const joined = tokens.join('');
    const runs = new Set();
    for (let i = 0; i < n; i++) for (let j = i + 1; j <= Math.min(n, i + 4); j++) runs.add(tokens.slice(i, j).join(''));

    if (kinds.has('hack')) {
      for (const s of runs) hacksOf(s, 'hack', s === joined ? 4 : 0);
      for (const t of tokens) if (t.length >= 3) for (const f of forms(W, t)) hacksOf(f, 'hack', -8);
    }

    // "diagnostic code" -> diagnostic.codes; "nick cason engineering" -> nickcason.engineering
    if (kinds.has('split') && n >= 2) {
      for (let k = 1; k < n; k++) {
        const label = tokens.slice(0, k).join('');
        const rest = tokens.slice(k).join('');
        for (const ext of new Set([rest, `${rest}s`, rest.replace(/s$/, '')])) add(byTld.get(ext), label, 'split', tokens.join(' '));
      }
    }

    if (kinds.has('family')) {
      let found = 0;
      for (const t of tokens.filter((x) => x.length >= 3 && /^[a-z]+$/.test(x))) {
        const fam = [];
        for (let i = 0; i < W.size; i++) {
          const w = W.words[i];
          if (w.length > t.length && w.includes(t) && W.zipf[i] >= 15) fam.push(i);
        }
        fam.sort((a, b) => W.zipf[b] - W.zipf[a]);
        for (const i of fam) {
          if (found >= MAX_FAMILY) break;
          const before = out.size;
          hacksOf(W.words[i], 'family', (W.zipf[i] - 30) / 4);
          found += out.size - before;
        }
      }
    }

    const labels = new Set([...tokens.filter((t) => t.length >= 2), ...(joined.length <= 25 ? [joined] : [])]);
    const pairs = new Set();
    for (let i = 0; i + 1 < n; i++) pairs.add(tokens[i] + tokens[i + 1]);
    for (const p of pairs) labels.add(p);
    if (kinds.has('word')) {
      for (const label of labels) {
        // Your whole phrase is the brand; a lone common word ("code") is likely long gone.
        const idx = W.index.get(label);
        const bonus = label === joined && n > 1 ? 12 : pairs.has(label) ? 6 : -((idx == null ? 0 : W.zipf[idx]) / 10) * 2;
        for (const t of tlds) add(t, label, 'word', label, bonus);
      }
    }

    if (kinds.has('acronym')) {
      const inits = new Set(acronyms);
      if (n >= 2) {
        inits.add(tokens.map((t) => t[0]).join(''));
        const content = tokens.filter((t) => !STOP.has(t));
        if (content.length >= 2) inits.add(content.map((t) => t[0]).join(''));
      }
      for (const a of inits) {
        for (const t of tlds) add(t, a, 'acronym', a);
        hacksOf(a, 'acronym', 4);
      }
    }

    if (kinds.has('affix')) {
      for (const base of [...labels].filter((l) => l.length >= 3 && l.length <= 14)) {
        const made = [...PREFIXES.map((p) => p + base), ...SUFFIXES.map((s) => base + s)];
        for (const label of made) for (const t of popular) add(t, label, 'affix', base);
      }
    }

    if (kinds.has('short')) {
      for (const t of tokens.filter((x) => x.length >= 6 && /^[a-z]+$/.test(x))) {
        const shorts = new Set([t.slice(0, 3), t.slice(0, 4), t.slice(0, 5), t[0] + t.slice(1).replace(/[aeiou]/g, '')]);
        for (const s of shorts) {
          if (s.length < 3) continue;
          for (const tl of popular) add(tl, s, 'short', t);
          hacksOf(s, 'short');
        }
      }
    }
  }
  return [...out.values()];
}
