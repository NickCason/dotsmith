#!/usr/bin/env node
// Refresh data/tlds.json (Cloudflare-sold TLDs + prices) and data/rdap.json
// (every IANA TLD -> its RDAP base URL).
//
//   node scripts/update-tlds.mjs            # public sources only
//   node scripts/update-tlds.mjs --cf       # also ask the Cloudflare Registrar API
//                                           # (needs a token with Registrar Domains Read;
//                                           # see README "Cloudflare live mode")
//
// Sources:
//   * https://cfdomainpricing.com/prices.json - community-maintained Cloudflare
//     at-cost price list (registration + renewal, USD).
//   * https://data.iana.org/rdap/dns.json - IANA RDAP bootstrap. Fetched with a
//     cache-busting query string: on 2026-12-02 the CDN-cached copy was truncated
//     mid-file (invalid JSON) while the origin copy was fine.
//   * https://data.iana.org/TLD/tlds-alpha-by-domain.txt - every delegated TLD.
//   * RDAP_OVERRIDES below - ccTLD RDAP servers IANA's bootstrap doesn't list,
//     each verified by hand (200 for a registered name, CORS `*`).

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadCfConfig, cfExtensions, cfCheck } from '../src/node/cf.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');
const UA = 'dotsmith-data/1.0';

const RDAP_OVERRIDES = {
  io: 'https://rdap.identitydigital.services/rdap/',
  ac: 'https://rdap.identitydigital.services/rdap/',
  sh: 'https://rdap.identitydigital.services/rdap/',
  me: 'https://rdap.identitydigital.services/rdap/',
  co: 'https://rdap.registry.co/co/',
  us: 'https://rdap.nic.us/',
};

// Registration needs something beyond a credit card. gate: hidden unless asked for
// (most people can't qualify); the rest are shown with the note.
const RESTRICTED = {
  ca: { note: 'Canadian presence required', gate: true },
  ngo: { note: 'NGO validation required', gate: true },
  ong: { note: 'NGO validation required', gate: true },
  us: { note: 'US nexus required (US residents and businesses qualify)' },
};
const ADULT = new Set(['adult', 'porn', 'sex', 'xxx', 'sexy']);

async function getText(url) {
  const res = await fetch(url, { headers: { 'user-agent': UA } });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.text();
}

async function bootstrap() {
  const text = await getText(`https://data.iana.org/rdap/dns.json?fresh=${Date.now()}`);
  const json = JSON.parse(text); // throws on the truncated-cache failure mode
  const map = {};
  for (const [tlds, urls] of json.services) {
    const url = urls.find((u) => u.startsWith('https://')) || urls[0];
    for (const t of tlds) map[t.toLowerCase()] = url.endsWith('/') ? url : `${url}/`;
  }
  return { map, publication: json.publication };
}

async function main() {
  const useCf = process.argv.includes('--cf');
  const [pricesText, boot, ianaText] = await Promise.all([
    getText('https://cfdomainpricing.com/prices.json'),
    bootstrap().catch(async (err) => {
      console.warn(`! RDAP bootstrap fetch failed (${err.message}); keeping the previous snapshot`);
      const prev = JSON.parse(await readFile(path.join(DATA, 'rdap.json'), 'utf8'));
      const map = {};
      for (const [url, list] of Object.entries(prev.servers)) for (const t of list.split(' ')) map[t] = url;
      return { map, publication: prev.publication };
    }),
    getText('https://data.iana.org/TLD/tlds-alpha-by-domain.txt'),
  ]);

  const prices = JSON.parse(pricesText);
  const iana = ianaText.split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.trim().toLowerCase());
  const rdapMap = { ...boot.map, ...RDAP_OVERRIDES };

  const tlds = {};
  for (const [name, p] of Object.entries(prices)) {
    const tld = name.toLowerCase();
    const top = tld.split('.').pop();
    tlds[tld] = {
      reg: round(p.registration),
      renew: round(p.renewal),
      seen: p.updatedAt || null,
      rdap: rdapMap[top] || null,
      ...(RESTRICTED[top] ? { note: RESTRICTED[top].note, ...(RESTRICTED[top].gate ? { gate: true } : {}) } : {}),
      ...(ADULT.has(tld) ? { adult: true } : {}),
    };
  }

  let cfInfo = null;
  if (useCf) cfInfo = await refreshFromCloudflare(tlds, rdapMap);

  const sorted = Object.fromEntries(Object.entries(tlds).sort(([a], [b]) => a.localeCompare(b)));
  const out = {
    generated: new Date().toISOString(),
    sources: {
      prices: 'https://cfdomainpricing.com/prices.json',
      ...(cfInfo ? { cloudflare: cfInfo } : {}),
      rdap: `IANA RDAP bootstrap ${boot.publication}`,
    },
    count: Object.keys(sorted).length,
    tlds: sorted,
  };
  await writeFile(path.join(DATA, 'tlds.json'), JSON.stringify(out, null, 1) + '\n');

  // Compact all-TLD RDAP map for custom extensions: { url: "tld tld tld" }.
  const servers = {};
  for (const t of iana) {
    const url = rdapMap[t];
    if (url) (servers[url] ||= []).push(t);
  }
  const rdapOut = {
    publication: boot.publication,
    iana: iana.join(' '),
    servers: Object.fromEntries(Object.entries(servers).map(([u, l]) => [u, l.join(' ')])),
  };
  await writeFile(path.join(DATA, 'rdap.json'), JSON.stringify(rdapOut) + '\n');

  const noRdap = Object.entries(sorted).filter(([t, v]) => !v.rdap && !t.includes('.')).map(([t]) => t);
  console.log(`tlds.json: ${out.count} Cloudflare TLDs (${noRdap.length} single-label without RDAP: ${noRdap.join(', ') || 'none'})`);
  console.log(`rdap.json: ${iana.length} IANA TLDs, ${Object.keys(servers).length} RDAP servers`);
}

// With a Registrar token: take the authoritative extension list from Cloudflare and
// price each one by checking a random, surely-unregistered label.
async function refreshFromCloudflare(tlds, rdapMap) {
  const cfg = await loadCfConfig();
  if (!cfg) {
    console.warn('! --cf given but no Cloudflare Registrar token found; skipping');
    return null;
  }
  const exts = await cfExtensions(cfg);
  console.log(`Cloudflare lists ${exts.length} extensions`);
  const probe = `zq${Math.random().toString(36).slice(2, 10)}x`;
  const names = exts.map((e) => `${probe}.${e}`);
  let priced = 0;
  for (let i = 0; i < names.length; i += 20) {
    const rows = await cfCheck(cfg, names.slice(i, i + 20));
    for (const r of rows) {
      const ext = r.name.slice(probe.length + 1);
      const entry = (tlds[ext] ||= { reg: null, renew: null, seen: null, rdap: rdapMap[ext.split('.').pop()] || null });
      entry.cf = r.registrable ? 'api' : r.reason || 'unknown';
      if (r.pricing) {
        entry.reg = round(Number(r.pricing.registration_cost));
        entry.renew = round(Number(r.pricing.renewal_cost));
        entry.seen = new Date().toISOString().slice(0, 10);
        priced++;
      }
    }
  }
  for (const t of Object.keys(tlds)) if (!exts.includes(t)) tlds[t].cf = 'not-listed';
  return { extensions: exts.length, priced, at: new Date().toISOString() };
}

const round = (n) => (n == null || Number.isNaN(n) ? null : Math.round(n * 100) / 100);

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
