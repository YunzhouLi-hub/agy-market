#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const MAX_HTML_BYTES = 8 * 1024 * 1024; // 8 MiB safety ceiling (host cap is 10 MiB)

async function main() {
  const errors = [];

  const pluginJson = JSON.parse(
    await fs.readFile(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8')
  );
  for (const field of ['name', 'displayName', 'version', 'description', 'logo']) {
    if (!pluginJson[field]) errors.push(`plugin.json missing "${field}"`);
  }

  const mcpConfig = JSON.parse(
    await fs.readFile(path.join(PLUGIN_ROOT, 'mcp_config.json'), 'utf8')
  );
  if (!mcpConfig.mcpServers?.['agy-market']?.command) {
    errors.push('mcp_config.json missing mcpServers.agy-market.command');
  }

  const logoPath = path.join(PLUGIN_ROOT, pluginJson.logo || 'assets/logo.svg');
  try {
    await fs.access(logoPath);
  } catch {
    errors.push(`logo file not found: ${pluginJson.logo}`);
  }

  const appHtmlPath = path.join(PLUGIN_ROOT, 'web/dist/app.html');
  try {
    const stat = await fs.stat(appHtmlPath);
    if (stat.size === 0) errors.push('web/dist/app.html is empty');
    if (stat.size > MAX_HTML_BYTES) {
      errors.push(`web/dist/app.html exceeds 8 MiB (${stat.size} bytes)`);
    }
    const html = await fs.readFile(appHtmlPath, 'utf8');
    if (/<script[^>]+src=["']https?:\/\//i.test(html)) {
      errors.push('web/dist/app.html must not contain external <script src="http..."> tags');
    }
    for (const match of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      try {
        new Function(match[1]);
      } catch (syntaxErr) {
        errors.push(`web/dist/app.html inline script syntax error: ${syntaxErr.message}`);
      }
    }
  } catch {
    errors.push('web/dist/app.html not built yet (run npm run build:ui)');
  }

  if (errors.length > 0) {
    console.error('[validate-plugin] FAILED:\n- ' + errors.join('\n- '));
    process.exit(1);
  }
  console.log('[validate-plugin] PASSED');
}

main();
