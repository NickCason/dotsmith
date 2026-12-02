// Node wiring: data from disk, system-independent DNS, a file cache, optional Cloudflare.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { Resolver } from 'node:dns/promises';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { parseWords } from '../core/words.js';
import { parseTlds, parseRdap, splitDomain, tldInfo, rdapGroup } from '../core/tlds.js';
import { createChecker, memoryCache, batcher, dohLookup } from '../core/check.js';
import { loadCfConfig, cfCheck } from './cf.js';
import { parseSnapshot } from '../core/snapshot.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CACHE_FILE = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'dotsmith', 'status.json');
const UA = 'dotsmith/1.0';

let dataPromise;
export function loadData() {
  dataPromise ||= (async () => {
    const read = (f) => readFile(path.join(ROOT, 'data', f), 'utf8');
    const [w, t, r, c] = await Promise.all([read('words.dat'), read('tlds.json'), read('rdap.json'), read('cf-status.json').catch(() => 'null')]);
    return { words: parseWords(w), tlds: parseTlds(JSON.parse(t)), rdap: parseRdap(JSON.parse(r)), cf: parseSnapshot(JSON.parse(c)) };
  })();
  return dataPromise;
}

/** Plain DNS to public resolvers (not the host's, which may be a tailnet or filtering resolver). */
function nodeDns() {
  const resolver = new Resolver({ timeout: 2500, tries: 2 });
  resolver.setServers(['1.1.1.1', '8.8.8.8', '9.9.9.9']);
  const doh = dohLookup(fetch);
  let udpBroken = false;
  return async (domain) => {
    if (!udpBroken) {
      try {
        const ns = await resolver.resolveNs(domain);
        return ns.length ? 'delegated' : 'nodata';
      } catch (err) {
        if (err.code === 'ENOTFOUND') return 'nxdomain';
        if (err.code === 'ENODATA') return 'nodata';
        if (err.code === 'ECONNREFUSED' || err.code === 'ETIMEOUT') udpBroken = true;
        else return 'error';
      }
    }
    return doh(domain);
  };
}

async function fileCache() {
  const cache = memoryCache(50000);
  try {
    cache.load(JSON.parse(await readFile(CACHE_FILE, 'utf8')));
  } catch {}
  let timer = null;
  const save = async () => {
    timer = null;
    await mkdir(path.dirname(CACHE_FILE), { recursive: true });
    await writeFile(CACHE_FILE, JSON.stringify(cache.dump()));
  };
  const set = cache.set;
  cache.set = (k, v) => {
    set(k, v);
    if (!timer) timer = setTimeout(save, 1500);
  };
  cache.flush = async () => {
    if (timer) {
      clearTimeout(timer);
      await save();
    }
  };
  return cache;
}

/**
 * @param {{cf?: 'auto'|'off', useCache?: boolean}} opts
 * @returns {Promise<{checker, data, cf: object|null, cache}>}
 */
export async function nodeChecker({ cf = 'auto', useCache = true } = {}) {
  const data = await loadData();
  const cfg = cf === 'off' ? null : await loadCfConfig();
  const cache = useCache ? await fileCache() : null;
  const cfClient = cfg ? { check: batcher((names) => cfCheck(cfg, names), { size: 20, wait: 80 }) } : null;
  const checker = createChecker({
    dns: nodeDns(),
    rdapBase: (tld) => tldInfo(data, tld)?.rdap || null,
    gateKey: (host) => rdapGroup(data, host),
    split: (d) => splitDomain(data, d),
    cf: cfClient,
    cache,
    headers: { 'user-agent': UA },
    snapshot: data.cf,
  });
  return { checker, data, cf: cfg, cache };
}

/** Check many domains with a time budget; returns results in input order (unchecked -> null). */
export async function checkAll(checker, domains, { budgetMs = 60000, onResult } = {}) {
  const out = new Array(domains.length).fill(null);
  let done = false;
  const timer = setTimeout(() => {
    done = true;
    checker.cancel();
  }, budgetMs);
  await Promise.all(
    domains.map((d, i) =>
      checker.check(d).then(
        (r) => {
          out[i] = r;
          onResult?.(r, i);
        },
        () => {},
      ),
    ),
  );
  clearTimeout(timer);
  return { results: out, timedOut: done };
}
