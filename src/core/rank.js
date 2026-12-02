// Ranking helpers: how well-known an extension is, how easy a name is to say, and a
// blended "best" score used by the Best match sort.

// Extensions people recognize, roughly most familiar first. Anything else ranks after.
const POPULAR = [
  'com', 'co', 'io', 'ai', 'app', 'dev', 'net', 'org', 'me', 'us', 'xyz', 'tv', 'gg', 'so', 'sh', 'fm', 'cc', 'to',
  'info', 'biz', 'page', 'site', 'online', 'store', 'shop', 'tech', 'design', 'studio', 'art', 'blog', 'club', 'live',
  'world', 'life', 'space', 'fun', 'codes', 'tools', 'run', 'bot', 'new', 'inc', 'social', 'ing', 'day', 'how', 'link',
  'click', 'one', 'pro', 'vip', 'media', 'agency', 'digital', 'cloud', 'email', 'games', 'team', 'works', 'zone', 'land',
];
const RANK = new Map(POPULAR.map((t, i) => [t, i]));

export const tldRank = (tld) => RANK.get(tld) ?? 999;

/** 0-20: bonus for a familiar extension. */
export function tldBonus(tld) {
  const r = tldRank(tld);
  if (r < 10) return 20;
  if (r < 25) return 12;
  if (r < 60) return 6;
  return 0;
}

/** The well-known extensions, for idea kinds that would otherwise multiply by 400. */
export const popularTlds = (n = 12) => POPULAR.slice(0, n);

const VOWELS = new Set('aeiouy');

/** Rough "easy to say" score for the letters of a name (higher is easier). */
export function sayScore(name) {
  const s = name.toLowerCase().replace(/[^a-z]/g, '');
  if (!s) return -99;
  let score = 0;
  let run = 0;
  let vrun = 0;
  let switches = 0;
  for (let i = 0; i < s.length; i++) {
    const v = VOWELS.has(s[i]);
    if (i && v !== VOWELS.has(s[i - 1])) switches++;
    run = v ? 0 : run + 1;
    vrun = v ? vrun + 1 : 0;
    if (run >= 3) score -= 3; // three consonants in a row
    if (vrun >= 3) score -= 2;
    if ('qxzj'.includes(s[i])) score -= 1;
    if (s[i] === 'q' && s[i + 1] !== 'u') score -= 3;
  }
  if (!/[aeiouy]/.test(s)) score -= 8;
  return score + (switches / s.length) * 10 - s.length * 0.3;
}

const pricePenalty = (p) => (p == null ? 4 : p > 100 ? 10 : p > 50 ? 5 : p > 25 ? 2 : 0);

/**
 * Blended score. Ideas carry their own relevance (`score`, which already counts the
 * extension); everything else blends familiar word, familiar extension, short and cheap.
 */
export function bestScore(it) {
  if (it.score != null) return it.score - it.domain.length * 0.6 - pricePenalty(it.reg);
  return ((it.z ?? 0) / 10) * 6 + tldBonus(it.tld) - it.domain.length * 0.9 - pricePenalty(it.reg);
}
