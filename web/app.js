// dotsmith web app. No framework: a sentence of editable settings, a list of names aligned
// on their dots, and a check runner that fills each dot in as answers arrive.

import { DEFAULTS, generate, passesTld } from './core/search.js';
import { isGood } from './core/check.js';
import { commonness } from './core/words.js';
import { tldInfo, isPromo } from './core/tlds.js';
import { KINDS, ALL_KINDS } from './core/ideas.js';
import { loadAll, makeChecker } from './engine.js';

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : String(kid));
  return el;
}

const fmt = (n) => (n == null ? '' : Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`);
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const cfUrl = (d) => `https://domains.cloudflare.com/?domain=${encodeURIComponent(d)}`;
const debounce = (fn, ms) => {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
};

// ---------- state ----------

const PAGE = 150;
const AUTO_CHECKS = 600;
const MODE_DEFAULTS = {
  hacks: {},
  browse: { wordLen: [3, 10], labelLen: [1, 12], maxPrice: null },
  list: { maxPrice: null, sort: 'input' },
  ideas: { sort: 'best' },
};

const state = {
  data: null,
  checker: null,
  checkMode: 'browser',
  mode: 'hacks',
  opts: { hacks: {}, browse: {}, list: {} },
  view: 'open',
  gen: null,
  res: new Map(),
  rows: new Map(),
  shown: PAGE,
  run: { paused: true },
  saved: loadSaved(),
  editing: null,
  seed: 1,
};

const opts = () => ({ ...DEFAULTS, ...MODE_DEFAULTS[state.mode], ...state.opts[state.mode] });
const setOpt = (changes) => {
  Object.assign(state.opts[state.mode], changes);
  writeURL();
};

// ---------- URL state ----------

const PARAMS = {
  w: ['wordLen', 'range'],
  l: ['labelLen', 'range'],
  z: ['minZipf', 'num'],
  x: ['extras', 'bool'],
  e: ['tlds', 'list'],
  xe: ['extraTlds', 'list'],
  p: ['maxPrice', 'price'],
  r: ['maxRenew', 'price'],
  c: ['contains', 'str'],
  s: ['startsWith', 'str'],
  re: ['regex', 'str'],
  ad: ['adult', 'bool'],
  rs: ['restricted', 'bool'],
  t: ['tld', 'str'],
  src: ['source', 'str'],
  pat: ['pattern', 'str'],
  q: ['text', 'str'],
  so: ['sort', 'str'],
  k: ['kinds', 'list'],
};

function readURL() {
  const q = new URLSearchParams(location.search);
  const m = q.get('m');
  if (m && MODE_DEFAULTS[m]) state.mode = m;
  if (['all', 'premium'].includes(q.get('v'))) state.view = q.get('v');
  const o = {};
  for (const [key, [name, kind]] of Object.entries(PARAMS)) {
    if (!q.has(key)) continue;
    const v = q.get(key);
    if (kind === 'range') o[name] = v.split('-').map(Number);
    else if (kind === 'num') o[name] = Number(v);
    else if (kind === 'bool') o[name] = v === '1';
    else if (kind === 'list') o[name] = v === 'none' ? [] : v.split(',').filter(Boolean);
    else if (kind === 'price') o[name] = v === 'any' ? null : Number(v);
    else o[name] = v;
  }
  state.opts[state.mode] = o;
}

function writeURL() {
  const q = new URLSearchParams();
  if (state.mode !== 'hacks') q.set('m', state.mode);
  if (state.view !== 'open') q.set('v', state.view);
  const base = { ...DEFAULTS, ...MODE_DEFAULTS[state.mode] };
  const o = state.opts[state.mode];
  for (const [key, [name, kind]] of Object.entries(PARAMS)) {
    if (!(name in o) || JSON.stringify(o[name]) === JSON.stringify(base[name])) continue;
    const v = o[name];
    if (kind === 'range') q.set(key, v.join('-'));
    else if (kind === 'bool') q.set(key, v ? '1' : '0');
    else if (kind === 'list') q.set(key, v == null ? '' : v.length ? v.join(',') : 'none');
    else if (kind === 'price') q.set(key, v == null ? 'any' : String(v));
    else if (v !== '' && v != null) q.set(key, String(v));
  }
  if (o.tlds === null) q.delete('e');
  const s = q.toString();
  history.replaceState(null, '', s ? `?${s}` : location.pathname);
}

// ---------- saved names ----------

function loadSaved() {
  try {
    return new Map(JSON.parse(localStorage.getItem('dotsmith.saved.v1') || '[]').map((x) => [x.domain, x]));
  } catch {
    return new Map();
  }
}
function storeSaved() {
  try {
    localStorage.setItem('dotsmith.saved.v1', JSON.stringify([...state.saved.values()]));
  } catch {}
  renderSavedPill();
}

// ---------- the sentence ----------

const LEVELS = [
  { z: 4, name: 'everyday', eg: 'time, home, plan' },
  { z: 3, name: 'common', eg: 'gist, brine, lisp' },
  { z: 2, name: 'familiar', eg: 'zing, quip, fjord' },
  { z: 1, name: 'rare', eg: 'jape, argot, quoit' },
  { z: 0, name: 'any', eg: 'every dictionary word' },
];
const levelFor = (z) => LEVELS.find((l) => z >= l.z) || LEVELS[LEVELS.length - 1];

const tok = (text, key, label) => h('button', { type: 'button', class: 'tok', 'data-edit': key, 'aria-haspopup': 'dialog', 'aria-expanded': state.editing?.key === key ? 'true' : 'false', 'aria-label': label ? `${label}: ${text}` : null, onclick: (e) => openEditor(key, e.currentTarget) }, text);

function rangeText([a, b], unit = '') {
  return a === b ? `${a}${unit}` : `${a}–${b}${unit}`;
}

function tldPhrase(o) {
  const n = hackTlds(o).length;
  if (o.tlds == null && !o.extraTlds.length) return `any of ${n} extensions`;
  const names = [...(o.tlds || []), ...o.extraTlds].map((t) => `.${t}`);
  if (!names.length) return 'no extensions yet';
  if (names.length <= 3) return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  return `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
}

function hackTlds(o) {
  const n = { ...o, mode: 'hacks', tldLen: o.tldLen || [1, 30] };
  const names = o.tlds == null ? [...state.data.tlds.keys()] : o.tlds;
  return [...names, ...o.extraTlds].map((t) => tldInfo(state.data, t)).filter((t) => t && !t.tld.includes('.') && passesTld(t, n, o.tlds != null || o.extraTlds.includes(t.tld)));
}

function priceText(o) {
  if (o.maxPrice == null) return 'any price';
  return `${fmt(o.maxPrice)}`;
}

function matchText(o) {
  const bits = [];
  if (o.startsWith) bits.push(`starting “${o.startsWith}”`);
  if (o.contains) bits.push(`containing “${o.contains}”`);
  if (o.regex) bits.push(`matching /${o.regex}/`);
  return bits.length ? bits.join(', ') : 'spelled any way';
}

function renderAsk() {
  const ask = $('#ask');
  const o = opts();
  const kids = [];
  if (state.mode === 'hacks') {
    kids.push(h('p', { class: 'lead' }, 'Find ', tok(`${rangeText(o.wordLen)} letter`, 'wordLen', 'Word length'), ' words ending in ', tok(tldPhrase(o), 'tlds', 'Extensions'), '.'));
    kids.push(
      h(
        'p',
        { class: 'sub' },
        o.maxPrice == null ? 'At ' : 'Under ',
        tok(priceText(o), 'price', 'First-year price'),
        o.maxRenew != null ? ` the first year, renewing under ${fmt(o.maxRenew)}. ` : o.maxPrice == null ? '. ' : ' the first year. ',
        'Words at least ',
        tok(levelFor(o.minZipf).name + (o.extras ? ', names too' : ''), 'zipf', 'How common'),
        ', with ',
        tok(rangeText(o.labelLen), 'labelLen', 'Letters before the dot'),
        ' letters before the dot, ',
        tok(matchText(o), 'match', 'Spelling'),
        '.',
        resetButton(),
      ),
    );
  } else if (state.mode === 'browse') {
    const t = tldInfo(state.data, o.tld);
    const srcText = { hacks: `words that end in -${o.tld}`, words: 'any word as the name', letters: 'every short letter combo', pattern: `names shaped like ${o.pattern || '…'}` }[o.source] || o.source;
    kids.push(h('p', { class: 'lead' }, 'Browse ', tok(`.${o.tld}`, 'tld', 'Extension'), ' for ', tok(srcText, 'source', 'Names from'), '.'));
    const sub = h('p', { class: 'sub' });
    if (o.source === 'hacks') sub.append('Words of ', tok(rangeText(o.wordLen), 'wordLen', 'Word length'), ' letters, at least ', tok(levelFor(o.minZipf).name + (o.extras ? ', names too' : ''), 'zipf', 'How common'), ', ', tok(matchText(o), 'match', 'Spelling'), '.');
    else if (o.source === 'words') sub.append('Names of ', tok(rangeText(o.labelLen), 'labelLen', 'Name length'), ' letters, at least ', tok(levelFor(o.minZipf).name + (o.extras ? ', names too' : ''), 'zipf', 'How common'), ', ', tok(matchText(o), 'match', 'Spelling'), '.');
    else if (o.source === 'letters') sub.append('Every combination of ', tok(rangeText(o.labelLen), 'labelLen', 'Name length'), ' letters, ', tok(matchText(o), 'match', 'Spelling'), '.');
    else sub.append('C is a consonant, V a vowel, ? any letter, # a digit, * a letter or digit. ', tok(matchText(o), 'match', 'Spelling'), '.');
    const reset = resetButton();
    if (reset) sub.append(reset);
    kids.push(sub);
    kids.push(
      h('span', { class: 'ext-price' }, t?.cf === false ? `.${o.tld} isn't sold on Cloudflare, so there's no price, but availability still comes from its registry.` : t ? `.${o.tld} is ${fmt(t.reg)} a year at Cloudflare${t.renew !== t.reg ? `, then ${fmt(t.renew)} to renew` : ''}.${t.note ? ` ${t.note}.` : ''}` : ''),
    );
  } else if (state.mode === 'ideas') {
    kids.push(h('p', { class: 'lead' }, 'Turn your words into domains.'));
    const area = h('textarea', {
      class: 'paste idea-input',
      id: 'idea',
      rows: '2',
      spellcheck: 'false',
      autocapitalize: 'none',
      'aria-label': 'Your words',
      placeholder: 'A phrase, some keywords, a brand or initials\ne.g. diagnostic code, DIY home repair, NCE',
      onkeydown: (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          runIdeas();
        }
      },
    });
    area.value = o.text || '';
    kids.push(area);
    const kinds = o.kinds?.length ? o.kinds : ALL_KINDS;
    const kindsText = kinds.length === ALL_KINDS.length ? 'all seven kinds of idea' : kinds.length === 1 ? KINDS[kinds[0]].name + ' ideas' : `${kinds.length} kinds of idea`;
    kids.push(
      h('div', { class: 'paste-row' }, h('button', { type: 'button', class: 'btn primary', onclick: runIdeas }, 'Find ideas'), h('span', { class: 'hint-inline' }, 'Separate several ideas with commas or new lines. Type initials in capitals.')),
    );
    const sub = h('p', { class: 'sub' }, 'Using ', tok(kindsText, 'kinds', 'Kinds of idea'), ' on ', tok(tldPhrase(o), 'tlds', 'Extensions'), o.maxPrice == null ? ', at ' : ', under ', tok(priceText(o), 'price', 'First-year price'), o.maxPrice == null ? '.' : ' the first year.');
    const reset = resetButton();
    if (reset) sub.append(reset);
    kids.push(sub);
  } else {
    kids.push(h('p', { class: 'lead' }, 'Check names you already have in mind.'));
    const area = h('textarea', {
      class: 'paste',
      id: 'paste',
      rows: '4',
      spellcheck: 'false',
      autocapitalize: 'none',
      'aria-label': 'Names to check',
      placeholder: 'golf.ing  mon.day  gaming\nA bare word tries every extension that finishes it.',
      onkeydown: (e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) runList();
      },
    });
    area.value = o.text || '';
    kids.push(area);
    kids.push(
      h(
        'div',
        { class: 'paste-row' },
        h('button', { type: 'button', class: 'btn primary', onclick: runList }, 'Check names'),
        h(
          'button',
          {
            type: 'button',
            class: 'linkish',
            onclick: () => {
              $('#paste').value = 'golfing  mon.day  ga.me  be.ing  spr.ing';
              runList();
            },
          },
          'Try an example',
        ),
      ),
    );
  }
  ask.replaceChildren(...kids);
}

function resetButton() {
  if (!Object.keys(state.opts[state.mode]).length) return null;
  return h(
    'button',
    {
      type: 'button',
      class: 'reset',
      onclick: () => {
        state.opts[state.mode] = {};
        writeURL();
        closeEditor();
        renderAsk();
        regenerate();
      },
    },
    'Reset',
  );
}

function runList() {
  setOpt({ text: $('#paste').value });
  regenerate();
}

function runIdeas() {
  setOpt({ text: $('#idea').value });
  regenerate();
}

// ---------- editors ----------

function openEditor(key, anchor) {
  if (state.editing?.key === key) return closeEditor();
  closeEditor();
  const pop = $('#pop');
  pop.replaceChildren();
  pop.className = 'pop';
  const build = EDITORS[key];
  if (!build) return;
  build(pop);
  pop.hidden = false;
  state.editing = { key, anchor };
  anchor.setAttribute('aria-expanded', 'true');
  placePop();
  const first = pop.querySelector('input[type=search], input[type=text], input:checked, input, button');
  first?.focus({ preventScroll: true });
}

function placePop() {
  const pop = $('#pop');
  if (!state.editing || pop.hidden) return;
  if (matchMedia('(max-width: 40rem)').matches) {
    pop.style.left = '';
    pop.style.top = '';
    return;
  }
  const anchor = $(`.tok[data-edit="${state.editing.key}"]`) || state.editing.anchor;
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth;
  const left = Math.max(16, Math.min(r.left + scrollX, scrollX + document.documentElement.clientWidth - w - 16));
  pop.style.left = `${left}px`;
  pop.style.top = `${r.bottom + scrollY + 8}px`;
}

function closeEditor() {
  const pop = $('#pop');
  if (!state.editing) return;
  const key = state.editing.key;
  state.editing = null;
  pop.hidden = true;
  const anchor = $(`.tok[data-edit="${key}"]`);
  anchor?.setAttribute('aria-expanded', 'false');
  anchor?.focus({ preventScroll: true });
}

const refresh = debounce(() => regenerate(), 220);

/** Apply a settings change from an editor: re-render the sentence, keep the editor open. */
function apply(changes, { now = false } = {}) {
  setOpt(changes);
  renderAsk();
  placePop();
  if (now) regenerate();
  else refresh();
}

function stepper(value, min, max, onChange, label) {
  const out = h('output', { 'aria-live': 'polite' }, value);
  let v = value;
  const set = (n) => {
    v = Math.max(min, Math.min(max, n));
    out.textContent = v;
    onChange(v);
  };
  return h('span', { class: 'stepper', role: 'group', 'aria-label': label }, h('button', { type: 'button', 'aria-label': `fewer (${label})`, onclick: () => set(v - 1) }, '−'), out, h('button', { type: 'button', 'aria-label': `more (${label})`, onclick: () => set(v + 1) }, '+'));
}

function rangeEditor(title, key, min, max, hint) {
  return (pop) => {
    const cur = [...opts()[key]];
    pop.append(
      h('h3', {}, title),
      h(
        'div',
        { class: 'steppers' },
        'From',
        stepper(cur[0], min, max, (v) => {
          cur[0] = v;
          if (cur[1] < v) cur[1] = v;
          sync();
        }, 'shortest'),
        'to',
        stepper(cur[1], min, max, (v) => {
          cur[1] = v;
          if (cur[0] > v) cur[0] = v;
          sync();
        }, 'longest'),
        'letters',
      ),
      hint ? h('p', { class: 'hint' }, hint) : null,
    );
    function sync() {
      $$('.stepper output', pop).forEach((o, i) => (o.textContent = cur[i]));
      apply({ [key]: [...cur] });
    }
  };
}

const PRICE_STOPS = [5, 10, 15, 20, 30, 50, 75, 100, 150, 250, 500, null];
function priceSlider(label, value, onChange) {
  const idx = value == null ? PRICE_STOPS.length - 1 : PRICE_STOPS.findIndex((s) => s != null && s >= value);
  const out = h('strong', {}, value == null ? 'No limit' : fmt(value));
  const input = h('input', {
    type: 'range',
    min: '0',
    max: String(PRICE_STOPS.length - 1),
    step: '1',
    value: String(idx < 0 ? PRICE_STOPS.length - 1 : idx),
    'aria-label': label,
    oninput: (e) => {
      const v = PRICE_STOPS[Number(e.target.value)];
      out.textContent = v == null ? 'No limit' : fmt(v);
      e.target.setAttribute('aria-valuetext', out.textContent);
      onChange(v);
    },
  });
  return h('div', { class: 'field' }, h('label', {}, label, ': ', out), input);
}

const KIND_EXAMPLES = {
  hack: 'dash → dash.ing, da.sh',
  split: 'diagnostic code → diagnostic.codes',
  family: 'dash → slapda.sh, balderda.sh',
  word: 'ember → ember.dev, ember.app',
  acronym: 'DIY home repair → dhr.co',
  affix: 'getember.com, emberhq.dev',
  short: 'diagnostic → diag.io, dgnstc.co',
};

const EDITORS = {
  kinds: (pop) => {
    const o = opts();
    const on = new Set(o.kinds?.length ? o.kinds : ALL_KINDS);
    pop.append(
      h('h3', {}, 'Kinds of idea'),
      h(
        'div',
        { class: 'choices' },
        ALL_KINDS.map((k) =>
          h(
            'label',
            { class: 'choice' },
            h('input', {
              type: 'checkbox',
              checked: on.has(k),
              onchange: (e) => {
                e.target.checked ? on.add(k) : on.delete(k);
                const list = ALL_KINDS.filter((x) => on.has(x));
                apply({ kinds: list.length === ALL_KINDS.length ? [] : list.length ? list : ['hack'] });
              },
            }),
            h('span', {}, `${KINDS[k].name[0].toUpperCase()}${KINDS[k].name.slice(1)}: ${KINDS[k].title.toLowerCase()}`, h('small', {}, KIND_EXAMPLES[k])),
          ),
        ),
      ),
    );
  },
  wordLen: (pop) => rangeEditor('Word length', 'wordLen', 2, 20, state.mode === 'hacks' ? 'The whole word, extension included: ga.me is 4 letters.' : 'The whole word, extension included.')(pop),
  labelLen: (pop) => rangeEditor(state.mode === 'hacks' ? 'Letters before the dot' : 'Name length', 'labelLen', 1, 20, state.mode === 'hacks' ? 'One-letter names are almost always reserved by the registry; two-letter ones are often premium.' : null)(pop),
  price: (pop) => {
    const o = opts();
    pop.append(
      h('h3', {}, 'Price at Cloudflare'),
      priceSlider('First year under', o.maxPrice, (v) => apply({ maxPrice: v })),
      priceSlider('Renewal under', o.maxRenew, (v) => apply({ maxRenew: v })),
      h('p', { class: 'hint' }, `Cloudflare sells at cost, so these are registry prices. Registries mark some names premium; those cost more and show their price at Cloudflare's checkout.`),
    );
  },
  zipf: (pop) => {
    const o = opts();
    const current = levelFor(o.minZipf).z;
    pop.append(
      h('h3', {}, 'How common should the word be?'),
      h(
        'div',
        { class: 'choices', role: 'radiogroup' },
        LEVELS.map((l) =>
          h(
            'label',
            { class: 'choice' },
            h('input', { type: 'radio', name: 'zipf', value: String(l.z), checked: l.z === current, onchange: () => apply({ minZipf: l.z }) }),
            h('span', {}, l.z ? `${l.name[0].toUpperCase()}${l.name.slice(1)} or more` : 'Any word', h('small', {}, l.eg)),
          ),
        ),
      ),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!o.extras, onchange: (e) => apply({ extras: e.target.checked }) }), 'Also names, places, brands and slang'),
      h('p', { class: 'hint' }, 'Ranked by how often each word appears in books, news and the web (wordfreq).'),
    );
  },
  match: (pop) => {
    const o = opts();
    const field = (label, key, ph) =>
      h(
        'div',
        { class: 'field' },
        h('label', { for: `m-${key}` }, label),
        h('input', { type: 'text', id: `m-${key}`, value: o[key] || '', placeholder: ph, autocapitalize: 'none', spellcheck: 'false', oninput: debounce((e) => apply({ [key]: e.target.value.trim() }), 250) }),
      );
    pop.append(h('h3', {}, 'Spelling'), field('Starts with', 'startsWith', 's'), field('Contains', 'contains', 'ar'), field('Matches a regular expression', 'regex', '^[^aeiou]+ing$'), h('p', { class: 'hint' }, state.mode === 'hacks' ? 'Tested against the whole word: “game”, not “ga.me”.' : 'Tested against the whole word.'));
  },
  tlds: (pop) => {
    pop.classList.add('wide');
    const data = state.data;
    const all = [...data.tlds.values()].filter((t) => !t.tld.includes('.'));
    let filter = '';
    const selected = () => {
      const o = opts();
      return o.tlds == null ? null : new Set(o.tlds);
    };
    const chips = h('div', { class: 'chips', role: 'group', 'aria-label': 'Extensions' });
    const foot = h('span', {});
    const draw = () => {
      const sel = selected();
      const o = opts();
      const shown = all.filter((t) => (!filter || t.tld.includes(filter)) && (o.adult || !t.adult || sel?.has(t.tld)) && (o.restricted || !t.gate || sel?.has(t.tld)));
      chips.replaceChildren(
        ...shown.map((t) =>
          h('button', { type: 'button', class: 'chip', 'aria-pressed': sel == null || sel.has(t.tld) ? 'true' : 'false', title: t.note || null, onclick: () => toggle(t.tld) }, `.${t.tld}`, h('small', {}, fmt(t.reg))),
        ),
        ...o.extraTlds.map((t) => h('button', { type: 'button', class: 'chip other', 'aria-pressed': 'true', title: 'Not sold on Cloudflare: availability only', onclick: () => apply({ extraTlds: o.extraTlds.filter((x) => x !== t) }) || draw() }, `.${t}`, h('small', {}, 'not on Cloudflare'))),
      );
      const n = hackTlds(o).length;
      foot.textContent = `${plural(n, 'extension')} in use. Prices as of ${(data.tlds.meta.generated || '').slice(0, 10)}.`;
    };
    const toggle = (tld) => {
      const o = opts();
      const sel = selected() || new Set(all.filter((t) => passesTld(t, { ...o, mode: 'hacks', tldLen: [1, 30] })).map((t) => t.tld));
      sel.has(tld) ? sel.delete(tld) : sel.add(tld);
      apply({ tlds: [...sel] });
      draw();
    };
    const setTo = (list) => {
      apply({ tlds: list });
      draw();
    };
    const search = h('input', { type: 'search', placeholder: 'Filter extensions', 'aria-label': 'Filter extensions', autocapitalize: 'none', oninput: (e) => ((filter = e.target.value.trim().toLowerCase().replace(/^\./, '')), draw()) });
    const add = h('input', { type: 'text', placeholder: 'art', 'aria-label': 'Add an extension Cloudflare does not sell', autocapitalize: 'none' });
    const addIt = () => {
      const name = add.value.trim().toLowerCase().replace(/^\./, '');
      if (!name) return;
      const t = tldInfo(data, name);
      if (!t) return toast(`.${name} isn't a real extension`);
      const o = opts();
      if (t.cf) setTo([...(selected() || new Set()), t.tld]);
      else apply({ extraTlds: [...new Set([...o.extraTlds, t.tld])] });
      add.value = '';
      draw();
    };
    const o = opts();
    pop.append(
      h('h3', {}, 'Extensions'),
      search,
      h(
        'div',
        { class: 'quick' },
        h('button', { type: 'button', onclick: () => setTo(null) }, 'All'),
        h('button', { type: 'button', onclick: () => setTo(all.filter((t) => t.reg != null && t.reg <= 15).map((t) => t.tld)) }, 'Under $15'),
        h('button', { type: 'button', onclick: () => setTo(all.filter((t) => t.tld.length === 2).map((t) => t.tld)) }, 'Two letters'),
        h('button', { type: 'button', onclick: () => setTo(all.filter((t) => t.tld.length === 3).map((t) => t.tld)) }, 'Three letters'),
        h('button', { type: 'button', onclick: () => setTo([]) }, 'Clear'),
      ),
      chips,
      h('div', { class: 'add-row' }, add, h('button', { type: 'button', class: 'btn', onclick: addIt }, 'Add')),
      h('p', { class: 'hint' }, 'Add one Cloudflare doesn’t sell (like .art) to check it anyway, without a price.'),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!o.adult, onchange: (e) => (apply({ adult: e.target.checked }), draw()) }), 'Include adult extensions'),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!o.restricted, onchange: (e) => (apply({ restricted: e.target.checked }), draw()) }), 'Include ones that need eligibility (.ngo, .ong, .ca)'),
      h('div', { class: 'pop-foot' }, foot, h('button', { type: 'button', class: 'btn primary', onclick: closeEditor }, 'Done')),
    );
    add.addEventListener('keydown', (e) => e.key === 'Enter' && addIt());
    draw();
  },
  tld: (pop) => {
    pop.classList.add('wide');
    const data = state.data;
    const all = [...data.tlds.values()].filter((t) => !t.tld.includes('.') && !t.adult);
    const list = h('div', { class: 'chips' });
    const draw = (f = '') => {
      const cur = opts().tld;
      list.replaceChildren(
        ...all
          .filter((t) => !f || t.tld.includes(f))
          .map((t) => h('button', { type: 'button', class: 'chip', 'aria-pressed': t.tld === cur ? 'true' : 'false', onclick: () => pick(t.tld) }, `.${t.tld}`, h('small', {}, fmt(t.reg)))),
      );
    };
    const pick = (tld) => {
      apply({ tld }, { now: true });
      closeEditor();
    };
    const input = h('input', {
      type: 'search',
      placeholder: 'ing, dev, me… or any real extension',
      'aria-label': 'Extension',
      autocapitalize: 'none',
      oninput: (e) => draw(e.target.value.trim().toLowerCase().replace(/^\./, '')),
      onkeydown: (e) => {
        if (e.key !== 'Enter') return;
        const name = e.target.value.trim().toLowerCase().replace(/^\./, '');
        if (tldInfo(data, name)) pick(name);
        else toast(`.${name} isn't a real extension`);
      },
    });
    pop.append(h('h3', {}, 'Which extension?'), input, list, h('p', { class: 'hint' }, 'Press Enter to use an extension that isn’t listed; it’s checked at its registry, without a price.'));
    draw();
  },
  source: (pop) => {
    const o = opts();
    const opt = (value, title, eg) =>
      h(
        'label',
        { class: 'choice' },
        h('input', {
          type: 'radio',
          name: 'src',
          value,
          checked: o.source === value,
          onchange: () => {
            const extra = value === 'letters' ? { labelLen: [1, 2] } : value === 'words' ? { labelLen: [2, 8] } : value === 'hacks' ? { labelLen: [1, 12] } : {};
            apply({ source: value, ...extra }, { now: true });
          },
        }),
        h('span', {}, title, h('small', {}, eg)),
      );
    pop.append(
      h('h3', {}, 'Where should names come from?'),
      h(
        'div',
        { class: 'choices', role: 'radiogroup' },
        opt('hacks', `Words that end in -${o.tld}`, `the extension finishes the word`),
        opt('words', 'Any word as the name', `ember.${o.tld}, river.${o.tld}`),
        opt('letters', 'Every short letter combo', `aa.${o.tld} … zz.${o.tld}`),
        opt('pattern', 'A pattern', `CVCV → bodo.${o.tld}, kiwi.${o.tld}`),
      ),
    );
  },
  pattern: (pop) => {
    const o = opts();
    pop.append(
      h('h3', {}, 'Pattern'),
      h('input', { type: 'text', value: o.pattern || '', 'aria-label': 'Pattern', autocapitalize: 'none', spellcheck: 'false', oninput: debounce((e) => apply({ pattern: e.target.value.trim() }), 300) }),
      h('div', { class: 'quick' }, ['CVC', 'CVCV', 'CVCC', '??', '???', 'go#'].map((p) => h('button', { type: 'button', onclick: () => apply({ pattern: p }, { now: true }) || closeEditor() }, p))),
      h('p', { class: 'hint' }, 'C consonant, V vowel, ? any letter, # digit, * letter or digit. Anything else is used as typed.'),
    );
  },
};

// ---------- generation + list ----------

function regenerate() {
  cancelRun();
  const o = opts();
  if ((state.mode === 'list' || state.mode === 'ideas') && !String(o.text || '').trim()) {
    state.gen = { items: [], tlds: [], total: 0, warnings: [], options: o };
  } else {
    try {
      state.gen = generate(state.data, { ...o, mode: state.mode, limit: 40000, seed: state.seed });
      state.gen.error = null;
    } catch (err) {
      state.gen = { items: [], tlds: [], total: 0, warnings: [], options: o, error: err.message };
    }
  }
  $('#sort').value = state.gen.options?.sort || o.sort || 'common';
  state.shown = PAGE;
  measure();
  renderList();
  startRun();
}

let ctx2d;
function measure() {
  const list = $('#list');
  const items = state.gen.items.slice(0, Math.max(state.shown * 3, 600));
  ctx2d ||= document.createElement('canvas').getContext('2d');
  const size = parseFloat(getComputedStyle(list).fontSize) || 24;
  ctx2d.font = `700 ${size}px "Atkinson Next", system-ui, sans-serif`;
  let lab = ctx2d.measureText('ww').width;
  let ext = ctx2d.measureText('www').width;
  for (const it of items) {
    lab = Math.max(lab, ctx2d.measureText(it.label).width);
    ext = Math.max(ext, ctx2d.measureText(it.tld).width);
  }
  list.style.setProperty('--labm', `${Math.ceil(lab + 3)}px`);
  list.style.setProperty('--extm', `${Math.ceil(ext + 3)}px`);
}

const visible = (it) => {
  if (state.view === 'all') return true;
  const r = state.res.get(it.domain);
  if (!r) return false;
  if (state.view === 'premium') return r.status === 'premium';
  return isGood(r.status) && r.status !== 'premium';
};

function statusOf(it) {
  const r = state.res.get(it.domain);
  if (!r) return state.run.started && state.run.queued?.has(it.domain) ? 'checking' : 'wait';
  if (r.pending && r.status !== 'likely') return 'checking';
  return r.status;
}

function renderList() {
  const list = $('#list');
  state.rows.clear();
  const frag = [];
  let n = 0;
  const items = state.gen.items;
  for (let i = 0; i < items.length && n < state.shown; i++) {
    if (!visible(items[i])) continue;
    const row = rowEl(items[i], i);
    frag.push(row);
    n++;
  }
  list.replaceChildren(...frag);
  renderEmpty();
  renderTally();
}

function renderEmpty() {
  const list = $('#list');
  const old = $('#empty');
  old?.remove();
  if (list.children.length) return;
  let msg = '';
  const g = state.gen;
  if (g.error) msg = `That didn't work: ${g.error}.`;
  else if (state.mode === 'list' && !g.items.length) msg = 'Type some names above and press Check names.';
  else if (state.mode === 'ideas' && !String(opts().text || '').trim()) msg = 'Type a phrase, some keywords, a brand or initials above, then Find ideas.';
  else if (!g.items.length) msg = state.mode === 'hacks' && !hackTlds(opts()).length ? 'Pick at least one extension.' : 'Nothing matches these settings. Try a wider word length, more extensions or less common words.';
  else if (state.view === 'open') msg = state.run.done ? 'Every one of these is taken. Show All to see them, or widen the search.' : 'Checking. Unregistered names appear here as their answers come in.';
  if (msg) list.after(h('p', { class: 'empty', id: 'empty' }, msg));
}

function rowEl(it, i) {
  const st = statusOf(it);
  const r = state.res.get(it.domain);
  const li = h('li', { class: `row s-${st}`, 'data-i': String(i) });
  const hit = h(
    'button',
    { type: 'button', class: 'hit', 'aria-expanded': 'false', 'aria-label': `${it.domain}, ${statusWords(st)}`, title: it.domain },
    h('span', { class: 'lab' }, it.label),
    h('span', { class: 'dot', 'aria-hidden': 'true' }),
    h('span', { class: 'ext' }, it.tld),
  );
  hit.addEventListener('click', () => toggleDetail(li, it));
  const saved = state.saved.has(it.domain);
  li.append(
    hit,
    h('span', { class: 'info' }, h('span', { class: `state st-${st}` }, stateWord(it, st)), priceEl(it, r), metaEl(it, r, st)),
    h(
      'span',
      { class: 'acts' },
      h('button', { type: 'button', class: 'star', 'aria-pressed': saved ? 'true' : 'false', 'aria-label': `${saved ? 'Unsave' : 'Save'} ${it.domain}`, onclick: (e) => toggleSave(it, e.currentTarget) }, saved ? '★' : '☆'),
      it.cf !== false ? h('a', { class: 'buy', href: cfUrl(it.domain), target: '_blank', rel: 'noopener' }, 'On Cloudflare') : null,
    ),
  );
  state.rows.set(it.domain, li);
  return li;
}

function priceEl(it, r) {
  // A premium name costs the registry's price, which only Cloudflare's checkout shows.
  if (r?.status === 'premium' && !r.price) return h('span', { class: 'price premium-price' }, 'at checkout');
  const p = r?.price || (it.reg != null ? { reg: it.reg, renew: it.renew } : null);
  if (!p) return h('span', { class: 'price' }, '—');
  return h('span', { class: 'price' }, fmt(p.reg), p.renew != null && p.renew !== p.reg ? h('small', {}, `then ${fmt(p.renew)}/yr`) : null);
}

function flags(it, r, st) {
  const out = [];
  if ((st === 'open' || st === 'likely') && it.label.length <= 2) out.push([it.label.length === 1 ? 'usually reserved' : 'likely premium', true]);
  if (it.cf === false) out.push(["not sold on Cloudflare", true]);
  if (it.note) out.push([it.note.replace(/\s*\(.*\)$/, ''), false]);
  if (it.extra) out.push(['name or slang', false]);
  if (r?.cf === 'dashboard-only') out.push(['buy in Cloudflare dashboard', false]);
  return out;
}

function metaEl(it, r, st) {
  // Ideas say where they came from ("hack of dashing", "initials"); hacks say how common the word is.
  const from = it.kind
    ? h('span', { class: 'kind', title: KINDS[it.kind].title }, KINDS[it.kind].name)
    : it.word && it.z != null
      ? commonness(it.z)
      : null;
  return h('span', { class: 'meta' }, from, flags(it, r, st).map(([t, warn]) => h('em', { class: `flag${warn ? ' warn' : ''}` }, t)));
}

const STATUS_WORDS = {
  wait: 'not checked yet',
  checking: 'checking…',
  likely: 'probably unregistered',
  open: 'unregistered',
  available: 'available',
  premium: 'premium',
  reserved: 'reserved',
  taken: 'taken',
  blocked: 'closed to new names',
  unknown: 'couldn’t check',
};
const statusWords = (st) => STATUS_WORDS[st] || st;

/** The word shown on the row: a DNS-only answer still waiting on its registry says so. */
function stateWord(it, st) {
  if (st === 'likely' && state.res.get(it.domain)?.pending) return 'asking registry…';
  return statusWords(st);
}

function updateRow(it) {
  const old = state.rows.get(it.domain);
  if (!old) return;
  const fresh = rowEl(it, Number(old.dataset.i));
  if (old.classList.contains('is-open')) {
    fresh.classList.add('is-open');
    fresh.querySelector('.hit').setAttribute('aria-expanded', 'true');
    fresh.append(detailEl(it));
  }
  const hadFocus = old.contains(document.activeElement) ? document.activeElement.className : null;
  old.replaceWith(fresh);
  if (hadFocus) fresh.querySelector(`.${hadFocus.split(' ')[0]}`)?.focus({ preventScroll: true });
}

function placeRow(it, i) {
  const list = $('#list');
  if (state.rows.has(it.domain)) return updateRow(it);
  // Insert in sort order among the rendered rows; stay within the page size.
  let before = null;
  for (const el of list.children) {
    if (Number(el.dataset.i) > i) {
      before = el;
      break;
    }
  }
  if (!before && list.children.length >= state.shown) return renderMore();
  list.insertBefore(rowEl(it, i), before);
  while (list.children.length > state.shown) {
    const last = list.lastElementChild;
    state.rows.delete(state.gen.items[Number(last.dataset.i)]?.domain);
    last.remove();
  }
  renderEmpty();
}

function dropRow(it) {
  const el = state.rows.get(it.domain);
  if (!el) return;
  if (el.classList.contains('is-open') || el.contains(document.activeElement)) return updateRow(it);
  el.remove();
  state.rows.delete(it.domain);
}

function onResult(it, i, r) {
  const prev = state.res.get(it.domain);
  if (prev && !prev.pending && r.pending) return; // late partial after the final answer
  state.res.set(it.domain, r);
  if (visible(it)) placeRow(it, i);
  else dropRow(it);
  scheduleTally();
}

function toggleDetail(li, it) {
  const open = li.classList.toggle('is-open');
  li.querySelector('.hit').setAttribute('aria-expanded', String(open));
  li.querySelector('.detail')?.remove();
  if (open) li.append(detailEl(it));
}

function detailEl(it) {
  const r = state.res.get(it.domain);
  const st = statusOf(it);
  const d = it.domain;
  const lines = {
    wait: `${d} hasn't been checked yet.`,
    checking: `Checking ${d} now.`,
    likely: `${d} has no DNS records, so it's probably unregistered. Its registry hasn't confirmed yet.`,
    open: `Nobody has registered ${d}: its registry has no record of it. The registry can still price it as premium or hold it back. Cloudflare's search page can show the standard price for a premium name; the price in your signed-in cart is the real one.`,
    available: `Cloudflare can register ${d} right now.`,
    premium: `${d} is available at a premium price set by the registry, the same at every registrar. Your signed-in Cloudflare cart shows it.`,
    reserved: `${d} isn't registered, but the registry won't sell it.`,
    taken: `${d} is registered.`,
    blocked: `The .${it.tld} registry isn't taking new registrations.`,
    unknown: `The lookups for ${d} failed${r?.note ? ` (${r.note})` : ''}. They run again next time.`,
  };
  const t = tldInfo(state.data, it.tld);
  const p = r?.price || (it.reg != null ? { reg: it.reg, renew: it.renew } : null);
  const priceLine = p
    ? `${fmt(p.reg)} the first year${p.renew !== p.reg ? `, then ${fmt(p.renew)} a year` : ` and ${fmt(p.renew)} a year after`}${r?.price ? ', quoted live by Cloudflare.' : ` (Cloudflare's standard .${it.tld} price).`}`
    : `.${it.tld} isn't sold on Cloudflare.`;
  const via = r && r.status !== 'checking' ? { dns: 'from DNS', rdap: `from the registry (${t?.rdap ? new URL(t.rdap).host : 'RDAP'})`, cloudflare: "from Cloudflare's registrar" }[String(r.via).split('+')[0]] : null;
  const wordLine = it.word ? `${it.word}: ${commonness(it.z)} word (Zipf ${(it.z / 10).toFixed(1)}).` : null;
  const links = [
    it.cf !== false ? h('a', { href: cfUrl(d), target: '_blank', rel: 'noopener' }, 'Open on Cloudflare') : null,
    t?.rdap ? h('a', { href: `${t.rdap}domain/${d}`, target: '_blank', rel: 'noopener' }, 'Registry record') : null,
    h('a', { href: `https://lookup.icann.org/en/lookup?name=${encodeURIComponent(d)}`, target: '_blank', rel: 'noopener' }, 'ICANN lookup'),
    h('button', { type: 'button', class: 'linkish', onclick: () => copy(d) }, 'Copy name'),
    r && !r.pending ? h('button', { type: 'button', class: 'linkish', onclick: () => recheck(it) }, 'Check again') : null,
  ];
  return h('div', { class: 'detail' }, h('p', {}, h('strong', {}, lines[st] || st), via ? ` Answer ${via}.` : ''), h('p', {}, priceLine), wordLine ? h('p', {}, wordLine) : null, h('div', { class: 'links' }, links));
}

async function recheck(it) {
  const i = state.gen.items.indexOf(it);
  state.res.delete(it.domain);
  updateRow(it);
  const r = await state.checker.check(it.domain, { fresh: true }).catch(() => null);
  if (r) onResult(it, i, r);
}

// ---------- the check runner ----------

function startRun() {
  const items = state.gen.items;
  state.run = { id: (state.run.id || 0) + 1, next: 0, inflight: 0, started: 0, settled: 0, budget: state.mode === 'list' ? Infinity : state.checkMode === 'cloudflare' ? AUTO_CHECKS * 5 : state.data.cf ? AUTO_CHECKS * 3 : AUTO_CHECKS, paused: false, done: !items.length, queued: new Set() };
  pump();
  renderTally();
}

function pump() {
  const run = state.run;
  const items = state.gen.items;
  while (!run.paused && run.inflight < 400 && run.next < items.length && run.started < run.budget) {
    const i = run.next++;
    const it = items[i];
    const known = state.res.get(it.domain);
    run.started++;
    if (known && !known.pending) {
      run.settled++;
      continue;
    }
    run.inflight++;
    run.queued.add(it.domain);
    if (state.rows.has(it.domain)) updateRow(it);
    state.checker
      .check(it.domain, { onPartial: (p) => run === state.run && onResult(it, i, { ...p, pending: true }) })
      .then((r) => run === state.run && onResult(it, i, r))
      .catch(() => {})
      .finally(() => {
        if (run !== state.run) return;
        run.inflight--;
        run.settled++;
        run.queued.delete(it.domain);
        const last = state.res.get(it.domain);
        if (!last || last.pending) {
          // Failed without a final answer: keep the row honest rather than "checking" forever.
          onResult(it, i, last ? { ...last, pending: false, note: 'the registry lookup failed' } : { domain: it.domain, status: 'unknown', note: 'lookup failed' });
        }
        pump();
      });
  }
  run.done = run.inflight === 0 && (run.next >= items.length || run.started >= run.budget);
  scheduleTally();
}

function cancelRun() {
  state.run.paused = true;
  state.checker?.cancel();
}

let tallyQueued = false;
function scheduleTally() {
  if (tallyQueued) return;
  tallyQueued = true;
  requestAnimationFrame(() => {
    tallyQueued = false;
    renderTally();
    renderMore();
    renderEmpty();
  });
}

function renderTally() {
  const tally = $('#tally');
  const g = state.gen;
  if (!g) return;
  tally.hidden = false;
  const run = state.run;
  const items = g.items;
  const total = items.length;
  let good = 0;
  let answered = 0;
  let confirming = 0;
  let taken = 0;
  let premium = 0;
  let avail = 0;
  for (const it of items) {
    const r = state.res.get(it.domain);
    if (!r) continue;
    answered++;
    if (r.status === 'premium') premium++;
    else if (isGood(r.status)) good++;
    if (r.status === 'available') avail++;
    if (r.pending) confirming++;
    if (r.status === 'taken') taken++;
  }
  const count = $('#count');
  const cfLive = state.checkMode === 'cloudflare';
  const snap = state.data.cf;
  const knowsPremium = cfLive || !!snap;
  const waiting = confirming ? ` Registries are still confirming ${confirming.toLocaleString()}.` : '';
  // Cloudflare-confirmed names (live, or in the snapshot) are "available"; the rest are only
  // known to be unregistered, so their price isn't confirmed.
  const unconfirmed = good - avail;
  const strong = h('strong', {}, plural(cfLive || (snap && avail) ? avail || good : good, 'name'));
  const what = cfLive
    ? 'available at the standard price'
    : snap && avail
      ? `available at the standard price${unconfirmed ? `, plus ${unconfirmed.toLocaleString()} unregistered (price not confirmed)` : ''}`
      : 'look unregistered';
  const extra = `${taken.toLocaleString()} taken${knowsPremium ? `, ${premium.toLocaleString()} premium` : ''}`;
  if (!total) count.textContent = '';
  else if (answered >= total) count.replaceChildren(strong, ` ${what}, out of ${total.toLocaleString()}: ${extra}.${waiting}`);
  else count.replaceChildren(strong, ` ${what} so far. Checked ${answered.toLocaleString()} of ${total.toLocaleString()}: ${extra}${run.paused ? ', paused' : ''}.${waiting}`);
  const seg = $('.seg button[data-view="open"]');
  seg.textContent = knowsPremium ? 'Buyable' : 'Unregistered';
  $('.seg button[data-view="premium"]').hidden = !knowsPremium;
  if (cfLive) $('#legend-open').replaceChildren(h('span', { class: 'dot s-open' }), 'Available: Cloudflare can register it now at the price shown (checked live).');
  $('#caveat').textContent = cfLive
    ? 'Checked live with Cloudflare: “available” names cost the price shown. Premium names are marked; Cloudflare only reveals their price in your signed-in cart.'
    : snap
      ? `Premium names come from a Cloudflare check on ${snap.checked}. Cloudflare doesn’t publish premium prices anywhere but its checkout: add one to your signed-in cart to see it.`
      : 'Unregistered isn’t the same as cheap. Registries charge premium prices for many short or common names, and only your signed-in Cloudflare cart shows them.';
  const btn = $('#run-toggle');
  btn.hidden = !total || run.done;
  btn.textContent = run.paused ? 'Resume' : 'Pause';
  $('#bar').style.width = `${total ? Math.min(100, Math.round((answered / total) * 100)) : 0}%`;
  $$('.seg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === state.view)));
  $('#sort option[value=input]').hidden = state.mode !== 'list';
}

function renderMore() {
  const more = $('#more');
  const g = state.gen;
  if (!g) return;
  const list = $('#list');
  const run = state.run;
  const kids = [];
  let remaining = 0;
  if (list.children.length >= state.shown) {
    const lastI = Number(list.lastElementChild?.dataset.i ?? -1);
    for (let i = lastI + 1; i < g.items.length; i++) if (visible(g.items[i])) remaining++;
  }
  if (remaining) kids.push(h('button', { type: 'button', class: 'btn', id: 'show-more', onclick: showMore }, `Show ${Math.min(PAGE, remaining)} more`), ` ${remaining.toLocaleString()} more ready.`);
  if (run.done && run.started >= run.budget && run.next < g.items.length) {
    kids.push(
      h(
        'button',
        {
          type: 'button',
          class: 'btn',
          onclick: () => {
            run.budget += AUTO_CHECKS;
            run.done = false;
            pump();
          },
        },
        `Check ${Math.min(AUTO_CHECKS, g.items.length - run.next).toLocaleString()} more names`,
      ),
    );
  }
  more.replaceChildren(...kids);
}

function showMore() {
  state.shown += PAGE;
  measure();
  renderList();
}

// ---------- saved names ----------

function toggleSave(it, btn) {
  if (state.saved.has(it.domain)) state.saved.delete(it.domain);
  else state.saved.set(it.domain, { domain: it.domain, label: it.label, tld: it.tld, reg: it.reg, renew: it.renew, cf: it.cf, at: Date.now() });
  storeSaved();
  const on = state.saved.has(it.domain);
  btn.setAttribute('aria-pressed', String(on));
  btn.setAttribute('aria-label', `${on ? 'Unsave' : 'Save'} ${it.domain}`);
  btn.textContent = on ? '★' : '☆';
}

function renderSavedPill() {
  const pill = $('#saved-pill');
  const n = state.saved.size;
  pill.hidden = n === 0;
  pill.textContent = `★ ${n} saved`;
}

function openSaved() {
  const sheet = $('#sheet');
  const items = [...state.saved.values()].sort((a, b) => b.at - a.at);
  const lines = items.map((s) => {
    const r = state.res.get(s.domain);
    const st = r ? (r.pending && r.status !== 'likely' ? 'checking' : r.status) : 'wait';
    return h(
      'li',
      {},
      h('span', { class: 'saved-name' }, s.label, h('span', { class: `dot s-${st}`, role: 'img', 'aria-label': statusWords(st) }), s.tld),
      h('span', { class: 'price' }, s.reg != null ? fmt(s.reg) : '—'),
      h(
        'span',
        { class: 'row-actions' },
        s.cf !== false ? h('a', { href: cfUrl(s.domain), target: '_blank', rel: 'noopener' }, 'On Cloudflare') : null,
        h(
          'button',
          {
            type: 'button',
            class: 'linkish',
            onclick: () => {
              state.saved.delete(s.domain);
              storeSaved();
              const row = state.rows.get(s.domain);
              if (row) updateRow(state.gen.items[Number(row.dataset.i)]);
              openSaved();
            },
          },
          'Remove',
        ),
      ),
    );
  });
  sheet.replaceChildren(
    h('h2', { id: 'sheet-title' }, 'Saved names'),
    items.length ? h('ul', {}, lines) : h('p', { class: 'empty' }, 'Nothing saved. Tap ☆ on a name to keep it here.'),
    h(
      'div',
      { class: 'row-actions' },
      items.length ? h('button', { type: 'button', class: 'btn', onclick: () => copy(items.map((s) => s.domain).join('\n')) }, 'Copy all') : null,
      items.length
        ? h(
            'button',
            {
              type: 'button',
              class: 'btn',
              onclick: async () => {
                await Promise.all(items.map((s) => state.checker.check(s.domain, { fresh: true }).then((r) => state.res.set(s.domain, r)).catch(() => {})));
                openSaved();
              },
            },
            'Check them again',
          )
        : null,
      h('button', { type: 'button', class: 'btn primary', onclick: closeSaved }, 'Close'),
    ),
  );
  sheet.hidden = false;
  sheet.querySelector('button')?.focus();
}

function closeSaved() {
  $('#sheet').hidden = true;
  $('#saved-pill').focus();
}

// ---------- small helpers ----------

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = h('textarea', {}, text);
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast('Copied');
}

let toastTimer;
function toast(msg) {
  $('.toast')?.remove();
  const el = h('div', { class: 'toast', role: 'status' }, msg);
  document.body.append(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), 1800);
}

// ---------- wiring ----------

function setMode(mode) {
  if (state.mode === mode) return;
  closeEditor();
  state.mode = mode;
  $$('.modes button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === mode)));
  writeURL();
  renderAsk();
  regenerate();
  if (mode === 'list') $('#paste')?.focus();
}

function wire() {
  $$('.modes button').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
  $$('.seg button').forEach((b) =>
    b.addEventListener('click', () => {
      state.view = b.dataset.view;
      writeURL();
      renderList();
    }),
  );
  $('#sort').addEventListener('change', (e) => {
    if (e.target.value === 'random') state.seed = (Date.now() & 0x7fffffff) || 1;
    setOpt({ sort: e.target.value });
    regenerate();
  });
  $('#run-toggle').addEventListener('click', () => {
    const run = state.run;
    run.paused = !run.paused;
    if (!run.paused) pump();
    renderTally();
  });
  $('#saved-pill').addEventListener('click', openSaved);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('#sheet').hidden) closeSaved();
    else closeEditor();
  });
  document.addEventListener('pointerdown', (e) => {
    if (state.editing && !e.target.closest('#pop') && !e.target.closest('.tok')) closeEditor();
  });
  addEventListener(
    'resize',
    debounce(() => {
      measure();
      placePop();
    }, 150),
  );
  const io = new IntersectionObserver((entries) => {
    if (entries.some((en) => en.isIntersecting) && $('#show-more')) showMore();
  });
  io.observe($('#more'));
}

async function main() {
  readURL();
  $$('.modes button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === state.mode)));
  wire();
  renderSavedPill();
  try {
    const [data] = await Promise.all([loadAll(), document.fonts?.load('700 24px "Atkinson Next"').catch(() => {})]);
    state.data = data;
    const { checker, mode } = await makeChecker(data);
    state.checker = checker;
    state.checkMode = mode;
  } catch (err) {
    $('#ask').replaceChildren(h('p', { class: 'lead' }, `The word list didn't load (${err.message}). Reload the page to try again.`));
    return;
  }
  const g = state.data.tlds.meta.generated;
  if (g) $('#price-date').textContent = `as of ${g.slice(0, 10)} `;
  renderAsk();
  regenerate();
}

main();
