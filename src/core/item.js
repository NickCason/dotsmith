// One candidate domain, as every mode produces it.

import { EXTRA_TIER } from './words.js';
import { isPromo } from './tlds.js';

export function makeItem(t, label, word, z, tier, extra = {}) {
  return {
    domain: `${label}.${t.tld}`,
    label,
    tld: t.tld,
    word: word || null,
    z: z ?? null,
    extra: tier === EXTRA_TIER,
    reg: t.reg,
    renew: t.renew,
    promo: isPromo(t),
    cf: t.cf,
    note: t.note || null,
    ...extra,
  };
}

export const validLabel = (s) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(s);
