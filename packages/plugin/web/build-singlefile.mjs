#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_HTML = path.join(__dirname, 'src', 'index.html');
const DIST_DIR = path.join(__dirname, 'dist');
const OUT_HTML = path.join(DIST_DIR, 'app.html');
const MAX_BYTES = 8 * 1024 * 1024;

async function build() {
  const html = await fs.readFile(SRC_HTML, 'utf8');
  await fs.mkdir(DIST_DIR, { recursive: true });
  await fs.writeFile(OUT_HTML, html, 'utf8');
  const stat = await fs.stat(OUT_HTML);
  if (stat.size > MAX_BYTES) {
    throw new Error(`Single-file bundle too large: ${stat.size} bytes`);
  }
  console.log(`[web] Built single-file app.html (${(stat.size / 1024).toFixed(1)} KiB)`);
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
