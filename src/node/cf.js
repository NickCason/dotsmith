// Cloudflare Registrar API (beta, April 2026) - read-only use: domain-check, domain-search, extensions.
// Docs: https://developers.cloudflare.com/registrar/registrar-api/
//
// Token lookup order (first hit wins):
//   $DOTSMITH_CF_TOKEN, $CLOUDFLARE_REGISTRAR_TOKEN, ~/.config/dotsmith/cf-token, ~/.cloudflare-registrar-token
// The token needs Account > Registrar Domains > Read. dotsmith never registers anything.
// Account: $DOTSMITH_CF_ACCOUNT or $CLOUDFLARE_ACCOUNT_ID, else the token's first account.

import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const API = 'https://api.cloudflare.com/client/v4';
const TOKEN_FILES = [path.join(os.homedir(), '.config', 'dotsmith', 'cf-token'), path.join(os.homedir(), '.cloudflare-registrar-token')];

let cached;

/** @returns {Promise<{token: string, accountId: string, source: string}|null>} */
export async function loadCfConfig({ quiet = true } = {}) {
  if (cached !== undefined) return cached;
  let token = process.env.DOTSMITH_CF_TOKEN || process.env.CLOUDFLARE_REGISTRAR_TOKEN || '';
  let source = token ? 'env' : '';
  if (!token) {
    for (const f of TOKEN_FILES) {
      try {
        token = (await readFile(f, 'utf8')).trim();
        if (token) {
          source = f;
          break;
        }
      } catch {}
    }
  }
  if (!token) return (cached = null);
  let accountId = process.env.DOTSMITH_CF_ACCOUNT || process.env.CLOUDFLARE_ACCOUNT_ID || '';
  if (!accountId) {
    try {
      const j = await call({ token }, 'GET', '/accounts?per_page=5');
      accountId = j.result?.[0]?.id || '';
    } catch (err) {
      if (!quiet) console.error(`cloudflare: could not list accounts (${err.message}); set DOTSMITH_CF_ACCOUNT`);
    }
  }
  if (!accountId) return (cached = null);
  return (cached = { token, accountId, source });
}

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
    throw new Error(`Cloudflare HTTP ${res.status}`);
  }
  if (!j.success) {
    const e = j.errors?.[0];
    const msg = e?.code === 10000 ? 'token lacks Registrar permission (needs Registrar Domains Read)' : e?.message || `HTTP ${res.status}`;
    const err = new Error(`Cloudflare: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return j;
}

/** Authoritative check, max 20 names per call. Rows: {name, registrable, tier?, pricing?, reason?} */
export async function cfCheck(cfg, domains) {
  if (domains.length > 20) throw new Error('cfCheck: max 20 domains per call');
  for (let attempt = 0; ; attempt++) {
    try {
      const j = await call(cfg, 'POST', `/accounts/${cfg.accountId}/registrar/domain-check`, { domains });
      return j.result?.domains || [];
    } catch (err) {
      if (err.status === 429 && attempt < 3) {
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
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
