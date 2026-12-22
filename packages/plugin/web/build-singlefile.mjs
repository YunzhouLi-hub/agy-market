#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_HTML = path.join(__dirname, 'src', 'index.html');
const SRC_CSS = path.join(__dirname, 'src', 'styles.css');
const BRIDGE_ENTRY = path.join(__dirname, 'src', 'bridge.mjs');
const DIST_DIR = path.join(__dirname, 'dist');
const OUT_HTML = path.join(DIST_DIR, 'app.html');
const MAX_BYTES = 8 * 1024 * 1024;
const STYLE_MARKER = '<!-- AGY_STYLE_BUNDLE -->';
const BRIDGE_MARKER = '<!-- AGY_BRIDGE_BUNDLE -->';
const VERSION_MARKER = '__AGY_MARKET_UI_VERSION__';

async function compileCss() {
  const rawCss = await fs.readFile(SRC_CSS, 'utf8');
  const result = await esbuild.transform(rawCss, {
    loader: 'css',
    minify: true
  });
  return result.code;
}

async function build() {
  const [templateHtml, manifest, compiledCss, bundleResult] = await Promise.all([
    fs.readFile(SRC_HTML, 'utf8'),
    fs.readFile(path.join(__dirname, '..', 'plugin.json'), 'utf8').then(JSON.parse),
    compileCss(),
    esbuild.build({
      entryPoints: [BRIDGE_ENTRY],
      inject: [path.join(__dirname, 'src', 'schema-path.mjs')],
      bundle: true,
      write: false,
      format: 'iife',
      globalName: 'AgyMarketBridge',
      platform: 'browser',
      target: ['es2020'],
      minify: true
    })
  ]);

  if (!templateHtml.includes(STYLE_MARKER)) {
    throw new Error(`Missing ${STYLE_MARKER} placeholder in ${SRC_HTML}`);
  }
  if (!templateHtml.includes(BRIDGE_MARKER)) {
    throw new Error(`Missing ${BRIDGE_MARKER} placeholder in ${SRC_HTML}`);
  }
  if (!templateHtml.includes(VERSION_MARKER) || !/^\d+\.\d+\.\d+$/.test(manifest.version)) {
    throw new Error('Missing AGY Market UI version marker or invalid plugin version');
  }

  const safeCss = compiledCss.replace(/<\/style>/gi, '<\\/style>');
  const safeJs = bundleResult.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
  // Verify bundled JS parses cleanly before writing
  new Function(safeJs);

  const finalHtml = templateHtml
    .replace(VERSION_MARKER, manifest.version)
    .replace(STYLE_MARKER, () => `<style>\n${safeCss}\n</style>`)
    .replace(BRIDGE_MARKER, () => `<script>\n${safeJs}\n</script>`);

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
