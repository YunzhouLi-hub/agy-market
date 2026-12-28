#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(import.meta.url);
const direct = process.argv[1] && path.resolve(process.argv[1]) === entry;

async function loadStartupGate() {
  // The worker can replace the installation directory after Node has read this entry point.
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await import(`./market-update-worker.mjs?startup=${attempt}`);
    } catch (error) {
      if (attempt >= 20 || !['ERR_MODULE_NOT_FOUND', 'ENOENT'].includes(error.code)) throw error;
      await delay(50);
    }
  }
}

export let handleRpcMessage, handleToolCall, startStdioServer, TOOL_DEFINITIONS;

// A supervisor loaded before the upgrade cannot receive background activation requests.
const legacyParent = process.argv[2] === '--agy-market-runtime' && process.argv[3] !== '--background-activation';
if (direct && (process.argv[2] !== '--agy-market-runtime' || legacyParent)) {
  // Keep startup helpers separate from the module graph loaded after activation.
  const { finishMarketUpdateBeforeStart } = await loadStartupGate();
  const pluginsDir = path.join(process.env.AGY_MARKET_HOME_OVERRIDE || os.homedir(), '.gemini', 'config', 'plugins');
  const finishUpdate = () => finishMarketUpdateBeforeStart(path.dirname(path.dirname(entry)), pluginsDir);
  await finishUpdate();
  const { superviseMcp } = await import('./mcp-supervisor.mjs');
  if (legacyParent) console.error('[agy-market:self-update] Enabling background activation under a legacy supervisor');
  await superviseMcp(entry, finishUpdate, { legacyParent });
} else {
  if (direct) {
    // Standard output is reserved for MCP, including when tools log internally.
    console.log = console.info = console.debug = console.error;
  }
  ({ handleRpcMessage, handleToolCall, startStdioServer, TOOL_DEFINITIONS } = await import('./runtime.mjs'));
  if (direct) startStdioServer();
}
