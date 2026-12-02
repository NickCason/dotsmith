// MCP server (stdio): lets Claude sessions search for domain hacks and check availability.
//   claude mcp add --scope user dotsmith -- node /path/to/dotsmith/bin/dotsmith.js mcp

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { nodeChecker } from './env.js';
import { runSearch, LEGEND } from './run.js';
import { selectTlds, normalize } from '../core/search.js';
import { isPromo } from '../core/tlds.js';

const range = (desc) => ({ type: 'array', items: { type: 'integer' }, minItems: 2, maxItems: 2, description: desc });

const FILTERS = {
  word_length: range('[min, max] letters in the whole word, e.g. [4, 6]. "game" (ga.me) is 4.'),
  label_length: range('[min, max] letters before the dot. 1-letter labels are almost always reserved.'),
  extensions: { type: 'array', items: { type: 'string' }, description: 'Only these extensions, e.g. ["ing","art","me"]. Omit for every Cloudflare extension.' },
  extra_extensions: { type: 'array', items: { type: 'string' }, description: 'Extensions Cloudflare does not sell, to include anyway (availability only, no price).' },
  extension_length: range('[min, max] letters in the extension.'),
  max_price: { type: 'number', description: 'Max first-year USD price at Cloudflare (standard pricing). Default 250. 0 = no limit.' },
  max_renewal: { type: 'number', description: 'Max yearly renewal USD.' },
  min_zipf: { type: 'number', description: 'How common the word must be (Zipf scale): 4 everyday, 3 common, 2 familiar, 0 anything. Default 2.5.' },
  include_names_slang: { type: 'boolean', description: 'Also use names, places, brands and slang (frequent words outside the dictionary).' },
  contains: { type: 'string', description: 'Word must contain this text.' },
  starts_with: { type: 'string', description: 'Word must start with this text.' },
  regex: { type: 'string', description: 'Word must match this regex (case-insensitive).' },
  include_adult: { type: 'boolean', description: 'Include adult extensions (.sex, .xxx, ...). Default false.' },
  sort: { type: 'string', enum: ['common', 'short', 'price', 'alpha', 'tld'], description: 'Order to check and list in. Default common (most familiar words first).' },
};
const OUTPUT = {
  limit: { type: 'integer', description: 'Results to return. Default 30.' },
  show_taken: { type: 'boolean', description: 'Include registered names too. Default false.' },
  include_premium: { type: 'boolean', description: 'Include registry-premium names (price not returned by the API; often hundreds to thousands a year). Default false.' },
  check: { type: 'boolean', description: 'Check availability (default true). false = just list candidates.' },
  max_checks: { type: 'integer', description: 'Most candidates to check. Default 300.' },
  time_budget_seconds: { type: 'number', description: 'Stop checking after this long. Default 45.' },
};

const STATUS_NOTE = `Statuses: ${Object.entries(LEGEND).map(([k, v]) => `${k} = ${v}`).join('; ')}.`;

const TOOLS = [
  {
    name: 'find_domain_hacks',
    description: `Find domain hacks: English words whose ending is a domain extension, so the extension finishes the word (game -> ga.me, taco -> ta.co, became -> beca.me). Searches every extension Cloudflare Registrar sells (430, with prices) and checks availability live (DNS, then the registry's RDAP; Cloudflare's own check when a token is configured). Prices are Cloudflare's standard at-cost USD prices; premium names cost more. ${STATUS_NOTE}`,
    inputSchema: { type: 'object', properties: { ...FILTERS, ...OUTPUT } },
  },
  {
    name: 'browse_extension',
    description: `List what's open on one extension. Sources: "hacks" (words ending in the extension, e.g. .ing -> br.ing, th.ing), "words" (any dictionary word as the label, e.g. ember.dev), "letters" (every 1-3 letter combo), "pattern" (C consonant, V vowel, ? any letter, # digit, * letter-or-digit; e.g. "CVCV", "?ing"). ${STATUS_NOTE}`,
    inputSchema: {
      type: 'object',
      required: ['extension'],
      properties: {
        extension: { type: 'string', description: 'e.g. "ing", "dev", "me"' },
        source: { type: 'string', enum: ['hacks', 'words', 'letters', 'pattern'], description: 'Where labels come from. Default hacks.' },
        pattern: { type: 'string', description: 'For source=pattern.' },
        word_length: FILTERS.word_length,
        label_length: FILTERS.label_length,
        min_zipf: FILTERS.min_zipf,
        include_names_slang: FILTERS.include_names_slang,
        contains: FILTERS.contains,
        starts_with: FILTERS.starts_with,
        regex: FILTERS.regex,
        sort: FILTERS.sort,
        ...OUTPUT,
      },
    },
  },
  {
    name: 'brainstorm_domains',
    description: `Turn free text (a phrase, keywords, a brand, or initials in CAPITALS; several ideas separated by commas or new lines) into candidate domains, seven ways: hack (an extension finishes your word, a form of it, or the whole phrase: dash -> dash.ing), split (your last word is the extension: diagnostic code -> diagnostic.codes), family (dictionary words built on yours, as hacks: dash -> slapda.sh), word (your words on every extension), acronym (initials), affix (get..., ...hq), short (shortened, vowels dropped). Ranked by relevance and checked live. ${STATUS_NOTE}`,
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string', description: 'e.g. "diagnostic code", "DIY home repair", "NCE"' },
        kinds: { type: 'array', items: { type: 'string', enum: ['hack', 'split', 'family', 'word', 'acronym', 'affix', 'short'] }, description: 'Which kinds of idea. Default all.' },
        extensions: FILTERS.extensions,
        max_price: FILTERS.max_price,
        max_renewal: FILTERS.max_renewal,
        include_adult: FILTERS.include_adult,
        sort: { type: 'string', enum: ['best', 'short', 'price', 'popular', 'say', 'alpha', 'tld', 'random'], description: 'Default best (relevance).' },
        ...OUTPUT,
      },
    },
  },
  {
    name: 'check_domains',
    description: `Check specific names. Each entry is a domain ("ga.me") or a bare word ("taco"), which expands to every way a real extension can finish it (ta.co). Returns status, Cloudflare price and whether Cloudflare sells the extension. ${STATUS_NOTE}`,
    inputSchema: {
      type: 'object',
      required: ['names'],
      properties: {
        names: { type: 'array', items: { type: 'string' }, description: 'Domains and/or bare words.' },
        time_budget_seconds: OUTPUT.time_budget_seconds,
      },
    },
  },
  {
    name: 'list_extensions',
    description: 'Extensions Cloudflare Registrar sells, with first-year and renewal USD prices (at cost), promo flags and eligibility notes. Sorted by price.',
    inputSchema: {
      type: 'object',
      properties: {
        max_price: FILTERS.max_price,
        max_renewal: FILTERS.max_renewal,
        extension_length: FILTERS.extension_length,
        contains: { type: 'string', description: 'Extension contains this text.' },
        include_adult: FILTERS.include_adult,
      },
    },
  },
];

function searchOpts(a, mode) {
  return {
    mode,
    wordLen: a.word_length,
    labelLen: a.label_length,
    tlds: a.extensions,
    extraTlds: a.extra_extensions,
    tldLen: a.extension_length,
    maxPrice: a.max_price === undefined ? 250 : a.max_price || null,
    maxRenew: a.max_renewal,
    minZipf: a.min_zipf,
    extras: a.include_names_slang,
    contains: a.contains,
    startsWith: a.starts_with,
    regex: a.regex,
    adult: a.include_adult,
    sort: a.sort,
    limit: 100000,
    want: a.limit ?? 30,
    showTaken: !!a.show_taken,
    premium: !!a.include_premium,
    check: a.check !== false,
    maxChecks: a.max_checks ?? 300,
    budgetMs: (a.time_budget_seconds ?? 45) * 1000,
  };
}

export async function startMcp() {
  const envPromise = nodeChecker({ cf: 'auto' });
  const server = new Server({ name: 'dotsmith', version: '1.0.0' }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const a = req.params.arguments || {};
    try {
      const env = await envPromise;
      let out;
      switch (req.params.name) {
        case 'find_domain_hacks':
          out = await runSearch(env, searchOpts(a, 'hacks'));
          break;
        case 'browse_extension': {
          const o = searchOpts(a, 'browse');
          o.tld = a.extension;
          o.source = a.source || 'hacks';
          o.pattern = a.pattern;
          o.maxPrice = null;
          if (!a.word_length && o.source === 'hacks') o.wordLen = [3, 10];
          if (!a.label_length && o.source !== 'hacks') o.labelLen = o.source === 'letters' ? [1, 2] : [2, 8];
          out = await runSearch(env, o);
          break;
        }
        case 'brainstorm_domains': {
          const o = searchOpts(a, 'ideas');
          o.text = String(a.text || '');
          o.kinds = a.kinds;
          o.sort = a.sort || 'best';
          o.maxChecks = a.max_checks ?? 500;
          out = await runSearch(env, o);
          break;
        }
        case 'check_domains': {
          const names = Array.isArray(a.names) ? a.names : String(a.names || '').split(/[\s,]+/);
          out = await runSearch(env, { mode: 'list', text: names.join(' '), maxPrice: null, showTaken: true, premium: true, want: 1000, maxChecks: 1000, limit: 100000, budgetMs: (a.time_budget_seconds ?? 45) * 1000 });
          break;
        }
        case 'list_extensions': {
          const s = normalize({ mode: 'browse', tldLen: a.extension_length || [1, 30], maxPrice: a.max_price || null, maxRenew: a.max_renewal, adult: a.include_adult });
          let list = selectTlds(env.data, s).sort((x, y) => (x.reg ?? 1e9) - (y.reg ?? 1e9) || x.tld.localeCompare(y.tld));
          if (a.contains) list = list.filter((t) => t.tld.includes(String(a.contains).toLowerCase()));
          out = {
            count: list.length,
            prices_as_of: env.data.tlds.meta.generated.slice(0, 10),
            extensions: list.map((t) => ({ ext: t.tld, first_year: t.reg, renewal: t.renew, ...(isPromo(t) ? { promo: true } : {}), ...(t.note ? { eligibility: t.note } : {}) })),
          };
          break;
        }
        default:
          throw new Error(`unknown tool ${req.params.name}`);
      }
      await env.cache?.flush?.();
      return { content: [{ type: 'text', text: JSON.stringify(out) }] };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `dotsmith error: ${err.message}` }] };
    }
  });

  await server.connect(new StdioServerTransport());
}
