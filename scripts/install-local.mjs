#!/usr/bin/env node
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PLUGIN_SRC = path.join(REPO_ROOT, 'packages', 'plugin');
const SHARED_SRC = path.join(REPO_ROOT, 'packages', 'shared');
const REGISTRY_DATA_SRC = path.join(REPO_ROOT, 'packages', 'registry', 'data');

const TARGET_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-market');

async function copyDir(src, dest, exclude = new Set(['test', 'node_modules'])) {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    if (exclude.has(entry.name)) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDir(s, d, exclude);
    } else if (entry.isFile()) {
      await fs.copyFile(s, d);
    }
  }
}

async function rewriteSharedImports(serverDir) {
  const entries = await fs.readdir(serverDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.mjs')) continue;
    const full = path.join(serverDir, entry.name);
    const content = await fs.readFile(full, 'utf8');
    if (content.includes('../../shared/src/index.mjs')) {
      await fs.writeFile(
        full,
        content.replaceAll('../../shared/src/index.mjs', '../vendor/shared/src/index.mjs'),
        'utf8'
      );
    }
  }
}

async function main() {
  console.log(`[install-local] Installing standalone AGY Market plugin to ${TARGET_DIR}`);
  let inPlaceUpdate = false;
  try {
    await fs.rm(TARGET_DIR, { recursive: true, force: true });
  } catch (err) {
    if (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') {
      inPlaceUpdate = true;
      console.log('[install-local] Target directory is in use by Antigravity; performing in-place file update...');
    } else {
      throw err;
    }
  }
  await copyDir(PLUGIN_SRC, TARGET_DIR);
  await copyDir(SHARED_SRC, path.join(TARGET_DIR, 'vendor', 'shared'));
  await copyDir(REGISTRY_DATA_SRC, path.join(TARGET_DIR, 'vendor', 'registry-data'), new Set(['catalog.min.json']));
  await rewriteSharedImports(path.join(TARGET_DIR, 'server'));
  console.log(
    inPlaceUpdate
      ? '[install-local] Updated in-place! Refresh agy-market_agy-market in MCP Servers settings (or restart Antigravity) to reload server changes.'
      : '[install-local] Done! Open customization://agy-market or restart Antigravity.'
  );
}

main().catch((err) => {
  console.error('[install-local] Failed:', err);
  process.exit(1);
});
