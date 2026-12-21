import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const html = await fs.readFile(new URL('../web/src/index.html', import.meta.url), 'utf8');
const start = html.indexOf('      async function runBackupRestore(');
const end = html.indexOf('      function renderDryRunResult(', start);

test('restore UI opens the retained security scan without cancelling or resolving latest again', async () => {
  const calls = [];
  const task = { taskId: 'task_fixed', options: { source: 'catalog_id' } };
  const context = { backupRestoreRunning: false, lang: 'zh-CN',
    callAppTool: async (name, args) => { calls.push({ name, args }); return { run: {}, task }; },
    renderBackupRestore() {}, prepareInstallTask: async (args, options) => {
      assert.equal(options.taskId, task.taskId);
      assert.equal(Object.keys(args).length, 0);
      return { scanReport: { requiresExplicitRiskAck: true }, taskId: task.taskId };
    }, showConfirm: async () => true,
    startInstallPrepare: async (...args) => { calls.push({ scan: args }); },
    loadInstalled: async () => {}, loadBackupRestore: async () => { calls.push({ refreshed: true }); },
    showToast() {}, humanizeError: (error) => error.message };
  const run = vm.runInNewContext('(' + html.slice(start, end).trim() + ')', context);
  await run('restore_id');
  assert.equal(calls.filter((call) => call.name).length, 1);
  assert.equal(calls.find((call) => call.scan).scan[2].taskId, 'task_fixed');
  assert.equal(context.backupRestoreRunning, false);
  assert.ok(calls.some((call) => call.refreshed));
});

test('restore UI stops on bridge failure instead of treating a live download as failed', async () => {
  let advances = 0;
  let refreshed = 0;
  const context = { backupRestoreRunning: false, lang: 'en',
    callAppTool: async (name) => {
      if (name === 'install_task_status') return { status: 'preparing' };
      advances++;
      return { run: {}, task: { taskId: 'task_running' } };
    }, renderBackupRestore() {}, prepareInstallTask: async () => { throw new Error('bridge offline'); },
    showToast() {}, humanizeError: (error) => error.message,
    loadBackupRestore: async () => { refreshed++; } };
  const run = vm.runInNewContext('(' + html.slice(start, end).trim() + ')', context);
  await assert.rejects(run('restore_id'), /bridge offline/);
  assert.equal(advances, 1);
  assert.equal(refreshed, 1);
  assert.equal(context.backupRestoreRunning, false);
});
