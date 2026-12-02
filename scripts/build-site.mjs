#!/usr/bin/env node
// Assemble the static site for GitHub Pages: web/ + src/core -> core/ + data/ -> _site/
import { cp, rm, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, process.argv[2] || '_site');
if (path.dirname(OUT) !== ROOT || !path.basename(OUT).startsWith('_')) throw new Error(`refusing to build into ${OUT}: use a _name directory inside the repo`);
await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
await cp(path.join(ROOT, 'web'), OUT, { recursive: true });
await cp(path.join(ROOT, 'src', 'core'), path.join(OUT, 'core'), { recursive: true });
await cp(path.join(ROOT, 'data'), path.join(OUT, 'data'), { recursive: true });
console.log(`site -> ${path.relative(ROOT, OUT)}/`);
