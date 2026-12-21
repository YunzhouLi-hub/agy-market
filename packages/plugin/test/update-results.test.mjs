import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { getMarketPaths, loadInstalledState, saveInstalledState } from '../server/state.mjs';
import { setUpdateSkipped } from '../server/update-policy.mjs';
import { checkUpdates } from '../server/updater.mjs';

const success = async () => Response.json({ sha: 'b'.repeat(40) });
const failure = async () => new Response('unavailable', { status: 404 });
async function setup(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-update-results-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  await saveInstalledState({ records: Object.fromEntries(['one', 'two'].map((id) => [id, {
    id, installDirName: id, targetPath: path.join(home, id), type: 'plugin',
    source: { repoUrl: `https://github.com/example/${id}`, branch: 'main', installedCommitSha: 'a'.repeat(40) }
  }])) });
}

test('partial check failure retains known updates with timestamps but excludes them from batch', async (t) => {
  await setup(t);
  const initial = await checkUpdates({ fetchImpl: success });
  assert.equal(initial.updates.length, 2);
  const result = await checkUpdates({ fetchImpl: (url) => url.includes('/one/') ? failure() : success() });
  assert.equal(result.updates.length, 2);
  assert.equal(result.failedChecks.length, 1);
  assert.equal(result.failedChecks[0].id, 'one');
  assert.equal(result.updates.find((item) => item.id === 'one').checkFailed, true);
  assert.ok(Date.parse(result.failedChecks[0].lastSuccessAt));
  assert.equal(result.updates.find(item => item.id === 'two').directionReview, true);
  assert.deepEqual(result.batchPlan.safeIds, []);
  const disk = JSON.parse(await fs.readFile(getMarketPaths().updateResultsFile));
  assert.equal(disk.entries.one.update.targetKey, initial.updates[0].targetKey);
  const recovered = await checkUpdates({ fetchImpl: success });
  assert.equal(recovered.failedChecks.length, 0);
  assert.ok(recovered.updates.every(item => !item.checkFailed && item.directionReview));
  assert.deepEqual(recovered.batchPlan.safeIds, []);
  const current = await checkUpdates({ fetchImpl: async () => Response.json({ sha: 'a'.repeat(40) }) });
  assert.equal(current.updates.length, 0);
  assert.equal((await checkUpdates({ fetchImpl: failure })).updates.length, 0);
});

test('retained results obey skip policy and invalidate on source, version changes and uninstall', async (t) => {
  await setup(t);
  const first = await checkUpdates({ fetchImpl: success });
  await setUpdateSkipped({ id: 'one', targetKey: first.updates[0].targetKey, skip: true });
  const skipped = await checkUpdates({ fetchImpl: failure });
  assert.deepEqual(skipped.updates.map((item) => item.id), ['two']);
  assert.equal(skipped.skippedUpdates[0].checkFailed, true);
  const state = await loadInstalledState();
  state.records.one.source.repoUrl = 'https://github.com/example/rebound';
  state.records.two.source.installedCommitSha = 'c'.repeat(40);
  await saveInstalledState(state);
  const changed = await checkUpdates({ fetchImpl: failure });
  assert.equal(changed.updates.length, 0);
  assert.equal(changed.skippedUpdates.length, 0);
  assert.equal(changed.failedChecks.every((item) => !item.lastSuccessAt), true);
  await checkUpdates({ fetchImpl: success });
  delete state.records.one;
  await saveInstalledState(state);
  await checkUpdates({ fetchImpl: failure });
  assert.equal(Object.hasOwn(JSON.parse(await fs.readFile(getMarketPaths().updateResultsFile)).entries, 'one'), false);
});

test('concurrent checks serialize and a changed installation cannot publish a stale result', async (t) => {
  await setup(t);
  let release;
  let entered;
  const waiting = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const first = checkUpdates({ ids: ['one'], fetchImpl: async () => { entered(); await gate; return success(); } });
  await waiting;
  let secondStarted = false;
  const second = checkUpdates({ ids: ['two'], fetchImpl: async () => { secondStarted = true; return success(); } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(secondStarted, false);
  const state = await loadInstalledState();
  delete state.records.one;
  await saveInstalledState(state);
  release();
  assert.equal((await first).updates.length, 0);
  assert.equal((await second).updates.length, 1);
  const result = await checkUpdates({ fetchImpl: failure });
  assert.deepEqual(result.updates.map((item) => item.id), ['two']);
});

test('independent MCP processes cannot overwrite each other and recover an interrupted check lease', { timeout: 15000 }, async (t) => {
  await setup(t);
  const moduleUrl = new URL('../server/updater.mjs', import.meta.url).href;
  const script = `
    import { once } from 'node:events';
    import { checkUpdates } from ${JSON.stringify(moduleUrl)};
    await checkUpdates({ ids: ['one'], fetchImpl: async () => {
      process.send('ready'); await once(process, 'message');
      return Response.json({ sha: 'b'.repeat(40) });
    } });
    process.disconnect();
  `;
  function launch() {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env }, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc']
    });
    let errors = '';
    child.stderr.on('data', (data) => { errors += data; });
    const done = once(child, 'exit');
    return { child, done, errors: () => errors };
  }
  const first = launch();
  try {
    await once(first.child, 'message');
    await assert.rejects(checkUpdates({ ids: ['two'], fetchImpl: success }), { code: 'AGY_UPDATE_CHECK_BUSY' });
    first.child.send('continue');
    const [code] = await first.done;
    assert.equal(code, 0, first.errors());
    await checkUpdates({ ids: ['two'], fetchImpl: success });
    const entries = JSON.parse(await fs.readFile(getMarketPaths().updateResultsFile)).entries;
    assert.deepEqual(Object.keys(entries).sort(), ['one', 'two']);
  } finally {
    if (first.child.exitCode === null) { first.child.kill(); await first.done; }
  }
  const interrupted = launch();
  try {
    await once(interrupted.child, 'message');
    interrupted.child.kill();
    await interrupted.done;
    const result = await checkUpdates({ fetchImpl: failure });
    assert.deepEqual(result.updates.map((item) => item.id), ['one', 'two']);
    assert.equal(result.batchPlan.safeIds.length, 0);
  } finally {
    if (interrupted.child.exitCode === null && interrupted.child.signalCode === null) {
      interrupted.child.kill(); await interrupted.done;
    }
  }
});
