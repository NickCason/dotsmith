// Availability checking, shared by the browser and Node.
//
// Evidence, cheapest first:
//   1. Cloudflare Registrar API (only with a token, Node/serve mode): authoritative,
//      knows premium and reserved names, returns live price for standard names.
//   2. DNS: an NS delegation proves the name is registered. NXDOMAIN proves nothing
//      on its own (names can be registered without nameservers).
//   3. RDAP at the extension's registry: 200 = registered, 404 = no registration.
//      A 404 can still be registry-reserved or premium; only (1) tells those apart.

export const STATUS = Object.freeze({
  AVAILABLE: 'available', // Cloudflare: registrable now, standard price
  PREMIUM: 'premium', // Cloudflare: registrable at a registry premium price
  OPEN: 'open', // registry has no registration (RDAP 404); premium/reserved unknown
  LIKELY: 'likely', // no DNS delegation and RDAP couldn't answer
  RESERVED: 'reserved', // not registered, but the registry won't sell it (Cloudflare said unavailable)
  TAKEN: 'taken',
  BLOCKED: 'blocked', // registry frozen / not sold anywhere
  UNKNOWN: 'unknown',
});

const TTL = {
  available: 6 * 3600e3,
  premium: 6 * 3600e3,
  open: 6 * 3600e3,
  likely: 20 * 60e3,
  reserved: 3 * 86400e3,
  taken: 3 * 86400e3,
  blocked: 7 * 86400e3,
};

export const isGood = (s) => s === STATUS.AVAILABLE || s === STATUS.OPEN || s === STATUS.LIKELY || s === STATUS.PREMIUM;

/** Simple concurrency gate. */
export class Pool {
  constructor(size) {
    this.size = size;
    this.active = 0;
    this.queue = [];
  }
  run(fn, front = false) {
    return new Promise((resolve, reject) => {
      this.queue[front ? 'unshift' : 'push']({ fn, resolve, reject });
      this.next();
    });
  }
  next() {
    while (this.active < this.size && this.queue.length) {
      const { fn, resolve, reject } = this.queue.shift();
      this.active++;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          this.active--;
          this.next();
        });
    }
  }
  clear(reason = 'cancelled') {
    const q = this.queue.splice(0);
    for (const j of q) j.reject(new Error(reason));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** DNS lookup through a DNS-over-HTTPS JSON endpoint (works in browsers: CORS *). */
export function dohLookup(fetchImpl = globalThis.fetch, endpoints = ['https://cloudflare-dns.com/dns-query', 'https://dns.google/resolve']) {
  return async (domain) => {
    let lastErr;
    for (const ep of endpoints) {
      try {
        const res = await fetchImpl(`${ep}?name=${encodeURIComponent(domain)}&type=NS`, { headers: { accept: 'application/dns-json' } });
        if (!res.ok) throw new Error(`DoH HTTP ${res.status}`);
        const j = await res.json();
        if (j.Status === 3) return 'nxdomain';
        if (j.Status === 0) return (j.Answer || []).some((a) => a.type === 2) ? 'delegated' : 'nodata';
        return 'error';
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr;
  };
}

/**
 * Per-registry politeness: a token bucket plus a concurrency cap. Rates halve on a
 * 429/403 (or, in browsers, the CORS-less network error those turn into) and creep
 * back up on success. After repeated refusals a registry is left alone for a while
 * (`exhaustedUntil`) and names on it fall back to DNS-only "likely".
 * Measured 2026-12-02: Google's RDAP allows a burst of ~10 then ~0.5 requests/s;
 * rdap.nic.us answers 403 "Number of allowed queries exceeded" after a short burst.
 */
export const HOST_PRESETS = {
  'pubapi.registry.google': { capacity: 6, rate: 0.4, concurrency: 2 },
  // One GoDaddy backend answers for ~200 rdap.nic.<tld> hostnames (.us, .biz, .club, .tv...).
  'rdap.dnrs.godaddy': { capacity: 4, rate: 0.2, concurrency: 1 },
  'rdap.nic.us': { capacity: 3, rate: 0.2, concurrency: 1 },
  'rdap.registry.co': { capacity: 4, rate: 0.3, concurrency: 1 },
};

export const REST_MS = 5 * 60 * 1000;

export class HostGate {
  constructor({ capacity = 6, rate = 2, concurrency = 3 } = {}) {
    Object.assign(this, { capacity, tokens: capacity, rate, maxRate: rate, minRate: Math.min(rate, 0.25), concurrency, active: 0, last: Date.now(), pausedUntil: 0, queue: [], timer: null, strikes: 0, exhaustedUntil: 0 });
  }
  get exhausted() {
    return this.exhaustedUntil > Date.now();
  }
  /** Count a refusal; after enough in a row, rest the registry. Returns true when resting. */
  strike() {
    if (++this.strikes < 6) return false;
    this.strikes = 0;
    this.exhaustedUntil = Date.now() + REST_MS;
    // Let everyone still queued through at once; they see `exhausted` and skip the request.
    for (const w of this.queue.splice(0)) {
      this.active++;
      w.resolve();
    }
    return true;
  }
  refill() {
    const now = Date.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.last) / 1000) * this.rate);
    this.last = now;
  }
  /** Resolves when a request may go out. Waiters are served first-come, first-served. */
  acquire(ep) {
    return new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject, ep });
      this.pump();
    });
  }
  pump() {
    if (this.timer) return;
    for (;;) {
      while (this.queue.length && this.queue[0].ep?.cancelled) this.queue.shift().reject(new Error('cancelled'));
      if (!this.queue.length || this.active >= this.concurrency) return;
      this.refill();
      const now = Date.now();
      const wait = Math.max(this.pausedUntil - now, this.tokens >= 1 ? 0 : ((1 - this.tokens) / this.rate) * 1000);
      if (wait > 0) {
        this.timer = setTimeout(() => {
          this.timer = null;
          this.pump();
        }, Math.max(10, wait));
        return;
      }
      this.tokens -= 1;
      this.active++;
      this.queue.shift().resolve();
    }
  }
  release() {
    this.active--;
    this.pump();
  }
  ok() {
    this.strikes = 0;
    this.rate = Math.min(this.maxRate, this.rate * 1.1);
  }
  limited(ms) {
    this.rate = Math.max(this.minRate, this.rate / 2);
    this.tokens = 0;
    this.pausedUntil = Date.now() + ms;
  }
  /** Reject every waiter belonging to a cancelled run. */
  purge() {
    const keep = [];
    for (const w of this.queue) (w.ep?.cancelled ? w.reject(new Error('cancelled')) : keep.push(w));
    this.queue = keep;
  }
}

/**
 * @param {object} opts
 * @param {(domain: string) => Promise<'delegated'|'nxdomain'|'nodata'|'error'>} opts.dns
 * @param {(tld: string) => string|null} opts.rdapBase  RDAP base URL for an extension
 * @param {(domain: string) => {label: string, tld: string}|null} opts.split
 * @param {{check: (domain: string) => Promise<object|null>}} [opts.cf]  Cloudflare client
 * @param {{get: Function, set: Function}} [opts.cache]
 * @param {typeof fetch} [opts.fetch]
 */
export function createChecker({ dns, rdapBase, split, cf = null, cache = null, fetch: fetchImpl = globalThis.fetch, dnsConcurrency = 12, headers = {}, presets = HOST_PRESETS, backoffMs = 1500, gateKey = (host) => host, snapshot = null }) {
  const dnsPool = new Pool(dnsConcurrency);
  const gates = new Map();
  const inflight = new Map();
  let epoch = { cancelled: false };
  const alive = (ep) => {
    if (ep.cancelled) throw new Error('cancelled');
  };
  // Hosts that share a backend share a gate (and so a rate limit).
  const gate = (host) => {
    const key = gateKey(host);
    if (!gates.has(key)) gates.set(key, new HostGate(presets[key] || presets[host]));
    return gates.get(key);
  };

  async function rdap(base, domain, ep) {
    const g = gate(new URL(base).host);
    for (let attempt = 0; attempt < 4; attempt++) {
      if (g.exhausted) return 'rate-limited';
      await g.acquire(ep);
      try {
        if (g.exhausted) return 'rate-limited';
        const res = await fetchImpl(`${base}domain/${domain}`, { headers: { accept: 'application/rdap+json', ...headers } });
        if (res.status === 200 || res.status === 404) {
          g.ok();
          return res.status;
        }
        if (res.status === 429 || res.status === 403 || res.status >= 500) {
          const ra = Number(res.headers.get('retry-after'));
          g.limited(ra > 0 ? ra * 1000 : backoffMs * (res.status === 403 ? 4 : 1) * (attempt + 1));
          if (g.strike()) return 'rate-limited';
          continue;
        }
        return res.status;
      } catch {
        // In browsers a 429/403 without CORS headers surfaces as a network error.
        g.limited(backoffMs * (attempt + 1));
        if (g.strike()) return 'rate-limited';
      } finally {
        g.release();
      }
    }
    return 'rate-limited';
  }

  async function viaRegistry(domain, tld, ep, onPartial) {
    let d;
    try {
      d = await dnsPool.run(() => dns(domain));
    } catch {
      d = 'error';
    }
    alive(ep);
    if (d === 'delegated') return { status: STATUS.TAKEN, via: 'dns' };
    // Without live Cloudflare, a Cloudflare snapshot still knows premium and held-back names:
    // no need to queue a rate-limited registry lookup for those.
    const snap = !cf && snapshot ? snapshot.lookup(domain) : null;
    if (snap === 'premium') return { status: STATUS.PREMIUM, via: 'cloudflare-snapshot', note: `Cloudflare marked it premium on ${snapshot.checked}; the price only shows at Cloudflare checkout` };
    if (snap === 'unavailable') return { status: STATUS.RESERVED, via: 'cloudflare-snapshot', note: `Cloudflare said it can't be registered (${snapshot.checked})` };
    if (snap === 'available') return { status: STATUS.AVAILABLE, via: 'cloudflare-snapshot', note: `Cloudflare offered it at the standard price on ${snapshot.checked}` };
    const base = rdapBase(tld);
    if (!base) {
      return d === 'nxdomain'
        ? { status: STATUS.LIKELY, via: 'dns', note: 'no DNS delegation; this extension has no RDAP server to confirm' }
        : { status: STATUS.UNKNOWN, via: 'dns', note: `DNS ${d}` };
    }
    onPartial?.({ domain, status: d === 'nxdomain' ? STATUS.LIKELY : STATUS.UNKNOWN, via: 'dns', pending: true, at: Date.now() });
    const code = await rdap(base, domain, ep);
    alive(ep);
    if (code === 200) return { status: STATUS.TAKEN, via: 'rdap' };
    if (code === 404) return { status: STATUS.OPEN, via: 'rdap' };
    const why = code === 'rate-limited' ? 'the registry is rate-limiting lookups right now' : `registry lookup failed (${code})`;
    return d === 'nxdomain' ? { status: STATUS.LIKELY, via: 'dns', note: `no DNS delegation; ${why}` } : { status: STATUS.UNKNOWN, via: 'dns', note: `DNS ${d}; ${why}` };
  }

  async function check(domain, ep, onPartial) {
    const parts = split(domain);
    if (!parts) return { domain, status: STATUS.UNKNOWN, note: 'not a domain' };
    let res = null;
    let cfRow = null;
    if (cf) {
      try {
        cfRow = await cf.check(domain);
      } catch (err) {
        cfRow = { error: err.message };
      }
      alive(ep);
    }
    if (cfRow && !cfRow.error) {
      if (cfRow.registrable) {
        res = { status: cfRow.tier === 'premium' ? STATUS.PREMIUM : STATUS.AVAILABLE, via: 'cloudflare', tier: cfRow.tier || 'standard' };
        if (cfRow.pricing) res.price = { reg: Number(cfRow.pricing.registration_cost), renew: Number(cfRow.pricing.renewal_cost), currency: cfRow.pricing.currency };
      } else if (cfRow.reason === 'domain_premium') {
        res = { status: STATUS.PREMIUM, via: 'cloudflare', tier: 'premium', note: 'premium: price shown at Cloudflare checkout' };
        if (cfRow.pricing) res.price = { reg: Number(cfRow.pricing.registration_cost), renew: Number(cfRow.pricing.renewal_cost), currency: cfRow.pricing.currency };
      } else if (cfRow.reason === 'domain_unavailable') {
        // Registered, or held back by the registry. DNS tells the two apart well enough,
        // without spending a rate-limited registry lookup on a name nobody can buy.
        let d = 'error';
        try {
          d = await dnsPool.run(() => dns(domain));
        } catch {}
        alive(ep);
        res = d === 'nxdomain'
          ? { status: STATUS.RESERVED, via: 'cloudflare', note: 'not for sale: the registry is holding it back (or it is registered without DNS)' }
          : { status: STATUS.TAKEN, via: 'cloudflare' };
      } else if (cfRow.reason === 'extension_disallows_registration') {
        res = { status: STATUS.BLOCKED, via: 'cloudflare', note: 'registry has frozen new registrations' };
      }
    }
    if (!res) {
      res = await viaRegistry(domain, parts.tld, ep, onPartial);
      if (cfRow?.reason === 'extension_not_supported') res.cf = 'not-sold';
      else if (cfRow?.reason === 'extension_not_supported_via_api') res.cf = 'dashboard-only';
      else if (cfRow?.error) res.cf = `error: ${cfRow.error}`;
    }
    return { domain, ...res, at: Date.now() };
  }

  return {
    /**
     * Check one domain (cached, de-duplicated). `onPartial` gets the DNS verdict while the
     * registry lookup is still queued behind that registry's rate limit.
     */
    async check(domain, { fresh = false, onPartial } = {}) {
      domain = domain.toLowerCase();
      if (!fresh && cache) {
        const hit = cache.get(domain);
        // With Cloudflare available, an old registry-only answer isn't good enough: it
        // can't tell premium from standard. A taken name stays taken either way.
        let trusted = hit && (!cf || String(hit.via || '').startsWith('cloudflare') || hit.status === STATUS.TAKEN);
        // An old "unregistered" answer loses to a snapshot that knows the name is premium or held back.
        if (trusted && !cf && snapshot && (hit.status === STATUS.OPEN || hit.status === STATUS.LIKELY) && snapshot.lookup(domain)) trusted = false;
        if (trusted && Date.now() - hit.at < (TTL[hit.status] || 0)) return { ...hit, cached: true };
      }
      if (inflight.has(domain)) return inflight.get(domain);
      const p = check(domain, epoch, onPartial)
        .then((r) => {
          if (cache && TTL[r.status]) cache.set(domain, r);
          return r;
        })
        .finally(() => {
          if (inflight.get(domain) === p) inflight.delete(domain);
        });
      inflight.set(domain, p);
      return p;
    },
    /** Drop everything still queued; pending check() promises reject with "cancelled". */
    cancel() {
      epoch.cancelled = true;
      epoch = { cancelled: false };
      dnsPool.clear();
      for (const g of gates.values()) g.purge();
      inflight.clear();
    },
    stats: () => ({ dnsQueued: dnsPool.queue.length, inflight: inflight.size, hosts: [...gates].map(([h, g]) => ({ host: h, rate: +g.rate.toFixed(2), active: g.active, waiting: g.queue.length })) }),
  };
}

/** Group up to `size` single-domain requests into one batched call (Cloudflare: 20 per check). */
export function batcher(fn, { size = 20, wait = 60 } = {}) {
  let pending = [];
  let timer = null;
  const flush = async () => {
    timer = null;
    const batch = pending.splice(0, size);
    if (pending.length) timer = setTimeout(flush, 0);
    if (!batch.length) return;
    try {
      const rows = await fn(batch.map((b) => b.domain));
      const byName = new Map(rows.map((r) => [r.name.toLowerCase(), r]));
      for (const b of batch) b.resolve(byName.get(b.domain) || null);
    } catch (err) {
      for (const b of batch) b.reject(err);
    }
  };
  return (domain) =>
    new Promise((resolve, reject) => {
      pending.push({ domain, resolve, reject });
      if (pending.length >= size) {
        clearTimeout(timer);
        flush();
      } else if (!timer) timer = setTimeout(flush, wait);
    });
}

/** In-memory cache with a size cap; `load`/`dump` let callers persist it. */
export function memoryCache(max = 20000) {
  const m = new Map();
  return {
    get: (k) => m.get(k) || null,
    set(k, v) {
      m.delete(k);
      m.set(k, v);
      if (m.size > max) m.delete(m.keys().next().value);
    },
    load(obj) {
      for (const [k, v] of Object.entries(obj || {})) m.set(k, v);
    },
    dump: () => Object.fromEntries(m),
    get size() {
      return m.size;
    },
  };
}
