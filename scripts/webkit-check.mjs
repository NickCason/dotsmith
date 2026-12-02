// Drive the live site as an iPhone in WebKit and report what the checker actually does:
//   node scripts/webkit-check.mjs [url] [outdir]
import { webkit, devices } from 'playwright';
import { mkdir } from 'node:fs/promises';

const [url = 'https://nickcason.github.io/dotsmith/', out = '/tmp/dotsmith-webkit'] = process.argv.slice(2);
await mkdir(out, { recursive: true });
const watchdog = setTimeout(() => {
  console.log('WATCHDOG: giving up after 120 s');
  process.exit(2);
}, 120000);

const browser = await webkit.launch();
const ctx = await browser.newContext({ ...devices['iPhone 13'], deviceScaleFactor: 2 });
const page = await ctx.newPage();
const net = { doh: 0, dohOk: 0, rdap: 0, rdapStatus: {}, failed: {} };
page.on('request', (r) => {
  const u = r.url();
  if (u.includes('dns-query') || u.includes('dns.google')) net.doh++;
  else if (u.includes('/domain/')) net.rdap++;
});
page.on('response', (r) => {
  const u = r.url();
  if (u.includes('dns-query') || u.includes('dns.google')) net.dohOk++;
  else if (u.includes('/domain/')) net.rdapStatus[r.status()] = (net.rdapStatus[r.status()] || 0) + 1;
});
page.on('requestfailed', (r) => {
  const k = `${new URL(r.url()).host}: ${r.failure()?.errorText}`;
  net.failed[k] = (net.failed[k] || 0) + 1;
});
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => m.type() === 'error' && !/status of 404|Failed to load resource/.test(m.text()) && errors.push(m.text().slice(0, 200)));

await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
for (const t of [3, 8, 15, 25]) {
  await page.waitForTimeout(t === 3 ? 3000 : (t - [3, 8, 15, 25][[3, 8, 15, 25].indexOf(t) - 1]) * 1000);
  const s = await page.evaluate(() => ({
    count: document.querySelector('#count')?.textContent,
    rows: document.querySelectorAll('#list .row').length,
    classes: [...document.querySelectorAll('#list .row')].reduce((m, r) => ((m[r.className.replace('row ', '')] = (m[r.className.replace('row ', '')] || 0) + 1), m), {}),
  }));
  console.log(`t=${t}s`, JSON.stringify(s), `doh=${net.doh}/${net.dohOk} rdap=${net.rdap} ${JSON.stringify(net.rdapStatus)}`);
}
await page.screenshot({ path: `${out}/open-view.png` });
await page.evaluate(() => document.querySelector('#tally').scrollIntoView());
await page.waitForTimeout(400);
await page.screenshot({ path: `${out}/open-list.png` });
await page.locator('.seg button[data-view="all"]').click({ timeout: 5000 }).catch((e) => console.log('all-click failed', e.message));
await page.waitForTimeout(1500);
await page.evaluate(() => document.querySelector('#tally').scrollIntoView());
await page.waitForTimeout(400);
await page.screenshot({ path: `${out}/all-view.png` });
console.log('failed requests:', JSON.stringify(net.failed));
console.log(errors.length ? `ERRORS:\n${errors.join('\n')}` : 'no page errors');
clearTimeout(watchdog);
await Promise.race([browser.close(), new Promise((r) => setTimeout(r, 5000))]);
process.exit(0);
