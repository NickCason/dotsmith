// Manual smoke run against the live internet: node scripts/smoke.mjs
import { loadData, nodeChecker, checkAll } from '../src/node/env.js';
import { generate } from '../src/core/search.js';

const t0 = Date.now();
const data = await loadData();
console.log('load ms', Date.now() - t0, 'words', data.words.size, 'tlds', data.tlds.size);

let t1 = Date.now();
const r = generate(data, { mode: 'hacks', wordLen: [4, 5], maxPrice: 250 });
console.log('hacks 4-5:', r.total, 'in', Date.now() - t1, 'ms; tlds', r.tlds.length);
console.log(r.items.slice(0, 25).map((i) => `${i.domain}($${i.reg},z${i.z})`).join(' '));

const l = generate(data, { mode: 'list', text: 'br.ing th.ing ga.me ta.co early gaming' });
console.log('list:', l.items.map((i) => `${i.domain}${i.cf ? '' : '[not CF]'}`).join(' '), l.warnings);

const b = generate(data, { mode: 'browse', tld: 'ing', source: 'hacks', wordLen: [4, 6] });
console.log('browse .ing hacks 4-6:', b.total, b.items.slice(0, 20).map((i) => i.domain).join(' '));

const { checker, cf } = await nodeChecker({ useCache: false });
console.log('cf config:', cf ? 'yes' : 'none');
t1 = Date.now();
const names = ['br.ing', 'google.ing', 'th.ing', 'k.ing', 'google.com', 'zzqxv-dotsmith.com', 'ta.co', 'ga.me'];
const { results } = await checkAll(checker, names, { budgetMs: 30000 });
for (const x of results) console.log(x ? `${x.domain.padEnd(22)} ${x.status.padEnd(9)} via ${x.via}${x.note ? ' - ' + x.note : ''}` : 'null');
console.log('check ms', Date.now() - t1);
