import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { cancelMarketSelfUpdate, getMarketUpdateStatus, stageMarketSelfUpdate } from '../server/market-self-update.mjs';
import { applyMarketSelfUpdate, clearMarketUpdateJob, finishMarketUpdateBeforeStart, marketUpdatePackageDigest, marketUpdateWorkerPath, readMarketUpdateJson, writeMarketUpdateJson } from '../server/market-update-worker.mjs';
import { createZipBuffer } from '../server/tar.mjs';

const repo = 'https://github.com/YunzhouLi-hub/agy-market';
const asset = 'agy-market-v1.2.4.zip';
const manifest = (version) => JSON.stringify({ name: 'agy-market', version, repository: repo });
const fixtureRuntime = (version) => `
  import readline from 'node:readline';
  export function startStdioServer() {
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', async (line) => {
      const { id, method, params } = JSON.parse(line);
      const version = ${JSON.stringify(version)};
      let result = { serverInfo: { version } };
      if (method === 'tools/call' && params?.name === 'market_update_stage') {
        const { stage } = await import(process.env.AGY_TEST_STAGE_MODULE);
        result = { structuredContent: await stage() };
      } else if (method === 'tools/call' && params?.name === 'market_update_status') {
        const { status } = await import(process.env.AGY_TEST_STAGE_MODULE);
        result = { structuredContent: await status() };
      }
      if (method === 'resources/read') result = { contents: [{ text: 'Market UI ' + version }] };
      if (method === 'tools/list') result = { tools: [{ name: 'market_' + version }] };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
    });
  }
`;

async function fixture(t, { corrupt = false, archiveResponse = (zip) => new Response(zip) } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-self-update-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const pluginsDir = path.join(home, '.gemini', 'config', 'plugins');
  const runningRoot = path.join(pluginsDir, 'agy-market');
  await fs.mkdir(runningRoot, { recursive: true });
  await fs.writeFile(path.join(runningRoot, 'plugin.json'), manifest('1.2.3'));
  await fs.writeFile(path.join(runningRoot, 'old-file'), 'old release');
  const serverDir = path.join(runningRoot, 'server');
  await fs.mkdir(serverDir);
  const entry = await fs.readFile(new URL('../server/index.mjs', import.meta.url), 'utf8');
  const supervisor = await fs.readFile(new URL('../server/mcp-supervisor.mjs', import.meta.url), 'utf8');
  const worker = await fs.readFile(new URL('../server/market-update-worker.mjs', import.meta.url), 'utf8');
  await fs.writeFile(path.join(serverDir, 'index.mjs'), entry);
  await fs.writeFile(path.join(serverDir, 'mcp-supervisor.mjs'), supervisor);
  await fs.writeFile(path.join(serverDir, 'market-update-worker.mjs'), worker);
  await fs.writeFile(path.join(serverDir, 'runtime.mjs'), fixtureRuntime('1.2.3'));
  const files = {
    'plugin.json': manifest('1.2.4'),
    'server/index.mjs': entry,
    'server/mcp-supervisor.mjs': supervisor,
    'server/market-update-worker.mjs': worker,
    'server/runtime.mjs': fixtureRuntime('1.2.4'),
    'web/dist/app.html': '<!doctype html>',
    'mcp_config.json': '{"mcpServers":{"agy-market":{"command":"node","args":["${PLUGIN_ROOT}/server/index.mjs"]}}}',
    'vendor/shared/src/index.mjs': 'export {};',
    'vendor/registry-data/catalog.json': '{}'
  };
  const zip = createZipBuffer(Object.entries(files).map(([name, content]) => ({ path: 'agy-market/' + name, content })));
  const digest = corrupt ? '0'.repeat(64) : createHash('sha256').update(zip).digest('hex');
  const fetchImpl = async (url, options) => {
    if (url === repo + '/releases/latest/download/latest.json') return new Response(null, { status: 404 });
    if (url === 'https://api.github.com/repos/YunzhouLi-hub/agy-market/releases?per_page=20') {
      return Response.json([{ tag_name: 'v1.2.4', draft: false, prerelease: false, assets: [{ name: asset }, { name: 'sha256sums.txt' }] }]);
    }
    if (url === repo + '/releases/download/v1.2.4/sha256sums.txt') return new Response(digest + '  ' + asset + '\n');
    if (url === repo + '/releases/download/v1.2.4/' + asset) return archiveResponse(zip, options);
    throw new Error('Unexpected URL: ' + url);
  };
  let jobDir;
  const options = { runningRoot, pluginsDir, fetchImpl, async launchWorker(dir, jobId) {
    jobDir = dir;
    await writeMarketUpdateJson(marketUpdateWorkerPath(dir, jobId), { pid: process.pid });
  } };
  const stage = ({ expectedVersion = '1.2.4', ...overrides } = {}) =>
    stageMarketSelfUpdate({ expectedVersion }, { ...options, ...overrides });
  const status = () => getMarketUpdateStatus(options);
  const cancel = (jobId) => cancelMarketSelfUpdate({ jobId }, options);
  const installed = async () => JSON.parse(await fs.readFile(path.join(runningRoot, 'plugin.json'), 'utf8')).version;
  return { stage, status, cancel, installed, home, runningRoot, pluginsDir, zip, digest, get jobDir() { return jobDir; } };
}

function restartService(t, update) {
  const replacement = spawn(process.execPath, [path.join(update.runningRoot, 'server/index.mjs')], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, AGY_MARKET_HOME_OVERRIDE: update.home }
  });
  t.after(() => replacement.kill());
  let stderr = '';
  replacement.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const exited = once(replacement, 'exit');
  const response = once(replacement.stdout, 'data').then(([data]) => JSON.parse(data.toString()));
  const initialized = Promise.race([response, exited.then(([code]) => { throw new Error('MCP initialization failed (' + code + ') ' + stderr); })]);
  replacement.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) + '\n');
  return { replacement, initialized, exited };
}

async function checkHotUpdate(t, changeStagedFiles) {
  let stopService;
  t.after(async () => { await stopService?.(); });
  const update = await fixture(t);
  const stagePath = path.join(update.home, 'stage-update.mjs');
  const moduleUrl = new URL('../server/market-self-update.mjs', import.meta.url).href;
  await fs.writeFile(stagePath, `
    import fs from 'node:fs/promises';
    import path from 'node:path';
    import { getMarketUpdateStatus, stageMarketSelfUpdate } from ${JSON.stringify(moduleUrl)};
    const { runningRoot, pluginsDir, zip, digest } = ${JSON.stringify({
      runningRoot: update.runningRoot, pluginsDir: update.pluginsDir,
      zip: update.zip.toString('base64'), digest: update.digest
    })};
    export function status() { return getMarketUpdateStatus({ runningRoot, pluginsDir }); }
    export async function stage() {
      const result = await stageMarketSelfUpdate({ expectedVersion: '1.2.4' }, {
        runningRoot, pluginsDir,
        async fetchImpl(url) {
          if (url.endsWith('/latest.json')) return new Response(null, { status: 404 });
          if (url.startsWith('https://api.github.com/')) return Response.json([
            { tag_name: 'v1.2.4', draft: false, prerelease: false, assets: [{ name: '${asset}' }, { name: 'sha256sums.txt' }] }
          ]);
          if (url.endsWith('/sha256sums.txt')) return new Response(digest + '  ${asset}\\n');
          if (url.endsWith('/${asset}')) return new Response(Buffer.from(zip, 'base64'));
          throw new Error('Unexpected update URL: ' + url);
        }
      });
      if (${changeStagedFiles}) {
        const stagedFile = path.join(pluginsDir, '.agy-market-self-update', 'pending', 'agy-market', 'web', 'dist', 'app.html');
        await fs.appendFile(stagedFile, 'changed after verification');
      }
      return result;
    }
  `);
  const service = spawn(process.execPath, [path.join(update.runningRoot, 'server/index.mjs')], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, AGY_MARKET_HOME_OVERRIDE: update.home, AGY_TEST_STAGE_MODULE: pathToFileURL(stagePath).href }
  });
  const exited = once(service, 'exit');
  stopService = async () => {
    service.stdin.end();
    replies.close();
    await exited;
  };
  let stderr = '';
  service.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const replies = readline.createInterface({ input: service.stdout });
  const pending = new Map();
  const notifications = [];
  replies.on('line', (line) => {
    const reply = JSON.parse(line);
    if (reply.method) notifications.push(reply.method);
    pending.get(reply.id)?.(reply);
  });
  let lastId = 0;
  async function request(method, params) {
    const id = ++lastId;
    const response = new Promise((resolve) => pending.set(id, resolve));
    let timeout;
    service.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    try {
      const deadline = new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('MCP request timed out for ' + method + ': ' + stderr)), 4500);
      });
      const reply = await Promise.race([response, deadline, exited.then(([code]) => { throw new Error('MCP stopped (' + code + ') ' + stderr); })]);
      assert.equal(reply.error, undefined, reply.error?.message);
      return reply.result;
    } finally {
      clearTimeout(timeout);
      pending.delete(id);
    }
  }
  assert.equal((await request('initialize')).serverInfo.version, '1.2.3');
  assert.equal((await request('tools/list')).tools[0].name, 'market_1.2.3');
  const staged = await request('tools/call', { name: 'market_update_stage' });
  assert.equal(staged.structuredContent.activation, 'hot');
  const { structuredContent: outcome } = await request('tools/call', { name: 'market_update_status' });
  assert.equal(outcome.status, changeStagedFiles ? 'failed' : 'installed');
  assert.deepEqual(notifications, ['notifications/tools/list_changed', 'notifications/resources/list_changed']);
  if (changeStagedFiles) assert.match(outcome.error, /integrity check/);
  const expected = changeStagedFiles ? '1.2.3' : '1.2.4';
  assert.equal((await request('tools/list')).tools[0].name, 'market_' + expected);
  const ui = await request('resources/read', { uri: 'ui://market/app.html' });
  assert.equal(ui.contents[0].text, 'Market UI ' + expected);
  assert.equal(await update.installed(), expected);
  assert.equal(service.exitCode, null);
}

test('a verified update switches the tools and UI resource on the same host connection', { timeout: 15000 }, async (t) => {
  await checkHotUpdate(t, false);
});

test('a failed activation reports the error and resumes the previous runtime on the same host connection', { timeout: 15000 }, async (t) => {
  await checkHotUpdate(t, true);
});

for (const hasLength of [true, false]) {
  test(`official update reports live download bytes ${hasLength ? 'with' : 'without'} a known total`, { timeout: 5000 }, async (t) => {
    let firstRead;
    let continueDownload;
    const reading = new Promise((resolve) => { firstRead = resolve; });
    const remaining = new Promise((resolve) => { continueDownload = resolve; });
    const update = await fixture(t, { archiveResponse(zip) {
      return {
        ok: true, status: 200,
        headers: new Headers(hasLength ? { 'content-length': String(zip.length) } : {}),
        body: (async function* () {
          yield zip.subarray(0, 37);
          firstRead();
          await remaining;
          yield zip.subarray(37);
        })()
      };
    } });
    const staging = update.stage();
    try {
      await Promise.race([reading, staging]);
      const status = await update.status();
      assert.equal(status.status, 'preparing');
      assert.deepEqual(status.progress, {
        phase: 'downloading', receivedBytes: 37, totalBytes: hasLength ? update.zip.length : null
      });
    } finally {
      continueDownload();
      assert.equal((await staging).status, 'queued');
    }
    assert.equal((await update.status()).progress, undefined);
  });
}

test('cancelling a stalled download aborts the transfer and lets the same version be retried', { timeout: 5000 }, async (t) => {
  let firstRead;
  const reading = new Promise((resolve) => { firstRead = resolve; });
  let archiveRequests = 0;
  const update = await fixture(t, { archiveResponse(zip, { signal }) {
    if (++archiveRequests > 1) return new Response(zip);
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(zip.subarray(0, 37));
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        firstRead(signal);
      }
    }));
  } });
  const staging = update.stage();
  const signal = await Promise.race([reading, staging]);
  const { jobId, canCancel } = await update.status();
  assert.equal(canCancel, true);
  assert.equal((await update.cancel(jobId)).status, 'cancelled');
  assert.equal(signal.aborted, true);
  assert.equal((await staging).status, 'cancelled');
  assert.equal(await update.installed(), '1.2.3');
  assert.equal((await update.status()).status, 'cancelled');
  const retried = await update.stage();
  assert.equal(retried.status, 'queued');
  assert.notEqual(retried.jobId, jobId);
  await assert.rejects(() => update.cancel(jobId), /changed/i);
});

test('cancelling a verified update makes its detached worker discard the package before shutdown', { timeout: 12000 }, async (t) => {
  const update = await fixture(t);
  const queued = await update.stage({ launchWorker: undefined });
  assert.equal(queued.status, 'queued');
  assert.equal((await update.status()).canCancel, true);
  assert.equal((await update.cancel(queued.jobId)).status, 'cancelled');
  assert.equal((await update.status()).status, 'cancelled');
  assert.equal(await update.installed(), '1.2.3');
  assert.equal((await update.stage()).status, 'queued');
});

test('retry waits for handoff to finish and recovers a stranded verified update', { timeout: 5000 }, async (t) => {
  const update = await fixture(t);
  let workerRecorded;
  let finishHandoff;
  let jobDir;
  const recorded = new Promise((resolve) => { workerRecorded = resolve; });
  const handoff = new Promise((resolve) => { finishHandoff = resolve; });
  const staging = update.stage({ async launchWorker(dir, jobId) {
    jobDir = dir;
    await writeMarketUpdateJson(marketUpdateWorkerPath(dir, jobId), { pid: 0 });
    workerRecorded();
    await handoff;
  } });
  try {
    await Promise.race([recorded, staging]);
    const state = await update.status();
    assert.equal(state.status, 'queued');
    assert.equal(state.canCancel, false);
    assert.equal((await update.stage()).jobId, state.jobId);
    const stateFile = path.join(jobDir, 'state.json');
    const workerFile = marketUpdateWorkerPath(jobDir, state.jobId);
    await writeMarketUpdateJson(workerFile, { pid: process.pid });
    await writeMarketUpdateJson(stateFile, { ...await readMarketUpdateJson(stateFile), ownerPid: 0 });
    assert.equal((await update.status()).status, 'queued');
    assert.equal((await update.stage()).jobId, state.jobId);
    await writeMarketUpdateJson(workerFile, { pid: 0 });
  } finally {
    finishHandoff();
    await staging;
  }
  assert.equal((await update.status()).status, 'interrupted');
  assert.notEqual((await update.stage()).jobId, (await staging).jobId);
  assert.equal(await update.installed(), '1.2.3');
});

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

test('a stale version selection returns the current official release before downloading anything', async (t) => {
  let archiveRequests = 0;
  const update = await fixture(t, { archiveResponse(zip) {
    archiveRequests += 1;
    return new Response(zip);
  } });
  const changed = await update.stage({ expectedVersion: '1.2.3' });
  assert.equal(changed.status, 'release-changed');
  assert.equal(changed.version, '1.2.3');
  assert.deepEqual(changed.release, {
    status: 'update-available', installedVersion: '1.2.3', latestVersion: '1.2.4', releaseUrl: repo + '/releases/tag/v1.2.4'
  });
  assert.deepEqual(await update.status(), changed);
  assert.equal(archiveRequests, 0);
  assert.equal(update.jobDir, undefined);
  assert.equal(await update.installed(), '1.2.3');
  assert.equal((await update.stage({ expectedVersion: changed.release.latestVersion })).status, 'queued');
  assert.equal(archiveRequests, 1);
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
  const result = await applyMarketSelfUpdate(update.jobDir, { rename, platform: 'linux' });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /simulated activation failure/);
  assert.equal(await update.installed(), '1.2.3');
  assert.equal(await fs.readFile(path.join(update.runningRoot, 'old-file'), 'utf8'), 'old release');
});

test('Windows applies the verified package without renaming the locked installation directory', async (t) => {
  const update = await fixture(t);
  await update.stage();
  const previousDigest = await marketUpdatePackageDigest(update.runningRoot);
  const desiredDigest = await marketUpdatePackageDigest(path.join(update.jobDir, 'agy-market'));
  const result = await applyMarketSelfUpdate(update.jobDir, { platform: 'win32', async rename(from, to) {
    if (path.basename(from) === 'agy-market') throw new Error('Windows locked the directory');
    await fs.rename(from, to);
  } });
  assert.equal(result.status, 'installed');
  assert.equal(await marketUpdatePackageDigest(update.runningRoot), desiredDigest);
  assert.equal(await marketUpdatePackageDigest(result.backupPath), previousDigest);
});

test('Windows restores the entire previous package if a later file replacement fails', async (t) => {
  const update = await fixture(t);
  await update.stage();
  const previousDigest = await marketUpdatePackageDigest(update.runningRoot);
  let failedOnce = false;
  const result = await applyMarketSelfUpdate(update.jobDir, { platform: 'win32', async rename(from, to) {
    if (path.basename(to) === 'plugin.json' && !failedOnce) {
      failedOnce = true;
      throw new Error('Windows locked the final manifest');
    }
    await fs.rename(from, to);
  } });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /locked the final manifest/);
  assert.equal(result.backupPath, undefined);
  assert.equal(await marketUpdatePackageDigest(update.runningRoot), previousDigest);
});

test('MCP refuses to load a partially replaced Windows package after the installer has stopped', async (t) => {
  const update = await fixture(t);
  const staged = await update.stage();
  const stateFile = path.join(update.jobDir, 'state.json');
  const backupPath = path.join(path.dirname(update.jobDir), 'backup-1.2.3-test');
  await writeMarketUpdateJson(stateFile, {
    ...await readMarketUpdateJson(stateFile), status: 'applying', strategy: 'files', backupPath, ownerPid: 0
  });
  await writeMarketUpdateJson(marketUpdateWorkerPath(update.jobDir, staged.jobId), { pid: 0 });
  await assert.rejects(finishMarketUpdateBeforeStart(update.runningRoot, update.pluginsDir), /backup-1\.2\.3-test/);
});

test('Windows retains a verified recovery backup and blocks MCP startup when rollback also fails', async (t) => {
  const update = await fixture(t);
  await update.stage();
  const previousDigest = await marketUpdatePackageDigest(update.runningRoot);
  let restoring = false;
  const result = await applyMarketSelfUpdate(update.jobDir, { platform: 'win32', async rename(from, to) {
    if (path.basename(to) === 'plugin.json') {
      restoring = true;
      throw new Error('Windows locked the final manifest');
    }
    if (restoring && path.basename(to) === 'runtime.mjs') throw new Error('Windows locked the runtime during rollback');
    await fs.rename(from, to);
  } });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /rollback failed: Windows locked the runtime/);
  assert.equal(await marketUpdatePackageDigest(result.backupPath), previousDigest);
  assert.equal((await update.status()).backupPath, result.backupPath);
  await assert.rejects(finishMarketUpdateBeforeStart(update.runningRoot, update.pluginsDir),
    error => error.message.includes(result.backupPath));
  await fs.cp(result.backupPath, update.runningRoot, { recursive: true });
  await finishMarketUpdateBeforeStart(update.runningRoot, update.pluginsDir);
  assert.equal(await marketUpdatePackageDigest(update.runningRoot), previousDigest);
  assert.equal((await update.status()).backupPath, undefined);
  assert.equal((await update.stage()).status, 'queued');
});

test('Windows startup recognizes a verified installation when its worker exits just before cleanup', async (t) => {
  const update = await fixture(t);
  const staged = await update.stage();
  const stateFile = path.join(update.jobDir, 'state.json');
  const previous = await readMarketUpdateJson(stateFile);
  const previousDigest = await marketUpdatePackageDigest(update.runningRoot);
  const applied = await applyMarketSelfUpdate(update.jobDir, { platform: 'win32' });
  assert.equal(applied.status, 'installed');
  await fs.mkdir(update.jobDir);
  await writeMarketUpdateJson(stateFile, { ...previous, status: 'applying', strategy: 'files', previousDigest,
    backupPath: applied.backupPath, ownerPid: 0 });
  await writeMarketUpdateJson(marketUpdateWorkerPath(update.jobDir, staged.jobId), { pid: 0 });
  await finishMarketUpdateBeforeStart(update.runningRoot, update.pluginsDir);
  assert.equal((await update.status()).status, 'installed');
  assert.equal(await update.installed(), '1.2.4');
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

test('a stale cleanup cannot retire the next staged update', async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agy-retire-')));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const jobDir = path.join(home, '.agy-market-self-update', 'pending');
  const stateFile = path.join(jobDir, 'state.json');
  const current = { jobId: randomUUID(), status: 'queued' };
  await fs.mkdir(jobDir, { recursive: true });
  await writeMarketUpdateJson(stateFile, current);
  await assert.rejects(clearMarketUpdateJob(jobDir, { jobId: randomUUID(), status: 'installed' }), /job changed/);
  assert.deepEqual(await readMarketUpdateJson(stateFile), current);
});

test('Windows preserves the previous update state while locked and publishes once released', {
  skip: process.platform !== 'win32', timeout: 15000
}, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-state-lock-'));
  const file = path.join(home, 'state.json');
  const queued = { jobId: randomUUID(), status: 'queued' };
  const ready = { ...queued, ready: true };
  await writeMarketUpdateJson(file, queued);
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $stream = [IO.File]::Open($env:AGY_TEST_STATE, 'Open', 'Read', 'Read')
    try { [Console]::WriteLine('locked'); [Console]::ReadLine() } finally { $stream.Dispose() }
  `], { windowsHide: true, env: { ...process.env, AGY_TEST_STATE: file }, stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = once(holder, 'exit');
  t.after(async () => {
    holder.stdin.end();
    await exited;
    await fs.rm(home, { recursive: true, force: true });
  });
  const signal = await Promise.race([once(holder.stdout, 'data'), exited]);
  assert.equal(String(signal[0]).trim(), 'locked');
  await assert.rejects(writeMarketUpdateJson(file, ready), { code: /^(EPERM|EACCES|EBUSY)$/ });
  assert.deepEqual(await readMarketUpdateJson(file), queued);
  assert.deepEqual(await fs.readdir(home), ['state.json']);
  const release = delay(200).then(() => holder.stdin.end());
  await writeMarketUpdateJson(file, ready);
  await release;
  assert.deepEqual(await readMarketUpdateJson(file), ready);
  assert.deepEqual(await fs.readdir(home), ['state.json']);
});

test('Windows retires a finished update after another process releases pending', {
  skip: process.platform !== 'win32', timeout: 10000
}, async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agy-retire-')));
  const root = path.join(home, '.agy-market-self-update');
  const jobDir = path.join(root, 'pending');
  const jobId = randomUUID();
  await fs.mkdir(jobDir, { recursive: true });
  await writeMarketUpdateJson(path.join(jobDir, 'state.json'), { jobId, status: 'applying' });
  const result = { jobId, status: 'installed', version: '1.2.4' };
  await writeMarketUpdateJson(path.join(root, 'result.json'), result);
  const holder = spawn(process.execPath, ['-e', 'process.stdin.resume(); console.log("ready")'], {
    cwd: jobDir, windowsHide: true
  });
  const exited = once(holder, 'exit');
  t.after(async () => {
    holder.stdin.end();
    await exited;
    await fs.rm(home, { recursive: true, force: true });
  });
  await once(holder.stdout, 'data');
  await assert.rejects(fs.rename(jobDir, path.join(root, 'probe')), { code: /^(EPERM|EACCES|EBUSY)$/ });
  const release = delay(300).then(() => holder.stdin.end());
  await clearMarketUpdateJob(jobDir, result);
  await release;
  assert.deepEqual(await fs.readdir(root), ['result.json']);
  assert.deepEqual(await readMarketUpdateJson(path.join(root, 'result.json')), result);
});

test('restarting only the MCP service loads the new runtime after detached activation', { timeout: 20000 }, async (t) => {
  const update = await fixture(t);
  const script = `
    import { stageMarketSelfUpdate } from ${JSON.stringify(new URL('../server/market-self-update.mjs', import.meta.url).href)};
    const { runningRoot, pluginsDir, zip, digest } = JSON.parse(process.env.AGY_UPDATE_TEST_FIXTURE);
    process.stdin.resume();
    const fetchImpl = async (url) => {
      if (url.endsWith('/latest.json')) return new Response(null, { status: 404 });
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
  const { replacement, initialized, exited: replacementExited } = restartService(t, update);
  try {
    await once(replacement.stderr, 'data');
    assert.equal(await update.installed(), '1.2.3');
  } finally {
    child.stdin.end();
  }
  assert.equal((await exited)[0], 0, stderr);
  assert.equal((await initialized).result.serverInfo.version, '1.2.4');
  replacement.stdin.end();
  assert.equal((await replacementExited)[0], 0);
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

test('MCP service startup keeps the existing version if the detached updater has stopped', { timeout: 10000 }, async (t) => {
  const update = await fixture(t);
  const staged = await update.stage();
  const stateFile = path.join(update.jobDir, 'state.json');
  await writeMarketUpdateJson(stateFile, { ...await readMarketUpdateJson(stateFile), ownerPid: 0 });
  await writeMarketUpdateJson(marketUpdateWorkerPath(update.jobDir, staged.jobId), { pid: 0 });
  assert.equal((await update.status()).status, 'interrupted');
  const { replacement, initialized, exited } = restartService(t, update);
  assert.equal((await initialized).result.serverInfo.version, '1.2.3');
  replacement.stdin.end();
  assert.equal((await exited)[0], 0);
  assert.equal((await update.status()).status, 'interrupted');
});

test('MCP startup waits when the installation directory is between the two renames', { timeout: 5000 }, async (t) => {
  const update = await fixture(t);
  await update.stage();
  let movedCurrent;
  let completeSwap;
  const moved = new Promise((resolve) => { movedCurrent = resolve; });
  const remaining = new Promise((resolve) => { completeSwap = resolve; });
  const applying = applyMarketSelfUpdate(update.jobDir, { platform: 'linux', async rename(from, to) {
    await fs.rename(from, to);
    if (path.basename(to).startsWith('backup-')) {
      movedCurrent();
      await remaining;
    }
  } });
  await Promise.race([moved, applying]);
  const starting = finishMarketUpdateBeforeStart(update.runningRoot, update.pluginsDir);
  try {
    assert.equal(await Promise.race([starting.then(() => 'ready'), delay(150, 'waiting')]), 'waiting');
  } finally {
    completeSwap();
    await applying;
  }
  await starting;
  assert.equal(await update.installed(), '1.2.4');
});

test('malformed staging data does not block the current MCP service', { timeout: 5000 }, async (t) => {
  const update = await fixture(t);
  await update.stage();
  await fs.writeFile(path.join(update.jobDir, 'state.json'), '{');
  const { replacement, initialized, exited } = restartService(t, update);
  assert.equal((await initialized).result.serverInfo.version, '1.2.3');
  replacement.stdin.end();
  assert.equal((await exited)[0], 0);
  await assert.rejects(update.status, SyntaxError);
});
