#!/usr/bin/env node
// Render web/icon.svg to the PNG sizes iOS and the manifest want.
import { chromium } from 'playwright';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const svg = await readFile(path.join(WEB, 'icon.svg'), 'utf8');
const browser = await chromium.launch();
for (const size of [180, 512]) {
  const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
  await page.setContent(`<html><body style="margin:0;background:#172042">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`);
  await page.screenshot({ path: path.join(WEB, `icon-${size}.png`), omitBackground: false });
  await page.close();
  console.log(`icon-${size}.png`);
}
await browser.close();
