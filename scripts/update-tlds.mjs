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

  // Prices that came from Cloudflare's own API (a --cf run) beat the community list
  // unless the community entry is newer: CI refreshes without a token and must not
  // roll them back.
  let prev = {};
  try {
    prev = JSON.parse(await readFile(path.join(DATA, 'tlds.json'), 'utf8')).tlds || {};
  } catch {}
  const tlds = {};
  for (const [name, p] of Object.entries(prices)) {
    const tld = name.toLowerCase();
    const top = tld.split('.').pop();
    const old = prev[tld];
    const keep = old?.cf === 'api' && old.seen && (!p.updatedAt || old.seen >= p.updatedAt);
    tlds[tld] = {
      reg: keep ? old.reg : round(p.registration),
      renew: keep ? old.renew : round(p.renewal),
      seen: keep ? old.seen : p.updatedAt || null,
      rdap: rdapMap[top] || null,
      ...(old?.cf ? { cf: old.cf } : {}),
    };
  }
  // Extensions Cloudflare listed that the community list lacks (.art, .eat, ...).
  for (const [tld, old] of Object.entries(prev)) {
    if (!tlds[tld] && old.cf && old.cf !== 'not-listed') tlds[tld] = { ...old, rdap: rdapMap[tld.split('.').pop()] || old.rdap || null };
  }

  let cfInfo = null;
  if (useCf) cfInfo = await refreshFromCloudflare(tlds, rdapMap);
  // Flags for every entry, including extensions only Cloudflare's own list had.
  for (const [tld, entry] of Object.entries(tlds)) {
    const top = tld.split('.').pop();
    if (RESTRICTED[top]) {
      entry.note = RESTRICTED[top].note;
      if (RESTRICTED[top].gate) entry.gate = true;
    }
    if (ADULT.has(tld)) entry.adult = true;
  }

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
    backends: await backends(Object.keys(servers).map((u) => new URL(u).host)),
  };
  await writeFile(path.join(DATA, 'rdap.json'), JSON.stringify(rdapOut) + '\n');

  const noRdap = Object.entries(sorted).filter(([t, v]) => !v.rdap && !t.includes('.')).map(([t]) => t);
  console.log(`tlds.json: ${out.count} Cloudflare TLDs (${noRdap.length} single-label without RDAP: ${noRdap.join(', ') || 'none'})`);
  console.log(`rdap.json: ${iana.length} IANA TLDs, ${Object.keys(servers).length} RDAP servers`);
}

// Many RDAP hostnames are one machine with one rate limit: every rdap.nic.<tld> host
// (.us, .biz, .club, .tv, ...) CNAMEs to GoDaddy's rdap.dnrs.godaddy. Group hosts by the
// end of their CNAME chain so the checker can throttle per backend, not per hostname.
async function backends(hosts) {
  const out = {};
  const unique = [...new Set(hosts)];
  for (let i = 0; i < unique.length; i += 16) {
    await Promise.all(
      unique.slice(i, i + 16).map(async (host) => {
        try {
          const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${host}&type=A`, { headers: { accept: 'application/dns-json' } });
          const j = await res.json();
          const cname = (j.Answer || []).filter((a) => a.type === 5).map((a) => a.data.replace(/\.$/, ''));
          // The first CNAME target names the service (rdap.dnrs.godaddy); later hops are infrastructure.
          if (cname.length) out[host] = cname[0];
        } catch {}
      }),
    );
  }
  // Only keep groupings that actually merge several hostnames.
  const counts = {};
  for (const b of Object.values(out)) counts[b] = (counts[b] || 0) + 1;
  return Object.fromEntries(Object.entries(out).filter(([, b]) => counts[b] > 1).sort(([a], [b]) => a.localeCompare(b)));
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
