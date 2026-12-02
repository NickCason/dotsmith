// Cloudflare status snapshot (data/cf-status.json, built by scripts/cf-snapshot.mjs with a
// Registrar token). Lets token-less checkers (the public site) mark names Cloudflare
// reported premium or unavailable. Cloudflare's API never returns premium prices, so the
// snapshot holds flags, not prices.

/** @returns {{checked: string, lookup: (domain: string) => 'available'|'premium'|'unavailable'|null, counts: object}|null} */
export function parseSnapshot(json) {
  if (!json || !json.premium) return null;
  const sets = { available: new Map(), premium: new Map(), unavailable: new Map() };
  for (const kind of ['available', 'premium', 'unavailable']) {
    for (const [tld, labels] of Object.entries(json[kind] || {})) sets[kind].set(tld, new Set(labels.split(' ')));
  }
  return {
    checked: json.checked,
    counts: json.counts || {},
    lookup(domain) {
      const dot = domain.indexOf('.');
      if (dot < 1) return null;
      const label = domain.slice(0, dot);
      const tld = domain.slice(dot + 1);
      if (sets.premium.get(tld)?.has(label)) return 'premium';
      if (sets.unavailable.get(tld)?.has(label)) return 'unavailable';
      if (sets.available.get(tld)?.has(label)) return 'available';
      return null;
    },
  };
}
