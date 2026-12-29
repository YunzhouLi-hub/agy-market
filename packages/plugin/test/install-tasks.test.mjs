import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createInstallTaskManager } from '../server/install-tasks.mjs';
import { handleToolCall, TOOL_DEFINITIONS } from '../server/runtime.mjs';
import { installCommit, installPrepare, validateInstallCommit } from '../server/installer.mjs';
import { atomicWriteJson, cleanupStaleTmpDirs, getMarketPaths, loadInstalledState } from '../server/state.mjs';
import { createTarGzBuffer } from '../server/tar.mjs';
import { withStateLease } from '../server/state-lease.mjs';

const source = 'https://github.com/example/task-fixture';
const archive = createTarGzBuffer([
  { path: 'repo/plugin.json', content: '{"name":"task-fixture","version":"1.0.0"}' },
  { path: 'repo/skills/demo/SKILL.md', content: '---\nname: demo\ndescription: fixture\n---\n' }
]);
const offlinePrepare = (args) => installPrepare({ ...args, archiveBuffer: archive, validateHostCli: false });

async function setup(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-install-task-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  const managers = [];
  t.after(async () => {
    for (const manager of managers) await manager.shutdownInstallTasks();
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  return { home, manager: (options = {}) => {
    const manager = createInstallTaskManager({ prepare: offlinePrepare, pollMs: 20, ...options });
    managers.push(manager);
    return manager;
  } };
}

async function until(manager, taskId, status) {
  const deadline = Date.now() + 6000;
  let task;
  while (Date.now() < deadline) {
    task = await manager.getInstallTask(taskId);
    if (task.status === status) return task;
    await delay(15);
  }
  assert.fail(`Expected ${status}, got ${JSON.stringify(task)}`);
}

test('persists before preparation, restores confirmation after reopening, protects staging and commits once', async (t) => {
  const fixture = await setup(t);
  let began = false;
  const manager = fixture.manager({ prepare: async (args) => {
    began = true;
    const taskFile = path.join(getMarketPaths().root, 'install-tasks', args.jobId.replace('job_', 'task_') + '.json');
    assert.equal(JSON.parse(await fs.readFile(taskFile)).status, 'preparing');
    return offlinePrepare(args);
  } });
  const started = await manager.startInstallTask({ source });
  assert.equal(began, false);
  assert.equal(started.status, 'preparing');
  const prepared = await until(manager, started.taskId, 'awaiting-confirmation');
  assert.equal(prepared.result.jobId, started.jobId);
  const stage = path.join(getMarketPaths().tmpDir, started.jobId);
  await fs.utimes(stage, new Date(0), new Date(0));
  const reopened = fixture.manager();
  assert.equal((await reopened.initializeInstallTasks()).tasks[0].status, 'awaiting-confirmation');
  await cleanupStaleTmpDirs({ protectedJobIds: await reopened.getProtectedInstallJobIds(), maxAgeMs: 1 });
  await fs.access(path.join(stage, '.job.json'));
  await assert.rejects(reopened.commitInstallTask({ taskId: started.taskId, jobId: 'job_other' }), /不匹配/);
  assert.equal((await reopened.commitInstallTask({ taskId: started.taskId })).status, 'installing');
  await assert.rejects(reopened.commitInstallTask({ taskId: started.taskId }), /等待确认/);
  const installed = await until(reopened, started.taskId, 'installed');
  assert.equal(installed.result.success, true);
  const summary = (await reopened.listInstallTasks()).tasks.find((task) => task.taskId === started.taskId);
  assert.equal(summary.result, undefined);
  assert.deepEqual(summary.activationGuide, installed.result.activationGuide);
  assert.equal((await loadInstalledState()).records['example__task-fixture'].lastInstallJobId, started.jobId);
  assert.deepEqual(await reopened.getProtectedInstallJobIds(), []);
});

test('risk acknowledgement errors leave the task awaiting confirmation', async (t) => {
  const fixture = await setup(t);
  const manager = fixture.manager({ prepare: (args) => installPrepare({ ...args, validateHostCli: false,
    archiveBuffer: createTarGzBuffer([
      { path: 'repo/plugin.json', content: '{"name":"task-fixture","version":"1.0.0"}' },
      { path: 'repo/package.json', content: '{"scripts":{"postinstall":"node thirdparty.js"}}' },
      { path: 'repo/thirdparty.js', content: 'throw new Error("must never execute");' }
    ]) }) });
  const task = await manager.startInstallTask({ source });
  const prepared = await until(manager, task.taskId, 'awaiting-confirmation');
  assert.equal(prepared.result.scanReport.requiresExplicitRiskAck, true);
  await assert.rejects(manager.commitInstallTask({ taskId: task.taskId }), /风险确认/);
  assert.equal((await manager.getInstallTask(task.taskId)).status, 'awaiting-confirmation');
  await manager.commitInstallTask({ taskId: task.taskId, acceptRisk: true, acceptCoverageReview: true });
  assert.equal((await until(manager, task.taskId, 'installed')).result.success, true);
});

test('download failure remains visible and retry creates a separately persisted task', async (t) => {
  const fixture = await setup(t);
  let attempts = 0;
  const manager = fixture.manager({ prepare: (args) => ++attempts === 1
    ? installPrepare({ ...args, validateHostCli: false, fetchImpl: async () => new Response('offline', { status: 404 }) })
    : offlinePrepare(args) });
  const first = await manager.startInstallTask({ source });
  const failed = await until(manager, first.taskId, 'failed');
  assert.match(failed.error.message, /HTTP 404/);
  const next = await manager.retryInstallTask(first.taskId);
  assert.notEqual(next.jobId, first.jobId);
  assert.equal(next.retryOf, first.taskId);
  await until(manager, next.taskId, 'awaiting-confirmation');
  assert.equal((await manager.getInstallTask(first.taskId)).status, 'failed');
  await manager.cancelInstallTask(next.taskId);
  assert.equal((await manager.getInstallTask(next.taskId)).status, 'cancelled');
  await assert.rejects(fs.access(path.join(getMarketPaths().tmpDir, next.jobId)), { code: 'ENOENT' });
});

test('shutdown aborts preparation and saves an actionable interrupted task', async (t) => {
  const fixture = await setup(t);
  let receivedAbort = false;
  let entered;
  const startedPreparing = new Promise((resolve) => { entered = resolve; });
  const manager = fixture.manager({ prepare: async ({ signal }) => {
    entered();
    try { await delay(20000, null, { signal }); }
    catch { receivedAbort = true; throw signal.reason; }
  } });
  const task = await manager.startInstallTask({ source });
  await startedPreparing;
  await manager.shutdownInstallTasks();
  assert.equal(receivedAbort, true);
  const reopened = fixture.manager();
  const interrupted = await reopened.getInstallTask(task.taskId);
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(interrupted.error.code, 'AGY_INSTALL_INTERRUPTED');
  await until(reopened, (await reopened.retryInstallTask(task.taskId)).taskId, 'awaiting-confirmation');
});

test('committed installed record repairs a task whose terminal state could not be saved', async (t) => {
  const fixture = await setup(t);
  let blockTerminalWrite = true;
  const manager = fixture.manager({ writeJson: async (file, value) => {
    if (value.status === 'installed' && blockTerminalWrite) throw Object.assign(new Error('disk unavailable'), { code: 'EIO' });
    return atomicWriteJson(file, value);
  } });
  const task = await manager.startInstallTask({ source });
  await until(manager, task.taskId, 'awaiting-confirmation');
  await manager.commitInstallTask({ taskId: task.taskId });
  await manager.shutdownInstallTasks();
  await assert.rejects(manager.getInstallTask(task.taskId), /disk unavailable/);
  blockTerminalWrite = false;
  const restarted = fixture.manager({ processAlive: () => false });
  const recovered = await restarted.getInstallTask(task.taskId);
  assert.equal(recovered.status, 'installed');
  assert.equal(recovered.result.success, true);
  assert.equal(recovered.result.recovered, true);
});

test('commit transaction cannot be cancelled and shutdown waits for it', async (t) => {
  const fixture = await setup(t);
  let finish;
  let entered;
  const enteredCommit = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { finish = resolve; });
  const manager = fixture.manager({ commit: async (args) => { entered(); await gate; return installCommit(args); } });
  const task = await manager.startInstallTask({ source });
  await until(manager, task.taskId, 'awaiting-confirmation');
  await manager.commitInstallTask({ taskId: task.taskId });
  await enteredCommit;
  await assert.rejects(manager.cancelInstallTask(task.taskId), /不能取消/);
  let stopped = false;
  const stopping = manager.shutdownInstallTasks().then(() => { stopped = true; });
  await delay(20);
  assert.equal(stopped, false);
  finish();
  await stopping;
  assert.equal((await manager.getInstallTask(task.taskId)).status, 'installed');
});

async function childTask(t, home) {
  const moduleUrl = new URL('../server/install-tasks.mjs', import.meta.url).href;
  const script = `
    import { createInstallTaskManager } from ${JSON.stringify(moduleUrl)};
    import { setTimeout as delay } from 'node:timers/promises';
    const manager = createInstallTaskManager({ pollMs: 20, prepare: async ({ signal }) => {
      try { await delay(30000, null, { signal }); } catch { throw signal.reason; }
    } });
    const task = await manager.startInstallTask({ source: ${JSON.stringify(source)} });
    process.stdout.write(JSON.stringify(task) + '\\n');
    while (true) {
      const current = await manager.getInstallTask(task.taskId);
      if (current.status === 'cancelled') { await manager.shutdownInstallTasks(); break; }
      await delay(30);
    }
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
    env: { ...process.env, AGY_MARKET_HOME_OVERRIDE: home }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  });
  let errors = '';
  child.stderr.on('data', (chunk) => { errors += chunk; });
  child.once('exit', (code) => { if (code !== null && code !== 0) t.diagnostic('Child stderr: ' + errors); });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const output = await Promise.race([
    once(child.stdout, 'data').then(([chunk]) => JSON.parse(String(chunk))),
    once(child, 'exit').then(([code]) => { throw new Error(`Child exited ${code}: ${errors}`); }),
    delay(8000, null, { ref: false }).then(() => { throw new Error('Child startup timed out: ' + errors); })
  ]);
  return { child, task: output };
}

test('another process cancels the persisted owner and service restart detects a killed owner', async (t) => {
  const fixture = await setup(t);
  const observer = fixture.manager();
  const { child, task } = await childTask(t, fixture.home);
  const exited = once(child, 'exit');
  assert.equal((await observer.getInstallTask(task.taskId)).status, 'preparing');
  await observer.cancelInstallTask(task.taskId);
  assert.equal((await until(observer, task.taskId, 'cancelled')).status, 'cancelled');
  assert.equal((await exited)[0], 0);
  const other = await childTask(t, fixture.home);
  const killed = once(other.child, 'exit');
  other.child.kill();
  await killed;
  const interrupted = await observer.getInstallTask(other.task.taskId);
  assert.equal(interrupted.status, 'interrupted');
  assert.match(interrupted.error.message, /重试/);
  const retry = await observer.retryInstallTask(other.task.taskId);
  await until(observer, retry.taskId, 'awaiting-confirmation');
});

test('corrupt task records and invalid task IDs fail explicitly', async (t) => {
  const fixture = await setup(t);
  const manager = fixture.manager();
  await manager.initializeInstallTasks();
  await assert.rejects(manager.getInstallTask('../settings'), /无效/);
  await fs.writeFile(path.join(getMarketPaths().root, 'install-tasks', 'task_corrupt.json'), '{broken');
  await assert.rejects(manager.listInstallTasks(), SyntaxError);
});

test('stale preparing ownership is fenced off even when its PID is still alive', async (t) => {
  const fixture = await setup(t);
  let entered;
  const begun = new Promise((resolve) => { entered = resolve; });
  const manager = fixture.manager({ prepare: async ({ signal }) => {
    entered();
    try { await delay(30000, null, { signal }); } catch { throw signal.reason; }
  // This test explicitly expires the owner. Keep the normal heartbeat from
  // renewing that synthetic timestamp before the observer checks the fence.
  }, pollMs: 60000 });
  const task = await manager.startInstallTask({ source });
  await begun;
  await withStateLease('install-task', async () => {
    const file = path.join(getMarketPaths().root, 'install-tasks', task.taskId + '.json');
    const saved = JSON.parse(await fs.readFile(file));
    saved.owner.heartbeatAt = Date.now() - 120000;
    await atomicWriteJson(file, saved);
  });
  const observer = fixture.manager();
  assert.equal((await observer.getInstallTask(task.taskId)).status, 'interrupted');
  await manager.shutdownInstallTasks();
  assert.equal((await observer.getInstallTask(task.taskId)).status, 'interrupted');
});

test('单条和批量清除安装提醒后保留历史、重试及确认期间新产生的失败', async t => {
  const fixture = await setup(t);
  const manager = fixture.manager();
  const tool = TOOL_DEFINITIONS.find(tool => tool.name === 'install_task_dismiss');
  assert.deepEqual(tool?._meta.ui.visibility, ['app']);
  const pending = await manager.startInstallTask({ source });
  const ready = await until(manager, pending.taskId, 'awaiting-confirmation');
  const dir = path.join(getMarketPaths().root, 'install-tasks');
  const add = async (id, status) => {
    const task = { ...ready, taskId: 'task_' + id, jobId: 'job_' + id, status, error: { message: 'HTTP 403' } };
    await atomicWriteJson(path.join(dir, task.taskId + '.json'), task);
    return task.taskId;
  };
  const one = await add('first', 'failed');
  const two = await add('second', 'interrupted');
  const three = await add('third', 'failed');
  const dismiss = taskIds => handleToolCall('install_task_dismiss', { taskIds });
  const visible = async () => (await handleToolCall('install_task_list')).tasks.map(task => task.taskId).sort();
  for (const ids of [[], [one, one], [one, pending.taskId], [one, '../task_other'], [one, 'task_missing']]) {
    await assert.rejects(dismiss(ids));
  }
  assert.deepEqual(await visible(), [one, two, three, pending.taskId].sort());
  assert.equal((await dismiss([one])).dismissedCount, 1);
  assert.equal((await dismiss([one])).dismissedCount, 0);
  assert.deepEqual(await visible(), [two, three, pending.taskId].sort());
  const later = await add('later', 'failed');
  assert.equal((await dismiss([two, three])).dismissedCount, 2);
  assert.deepEqual(await visible(), [later, pending.taskId].sort());
  const reopened = fixture.manager();
  const history = (await reopened.listInstallTasks({ includeHistory: true })).tasks;
  assert.equal(history.length, 5);
  assert.equal(history.find(task => task.taskId === two).status, 'interrupted');
  assert.equal((await reopened.getInstallTask(one)).error.message, 'HTTP 403');
  assert.equal((await reopened.getInstallTask(three)).updatedAt, ready.updatedAt);
  assert.equal((await reopened.getInstallTask(pending.taskId)).status, 'awaiting-confirmation');
  const retry = await reopened.retryInstallTask(one);
  assert.equal(retry.retryOf, one);
  await until(reopened, retry.taskId, 'awaiting-confirmation');
  assert.ok((await visible()).includes(retry.taskId));
  const ids = [one, two, three, await add('success', 'installed'), await add('stopped', 'cancelled')];
  const clearHistory = taskIds => handleToolCall('install_task_dismiss', { taskIds, scope: 'history' });
  await assert.rejects(clearHistory([...ids, retry.taskId]), { code: 'AGY_INSTALL_TASK_NOT_DISMISSIBLE' });
  await assert.rejects(handleToolCall('install_task_dismiss', { taskIds: ids, scope: 'invalid' }));
  assert.equal((await reopened.listInstallTasks()).tasks.length, 8);
  const newer = await add('newer', 'failed');
  assert.equal((await clearHistory(ids)).dismissedCount, 5);
  assert.equal((await clearHistory(ids)).dismissedCount, 0);
  const remaining = [later, newer, pending.taskId, retry.taskId].sort();
  const after = fixture.manager();
  assert.deepEqual((await after.listInstallTasks()).tasks.map(task => task.taskId).sort(), remaining);
  assert.deepEqual(await visible(), remaining);
  assert.equal((await after.listInstallTasks({ includeHistory: true })).tasks.length, 9);
  assert.equal((await after.getInstallTask(one)).updatedAt, ready.updatedAt);
});

test('清除最近 50 条失败提醒后不会补入更早的失败，历史记录仍可读取', async t => {
  const fixture = await setup(t);
  const manager = fixture.manager();
  await manager.initializeInstallTasks();
  const dir = path.join(getMarketPaths().root, 'install-tasks');
  const ids = [];
  for (let i = 0; i < 51; i++) {
    const taskId = 'task_failed_' + i;
    const createdAt = new Date(Date.now() - i * 1000).toISOString();
    ids.push(taskId);
    await atomicWriteJson(path.join(dir, taskId + '.json'), {
      format: 1, taskId, jobId: 'job_failed_' + i, createdAt, updatedAt: createdAt, status: 'failed', options: { source }
    });
  }
  await assert.rejects(handleToolCall('install_task_dismiss', { taskIds: ids }));
  const shown = (await handleToolCall('install_task_list')).tasks.map(task => task.taskId);
  assert.deepEqual(shown, ids.slice(0, 50));
  await handleToolCall('install_task_dismiss', { taskIds: shown });
  assert.deepEqual((await handleToolCall('install_task_list')).tasks, []);
  assert.equal((await manager.listInstallTasks()).tasks.length, 50);
  assert.equal((await manager.listInstallTasks({ includeHistory: true })).tasks.length, 51);
  await handleToolCall('install_task_dismiss', { taskIds: shown, scope: 'history' });
  assert.deepEqual((await manager.listInstallTasks()).tasks, []);
  assert.equal((await manager.listInstallTasks({ includeHistory: true })).tasks.length, 51);
});

test('task lists omit scan payloads and bound completed history while retaining every active task', async (t) => {
  const fixture = await setup(t);
  const manager = fixture.manager();
  const task = await manager.startInstallTask({ source });
  await until(manager, task.taskId, 'awaiting-confirmation');
  const base = await manager.getInstallTask(task.taskId);
  for (let index = 0; index < 55; index++) {
    const terminal = { ...base, taskId: `task_history_${index}`, status: 'completed',
      createdAt: new Date(Date.now() - index * 1000).toISOString(), result: { scanReport: { large: 'details' } } };
    await atomicWriteJson(path.join(getMarketPaths().root, 'install-tasks', terminal.taskId + '.json'), terminal);
  }
  const list = await manager.listInstallTasks();
  assert.equal(list.tasks.length, 51);
  assert.ok(list.tasks.some((item) => item.taskId === task.taskId));
  assert.ok(list.tasks.every((item) => !Object.hasOwn(item, 'result')));
  assert.ok((await manager.getInstallTask(task.taskId)).result.scanReport);
});

test('shutdown includes a task whose initial persistence is still in flight', async (t) => {
  const fixture = await setup(t);
  let entered;
  let release;
  const writing = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const manager = fixture.manager({ writeJson: async (file, task) => {
    if (task.progress.phase === 'queued') { entered(); await gate; }
    await atomicWriteJson(file, task);
  } });
  const starting = manager.startInstallTask({ source });
  await writing;
  const shuttingDown = manager.shutdownInstallTasks();
  release();
  const task = await starting;
  await shuttingDown;
  assert.equal((await manager.getInstallTask(task.taskId)).status, 'interrupted');
});

test('a verified rollback preserves its original scan across reopening and retries the same job', async (t) => {
  const fixture = await setup(t);
  let version = '1.0.0';
  let downloads = 0;
  const manager = fixture.manager({ prepare: (args) => {
    downloads++;
    return installPrepare({ ...args, validateHostCli: false, archiveBuffer: createTarGzBuffer([
      { path: 'repo/plugin.json', content: JSON.stringify({ name: 'task-fixture', version }) },
      { path: 'repo/content.txt', content: version }
    ]) });
  } });
  const first = await manager.startInstallTask({ source });
  await until(manager, first.taskId, 'awaiting-confirmation');
  await manager.commitInstallTask({ taskId: first.taskId });
  const installed = await until(manager, first.taskId, 'installed');
  const target = await fs.realpath(installed.result.targetPath);
  const manifest = path.join(target, 'plugin.json');
  await fs.writeFile(path.join(target, '.env'), 'DUMMY_LOCAL=keep');
  version = '1.1.0';
  const update = await manager.startInstallTask({ source });
  const originalScan = await until(manager, update.taskId, 'awaiting-confirmation');
  const originalRename = fs.rename;
  const rename = t.mock.method(fs, 'rename', async (from, to) => {
    if (path.resolve(to).toLowerCase() === manifest.toLowerCase()) {
      throw Object.assign(new Error('fixture holds plugin.json open'), { code: 'EPERM' });
    }
    return originalRename(from, to);
  });
  try {
    await manager.commitInstallTask({ taskId: update.taskId, acceptUpdateReview: true });
    const rolledBack = await until(manager, update.taskId, 'awaiting-confirmation');
    assert.equal(rolledBack.error.code, 'AGY_INSTALL_TARGET_BUSY');
    assert.deepEqual(rolledBack.result, originalScan.result);
    assert.equal(JSON.parse(await fs.readFile(manifest)).version, '1.0.0');
    assert.equal(await fs.readFile(path.join(target, 'content.txt'), 'utf8'), '1.0.0');
  } finally { rename.mock.restore(); }
  const restartedInstaller = await import('../server/installer.mjs?task-busy-reopen');
  const reopened = fixture.manager({ commit: restartedInstaller.installCommit, validateCommit: restartedInstaller.validateInstallCommit });
  assert.equal((await reopened.getInstallTask(update.taskId)).error.code, 'AGY_INSTALL_TARGET_BUSY');
  await reopened.commitInstallTask({ taskId: update.taskId, acceptUpdateReview: true });
  const retried = await until(reopened, update.taskId, 'installed');
  assert.equal(retried.jobId, update.jobId);
  assert.equal(retried.result.success, true);
  assert.equal(downloads, 2);
  assert.equal(JSON.parse(await fs.readFile(manifest)).version, '1.1.0');
  assert.equal(await fs.readFile(path.join(target, '.env'), 'utf8'), 'DUMMY_LOCAL=keep');
});

test('damaged retained staging and unverified rollback remain failures requiring a new scan', async (t) => {
  const fixture = await setup(t);
  const damaged = fixture.manager({ commit: async ({ jobId }) => {
    await fs.writeFile(path.join(getMarketPaths().tmpDir, jobId, 'extracted', 'plugin.json'), '{"name":"changed"}');
    throw Object.assign(new Error('file is busy'), { code: 'AGY_INSTALL_TARGET_BUSY' });
  } });
  const task = await damaged.startInstallTask({ source });
  await until(damaged, task.taskId, 'awaiting-confirmation');
  await damaged.commitInstallTask({ taskId: task.taskId });
  const failed = await until(damaged, task.taskId, 'failed');
  assert.equal(failed.error.code, 'AGY_INSTALL_RETRY_STAGING_INVALID');
  assert.match(failed.error.message, /完整性校验/);
  assert.equal(failed.result, undefined);
  const recovery = fixture.manager({ commit: async () => {
    throw Object.assign(new Error('backup must be restored'), { code: 'AGY_EXTENSION_UPDATE_RECOVERY_REQUIRED' });
  } });
  const other = await recovery.startInstallTask({ source });
  await until(recovery, other.taskId, 'awaiting-confirmation');
  await recovery.commitInstallTask({ taskId: other.taskId });
  assert.equal((await until(recovery, other.taskId, 'failed')).error.code, 'AGY_EXTENSION_UPDATE_RECOVERY_REQUIRED');
});

test('committed completion errors remain visible in list summaries without running recovery activation checks', async (t) => {
  const fixture = await setup(t);
  const manager = fixture.manager({ commit: async (args) => {
    await installCommit(args);
    throw Object.assign(new Error('completion result unavailable'), { code: 'AGY_COMPLETION_TEST' });
  } });
  const task = await manager.startInstallTask({ source });
  await until(manager, task.taskId, 'awaiting-confirmation');
  await manager.commitInstallTask({ taskId: task.taskId });
  const installed = await until(manager, task.taskId, 'installed');
  assert.equal(installed.result.success, true);
  assert.equal(installed.completionWarning.code, 'AGY_COMPLETION_TEST');
  assert.equal(installed.result.activationGuide.packageValidation.status, 'unavailable');
  assert.equal(installed.result.activationGuide.hostLoad.status, 'unconfirmed');
  assert.match(installed.result.activationGuide.message, /未重新检查/);
  const summary = (await manager.listInstallTasks()).tasks.find((item) => item.taskId === task.taskId);
  assert.equal(summary.result, undefined);
  assert.equal(summary.completionWarning.message, 'completion result unavailable');
  assert.deepEqual(summary.activationGuide, installed.result.activationGuide);
});

test('slow commit preflight does not hold the shared lease or block another preparation', async (t) => {
  const fixture = await setup(t);
  let release;
  let entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const validating = new Promise((resolve) => { entered = resolve; });
  const manager = fixture.manager({ validateCommit: async (args) => {
    const result = await validateInstallCommit(args);
    entered();
    await gate;
    return result;
  } });
  const task = await manager.startInstallTask({ source });
  await until(manager, task.taskId, 'awaiting-confirmation');
  const committing = manager.commitInstallTask({ taskId: task.taskId });
  await validating;
  try {
    const other = fixture.manager();
    const parallel = await other.startInstallTask({ source });
    await until(other, parallel.taskId, 'awaiting-confirmation');
  } finally { release(); }
  await committing;
  await until(manager, task.taskId, 'installed');
});
