// Browser wiring: load the data files, pick a checker (in-browser DNS-over-HTTPS + RDAP,
// or the local `dotsmith serve` API when the page is served by it), persist results.

import { parseWords } from './core/words.js';
import { parseTlds, parseRdap, splitDomain, tldInfo, rdapGroup } from './core/tlds.js';
import { createChecker, dohLookup, memoryCache } from './core/check.js';
import { parseSnapshot } from './core/snapshot.js';

async function get(url, as = 'text') {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return as === 'json' ? res.json() : res.text();
}

export async function loadAll() {
  const [w, t, r, c] = await Promise.all([
    get('./data/words.dat'),
    get('./data/tlds.json', 'json'),
    get('./data/rdap.json', 'json'),
    get('./data/cf-status.json', 'json').catch(() => null), // optional
  ]);
  return { words: parseWords(w), tlds: parseTlds(t), rdap: parseRdap(r), cf: parseSnapshot(c) };
}

const CACHE_KEY = 'dotsmith.results.v2';

function persistentCache() {
  const cache = memoryCache(12000);
  try {
    cache.load(JSON.parse(localStorage.getItem(CACHE_KEY) || '{}'));
  } catch {}
  let timer = null;
  const save = () => {
    timer = null;
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(cache.dump()));
    } catch {
      // Storage full or blocked: keep working from memory.
    }
  };
  const set = cache.set;
  cache.set = (k, v) => {
    set(k, v);
    if (!timer) timer = setTimeout(save, 3000);
  };
  addEventListener('pagehide', () => timer && save());
  return cache;
}

/**
 * @returns {Promise<{checker, mode: 'browser'|'server'|'cloudflare'}>}
 */
export async function makeChecker(data) {
  let server = null;
  try {
    const res = await fetch('./api/config', { cache: 'no-store' });
    if (res.ok && (res.headers.get('content-type') || '').includes('json')) server = await res.json();
  } catch {}
  if (server?.server) return { checker: remoteChecker(), mode: server.cloudflareLive ? 'cloudflare' : 'server' };

  const checker = createChecker({
    dns: dohLookup(fetch),
    rdapBase: (tld) => tldInfo(data, tld)?.rdap || null,
    gateKey: (host) => rdapGroup(data, host),
    split: (d) => splitDomain(data, d),
    cache: persistentCache(),
    snapshot: data.cf,
  });
  return { checker, mode: 'browser' };
}

/**
 * Same interface as createChecker(), backed by POST ./api/check on the dotsmith server.
 * The server streams one JSON line per answer (DNS partials first, then finals). Each
 * request carries a run number; a newer run makes the server drop the older run's queue.
 */
function remoteChecker() {
  let run = Date.now();
  let queue = [];
  let timer = null;
  const waiting = new Map();
  const controllers = new Set();

  const deliver = (r) => {
    const w = waiting.get(r.domain);
    if (!w) return;
    if (r.pending) return w.onPartial?.(r);
    waiting.delete(r.domain);
    r.cancelled ? w.reject(new Error('cancelled')) : w.resolve(r);
  };

  function flush() {
    timer = null;
    const batch = queue.splice(0, 40);
    if (queue.length) timer = setTimeout(flush, 0);
    if (!batch.length) return;
    const ctl = new AbortController();
    controllers.add(ctl);
    const mine = run;
    fetch('./api/check', { method: 'POST', headers: { 'content-type': 'application/json', 'x-dotsmith-run': String(mine) }, body: JSON.stringify({ domains: batch }), signal: ctl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`server HTTP ${res.status}`);
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (line) deliver(JSON.parse(line));
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        controllers.delete(ctl);
        for (const d of batch) {
          const w = waiting.get(d);
          if (w && w.run === mine) {
            waiting.delete(d);
            w.reject(new Error('no answer from the server'));
          }
        }
      });
  }

  return {
    check(domain, { onPartial } = {}) {
      if (waiting.has(domain)) return waiting.get(domain).promise;
      let entry;
      const promise = new Promise((resolve, reject) => {
        entry = { resolve, reject, onPartial, run };
      });
      entry.promise = promise;
      waiting.set(domain, entry);
      queue.push(domain);
      if (!timer) timer = setTimeout(flush, 30);
      return promise;
    },
    cancel() {
      run++;
      clearTimeout(timer);
      timer = null;
      queue = [];
      for (const c of controllers) c.abort();
      controllers.clear();
      for (const w of waiting.values()) w.reject(new Error('cancelled'));
      waiting.clear();
    },
  };
}
