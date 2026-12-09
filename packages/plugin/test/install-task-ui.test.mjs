import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { installTaskProgress, waitForInstallTask } from '../web/src/install-task-client.mjs';

test('install UI reports real transfer bytes and never invents unknown percentages', () => {
  const task = { status: 'preparing', progress: { phase: 'downloading', receivedBytes: 1024, totalBytes: 2048 } };
  assert.deepEqual(installTaskProgress(task), { text: '下载中 · 1.0 KiB / 2.0 KiB (50%)', percent: 50 });
  delete task.progress.totalBytes;
  assert.equal(installTaskProgress(task).percent, null);
  assert.match(installTaskProgress(task).text, /总大小未知/);
  task.status = 'failed';
  assert.equal(installTaskProgress(task).text, '失败');
});

test('closing the page detaches polling without cancelling download; reopen uses the same task', async () => {
  let open = true;
  let reads = 0;
  const initial = { taskId: 'task_demo', status: 'preparing' };
  assert.equal(await waitForInstallTask(initial, {
    readTask() { reads++; throw new Error('not called after close'); },
    isCurrent: () => open,
    delay: async () => { open = false; }
  }), null);
  assert.equal(reads, 0);
  const ready = { ...initial, status: 'awaiting-confirmation', result: { jobId: 'job_demo' } };
  const states = [];
  assert.equal(await waitForInstallTask(initial, {
    readTask: async (id) => { assert.equal(id, initial.taskId); return ready; },
    delay: async () => {}, onStatus: (task) => states.push(task.status)
  }), ready);
  assert.deepEqual(states, ['preparing', 'awaiting-confirmation']);
});

test('failure or interrupted tasks retain actionable task identity and do not auto-retry', async () => {
  for (const status of ['failed', 'cancelled', 'interrupted']) {
    const task = { taskId: 'task_demo', status, error: { message: 'network interrupted' } };
    await assert.rejects(waitForInstallTask(task, {
      readTask() { throw new Error('must not poll terminal task'); }
    }), (error) => error.task === task && error.message === 'network interrupted');
  }
  await assert.rejects(waitForInstallTask({}, {}), /Invalid install task response/);
});

const html = await fs.readFile(new URL('../web/src/index.html', import.meta.url), 'utf8');
test('recovery errors show the rename failure and keep older receipts actionable', () => {
  const start = html.indexOf('      function humanizeError(');
  const end = html.indexOf('\n      function ', start + 1);
  const message = 'AGY_EXTENSION_UPDATE_RECOVERY_REQUIRED: 上一次扩展更新尚未完成核对。 原因：EPERM: operation not permitted, rename pending -> backup。 备份目录：C:\\backup';
  for (const lang of ['zh-CN', 'en']) {
    const format = vm.runInNewContext(`(${html.slice(start, end)})`, { lang });
    assert.match(format(message), /EPERM.*rename pending -> backup/);
    assert.match(format(message), /C:\\backup/);
    const older = format('AGY_EXTENSION_UPDATE_RECOVERY_REQUIRED: 请先恢复完整备份。备份目录：C:\\backup');
    assert.match(older, /C:\\backup/);
    assert.doesNotMatch(older, /请先恢复完整备份|Restore the verified backup/);
  }
});

function taskControls(callAppTool) {
  const elements = new Map();
  const context = {
    lang: 'zh-CN', activeInstallTaskId: 'task_1', activeJob: null, prepareSeq: 1, pendingInstallTaskStart: null,
    document: { getElementById(id) {
      if (!elements.has(id)) elements.set(id, { disabled: false, listeners: {}, addEventListener(event, fn) { this.listeners[event] = fn; } });
      return elements.get(id);
    } },
    callAppTool, refreshInstallTaskList() { context.refreshed = true; },
    closeModal() { context.closed = true; },
    setScanModalState(state) { context.state = state; }, humanizeError: (error) => error.message,
    startInstallPrepare(...args) { context.resumed = args; }
  };
  const start = html.indexOf("      document.getElementById('btn-refresh-install-tasks').addEventListener");
  const end = html.indexOf("      document.getElementById('btn-copy-uri').addEventListener", start);
  vm.runInNewContext(html.slice(start, end), context);
  return { context, click: (id) => elements.get(id).listeners.click() };
}

test('cancel waits for backend confirmation, preserves error on failure and closes only on success', async () => {
  let fail = true;
  const calls = [];
  const { context, click } = taskControls(async (name, args) => {
    calls.push([name, args.taskId]);
    if (fail) throw new Error('cannot reach installation service');
    return { taskId: args.taskId, status: 'cancelled' };
  });
  await click('btn-scan-cancel');
  assert.equal(context.closed, undefined);
  assert.match(context.state.error, /cannot reach/);
  assert.equal(context.activeInstallTaskId, 'task_1');
  fail = false;
  await click('btn-scan-cancel');
  assert.equal(context.closed, true);
  assert.equal(context.activeInstallTaskId, null);
  assert.deepEqual(calls, [['install_task_cancel', 'task_1'], ['install_task_cancel', 'task_1']]);
});

test('retry reads persisted state then opens a fresh scan; active task resumes without restarting transfer', async () => {
  for (const status of ['failed', 'preparing', 'awaiting-confirmation']) {
    const calls = [];
    const { context, click } = taskControls(async (name, args) => {
      calls.push(name);
      return { taskId: name === 'install_task_retry' ? 'task_new' : args.taskId, status,
        options: { source: 'owner/repo', checkForUpdate: true } };
    });
    await click('btn-scan-task-retry');
    assert.deepEqual(calls, status === 'failed' ? ['install_task_status', 'install_task_retry'] : ['install_task_status']);
    assert.equal(context.resumed[2].taskId, status === 'failed' ? 'task_new' : 'task_1');
  }
});

test('cancel during a delayed start response waits for its task ID and stops that task', async () => {
  const calls = [];
  const { context, click } = taskControls(async (name, args) => {
    calls.push([name, args.taskId]);
    return { taskId: args.taskId, status: 'cancelled' };
  });
  let resolveStart;
  context.activeInstallTaskId = null;
  context.pendingInstallTaskStart = new Promise((resolve) => { resolveStart = resolve; });
  const cancelled = click('btn-scan-cancel');
  assert.equal(context.closed, undefined);
  assert.deepEqual(calls, []);
  resolveStart({ taskId: 'task_late', status: 'preparing' });
  await cancelled;
  assert.deepEqual(calls, [['install_task_cancel', 'task_late']]);
  assert.equal(context.closed, true);
});

test('activation dialog exposes missing runtime evidence even when package validation succeeded', () => {
  const elements = new Map();
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, { style: {}, classList: { add() {}, remove() {} } });
    return elements.get(id);
  };
  const start = html.indexOf('      function showActivationModal(');
  const end = html.indexOf('      function confirmConflictingSnapshotRestore(', start);
  let opened;
  const show = vm.runInNewContext(html.slice(start, end) + '\nshowActivationModal', {
    lang: 'zh-CN', document: { getElementById: get }, openModal: (id) => { opened = id; }
  });
  show({ installedOnDisk: true, hostLoad: { status: 'unconfirmed' }, packageValidation: { status: 'passed', issues: [] },
    checkedAt: '2026-12-07T00:00:00Z', message: 'Package validated.' });
  assert.equal(opened, 'activation-modal');
  assert.match(get('activation-status').textContent, /已落盘/);
  assert.match(get('activation-status').textContent, /未确认/);
  assert.doesNotMatch(get('activation-status').textContent, /已加载|已生效/);
  show({ message: 'Installed', completionWarning: { message: 'Recovered after status write failure' } });
  assert.equal(get('activation-warning').hidden, false);
  assert.match(get('activation-warning').textContent, /Recovered after status write failure/);
});

test('a rolled-back busy install preserves its specific error and retries the same confirmed task', async () => {
  const start = html.indexOf('      async function commitPreparedTask(');
  const end = html.indexOf('      function setScanModalState(', start);
  const busy = { taskId: 'task_same', status: 'awaiting-confirmation',
    error: { code: 'AGY_INSTALL_TARGET_BUSY', message: 'File occupied: server.mjs' } };
  let response = busy;
  const calls = [];
  const commit = vm.runInNewContext(html.slice(start, end) + '\ncommitPreparedTask', {
    Bridge: { waitForInstallTask }, refreshInstallTaskList() {},
    callAppTool: async (tool, args) => { calls.push([tool, args.taskId]); return response; }
  });
  await assert.rejects(commit({ taskId: 'task_same' }, { acceptRisk: true }), (error) =>
    error.task.status === 'awaiting-confirmation' && /server\.mjs/.test(error.message));
  response = { taskId: 'task_same', status: 'installed', result: { success: true },
    completionWarning: { code: 'STATE_WRITE_FAILED', message: 'Recovered commit status' } };
  const installed = await commit({ taskId: 'task_same' }, { acceptRisk: true });
  assert.equal(installed.success, true);
  assert.equal(installed.completionWarning.message, 'Recovered commit status');
  assert.deepEqual(calls, [['install_task_commit', 'task_same'], ['install_task_commit', 'task_same']]);
});

test('reopening an installed task carries its top-level recovery warning into the completion dialog result', async () => {
  const start = html.indexOf('      async function prepareInstallTask(');
  const end = html.indexOf('      async function commitPreparedTask(', start);
  const task = { taskId: 'task_recovered', status: 'installed', result: { success: true, activationGuide: { message: 'Unconfirmed' } },
    completionWarning: { message: 'Recovered after state write failed' } };
  const prepare = vm.runInNewContext(html.slice(start, end) + '\nprepareInstallTask', {
    Bridge: { waitForInstallTask }, prepareSeq: 1, pendingInstallTaskStart: null,
    refreshInstallTaskList() {}, callAppTool: async (name) => {
      assert.equal(name, 'install_task_status');
      return task;
    }
  });
  const result = await prepare({}, { taskId: task.taskId });
  assert.equal(result.installedResult.completionWarning.message, task.completionWarning.message);
  assert.equal(result.installedResult.success, true);
});
