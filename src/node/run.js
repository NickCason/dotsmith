// One search -> check pipeline shared by the CLI, the MCP server and serve mode.

import { generate } from '../core/search.js';
import { isGood, STATUS } from '../core/check.js';
import { commonness } from '../core/words.js';

/**
 * Generate candidates, then check them. Everything up to `maxChecks` is queued at once
 * (DNS answers come back fast; registry lookups trickle in at each registry's rate
 * limit, first come first served, so the best-ranked names confirm first). Stops when
 * the first `want` good names in sort order are settled, or at the time budget, where
 * names with only a DNS answer are reported as "likely".
 *
 * @param {object} env {data, checker, cf}
 * @param {object} opts search options (see core/search.js DEFAULTS) plus:
 *   check (bool, default true), want (good results to collect, default 50),
 *   showTaken (bool), maxChecks (default 400), budgetMs (default 60000)
 */
export async function runSearch(env, opts = {}, { onProgress } = {}) {
  const { data, checker } = env;
  const gen = generate(data, opts);
  const want = Math.max(1, Number(opts.want) || 50);
  const maxChecks = Math.max(0, Number(opts.maxChecks ?? 400));
  const budgetMs = Math.max(1000, Number(opts.budgetMs) || 60000);
  const showTaken = !!opts.showTaken;
  // Premium names cost the registry's price (often thousands); skip them unless asked.
  const wanted = (st) => isGood(st) && (opts.premium || st !== STATUS.PREMIUM);

  if (opts.check === false) {
    return summary(env, gen, { checked: 0, good: 0, timedOut: false, results: gen.items.slice(0, want).map((it) => shape(it, null)) });
  }

  const pool = gen.items.slice(0, maxChecks);
  const final = new Array(pool.length).fill(null);
  const partial = new Array(pool.length).fill(null);
  let settled = 0;
  let timedOut = false;
  let finish;
  const done = new Promise((r) => (finish = r));

  // Done when the first `want` good names (in sort order) and everything ranked above
  // them have a final answer.
  const enough = () => {
    let good = 0;
    for (let i = 0; i < pool.length; i++) {
      if (!final[i]) return false;
      if (wanted(final[i].status) && ++good >= want) return true;
    }
    return true;
  };

  pool.forEach((it, i) => {
    checker
      .check(it.domain, { onPartial: (p) => (partial[i] = p) })
      .then((r) => (final[i] = r))
      .catch(() => {})
      .finally(() => {
        settled++;
        onProgress?.({ checked: settled, good: final.filter((r) => r && wanted(r.status)).length, total: pool.length });
        if (settled === pool.length || enough()) finish();
      });
  });
  if (!pool.length) finish();
  const timer = setTimeout(() => {
    timedOut = true;
    finish();
  }, budgetMs);
  await done;
  clearTimeout(timer);
  checker.cancel();

  const rows = [];
  let checked = 0;
  let good = 0;
  let premium = 0;
  pool.forEach((it, i) => {
    let r = final[i];
    if (!r && partial[i]) r = { ...partial[i], note: 'DNS only: the registry lookup was still queued behind its rate limit' };
    if (!r) return;
    checked++;
    if (r.status === STATUS.PREMIUM) premium++;
    if (wanted(r.status)) good++;
    if (showTaken || wanted(r.status)) rows.push(shape(it, r));
  });
  return summary(env, gen, { checked, good, premium, timedOut, results: rows.slice(0, want) });
}

function summary(env, gen, { checked, good, premium = 0, timedOut, results }) {
  return {
    mode: gen.options.mode,
    candidates: gen.total,
    extensions: gen.tlds.length,
    checked,
    found: good,
    premium_skipped: premium,
    timedOut,
    unchecked: Math.max(0, gen.total - checked),
    warnings: gen.warnings,
    cloudflareLive: !!env.cf,
    results,
  };
}

function shape(it, r) {
  const price = r?.price || { reg: it.reg, renew: it.renew };
  const unconfirmedShort = r && (r.status === STATUS.OPEN || r.status === STATUS.LIKELY) && it.label.length <= 2;
  return {
    domain: it.domain,
    word: it.word,
    tld: it.tld,
    status: r ? r.status : null,
    via: r?.via,
    // A premium name's price is the registry's, not the extension's standard price.
    price: r?.status === STATUS.PREMIUM && !r.price ? 'premium: only shown at Cloudflare checkout' : price.reg == null ? null : { first_year: price.reg, renewal: price.renew, ...(it.promo && !r?.price ? { promo: true } : {}) },
    commonness: it.z == null ? null : `${commonness(it.z)} (${(it.z / 10).toFixed(1)})`,
    ...(it.kind ? { idea: it.kind } : {}),
    ...(it.extra ? { kind: 'name/slang' } : {}),
    ...(it.cf === false ? { cloudflare: 'not sold on Cloudflare' } : {}),
    ...(r?.cf ? { cloudflare: { 'not-sold': 'not sold on Cloudflare', 'dashboard-only': 'buy in the Cloudflare dashboard' }[r.cf] || r.cf } : {}),
    ...(it.note ? { eligibility: it.note } : {}),
    ...(r?.note ? { note: r.note } : {}),
    ...(unconfirmedShort ? { hint: it.label.length === 1 ? '1-letter names are usually reserved or premium' : '2-letter names are often premium-priced' } : {}),
  };
}

/** Plain-language legend for statuses, for tool descriptions and --help. */
export const LEGEND = {
  [STATUS.AVAILABLE]: 'Cloudflare says registrable now at the shown price',
  [STATUS.PREMIUM]: 'registrable, but at a registry premium price (shown at Cloudflare checkout)',
  [STATUS.OPEN]: 'unregistered at the registry. NOT a price check: short or common names are often registry-premium (hundreds to thousands a year), which only Cloudflare live mode or the signed-in Cloudflare cart reveals',
  [STATUS.LIKELY]: 'no DNS delegation and the registry has not confirmed (rate limits); probably unregistered',
  [STATUS.RESERVED]: 'unregistered but the registry will not sell it',
  [STATUS.TAKEN]: 'registered',
  [STATUS.BLOCKED]: 'registry has frozen registrations',
  [STATUS.UNKNOWN]: 'lookups failed',
};
