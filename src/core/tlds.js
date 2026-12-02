// TLD data: Cloudflare-sold extensions with prices, plus every IANA TLD's RDAP server.

/**
 * @typedef {{tld: string, reg: number|null, renew: number|null, seen: string|null,
 *   rdap: string|null, note?: string, gate?: boolean, adult?: boolean, cf: boolean}} TldInfo
 */

/** @returns {Map<string, TldInfo>} keyed by extension ("ing", "co.uk") */
export function parseTlds(json) {
  const map = new Map();
  for (const [tld, v] of Object.entries(json.tlds)) {
    map.set(tld, { tld, reg: v.reg ?? null, renew: v.renew ?? null, seen: v.seen ?? null, rdap: v.rdap ?? null, note: v.note, gate: !!v.gate, adult: !!v.adult, cf: v.cf !== 'not-listed' });
  }
  map.meta = { generated: json.generated, sources: json.sources };
  return map;
}

/** @returns {{iana: Set<string>, base: Map<string, string>, backend: Map<string, string>, publication: string}} */
export function parseRdap(json) {
  const base = new Map();
  for (const [url, list] of Object.entries(json.servers)) for (const t of list.split(' ')) base.set(t, url);
  return { iana: new Set(json.iana.split(' ')), base, backend: new Map(Object.entries(json.backends || {})), publication: json.publication };
}

/** The rate-limit group an RDAP host belongs to (hosts sharing one backend share a quota). */
export const rdapGroup = (data, host) => data.rdap.backend.get(host) || host;

/**
 * Look up an extension. Cloudflare-sold ones come from the price table; any other
 * delegated TLD gets an entry with no price and cf=false.
 * @returns {TldInfo|null}
 */
export function tldInfo(data, tld) {
  tld = tld.toLowerCase().replace(/^\./, '');
  const hit = data.tlds.get(tld);
  if (hit) return hit;
  const top = tld.split('.').pop();
  if (!data.rdap.iana.has(top)) return null;
  return { tld, reg: null, renew: null, seen: null, rdap: data.rdap.base.get(top) || null, cf: false };
}

/** Split "ga.me" -> {label: "ga", tld: "me"}, preferring known multi-label suffixes ("co.uk"). */
export function splitDomain(data, domain) {
  const d = domain.toLowerCase().trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
  const parts = d.split('.');
  if (parts.length < 2) return null;
  if (parts.length > 2) {
    const two = parts.slice(-2).join('.');
    if (data.tlds.has(two)) return { domain: d, label: parts.slice(0, -2).join('.'), tld: two };
  }
  return { domain: d, label: parts.slice(0, -1).join('.'), tld: parts[parts.length - 1] };
}

/** First-year price is a promo when it's below renewal. */
export const isPromo = (t) => t.reg != null && t.renew != null && t.reg < t.renew;
