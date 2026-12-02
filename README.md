# dotsmith

Find domain hacks: names where the extension finishes the word, like **ga.me**, **ta.co** or **beca.me**.

**Web app:** https://nickcason.github.io/dotsmith/

dotsmith takes about 96,000 English words, ranked by how common they are, and splits every one whose ending is a real domain extension. It checks each candidate live, prices it at Cloudflare Registrar's at-cost rates, and lines the results up on their dots. Each dot is that name's status light.

- **Find hacks**: words whose ending is an extension. Filter by word length, letters before the dot, extensions, first-year and renewal price, how common the word is, and spelling (starts with, contains, regex).
- **Browse an extension**: pick one (say `.ing`) and see what's open on it. Names can come from words that end in it, any dictionary word, every short letter combo, or a pattern like `CVCV`.
- **Check names**: paste names. A bare word expands to every extension that finishes it (`taco` gives `ta.co`).

The same engine runs in the browser, as a CLI, and as an MCP server, so Claude can call it as a tool.

## How availability is decided

1. **DNS**: a name with nameservers is registered. Fast, and answers most names.
2. **RDAP**: the extension's own registry is asked directly (IANA's RDAP bootstrap, plus hand-checked servers for `.io`, `.co`, `.me`, `.us`, `.ac` and `.sh`). 200 means registered; 404 means no registration.
3. **Cloudflare Registrar API** (optional; CLI, MCP and `serve` only): an authoritative check that also knows premium and registry-reserved names, and quotes live prices for standard ones.

Without step 3, **open** means the registry has no registration. Registries still price many short or common names as premium, or hold them back, and only the registrar's checkout shows that. Rows for one- and two-letter names say so. *On Cloudflare* opens Cloudflare's own search for the name. That search is built from cached data, so it can show the standard price for a name the registry prices as premium. The signed-in cart runs the live registry check, and its price is the real one. A registry premium costs the same at every registrar (more, where they mark it up), so shopping around doesn't lower it.

Registries rate-limit RDAP. Google's registry, which runs `.ing`, `.dev`, `.app` and others, allows a short burst and then about one lookup every two seconds. dotsmith queues lookups per registry, first come first served, so the best-ranked names confirm first. Until a registry answers, a name with no DNS shows as **likely open** (a hollow green ring).

| Dot | Meaning |
| --- | --- |
| solid green | open: the registry has no registration (or Cloudflare can register it) |
| green ring | likely open: no DNS; registry confirmation pending |
| gold | premium: buyable at a registry-set price |
| violet | reserved: unregistered, but the registry won't sell it |
| small gray | taken |
| red ring | lookups failed |

## CLI

```sh
git clone https://github.com/NickCason/dotsmith && cd dotsmith
npm install            # only the MCP server needs a dependency
node bin/dotsmith.js help
```

```sh
dotsmith hacks -w 4-5 -p 250                 # 4-5 letter words ending in any Cloudflare extension, under $250
dotsmith hacks -w 5 -l 2-3 -e ing,art,me     # just these extensions
dotsmith browse ing -w 5-7 -z 3              # .ing: common 5-7 letter words that end in "ing"
dotsmith browse dev -s words -l 3-5          # dictionary words as the name: ember.dev ...
dotsmith browse ing -s pattern --pattern CC  # every consonant pair + .ing
dotsmith check ga.me spr.ing taco           # bare words expand to every split
dotsmith tlds -p 15                          # Cloudflare extensions under $15
dotsmith hacks -w 4-6 --json                 # machine-readable
dotsmith hacks -w 5 --premium                # include registry-premium names (live mode)
```

Results are cached in `~/.cache/dotsmith/status.json` (taken: 3 days, open: 6 hours). Add `--fresh` to skip the cache.

## Claude (MCP)

```sh
claude mcp add --scope user dotsmith -- node /path/to/dotsmith/bin/dotsmith.js mcp
```

Tools: `find_domain_hacks`, `browse_extension`, `check_domains`, `list_extensions`. Each check call has a time budget (default 45 s). Names still waiting on a rate-limited registry come back as `likely` with a note.

## Cloudflare live mode

Give the CLI, MCP server or `serve` a Cloudflare API token with **Account → Registrar Domains → Read** (it can't register or pay for anything). It's looked for in this order:

- `$DOTSMITH_CF_TOKEN` or `$CLOUDFLARE_REGISTRAR_TOKEN`
- `~/.config/dotsmith/cf-token`
- `~/.cloudflare-registrar-token`

The account comes from `$DOTSMITH_CF_ACCOUNT` / `$CLOUDFLARE_ACCOUNT_ID` or `~/.config/dotsmith/cf-account`. A Registrar-only token can't list accounts, so set one of those. dotsmith then uses `POST /registrar/domain-check`: 20 names per call, 30 calls a minute (about 600 names a minute; dotsmith paces itself). That check is authoritative: premium names, reserved names and live standard prices. Cloudflare's API never returns a premium name's price; only the signed-in checkout does. Results skip premium names unless you ask (`--premium`, or `include_premium` in MCP), since premiums usually cost far more than the extension's standard price.

What it found on 2026-12-02: no 4- or 5-letter word hack on any Cloudflare extension was available at the standard price. Every unregistered one was registry-premium. Standard-price hacks start at 6-7 letters (`endu.red`, `wail.ing`, `minib.us`).

`node scripts/update-tlds.mjs --cf` also refreshes the extension list and standard prices straight from Cloudflare.

## Run the web app locally

```sh
node bin/dotsmith.js serve --port 8765   # http://127.0.0.1:8765/
```

Served this way, the page sends its checks through the local server (and so through Cloudflare live mode, if a token is set). On GitHub Pages it checks straight from the browser.

## Data

| File | Source | Refresh |
| --- | --- | --- |
| `data/words.dat` | [SCOWL](http://wordlist.aspell.net/) sizes 10-70 via [`wordlist-english`](https://www.npmjs.com/package/wordlist-english), ranked by [wordfreq](https://github.com/rspeer/wordfreq) Zipf frequency; plus frequent names, places and slang (off by default) | `python3 scripts/build-words.py` (needs `pip install wordfreq`) |
| `data/tlds.json` | Cloudflare at-cost prices from [cfdomainpricing.com](https://cfdomainpricing.com/prices.json); RDAP servers from [IANA](https://data.iana.org/rdap/dns.json) | `node scripts/update-tlds.mjs` (weekly in CI) |
| `data/rdap.json` | every delegated TLD and its RDAP server, for extensions Cloudflare doesn't sell | same |

IANA's CDN served a truncated `dns.json` on 2026-12-02. The updater fetches with a cache-busting query and keeps the last good copy if parsing fails.

## Development

```sh
npm test                                   # unit tests (no network)
node scripts/smoke.mjs                     # live checks against real registries
node scripts/build-site.mjs                # assemble _site/ for Pages
node scripts/ui-check.mjs http://127.0.0.1:8765/ /tmp/shots phone   # browser screenshots
```

Code: MIT. Word data: SCOWL (Kevin Atkinson, permissive license), wordfreq frequencies (CC BY-SA 4.0). Typeface: Atkinson Hyperlegible Next (SIL OFL 1.1, Braille Institute).
