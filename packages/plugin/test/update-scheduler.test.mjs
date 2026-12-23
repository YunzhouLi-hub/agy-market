import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createUpdateScheduler } from '../server/update-scheduler.mjs';
import { installationFingerprint } from '../server/update-results.mjs';
import { setUpdateSkipped } from '../server/update-policy.mjs';

const HOUR = 60 * 60 * 1000;
const initialTime = Date.UTC(2026, 11, 7, 0, 0, 0);

async function fixture(t, overrides = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-update-scheduler-'));
  const root = path.join(home, '.agy-market');
  await fs.mkdir(root);
  const paths = { root, settingsFile: path.join(root, 'settings.json'), installedFile: path.join(root, 'installed.json') };
  const records = Object.fromEntries(['one', 'two'].map((id) => [id, {
    id, type: 'plugin', targetPath: path.join(home, id), installedAt: '2026-12-01T00:00:00.000Z',
    source: { repoUrl: `https://github.com/example/${id}`, installedCommitSha: 'a'.repeat(40) }
  }]));
  const settings = { autoCheckUpdates: true, updateCheckIntervalHours: 6 };
  let clock = initialTime;
  let nextTimer = 0;
  const timers = new Map();
  const logs = [];
  const instances = [];
  const calls = [];
  const result = (updates = [], failedChecks = []) => ({
    checkedAt: new Date(clock).toISOString(), checkedCount: Object.keys(records).length,
    failedCount: failedChecks.length, failedChecks, catalogWarning: '', updateCount: updates.length,
    updates, skippedUpdates: [], batchPlan: { concurrencyLimit: 2, safeIds: [], pausedCount: 0 }
  });
  const update = (id = 'one', target = 'b') => ({
    id, name: id, installationFingerprint: installationFingerprint(records[id]),
    targetKey: target.repeat(64), currentVersion: '1.0.0', latestVersion: '2.0.0', latestRiskHint: 'low'
  });
  const deps = {
    paths, now: () => clock, loadSettings: async () => settings, loadInstalledState: async () => ({ records }),
    withStateLease: (operation) => operation(),
    checkUpdates: async (options) => { calls.push(options); return result([update()]); },
    setTimeout(callback, delay) { timers.set(++nextTimer, { callback, at: clock + delay }); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
    log: (message, detail) => logs.push({ message, detail }),
    ...overrides
  };
  function create(extra = {}) {
    const scheduler = createUpdateScheduler({ ...deps, ...extra });
    instances.push(scheduler);
    return scheduler;
  }
  async function advance(ms) {
    clock += ms;
    for (;;) {
      const due = [...timers].find(([, timer]) => timer.at <= clock);
      if (!due) return;
      timers.delete(due[0]);
      await due[1].callback();
    }
  }
  const file = path.join(root, 'update-schedule.json');
  t.after(async () => {
    instances.forEach((scheduler) => scheduler.stop());
    await fs.rm(home, { recursive: true, force: true });
  });
  return {
    home, paths, file, settings, records, timers, logs, calls, result, update, create, advance,
    time: () => clock, setTime: (value) => { clock = value; },
    read: async () => JSON.parse(await fs.readFile(file, 'utf8'))
  };
}

test('creating a scheduler has no filesystem or timer side effects and disabled checks stay disabled', async (t) => {
  const f = await fixture(t);
  f.settings.autoCheckUpdates = false;
  const scheduler = f.create();
  assert.equal(f.timers.size, 0);
  await assert.rejects(fs.stat(f.file), { code: 'ENOENT' });
  const status = await scheduler.start();
  assert.equal(status.enabled, false);
  assert.equal(status.nextCheckAt, '');
  await f.advance(24 * HOUR);
  assert.equal(f.calls.length, 0);
  scheduler.stop();
  assert.equal(f.timers.size, 0);
});

test('read-only status before initialization reflects settings without starting checks or creating state', async (t) => {
  const f = await fixture(t);
  f.settings.updateCheckIntervalHours = 3;
  const status = await f.create().getStatus();
  assert.equal(status.enabled, true);
  assert.equal(status.intervalHours, 3);
  assert.equal(status.nextCheckAt, '');
  assert.equal(f.calls.length, 0);
  assert.equal(f.timers.size, 0);
  await assert.rejects(fs.stat(f.file), { code: 'ENOENT' });
});

test('background checks run with no UI and respect every interval, disable and re-enable setting', async (t) => {
  const f = await fixture(t);
  const scheduler = f.create();
  await scheduler.start();
  await f.advance(29999);
  assert.equal(f.calls.length, 0);
  await f.advance(1);
  assert.equal(f.calls.length, 1);
  const completed = await scheduler.getStatus();
  assert.equal(completed.running, false);
  assert.equal(completed.lastAttemptAt, new Date(f.time()).toISOString());
  assert.equal(completed.lastSuccessAt, completed.lastAttemptAt);
  assert.equal(completed.nextCheckAt, new Date(f.time() + 6 * HOUR).toISOString());
  assert.deepEqual(f.calls[0], { refreshCatalog: true });
  for (const hours of [1, 3, 6, 12, 24]) {
    f.settings.updateCheckIntervalHours = hours;
    const status = await scheduler.refresh();
    assert.equal(status.nextCheckAt, new Date(f.time() + hours * HOUR).toISOString());
    assert.equal(f.calls.length, 1);
  }
  f.settings.autoCheckUpdates = false;
  await scheduler.refresh();
  await f.advance(24 * HOUR);
  assert.equal(f.calls.length, 1);
  f.settings.autoCheckUpdates = true;
  await scheduler.refresh();
  await f.advance(30000);
  assert.equal(f.calls.length, 2);
});

test('restart preserves future due time and catches up once when the persisted due time has passed', async (t) => {
  const f = await fixture(t);
  const first = f.create();
  const original = await first.start();
  first.stop();
  await f.advance(10000);
  const restarted = f.create();
  assert.equal((await restarted.start()).nextCheckAt, original.nextCheckAt);
  await f.advance(19999);
  assert.equal(f.calls.length, 0);
  await f.advance(1);
  assert.equal(f.calls.length, 1);
  restarted.stop();
  await f.advance(12 * HOUR);
  const overdue = f.create();
  await overdue.start();
  await f.advance(0);
  assert.equal(f.calls.length, 2);
  await f.advance(0);
  assert.equal(f.calls.length, 2);
});

test('settings changed by another process are detected while the backend is alive', async (t) => {
  const f = await fixture(t);
  f.settings.autoCheckUpdates = false;
  const scheduler = f.create();
  await scheduler.start();
  f.settings.autoCheckUpdates = true;
  await f.advance(60000);
  assert.equal(f.calls.length, 0);
  assert.equal((await scheduler.getStatus()).nextCheckAt, new Date(f.time() + 30000).toISOString());
  await f.advance(30000);
  assert.equal(f.calls.length, 1);
});

test('an interrupted persisted attempt labels retained updates before retrying immediately after restart', async (t) => {
  const f = await fixture(t);
  const first = f.create();
  await first.checkUpdates();
  const saved = await f.read();
  saved.attempt = { id: 'interrupted', startedAt: saved.lastAttemptAt, source: 'automatic' };
  await fs.writeFile(f.file, JSON.stringify(saved));
  const restarted = f.create();
  const recovered = await restarted.start();
  assert.match(recovered.lastError, /上次扩展更新检查中断/);
  assert.equal(recovered.nextCheckAt, new Date(f.time()).toISOString());
  assert.equal(recovered.lastResult.updates[0].checkFailed, true);
  assert.deepEqual(recovered.lastResult.batchPlan.safeIds, []);
  await f.advance(0);
  assert.equal(f.calls.length, 2);
  assert.equal((await restarted.getStatus()).lastError, '');
});

test('acknowledgements persist for exact installation and target, and successful no-update checks clear reminders', async (t) => {
  const f = await fixture(t);
  let target = 'b';
  let available = true;
  const make = () => f.create({ checkUpdates: async () => f.result(available ? [f.update('one', target)] : []) });
  const first = make();
  await first.checkUpdates();
  const initial = await first.getStatus();
  assert.equal(initial.unreadCount, 1);
  await first.acknowledge(['unknown-target']);
  assert.equal((await first.getStatus()).unreadCount, 1);
  assert.equal((await first.acknowledge([initial.notifications[0].key])).unreadCount, 0);
  const restarted = make();
  await restarted.checkUpdates();
  assert.equal((await restarted.getStatus()).unreadCount, 0);
  target = 'c';
  await restarted.checkUpdates();
  assert.equal((await restarted.getStatus()).unreadCount, 1);
  available = false;
  await restarted.checkUpdates();
  const empty = await restarted.getStatus();
  assert.equal(empty.unreadCount, 0);
  assert.deepEqual(empty.notifications, []);
  assert.deepEqual((await f.read()).notifications, []);
});

test('persisted skip policy governs status, reopen, batch eligibility and receipts without another network check', async (t) => {
  const f = await fixture(t);
  const other = await fixture(t);
  const previousHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  t.after(() => {
    if (previousHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previousHome;
  });
  process.env.AGY_MARKET_HOME_OVERRIDE = f.home;
  await fs.writeFile(f.paths.installedFile, JSON.stringify({ records: f.records }));
  let checks = 0;
  const scheduler = f.create({ checkUpdates: async () => { checks++; return f.result([f.update('one'), f.update('two')]); } });
  await scheduler.checkUpdates();
  const initial = await scheduler.getStatus();
  const one = initial.notifications.find((item) => item.id === 'one');
  const two = initial.notifications.find((item) => item.id === 'two');
  const acknowledged = await scheduler.acknowledge([one.key]);
  const acknowledgedAt = acknowledged.notifications.find((item) => item.id === 'one').acknowledgedAt;
  await setUpdateSkipped({ id: 'one', targetKey: one.targetKey, skip: true });
  // Status and policy remain bound to the scheduler profile even if a test/embedding changes HOME.
  process.env.AGY_MARKET_HOME_OVERRIDE = other.home;
  const skipped = await scheduler.getStatus();
  assert.deepEqual(skipped.lastResult.updates.map((item) => item.id), ['two']);
  assert.deepEqual(skipped.lastResult.skippedUpdates.map((item) => item.id), ['one']);
  assert.deepEqual(skipped.lastResult.batchPlan.safeIds, ['two']);
  assert.deepEqual(skipped.notifications.map((item) => item.id), ['two']);
  assert.equal(skipped.unreadCount, 1);
  await scheduler.refresh();
  assert.deepEqual((await f.read()).lastResult.batchPlan.safeIds, ['two']);
  assert.deepEqual((await f.create().getStatus()).notifications.map((item) => item.id), ['two']);
  process.env.AGY_MARKET_HOME_OVERRIDE = f.home;
  await setUpdateSkipped({ id: 'one', targetKey: one.targetKey, skip: false });
  const restored = await f.create().getStatus();
  assert.deepEqual(restored.lastResult.batchPlan.safeIds.sort(), ['one', 'two']);
  assert.equal(restored.lastResult.skippedUpdates.length, 0);
  assert.equal(restored.notifications.find((item) => item.id === 'one').acknowledgedAt, acknowledgedAt);
  assert.equal(restored.unreadCount, 1);
  // A hidden reminder cannot accidentally be acknowledged, and remains unread when restored.
  await setUpdateSkipped({ id: 'two', targetKey: two.targetKey, skip: true });
  await scheduler.acknowledge([two.key]);
  await setUpdateSkipped({ id: 'two', targetKey: two.targetKey, skip: false });
  const unread = await f.create().getStatus();
  assert.equal(unread.notifications.find((item) => item.id === 'two').acknowledgedAt, '');
  assert.equal(unread.unreadCount, 1);
  assert.equal(checks, 1);
  const skipDir = path.join(f.paths.root, 'update-skips');
  await setUpdateSkipped({ id: 'one', targetKey: one.targetKey, skip: true });
  const [policyFile] = await fs.readdir(skipDir);
  await fs.writeFile(path.join(skipDir, policyFile), '{invalid');
  await assert.rejects(scheduler.getStatus(), SyntaxError);
  assert.equal(checks, 1);
});

test('partial and global failures retain labelled results, exclude stale items from batch and preserve success time', async (t) => {
  const f = await fixture(t);
  let behavior = 'success';
  const scheduler = f.create({ checkUpdates: async () => {
    if (behavior === 'global') throw new Error('catalog unavailable');
    if (behavior === 'partial') return f.result([
      { ...f.update('one'), checkFailed: true, lastConfirmedAt: new Date(initialTime).toISOString() }, f.update('two')
    ], [{ id: 'one', installationFingerprint: installationFingerprint(f.records.one), error: 'network unavailable', lastSuccessAt: new Date(initialTime).toISOString(), retainedUpdate: true }]);
    return f.result([f.update('one'), f.update('two')]);
  } });
  await scheduler.checkUpdates();
  const lastSuccess = (await scheduler.getStatus()).lastSuccessAt;
  await f.advance(1000);
  behavior = 'partial';
  await scheduler.checkUpdates();
  const partial = await scheduler.getStatus();
  assert.equal(partial.lastSuccessAt, lastSuccess);
  assert.match(partial.lastError, /network unavailable/);
  assert.equal(partial.notifications.find((item) => item.id === 'one').checkFailed, true);
  assert.deepEqual(partial.lastResult.batchPlan.safeIds, ['two']);
  behavior = 'global';
  await f.advance(1000);
  await assert.rejects(scheduler.checkUpdates(), /catalog unavailable/);
  const failed = await scheduler.getStatus();
  assert.equal(failed.lastSuccessAt, lastSuccess);
  assert.equal(failed.lastError, 'catalog unavailable');
  assert.equal(failed.lastResult.updates.every((item) => item.checkFailed), true);
  assert.deepEqual(failed.lastResult.batchPlan.safeIds, []);
  assert.equal(failed.running, false);
  assert.ok(Date.parse(failed.nextCheckAt) > f.time());
  assert.equal((await f.read()).lastError, 'catalog unavailable');
  assert.ok(f.logs.some((entry) => entry.detail?.error === 'catalog unavailable'));
  behavior = 'success';
  await scheduler.checkUpdates();
  assert.equal((await scheduler.getStatus()).lastError, '');
  assert.equal((await scheduler.getStatus()).notifications.some((item) => item.checkFailed), false);
});

test('scoped manual checks merge other results and scope whole-check errors to the requested IDs', async (t) => {
  const f = await fixture(t);
  let fail = false;
  const scheduler = f.create({ checkUpdates: async ({ ids } = {}) => {
    if (fail) throw new Error('lookup failed');
    return f.result((ids || ['one', 'two']).map((id) => f.update(id)));
  } });
  await scheduler.checkUpdates();
  const response = await scheduler.checkUpdates({ ids: ['one'] });
  assert.deepEqual(response.updates.map((item) => item.id), ['one']);
  assert.equal((await scheduler.getStatus()).lastResult.updates.length, 2);
  fail = true;
  await assert.rejects(scheduler.checkUpdates({ ids: ['one'] }), /lookup failed/);
  assert.deepEqual((await scheduler.getStatus()).lastResult.batchPlan.safeIds, ['two']);
});

test('install receipts retire only matching failed checks and their persisted summary', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-failed-receipts-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const paths = { root, installedFile: path.join(root, 'installed.json'), settingsFile: path.join(root, 'settings.json') };
  const records = Object.fromEntries(['one', 'two'].map(id => [id, { id, type: 'plugin', updatedAt: '2026-12-22T00:00:00Z' }]));
  const failedChecks = Object.values(records).map(record => ({
    id: record.id, installationFingerprint: installationFingerprint(record), error: 'HTTP 403', stage: 'rate-limit'
  }));
  const scheduler = createUpdateScheduler({ paths });
  const state = await scheduler.getStatus();
  const file = path.join(root, 'update-schedule.json');
  const save = () => fs.writeFile(paths.installedFile, JSON.stringify({ records }));
  state.lastResult = {
    checkedAt: new Date().toISOString(), checkedCount: 2, updates: [], skippedUpdates: [],
    coverage: failedChecks.map(row => ({ ...row, status: 'failed' })), failedChecks, failedCount: 2
  };
  state.lastError = 'one: HTTP 403; two: HTTP 403';
  await fs.writeFile(file, JSON.stringify(state));
  await save();
  assert.equal((await scheduler.getStatus()).lastResult.failedCount, 2);
  records.one.lastUpdateJobId = 'new-install';
  await save();
  const partial = await scheduler.getStatus();
  assert.deepEqual(partial.lastResult.failedChecks.map(row => row.id), ['two']);
  assert.equal(partial.lastError, 'two: HTTP 403');
  records.two.lastUpdateJobId = 'another-install';
  await save();
  await scheduler.refresh();
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(saved.lastError, '');
  assert.equal(saved.lastResult.failedCount, 0);
  assert.deepEqual(saved.lastResult.coverage, []);
  assert.equal(saved.lastSuccessAt, '');
  state.lastError = 'catalog unavailable';
  await fs.writeFile(file, JSON.stringify(state));
  assert.equal((await scheduler.getStatus()).lastError, 'catalog unavailable');
});

test('status removes changed or uninstalled entries without waiting for the next scheduled check', async (t) => {
  const f = await fixture(t);
  const scheduler = f.create({ checkUpdates: async () => f.result([f.update('one'), f.update('two')]) });
  await scheduler.checkUpdates();
  f.records.one.source.installedCommitSha = 'c'.repeat(40);
  delete f.records.two;
  const status = await scheduler.getStatus();
  assert.equal(status.unreadCount, 0);
  assert.deepEqual(status.lastResult.updates, []);
  assert.deepEqual(status.lastResult.batchPlan.safeIds, []);
});

test('concurrent scheduler instances run a due check once and status stays readable during the check', async (t) => {
  const f = await fixture(t);
  let release;
  let entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const began = new Promise((resolve) => { entered = resolve; });
  let count = 0;
  const check = async () => { count++; entered(); await gate; return f.result([f.update()]); };
  const one = f.create({ checkUpdates: check });
  const two = f.create({ checkUpdates: check });
  await one.start();
  one.stop();
  f.setTime(initialTime + 30000);
  const first = one.runScheduled();
  await began;
  assert.equal((await two.getStatus()).running, true);
  const second = two.runScheduled();
  release();
  await Promise.all([first, second]);
  assert.equal(count, 1);
  assert.equal((await two.getStatus()).running, false);
});

test('independent processes cannot duplicate work or clobber state and recover an interrupted attempt', { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  const scheduler = f.create({ withStateLease: undefined });
  await scheduler.start();
  scheduler.stop();
  f.setTime(initialTime + 30000);
  const moduleUrl = new URL('../server/update-scheduler.mjs', import.meta.url).href;
  const script = `
    import { once } from 'node:events';
    import { createUpdateScheduler } from ${JSON.stringify(moduleUrl)};
    const scheduler = createUpdateScheduler({
      paths: ${JSON.stringify(f.paths)}, now: () => ${f.time()},
      loadSettings: async () => (${JSON.stringify(f.settings)}),
      loadInstalledState: async () => ({ records: ${JSON.stringify(f.records)} }),
      checkUpdates: async () => { process.send('checking'); await once(process, 'message'); return ${JSON.stringify(f.result([f.update()]))}; }
    });
    await scheduler.runScheduled();
    process.disconnect();
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env }, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc']
  });
  let errors = '';
  child.stderr.on('data', (data) => { errors += data; });
  const done = once(child, 'exit');
  try {
    const ready = await Promise.race([once(child, 'message'), done.then(() => { throw new Error(errors || 'child exited before checking'); })]);
    assert.equal(ready[0], 'checking');
    const before = await f.read();
    assert.equal((await scheduler.getStatus()).running, true);
    await assert.rejects(scheduler.runScheduled(), { code: 'AGY_UPDATE_SCHEDULE_BUSY' });
    await assert.rejects(scheduler.acknowledge([]), { code: 'AGY_UPDATE_SCHEDULE_BUSY' });
    assert.deepEqual(await f.read(), before);
    child.kill();
    await done;
    const recovered = await scheduler.runScheduled();
    assert.equal(recovered.running, false);
    assert.equal(f.calls.length, 1);
    assert.ok(f.logs.some((entry) => entry.message === 'Recovering interrupted check'));
    await scheduler.runScheduled();
    assert.equal(f.calls.length, 1);
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await done; }
  }
});

test('corrupt state and invalid settings fail visibly without overwriting the evidence', async (t) => {
  const f = await fixture(t);
  const scheduler = f.create();
  await fs.writeFile(f.file, '{broken-json');
  await assert.rejects(scheduler.start(), SyntaxError);
  assert.equal(await fs.readFile(f.file, 'utf8'), '{broken-json');
  assert.ok(f.logs.some((entry) => entry.message === 'Scheduler operation failed'));
  scheduler.stop();
  await fs.writeFile(f.file, 'null');
  await assert.rejects(scheduler.start(), /更新调度记录格式无效/);
  assert.equal(await fs.readFile(f.file, 'utf8'), 'null');
  scheduler.stop();
  await fs.rm(f.file);
  f.settings.updateCheckIntervalHours = 2;
  await assert.rejects(scheduler.start(), /自动更新检查设置无效/);
  assert.equal(f.calls.length, 0);
});

test('scheduled check failures persist their reason and retry on the configured cadence without a tight loop', async (t) => {
  const f = await fixture(t);
  let count = 0;
  const scheduler = f.create({ checkUpdates: async () => { count++; throw new Error('offline'); } });
  await scheduler.start();
  await f.advance(30000);
  assert.equal(count, 1);
  assert.equal((await scheduler.getStatus()).lastError, 'offline');
  assert.equal((await f.read()).lastSuccessAt, '');
  await f.advance(30000);
  assert.equal(count, 1);
  await f.advance(6 * HOUR);
  assert.equal(count, 2);
  assert.ok(f.logs.some((entry) => entry.message === 'Background check failed; will retry'));
});
