#!/usr/bin/env node
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as esbuild from 'esbuild';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SRC_HTML = path.join(__dirname, 'src', 'index.html');
const SRC_CSS = path.join(__dirname, 'src', 'styles.css');
const BRIDGE_ENTRY = path.join(__dirname, 'src', 'bridge.mjs');
const DIST_DIR = path.join(__dirname, 'dist');
const OUT_HTML = path.join(DIST_DIR, 'app.html');
const MAX_BYTES = 8 * 1024 * 1024;
const STYLE_MARKER = '<!-- AGY_STYLE_BUNDLE -->';
const BRIDGE_MARKER = '<!-- AGY_BRIDGE_BUNDLE -->';

async function compileTailwindCss() {
  const twCli = path.join(REPO_ROOT, 'node_modules', '@tailwindcss', 'cli', 'dist', 'index.mjs');
  const tmpCssOut = path.join(DIST_DIR, '.styles.tmp.css');
  await fs.mkdir(DIST_DIR, { recursive: true });
  try {
    await execFileAsync(process.execPath, [twCli, '-i', SRC_CSS, '-o', tmpCssOut, '--minify'], {
      cwd: REPO_ROOT,
      timeout: 30000
    });
    return await fs.readFile(tmpCssOut, 'utf8');
  } finally {
    await fs.rm(tmpCssOut, { force: true }).catch(() => {});
  }
}

async function build() {
  const [templateHtml, compiledCss, bundleResult] = await Promise.all([
    fs.readFile(SRC_HTML, 'utf8'),
    compileTailwindCss(),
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

  if (!templateHtml.includes(STYLE_MARKER)) {
    throw new Error(`Missing ${STYLE_MARKER} placeholder in ${SRC_HTML}`);
  }
  if (!templateHtml.includes(BRIDGE_MARKER)) {
    throw new Error(`Missing ${BRIDGE_MARKER} placeholder in ${SRC_HTML}`);
  }

  const safeCss = compiledCss.replace(/<\/style>/gi, '<\\/style>');
  const safeJs = bundleResult.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
  // Verify bundled JS parses cleanly before writing
  new Function(safeJs);

  const finalHtml = templateHtml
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
