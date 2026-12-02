// node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadData } from '../src/node/env.js';
import { generate, expandPattern, normalize } from '../src/core/search.js';
import { createChecker, HostGate, batcher, STATUS } from '../src/core/check.js';
import { splitDomain, tldInfo } from '../src/core/tlds.js';

const data = await loadData();

test('word list loads with frequencies', () => {
  assert.ok(data.words.size > 90000);
  const i = data.words.index.get('gist');
  assert.ok(i != null, 'gist is a word');
  assert.ok(data.words.zipf[i] >= 30 && data.words.zipf[i] <= 36, 'gist is "common"');
});

test('hacks: the extension finishes the word', () => {
  const r = generate(data, { mode: 'hacks', wordLen: [5, 5], tlds: ['ing'], minZipf: 3 });
  const names = r.items.map((x) => x.domain);
  for (const d of ['br.ing', 'th.ing', 'sw.ing', 'st.ing']) assert.ok(names.includes(d), d);
  for (const it of r.items) {
    assert.equal(it.label + it.tld, it.word);
    assert.equal(it.word.length, 5);
  }
});

test('hacks: price, label length and eligibility gates', () => {
  const cheap = generate(data, { mode: 'hacks', wordLen: [4, 7], maxPrice: 11 });
  assert.ok(cheap.items.every((x) => x.reg <= 11));
  const lab = generate(data, { mode: 'hacks', wordLen: [4, 7], labelLen: [2, 2], tlds: ['ing', 'me'] });
  assert.ok(lab.items.every((x) => x.label.length === 2));
  const gated = generate(data, { mode: 'hacks', wordLen: [4, 6] });
  assert.ok(!gated.tlds.some((t) => t.tld === 'ngo' || t.tld === 'ca'), '.ngo/.ca hidden by default');
  assert.ok(gated.tlds.some((t) => t.tld === 'us'), '.us shown');
  const named = generate(data, { mode: 'hacks', wordLen: [4, 6], tlds: ['ngo'] });
  assert.ok(named.tlds.some((t) => t.tld === 'ngo'), 'naming .ngo explicitly includes it');
  const none = generate(data, { mode: 'hacks', tlds: [] });
  assert.equal(none.items.length, 0, '[] means no extensions');
});

test('hacks: extensions Cloudflare does not sell can be added', () => {
  const r = generate(data, { mode: 'hacks', wordLen: [5, 5], tlds: ['ing'], extraTlds: ['ly'], minZipf: 4 });
  const early = r.items.find((x) => x.domain === 'ear.ly');
  assert.ok(early, 'ear.ly found');
  assert.equal(early.cf, false);
  assert.equal(early.reg, null);
});

test('browse: sources', () => {
  const words = generate(data, { mode: 'browse', tld: 'dev', source: 'words', labelLen: [4, 4], minZipf: 5 });
  assert.ok(words.items.length > 10 && words.items.every((x) => x.label.length === 4 && x.tld === 'dev'));
  const letters = generate(data, { mode: 'browse', tld: 'ing', source: 'letters', labelLen: [2, 2] });
  assert.equal(letters.total, 676);
  assert.deepEqual(expandPattern('CV').length, 21 * 5);
  assert.ok(expandPattern('?ing').includes('sing'));
  assert.throws(() => expandPattern('C!'));
});

test('list: domains and bare words', () => {
  const r = generate(data, { mode: 'list', text: 'br.ing, early foo.co.uk nonsense!' });
  const names = r.items.map((x) => x.domain);
  assert.deepEqual(names.slice(0, 2), ['br.ing', 'ear.ly']);
  assert.ok(names.includes('foo.co.uk'));
  assert.ok(r.warnings.some((w) => w.includes('nonsense')));
});

test('ideas: phrases, splits, families, initials', () => {
  const dc = generate(data, { mode: 'ideas', text: 'diagnostic code' });
  const names = new Map(dc.items.map((i) => [i.domain, i.kind]));
  assert.equal(names.get('diagnostic.codes'), 'split');
  assert.equal(names.get('cod.ing'), 'hack', 'a form of the word (coding) as a hack');
  assert.equal(names.get('diagnosticcode.com'), 'word');
  assert.equal(names.get('dc.com'), 'acronym');
  assert.equal(dc.options.sort, 'best');
  assert.ok(dc.items.findIndex((i) => i.domain === 'diagnostic.codes') < 10, 'the split ranks near the top');

  const home = generate(data, { mode: 'ideas', text: 'DIY home repair' });
  const hn = new Set(home.items.map((i) => i.domain));
  for (const d of ['home.repair', 'ho.me', 'dhr.co', 'home.work']) assert.ok(hn.has(d), d);

  const caps = generate(data, { mode: 'ideas', text: 'NCE', kinds: ['acronym'] });
  assert.ok(caps.items.length > 50 && caps.items.every((i) => i.kind === 'acronym' && i.label === 'nce'));

  const only = generate(data, { mode: 'ideas', text: 'dash', kinds: ['family'] });
  assert.ok(only.items.some((i) => i.domain === 'slapda.sh') && only.items.every((i) => i.kind === 'family'));

  assert.equal(generate(data, { mode: 'ideas', text: '   ' }).items.length, 0);
});

test('sorts: best-known extensions, easiest to say, stable shuffle', async () => {
  const { tldRank } = await import('../src/core/rank.js');
  const r = generate(data, { mode: 'hacks', wordLen: [4, 5], sort: 'popular' });
  const ranks = r.items.map((i) => tldRank(i.tld));
  assert.ok(ranks.every((x, i) => i === 0 || ranks[i - 1] <= x), 'best-known extensions first');
  assert.equal(r.items[0].tld, 'co');
  const say = generate(data, { mode: 'list', text: 'xqzt.com sling.com', sort: 'say' });
  assert.equal(say.items[0].domain, 'sling.com');
  const a = generate(data, { mode: 'hacks', wordLen: [5, 5], sort: 'random', seed: 42 }).items.map((i) => i.domain);
  const b = generate(data, { mode: 'hacks', wordLen: [5, 5], sort: 'random', seed: 42 }).items.map((i) => i.domain);
  const c = generate(data, { mode: 'hacks', wordLen: [5, 5], sort: 'random', seed: 7 }).items.map((i) => i.domain);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
});

test('splitDomain prefers known two-level suffixes', () => {
  assert.deepEqual(splitDomain(data, 'example.co.uk'), { domain: 'example.co.uk', label: 'example', tld: 'co.uk' });
  assert.equal(splitDomain(data, 'br.ing').tld, 'ing');
  assert.equal(tldInfo(data, 'notarealtld'), null);
});

test('normalize: ranges and lists from strings', () => {
  const o = normalize({ wordLen: '6-4', tlds: '.ing, art', maxPrice: '' });
  assert.deepEqual(o.wordLen, [4, 6]);
  assert.deepEqual(o.tlds, ['ing', 'art']);
  assert.equal(o.maxPrice, null);
});

// ---------- checker, with fake DNS / RDAP / Cloudflare ----------

function fakeEnv({ delegated = [], registered = [], cfRows = null }) {
  const calls = { dns: 0, rdap: 0, cf: 0 };
  const fetch = async (url) => {
    calls.rdap++;
    const name = url.split('/domain/')[1];
    return { status: registered.includes(name) ? 200 : 404, headers: { get: () => null } };
  };
  const checker = createChecker({
    dns: async (d) => (calls.dns++, delegated.includes(d) ? 'delegated' : 'nxdomain'),
    rdapBase: () => 'https://rdap.example/',
    split: (d) => splitDomain(data, d),
    fetch,
    cf: cfRows ? { check: async (d) => (calls.cf++, cfRows[d] || null) } : null,
  });
  return { checker, calls };
}

test('checker: DNS delegation means taken without asking RDAP', async () => {
  const { checker, calls } = fakeEnv({ delegated: ['google.ing'] });
  const r = await checker.check('google.ing');
  assert.equal(r.status, STATUS.TAKEN);
  assert.equal(calls.rdap, 0);
});

test('checker: NXDOMAIN then RDAP decides, with a partial answer first', async () => {
  const { checker } = fakeEnv({ registered: ['held.ing'] });
  const partials = [];
  const open = await checker.check('br.ing', { onPartial: (p) => partials.push(p) });
  assert.equal(open.status, STATUS.OPEN);
  assert.equal(partials[0].status, STATUS.LIKELY);
  const held = await checker.check('held.ing');
  assert.equal(held.status, STATUS.TAKEN, 'registered without DNS is still taken');
});

test('checker: Cloudflare answers map to statuses', async () => {
  const { checker } = fakeEnv({
    registered: ['gone.dev'],
    delegated: ['gone.dev'],
    cfRows: {
      'free.dev': { name: 'free.dev', registrable: true, tier: 'standard', pricing: { currency: 'USD', registration_cost: '10.11', renewal_cost: '12.20' } },
      'fancy.dev': { name: 'fancy.dev', registrable: false, reason: 'domain_premium', tier: 'premium' },
      'kept.dev': { name: 'kept.dev', registrable: false, reason: 'domain_unavailable' },
      'gone.dev': { name: 'gone.dev', registrable: false, reason: 'domain_unavailable' },
      'later.art': { name: 'later.art', registrable: false, reason: 'extension_not_supported' },
    },
  });
  const free = await checker.check('free.dev');
  assert.equal(free.status, STATUS.AVAILABLE);
  assert.deepEqual(free.price, { reg: 10.11, renew: 12.2, currency: 'USD' });
  assert.equal((await checker.check('fancy.dev')).status, STATUS.PREMIUM);
  assert.equal((await checker.check('kept.dev')).status, STATUS.RESERVED, 'unregistered but unavailable = reserved');
  assert.equal((await checker.check('gone.dev')).status, STATUS.TAKEN);
  const art = await checker.check('later.art');
  assert.equal(art.status, STATUS.OPEN);
  assert.equal(art.cf, 'not-sold');
});

test('checker: cancel rejects queued work', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const checker = createChecker({
    dns: async () => (await gate, 'nxdomain'),
    rdapBase: () => null,
    split: (d) => splitDomain(data, d),
    dnsConcurrency: 1,
  });
  const first = checker.check('a.ing');
  const second = checker.check('b.ing');
  checker.cancel();
  release();
  await assert.rejects(second, /cancelled/);
  await assert.rejects(first, /cancelled/);
});

test('checker: a registry that keeps refusing is rested; names fall back to DNS-only "likely"', async () => {
  let requests = 0;
  const checker = createChecker({
    dns: async () => 'nxdomain',
    rdapBase: () => 'https://rdap.quota.example/',
    split: (d) => splitDomain(data, d),
    fetch: async () => (requests++, { status: 403, headers: { get: () => null } }),
    presets: { 'rdap.quota.example': { capacity: 50, rate: 1000, concurrency: 4 } },
    backoffMs: 1,
  });
  const results = await Promise.all(['ab.us', 'cd.us', 'ef.us', 'gh.us', 'ij.us'].map((d) => checker.check(d)));
  assert.ok(results.every((r) => r.status === STATUS.LIKELY && /rate-limiting/.test(r.note)), JSON.stringify(results[0]));
  assert.ok(requests <= 8, `stopped asking after repeated refusals (${requests} requests)`);
  const later = await checker.check('kl.us');
  assert.equal(later.status, STATUS.LIKELY);
  assert.ok(requests <= 8, 'a rested registry is not asked again');
});

test('checker: a Cloudflare snapshot marks premium and held-back names without asking the registry', async () => {
  const { parseSnapshot } = await import('../src/core/snapshot.js');
  const snapshot = parseSnapshot({ checked: '2026-12-02', premium: { ing: 'be th' }, unavailable: { ing: 'k' } });
  let rdapCalls = 0;
  const checker = createChecker({
    dns: async (d) => (d === 'go.ing' ? 'delegated' : 'nxdomain'),
    rdapBase: () => 'https://rdap.example/',
    split: (d) => splitDomain(data, d),
    fetch: async () => (rdapCalls++, { status: 404, headers: { get: () => null } }),
    snapshot,
  });
  assert.equal((await checker.check('be.ing')).status, STATUS.PREMIUM);
  assert.equal((await checker.check('k.ing')).status, STATUS.RESERVED);
  assert.equal(rdapCalls, 0, 'no registry lookups for snapshot names');
  assert.equal((await checker.check('go.ing')).status, STATUS.TAKEN, 'DNS still wins: registered since the snapshot');
  assert.equal((await checker.check('zz.ing')).status, STATUS.OPEN);
  assert.equal(rdapCalls, 1);
});

test('HostGate: first come, first served within the rate', async () => {
  const g = new HostGate({ capacity: 2, rate: 20, concurrency: 1 });
  const order = [];
  await Promise.all(
    [1, 2, 3, 4].map(async (n) => {
      await g.acquire();
      order.push(n);
      await new Promise((r) => setTimeout(r, 5));
      g.release();
    }),
  );
  assert.deepEqual(order, [1, 2, 3, 4]);
});

test('batcher groups calls', async () => {
  const sizes = [];
  const one = batcher(async (names) => (sizes.push(names.length), names.map((n) => ({ name: n, ok: true }))), { size: 3, wait: 5 });
  const out = await Promise.all(['a', 'b', 'c', 'd'].map(one));
  assert.equal(out.length, 4);
  assert.deepEqual(sizes, [3, 1]);
});
