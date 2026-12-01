import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { getMarketUpdateStatus, stageMarketSelfUpdate } from '../server/market-self-update.mjs';
import { applyMarketSelfUpdate } from '../server/market-update-worker.mjs';
import { createZipBuffer } from '../server/tar.mjs';

const repo = 'https://github.com/YunzhouLi-hub/agy-market';
const asset = 'agy-market-v1.2.4.zip';
const manifest = (version) => JSON.stringify({ name: 'agy-market', version, repository: repo });

async function fixture(t, { corrupt = false } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-self-update-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const pluginsDir = path.join(home, '.gemini', 'config', 'plugins');
  const runningRoot = path.join(pluginsDir, 'agy-market');
  await fs.mkdir(runningRoot, { recursive: true });
  await fs.writeFile(path.join(runningRoot, 'plugin.json'), manifest('1.2.3'));
  await fs.writeFile(path.join(runningRoot, 'old-file'), 'old release');
  const files = {
    'plugin.json': manifest('1.2.4'),
    'server/index.mjs': 'export {};',
    'web/dist/app.html': '<!doctype html>',
    'mcp_config.json': '{"mcpServers":{"agy-market":{"command":"node","args":["${PLUGIN_ROOT}/server/index.mjs"]}}}',
    'vendor/shared/src/index.mjs': 'export {};',
    'vendor/registry-data/catalog.json': '{}'
  };
  const zip = createZipBuffer(Object.entries(files).map(([name, content]) => ({ path: 'agy-market/' + name, content })));
  const digest = corrupt ? '0'.repeat(64) : createHash('sha256').update(zip).digest('hex');
  const fetchImpl = async (url) => {
    if (url === 'https://api.github.com/repos/YunzhouLi-hub/agy-market/releases?per_page=20') {
      return Response.json([{ tag_name: 'v1.2.4', draft: false, prerelease: false, assets: [{ name: asset }, { name: 'sha256sums.txt' }] }]);
    }
    if (url === repo + '/releases/download/v1.2.4/sha256sums.txt') return new Response(digest + '  ' + asset + '\n');
    if (url === repo + '/releases/download/v1.2.4/' + asset) return new Response(zip);
    throw new Error('Unexpected URL: ' + url);
  };
  let jobDir;
  const options = { runningRoot, pluginsDir, fetchImpl, launchWorker: async (dir) => { jobDir = dir; } };
  const stage = () => stageMarketSelfUpdate({ expectedVersion: '1.2.4' }, options);
  const status = () => getMarketUpdateStatus(options);
  const installed = async () => JSON.parse(await fs.readFile(path.join(runningRoot, 'plugin.json'), 'utf8')).version;
  return { stage, status, installed, runningRoot, pluginsDir, zip, digest, get jobDir() { return jobDir; } };
}

test('official update stages the verified ZIP and activates it with a backup after shutdown', async (t) => {
  const update = await fixture(t);
  assert.equal((await update.stage()).status, 'queued');
  assert.equal((await update.status()).status, 'queued');
  assert.equal(await update.installed(), '1.2.3');
  assert.equal((await update.stage()).status, 'queued');

  const result = await applyMarketSelfUpdate(update.jobDir);
  assert.equal(result.status, 'installed');
  assert.equal(await update.installed(), '1.2.4');
  assert.equal((await update.status()).status, 'installed');
  assert.equal(await fs.readFile(path.join(result.backupPath, 'old-file'), 'utf8'), 'old release');
});

test('official update rejects a checksum mismatch before changing the installed plugin', async (t) => {
  const update = await fixture(t, { corrupt: true });
  await assert.rejects(update.stage, /SHA-256/);
  assert.equal(await update.installed(), '1.2.3');
  assert.equal((await update.status()).status, 'failed');
  assert.equal(update.jobDir, undefined);
});

test('automatic installation requires the separate saved opt-in', async (t) => {
  const update = await fixture(t);
  const home = path.resolve(update.pluginsDir, '..', '..', '..');
  const savedHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(() => {
    if (savedHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = savedHome;
  });
  await assert.rejects(
    () => stageMarketSelfUpdate({ expectedVersion: '1.2.4', automatic: true }),
    /Automatic AGY Market installation is disabled/
  );
  assert.equal(await update.installed(), '1.2.3');
});

test('official update restores the initial plugin when the staged directory cannot be activated', async (t) => {
  const update = await fixture(t);
  await update.stage();
  const rename = (from, to) => {
    if (from === path.join(update.jobDir, 'agy-market')) throw new Error('simulated activation failure');
    return fs.rename(from, to);
  };
  const result = await applyMarketSelfUpdate(update.jobDir, { rename });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /simulated activation failure/);
  assert.equal(await update.installed(), '1.2.3');
  assert.equal(await fs.readFile(path.join(update.runningRoot, 'old-file'), 'utf8'), 'old release');
});

test('a changed staged file is rejected before touching the original installation', async (t) => {
  const update = await fixture(t);
  await update.stage();
  await fs.writeFile(path.join(update.jobDir, 'agy-market', 'server/index.mjs'), 'changed after verification');
  const result = await applyMarketSelfUpdate(update.jobDir);
  assert.equal(result.status, 'failed');
  assert.match(result.error, /integrity check/);
  assert.equal(await update.installed(), '1.2.3');
});

test('the detached updater waits for the serving process to exit before installing', { timeout: 20000 }, async (t) => {
  const update = await fixture(t);
  const script = `
    import { stageMarketSelfUpdate } from ${JSON.stringify(new URL('../server/market-self-update.mjs', import.meta.url).href)};
    const { runningRoot, pluginsDir, zip, digest } = JSON.parse(process.env.AGY_UPDATE_TEST_FIXTURE);
    process.stdin.resume();
    const fetchImpl = async (url) => {
      if (url === 'https://api.github.com/repos/YunzhouLi-hub/agy-market/releases?per_page=20') {
        return Response.json([{ tag_name: 'v1.2.4', draft: false, prerelease: false,
          assets: [{ name: 'agy-market-v1.2.4.zip' }, { name: 'sha256sums.txt' }] }]);
      }
      if (url.endsWith('/sha256sums.txt')) return new Response(digest + '  agy-market-v1.2.4.zip\\n');
      if (url.endsWith('/agy-market-v1.2.4.zip')) return new Response(Buffer.from(zip, 'base64'));
      throw new Error('Unexpected URL: ' + url);
    };
    const result = await stageMarketSelfUpdate({ expectedVersion: '1.2.4' }, { runningRoot, pluginsDir, fetchImpl });
    console.log(result.status);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      AGY_UPDATE_TEST_FIXTURE: JSON.stringify({
        runningRoot: update.runningRoot, pluginsDir: update.pluginsDir,
        zip: update.zip.toString('base64'), digest: update.digest
      })
    }
  });
  t.after(() => child.kill());
  const exited = once(child, 'exit');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const ready = once(child.stdout, 'data').then(([data]) => data.toString().trim());
  const failed = exited.then(([code]) => { throw new Error('Serving process stopped early (' + code + ') ' + stderr); });
  assert.equal(await Promise.race([ready, failed]), 'queued');
  assert.equal(await update.installed(), '1.2.3');
  assert.equal((await update.status()).status, 'queued');
  child.stdin.end();
  assert.equal((await exited)[0], 0, stderr);
  const root = path.join(update.pluginsDir, '.agy-market-self-update');
  const deadline = Date.now() + 5000;
  let entries;
  do {
    entries = await fs.readdir(root);
    if (entries.includes('result.json') && !entries.includes('pending')) break;
    await delay(50);
  } while (Date.now() < deadline);
  assert.ok(entries.includes('result.json') && !entries.includes('pending'), await fs.readFile(path.join(root, 'worker.log'), 'utf8'));
  assert.equal((await update.status()).status, 'installed');
  assert.equal(await update.installed(), '1.2.4');
});
