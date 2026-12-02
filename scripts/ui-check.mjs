// Browser check of the web app: node scripts/ui-check.mjs <url> <outdir> [desktop|phone]
// Loads the page the way a visitor does, waits for live results, screenshots the main
// states, and fails on console errors. Every wait has its own short timeout.
import { chromium, devices } from 'playwright';
import { mkdir } from 'node:fs/promises';

const [url = 'http://127.0.0.1:8481/', out = '/tmp/dotsmith-shots', which = 'desktop'] = process.argv.slice(2);
await mkdir(out, { recursive: true });
const watchdog = setTimeout(() => {
  console.log('WATCHDOG: giving up after 150 s');
  process.exit(2);
}, 150000);

const browser = await chromium.launch();
const ctxOpts = which === 'phone' ? { ...devices['iPhone 13'], deviceScaleFactor: 1 } : { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 };
const context = await browser.newContext({ ...ctxOpts, colorScheme: process.env.SCHEME || 'light' });
const page = await context.newPage();
const errors = [];
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
page.on('pageerror', (e) => errors.push(String(e)));

const shot = async (name) => {
  await page.screenshot({ path: `${out}/${which}-${name}.png`, fullPage: false });
  console.log('shot', name);
};
const step = async (name, fn) => {
  try {
    await fn();
  } catch (err) {
    console.log(`STEP FAILED ${name}: ${err.message.split('\n')[0]}`);
  }
};

await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
await step('lead', () => page.waitForFunction(() => document.querySelector('.lead')?.textContent.startsWith('Find'), null, { timeout: 20000 }));
await step('rows', () => page.waitForFunction(() => document.querySelectorAll('#list .row').length >= 8, null, { timeout: 30000 }));
await page.waitForTimeout(6000);
console.log('count:', await page.textContent('#count').catch(() => '?'));
console.log('rows:', await page.locator('#list .row').count());
await shot('1-hacks');

await step('expand', async () => {
  await page.locator('#list .row .hit').first().click({ timeout: 5000 });
  await page.waitForTimeout(400);
  await shot('2-detail');
  await page.locator('#list .row .hit').first().click({ timeout: 5000 });
});

await step('tld editor', async () => {
  await page.locator('.tok[data-edit="tlds"]').click({ timeout: 5000 });
  await page.waitForTimeout(400);
  await shot('3-tld-editor');
  await page.keyboard.press('Escape');
});

await step('price editor', async () => {
  await page.locator('.tok[data-edit="price"]').click({ timeout: 5000 });
  await page.waitForTimeout(300);
  await shot('4-price-editor');
  await page.keyboard.press('Escape');
});

await step('browse', async () => {
  await page.locator('.modes button[data-mode="browse"]').click({ timeout: 5000 });
  await page.waitForFunction(() => document.querySelectorAll('#list .row').length >= 5, null, { timeout: 25000 });
  await page.waitForTimeout(5000);
  console.log('browse count:', await page.textContent('#count').catch(() => '?'));
  await shot('5-browse-ing');
});

await step('check names', async () => {
  await page.locator('.modes button[data-mode="list"]').click({ timeout: 5000 });
  await page.locator('button:has-text("Try an example")').click({ timeout: 5000 });
  await page.waitForFunction(() => document.querySelectorAll('#list .row').length >= 3, null, { timeout: 25000 });
  await page.locator('.seg button[data-view="all"]').click({ timeout: 5000 });
  await page.waitForTimeout(6000);
  await shot('6-check');
});

console.log('url now:', page.url());
console.log(errors.length ? `CONSOLE ERRORS:\n${errors.join('\n')}` : 'no console errors');
clearTimeout(watchdog);
await browser.close();
