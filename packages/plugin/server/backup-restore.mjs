import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { applyBackupPreferences, dryRunImportManifest } from './backup.mjs';
import { validateBackupItem, validateBackupManifest } from './backup-format.mjs';
import { startInstallTask, getInstallTask, cancelInstallTask, listInstallTasks, retryInstallTask } from './install-tasks.mjs';
import { importBackupOrganization } from './management.mjs';
import { atomicWriteJson, ensureMarketDirs } from './state.mjs';
import { assertMarketUpdateDir, readMarketUpdateJson } from './market-update-worker.mjs';
import { withStateLease } from './state-lease.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const taskKey = (run, entry) => 'restore_' + hash(`${run.id}:${entry.item.id}:${entry.attempt}`);
const errorInfo = (error) => ({ message: error.message || String(error), code: error.code || 'BACKUP_RESTORE_FAILED' });

// The queue stores intent before dispatch. Deterministic task keys close the
// crash window between creating an install task and recording its receipt here.
export function createBackupRestoreService({ paths = ensureMarketDirs, dryRun = dryRunImportManifest,
  start = startInstallTask, status = getInstallTask, cancel = cancelInstallTask,
  tasks = listInstallTasks,
  retry = retryInstallTask,
  preferences = applyBackupPreferences, organization = importBackupOrganization, writeJson = atomicWriteJson } = {}) {
  async function read(file) {
    const run = await readMarketUpdateJson(file);
    if (!run) return null;
    if (run.format !== 1 || typeof run.id !== 'string' || !/^[a-f0-9-]{36}$/.test(run.id) ||
        !Array.isArray(run.entries)) throw new Error('备份恢复队列损坏');
    validateBackupManifest(run.manifest);
    for (const entry of run.entries) {
      if (!Number.isSafeInteger(entry.attempt) || entry.attempt < 0 ||
          !run.manifest.items.some((item) => item.id === entry.item?.id)) throw new Error('备份恢复条目损坏');
      const original = validateBackupItem(run.manifest.items.find((item) => item.id === entry.item.id), { requirePinned: true });
      if (JSON.stringify(original) !== JSON.stringify(validateBackupItem(entry.item.restoreTarget, { requirePinned: true }))) throw new Error('恢复目标与备份清单不一致');
    }
    return run;
  }

  async function snapshot(run) {
    if (!run) return { run: null };
    const taskList = (await tasks({ includeHistory: true })).tasks;
    const byId = new Map(taskList.map((task) => [task.taskId, task]));
    const retries = new Map();
    for (const task of taskList) {
      if (!task.retryOf || !task.taskId.startsWith('task_restore_')) continue;
      if (retries.has(task.retryOf)) throw new Error('安装重试链包含多个后续任务，请在任务中心核对');
      retries.set(task.retryOf, task);
    }
    const entries = [];
    for (const entry of run.entries) {
      let task = null;
      if (entry.dispatched) {
        task = byId.get('task_' + taskKey(run, entry)) || null;
        const seen = new Set();
        while (task && retries.has(task.taskId)) {
          if (seen.has(task.taskId)) throw new Error('安装重试链循环，请在任务中心核对');
          seen.add(task.taskId);
          task = retries.get(task.taskId);
        }
      }
      entries.push({ ...entry, taskId: task?.taskId || null,
        status: task?.status || (run.cancelled ? 'cancelled' : 'queued'), error: task?.error || entry.error || null });
    }
    const counts = { installed: 0, failed: 0, review: run.plan.needsSourceConfirmation.length,
      pending: 0, skipped: run.plan.skipped.length, cancelled: 0 };
    for (const entry of entries) {
      if (entry.status === 'installed') counts.installed++;
      else if (['failed', 'interrupted', 'completed'].includes(entry.status)) counts.failed++;
      else if (entry.status === 'cancelled') counts.cancelled++;
      else if (entry.status === 'awaiting-confirmation') counts.review++;
      else counts.pending++;
    }
    return { run: { ...run, entries, counts } };
  }

  async function operate({ action = 'status', manifest, id } = {}) {
    const p = await paths();
    p.root = path.join(await fs.realpath(path.dirname(p.root)), path.basename(p.root));
    await assertMarketUpdateDir(p.root);
    const file = path.join(p.root, 'backup-restore.json');
    return withStateLease('backup-restore', async () => {
      let run = await read(file);
      if (action === 'status') return snapshot(run);
      if (action === 'create') {
        manifest = validateBackupManifest(manifest);
        const current = await snapshot(run);
        if (current.run && current.run.entries.some((entry) =>
          ['queued', 'preparing', 'installing', 'awaiting-confirmation'].includes(entry.status))) {
          throw new Error('已有未完成恢复队列，请继续或取消后再导入');
        }
        const plan = await dryRun(manifest);
        run = { format: 1, id: randomUUID(), createdAt: new Date().toISOString(), manifest, plan,
          entries: [...plan.toInstall, ...plan.toUpdate].map((item) => ({ item, attempt: 0, dispatched: false })),
          preferences: { status: plan.hasPreferences ? 'pending' : 'absent' },
          organization: { status: plan.hasOrganization ? 'pending' : 'absent' } };
        await writeJson(file, run);
        console.error('[agy-market:backup] Restore queue created', { runId: run.id, items: run.entries.length });
      } else if (!run || id !== run.id) throw new Error('恢复队列已变化，请刷新后重试');

      if (action === 'cancel') {
        // Stop new dispatch even if a non-cancellable commit is still running.
        run.cancelled = true;
        await writeJson(file, run);
        for (const entry of (await snapshot(run)).run.entries) {
          if (entry.taskId && ['preparing', 'awaiting-confirmation'].includes(entry.status)) await cancel(entry.taskId);
        }
      } else if (action === 'retry') {
        if (run.cancelled) throw new Error('队列已取消，请重新导入备份');
        for (const entry of (await snapshot(run)).run.entries) {
          if (['failed', 'interrupted', 'cancelled', 'completed'].includes(entry.status)) {
            const stored = run.entries.find((candidate) => candidate.item.id === entry.item.id);
            stored.retryRequestedFor = entry.taskId;
          }
        }
        if (run.preferences.status === 'failed') run.preferences = { status: 'pending' };
        if (run.organization.status === 'failed') run.organization = { status: 'pending' };
        await writeJson(file, run);
      } else if (action === 'next') {
        if (run.cancelled) return snapshot(run);
        if (run.preferences.status === 'pending') {
          try { await preferences(run.manifest); run.preferences = { status: 'applied' }; }
          catch (error) { run.preferences = { status: 'failed', error: errorInfo(error) }; }
          await writeJson(file, run);
        }
        const current = (await snapshot(run)).run;
        const entry = current.entries.find((entry) => ['preparing', 'installing', 'awaiting-confirmation'].includes(entry.status)) ||
          current.entries.find((entry) => entry.status === 'queued' ||
            entry.taskId && entry.retryRequestedFor === entry.taskId && ['failed', 'interrupted', 'cancelled'].includes(entry.status));
        if (entry) {
          if (entry.taskId) {
            const task = entry.retryRequestedFor === entry.taskId && ['failed', 'interrupted', 'cancelled'].includes(entry.status)
              ? await retry(entry.taskId) : await status(entry.taskId);
            return { ...await snapshot(run), task };
          }
          const stored = run.entries.find((candidate) => candidate.item.id === entry.item.id);
          stored.dispatched = true;
          await writeJson(file, run);
          const task = await start({ source: stored.item.id, restoreTarget: stored.item.restoreTarget }, undefined, taskKey(run, stored));
          return { ...await snapshot(run), task };
        }
        if (run.organization.status === 'pending' || run.organization.status === 'applied') {
          try { run.organization = { status: 'applied', result: await organization(run.manifest.organization) }; }
          catch (error) { run.organization = { status: 'failed', error: errorInfo(error) }; }
          await writeJson(file, run);
        }
      } else if (!['create', 'retry', 'cancel'].includes(action)) throw new Error('无效的恢复队列操作');
      console.error('[agy-market:backup] Restore queue operation', { runId: run.id, action });
      return snapshot(run);
    }, { root: p.root });
  }
  return { operate };
}

export const backupRestore = createBackupRestoreService().operate;
