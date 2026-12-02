// Cloudflare Registrar API (beta, April 2026) - read-only use: domain-check, domain-search, extensions.
// Docs: https://developers.cloudflare.com/registrar/registrar-api/
//
// Token lookup order (first hit wins):
//   $DOTSMITH_CF_TOKEN, $CLOUDFLARE_REGISTRAR_TOKEN, ~/.config/dotsmith/cf-token, ~/.cloudflare-registrar-token
// The token needs Account > Registrar Domains > Read. dotsmith never registers anything.
// Account: $DOTSMITH_CF_ACCOUNT, $CLOUDFLARE_ACCOUNT_ID, ~/.config/dotsmith/cf-account, else the
// token's first account (a Registrar-only token usually can't list accounts, so set one of these).
//
// Limits seen 2026-12-02 (from the `ratelimit-policy` header): domain-check 30 calls / 60 s,
// domain-search 30 / 60 s. Each check call takes up to 20 names.

import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const API = 'https://api.cloudflare.com/client/v4';
const CONF = path.join(os.homedir(), '.config', 'dotsmith');
const TOKEN_FILES = [path.join(CONF, 'cf-token'), path.join(os.homedir(), '.cloudflare-registrar-token')];
const ACCOUNT_FILE = path.join(CONF, 'cf-account');

let cached;

async function firstLine(file) {
  try {
    return (await readFile(file, 'utf8')).split('\n')[0].trim();
  } catch {
    return '';
  }
}

/** @returns {Promise<{token: string, accountId: string, source: string}|null>} */
export async function loadCfConfig({ quiet = true } = {}) {
  if (cached !== undefined) return cached;
  let token = process.env.DOTSMITH_CF_TOKEN || process.env.CLOUDFLARE_REGISTRAR_TOKEN || '';
  let source = token ? 'env' : '';
  if (!token) {
    for (const f of TOKEN_FILES) {
      token = await firstLine(f);
      if (token) {
        source = f;
        break;
      }
    }
  }
  if (!token) return (cached = null);
  let accountId = process.env.DOTSMITH_CF_ACCOUNT || process.env.CLOUDFLARE_ACCOUNT_ID || (await firstLine(ACCOUNT_FILE));
  if (!accountId) {
    try {
      const j = await call({ token }, 'GET', '/accounts?per_page=5');
      accountId = j.result?.[0]?.id || '';
    } catch (err) {
      if (!quiet) console.error(`cloudflare: could not list accounts (${err.message})`);
    }
  }
  if (!accountId) {
    if (!quiet) console.error(`cloudflare: token found but no account id; put it in ${ACCOUNT_FILE}`);
    return (cached = null);
  }
  return (cached = { token, accountId, source });
}

/** Sliding-window limiter: at most `max` calls in any `windowMs`. */
function limiter(max, windowMs) {
  const stamps = [];
  let chain = Promise.resolve();
  const take = async () => {
    for (;;) {
      const now = Date.now();
      while (stamps.length && now - stamps[0] >= windowMs) stamps.shift();
      if (stamps.length < max) {
        stamps.push(now);
        return;
      }
      await new Promise((r) => setTimeout(r, windowMs - (now - stamps[0]) + 25));
    }
  };
  // Serialize waiters so calls go out in the order they were asked for.
  return () => (chain = chain.then(take));
}
const checkSlot = limiter(28, 60000);
const searchSlot = limiter(28, 60000);

async function call(cfg, method, route, body) {
  const res = await fetch(`${API}${route}`, {
    method,
    headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  let j;
  try {
    j = await res.json();
  } catch {
    const err = new Error(`Cloudflare HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  if (!j.success) {
    const e = j.errors?.[0];
    const msg = e?.code === 10000 ? 'token lacks Registrar permission (needs Registrar Domains Read)' : e?.message || `HTTP ${res.status}`;
    const err = new Error(`Cloudflare: ${msg}`);
    err.status = res.status;
    err.reset = Number(/t=(\d+)/.exec(res.headers.get('ratelimit') || '')?.[1]) || 0;
    throw err;
  }
  return j;
}

/** Authoritative check, max 20 names per call. Rows: {name, registrable, tier?, pricing?, reason?} */
export async function cfCheck(cfg, domains) {
  if (domains.length > 20) throw new Error('cfCheck: max 20 domains per call');
  for (let attempt = 0; ; attempt++) {
    await checkSlot();
    try {
      const j = await call(cfg, 'POST', `/accounts/${cfg.accountId}/registrar/domain-check`, { domains });
      return j.result?.domains || [];
    } catch (err) {
      if (err.status === 429 && attempt < 4) {
        await new Promise((r) => setTimeout(r, (err.reset || 5 * (attempt + 1)) * 1000));
        continue;
      }
      throw err;
    }
  }
}

/** Cached, non-authoritative suggestions (API-supported extensions only). */
export async function cfSearch(cfg, q, { extensions, limit = 20 } = {}) {
  const params = new URLSearchParams({ q, limit: String(limit) });
  for (const e of extensions || []) params.append('extensions', e);
  await searchSlot();
  const j = await call(cfg, 'GET', `/accounts/${cfg.accountId}/registrar/domain-search?${params}`);
  return j.result?.domains || [];
}

/** Every extension Cloudflare Registrar supports (names like "com", "co.uk"). */
export async function cfExtensions(cfg) {
  const out = [];
  let cursor = '';
  for (let page = 0; page < 50; page++) {
    const params = new URLSearchParams({ per_page: '50' });
    if (cursor) params.set('cursor', cursor);
    const j = await call(cfg, 'GET', `/accounts/${cfg.accountId}/registrar/extensions?${params}`);
    for (const e of j.result || []) out.push(String(e.metadata?.name || '').toLowerCase());
    cursor = j.result_info?.cursor || '';
    if (!cursor) break;
  }
  return out.filter(Boolean);
}
