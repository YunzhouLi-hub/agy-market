#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_HTML = path.join(__dirname, 'src', 'index.html');
const BRIDGE_ENTRY = path.join(__dirname, 'src', 'bridge.mjs');
const DIST_DIR = path.join(__dirname, 'dist');
const OUT_HTML = path.join(DIST_DIR, 'app.html');
const MAX_BYTES = 8 * 1024 * 1024;
const BRIDGE_MARKER = '<!-- AGY_BRIDGE_BUNDLE -->';

async function build() {
  const [templateHtml, bundleResult] = await Promise.all([
    fs.readFile(SRC_HTML, 'utf8'),
    esbuild.build({
      entryPoints: [BRIDGE_ENTRY],
      bundle: true,
      write: false,
      format: 'iife',
      globalName: 'AgyMarketBridge',
      platform: 'browser',
      target: ['es2020'],
      minify: true
    })
  ]);

  if (!templateHtml.includes(BRIDGE_MARKER)) {
    throw new Error(`Missing ${BRIDGE_MARKER} placeholder in ${SRC_HTML}`);
  }

  const jsCode = bundleResult.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
  const finalHtml = templateHtml.replace(BRIDGE_MARKER, `<script>\n${jsCode}\n</script>`);

  await fs.mkdir(DIST_DIR, { recursive: true });
  await fs.writeFile(OUT_HTML, finalHtml, 'utf8');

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
