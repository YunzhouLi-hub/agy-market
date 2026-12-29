import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { installCancel, installCommit, installPrepare, validateInstallCommit } from './installer.mjs';
import { assertMarketUpdateDir, marketUpdateProcessAlive, readMarketUpdateJson } from './market-update-worker.mjs';
import { atomicWriteJson, ensureMarketDirs, loadInstalledState } from './state.mjs';
import { withStateLease } from './state-lease.mjs';
import { validateBackupItem } from './backup-format.mjs';

const TASK_ID = /^task_[a-z0-9_]+$/;
const JOB_ID = /^job_[a-z0-9_]+$/;
const ACTIVE = new Set(['preparing', 'awaiting-confirmation', 'installing']);
const TERMINAL = new Set(['installed', 'completed', 'cancelled', 'failed', 'interrupted']);
const DISMISSIBLE = new Set(['failed', 'interrupted']);
export const TASK_HISTORY_LIMIT = 50;
const RUNTIME_TOKEN = randomUUID();
const HEARTBEAT_MS = 2000;
const OWNER_STALE_MS = 60000;
const taskError = (message, code) => Object.assign(new Error(message), { code });
const errorData = (error) => ({ message: error.message || String(error), code: error.code || error.name || 'Error' });
const clone = (value) => structuredClone(value);

// A factory keeps isolated tests on the same persistence and cancellation paths as production.
export function createInstallTaskManager({
  prepare = installPrepare, commit = installCommit, validateCommit = validateInstallCommit,
  cancel = installCancel, loadRecords = loadInstalledState,
  paths = ensureMarketDirs, processAlive = marketUpdateProcessAlive, writeJson = atomicWriteJson,
  pollMs = 200
} = {}) {
  const running = new Map();
  const persistenceErrors = new Map();
  let queue = Promise.resolve();
  let stopping = false;
  let pendingLaunches = 0;

  const owner = () => ({ pid: process.pid, runtimeToken: RUNTIME_TOKEN, heartbeatAt: Date.now() });
  const ownerStopped = (task) => !processAlive(task.owner?.pid) ||
    task.owner?.pid === process.pid && task.owner?.runtimeToken !== RUNTIME_TOKEN;
  const ownerStale = (task) => Date.now() - (task.owner?.heartbeatAt || Date.parse(task.updatedAt)) > OWNER_STALE_MS;
  const assertOwned = (task, status) => {
    if (task.status !== status || task.owner?.runtimeToken !== RUNTIME_TOKEN) {
      throw taskError('安装任务已被恢复或中断；请查看当前状态后重试。', 'AGY_INSTALL_INTERRUPTED');
    }
  };

  async function storage() {
    const configured = await paths();
    const root = path.join(await fs.realpath(path.dirname(configured.root)), path.basename(configured.root));
    await assertMarketUpdateDir(root);
    const dir = path.join(root, 'install-tasks');
    await fs.mkdir(dir, { recursive: true });
    await assertMarketUpdateDir(dir);
    return { root, dir, tmpDir: configured.tmpDir };
  }

  function checkedId(id) {
    if (typeof id !== 'string' || !TASK_ID.test(id)) throw new Error('无效的安装任务 ID');
    return id;
  }

  async function read(store, id) {
    const task = await readMarketUpdateJson(path.join(store.dir, checkedId(id) + '.json'));
    if (!task) throw taskError('安装任务不存在：' + id, 'AGY_INSTALL_TASK_NOT_FOUND');
    if (task.format !== 1 || task.taskId !== id || !JOB_ID.test(task.jobId) ||
        (!ACTIVE.has(task.status) && !TERMINAL.has(task.status)) || typeof task.options?.source !== 'string' ||
        !Number.isFinite(Date.parse(task.createdAt)) || !Number.isFinite(Date.parse(task.updatedAt))) {
      throw new Error('安装任务记录损坏：' + id);
    }
    return task;
  }

  async function save(store, task) {
    task.updatedAt = new Date().toISOString();
    await writeJson(path.join(store.dir, task.taskId + '.json'), task);
    persistenceErrors.delete(task.taskId);
  }

  function locked(operation) {
    const run = async () => {
      const store = await storage();
      const deadline = Date.now() + 5000;
      while (true) {
        try { return await withStateLease('install-task', () => operation(store), { root: store.root }); }
        catch (error) {
          if (error.code !== 'AGY_INSTALL_TASK_BUSY' || Date.now() >= deadline) throw error;
          await delay(25);
        }
      }
    };
    const pending = queue.then(run, run);
    queue = pending.then(() => undefined, () => undefined);
    return pending;
  }

  async function installedResult(task) {
    const state = await loadRecords();
    const record = Object.values(state.records || {}).find((entry) => entry.lastInstallJobId === task.jobId);
    if (!record) return null;
    // Receipt recovery must not run the potentially slow CLI while holding the task lease.
    // The receipt proves the completed transaction; it does not prove current host activation.
    const guide = { mode: 'waiting-host', status: 'unconfirmed',
      hostLoad: { status: 'unconfirmed', reason: 'recovered-install-record' },
      packageValidation: { status: 'unavailable', issues: [], cli: { ran: false, valid: null, output: '' } },
      message: '安装记录确认文件已提交。恢复过程中未重新检查包入口和宿主加载状态，请在已安装扩展中核对。' };
    return { success: true, id: record.id, targetPath: record.targetPath, activationGuide: guide, recovered: true };
  }

  async function recover(store, task) {
    if (task.status === 'installing' && (ownerStopped(task) || ownerStale(task) || persistenceErrors.has(task.taskId))) {
      const result = await installedResult(task);
      if (result) {
        task.status = 'installed';
        task.result = result;
        task.progress = { phase: 'installed', receivedBytes: 0, totalBytes: null };
        delete task.error;
        await save(store, task);
        console.error('[agy-market:install-task] Recovered committed installation', { taskId: task.taskId, jobId: task.jobId });
        return task;
      }
    }
    if (['preparing', 'installing'].includes(task.status) && (ownerStopped(task) || task.status === 'preparing' && ownerStale(task))) {
      task.status = task.cancelRequestedAt ? 'cancelled' : 'interrupted';
      task.error = { code: 'AGY_INSTALL_INTERRUPTED', message: '安装服务已中断；请重试以重新下载、扫描并核对安装状态。' };
      await save(store, task);
      if (task.status === 'cancelled') await cancel(task.jobId);
      console.error('[agy-market:install-task] Recovered interrupted task', { taskId: task.taskId, jobId: task.jobId });
    }
    if (task.status === 'installing' && ownerStale(task)) {
      // An alive process may still hold the noncancellable filesystem transaction. Never start a competing retry.
      task.error = { code: 'AGY_INSTALL_OWNER_UNRESPONSIVE',
        message: `安装进程 ${task.owner.pid} 的状态心跳已停止，尚未确认提交完成。请检查服务日志和该进程；不能并行重试正在提交的安装。` };
    }
    if (task.status === 'awaiting-confirmation') {
      const staged = await readMarketUpdateJson(path.join(store.tmpDir, task.jobId, '.job.json'));
      if (!staged || staged.jobId !== task.jobId) {
        task.status = 'interrupted';
        task.error = { code: 'AGY_INSTALL_STAGING_MISSING', message: '安装暂存已缺失；请重试以重新下载和扫描。' };
        await save(store, task);
      }
    }
    if (persistenceErrors.has(task.taskId)) throw persistenceErrors.get(task.taskId);
    return task;
  }

  async function all(store) {
    const tasks = [];
    for (const entry of await fs.readdir(store.dir, { withFileTypes: true })) {
      if (!entry.name.endsWith('.json')) continue;
      tasks.push(await recover(store, await read(store, entry.name.slice(0, -5))));
    }
    return tasks.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  function launch(task, operation, commitArgs) {
    const controller = new AbortController();
    const entry = { controller, status: task.status, promise: null };
    running.set(task.taskId, entry);
    entry.promise = (async () => {
      await new Promise((resolve) => setImmediate(resolve));
      let monitorStopped = false;
      let polling = false;
      let monitorPending = Promise.resolve();
      const monitor = setInterval(() => {
        if (polling || monitorStopped) return;
        polling = true;
        monitorPending = (async () => {
          try {
            // Reads share the mutation lease: an open reader prevents atomic replacement on Windows.
            const current = await locked(async (store) => {
              const latest = await read(store, task.taskId);
              if (TERMINAL.has(latest.status) || latest.status === 'awaiting-confirmation') return latest;
              assertOwned(latest, task.status);
              if (Date.now() - latest.owner.heartbeatAt >= HEARTBEAT_MS) {
                latest.owner.heartbeatAt = Date.now();
                await save(store, latest);
              }
              return latest;
            });
            if (task.status === 'preparing' && (current.cancelRequestedAt || current.status === 'interrupted')) {
              controller.abort(taskError(current.cancelRequestedAt ? '安装已取消' : '安装已中断',
                current.cancelRequestedAt ? 'AGY_INSTALL_CANCELLED' : 'AGY_INSTALL_INTERRUPTED'));
            }
          } catch (error) {
            if (task.status === 'preparing') controller.abort(error);
            else console.error('[agy-market:install-task] Commit heartbeat failed', { taskId: task.taskId, error: error.message });
          } finally { polling = false; }
        })();
      }, pollMs);
      try {
        controller.signal.throwIfAborted();
        const result = await operation(controller.signal);
        if (task.status === 'preparing') controller.signal.throwIfAborted();
        if (task.status === 'installing' && result?.success !== true) throw new Error('安装器未返回成功提交结果');
        if (result?.jobId && result.jobId !== task.jobId) throw new Error('安装器返回了不匹配的暂存任务');
        await locked(async (store) => {
          const current = await read(store, task.taskId);
          assertOwned(current, task.status);
          if (current.cancelRequestedAt && task.status === 'preparing') {
            await cancel(task.jobId);
            current.status = 'cancelled';
          } else {
            current.result = result;
            current.status = task.status === 'installing' ? 'installed' : result.jobId ? 'awaiting-confirmation' : 'completed';
          }
          current.progress = { ...current.progress, phase: current.status };
          delete current.error;
          await save(store, current);
          console.error('[agy-market:install-task] Task finished', { taskId: task.taskId, status: current.status });
        });
      } catch (error) {
        console.error('[agy-market:install-task] Task operation failed', { taskId: task.taskId, jobId: task.jobId, error: error.message });
        try {
          const result = task.status === 'installing' ? await installedResult(task) : null;
          let preservedStaging = false;
          let failure = error;
          if (!result && error.code === 'AGY_INSTALL_TARGET_BUSY' && commitArgs) {
            try {
              // The installer emits TARGET_BUSY only after verified rollback. Recheck the retained
              // scan before offering its confirmation again, without blocking unrelated tasks.
              await validateCommit({ ...commitArgs, jobId: task.jobId, verifyStaging: true });
              preservedStaging = true;
            } catch (validationError) {
              failure = taskError('安装回滚后的暂存校验失败：' + validationError.message, 'AGY_INSTALL_RETRY_STAGING_INVALID');
              console.error('[agy-market:install-task] Retained staging validation failed', {
                taskId: task.taskId, jobId: task.jobId, error: validationError.message
              });
            }
          }
          await locked(async (store) => {
            const current = await read(store, task.taskId);
            const canReconfirm = preservedStaging && current.result?.jobId === task.jobId;
            current.status = result ? 'installed' : canReconfirm ? 'awaiting-confirmation' : current.cancelRequestedAt ? 'cancelled' :
              failure.code === 'AGY_INSTALL_INTERRUPTED' ? 'interrupted' : 'failed';
            if (result) {
              current.result = result;
              current.completionWarning = errorData(error);
              delete current.error;
            } else {
              current.error = errorData(failure);
              if (!canReconfirm) delete current.result;
            }
            current.progress = { ...current.progress, phase: current.status };
            await save(store, current);
            if (current.status === 'cancelled') await cancel(task.jobId);
          });
        } catch (stateError) {
          const failure = taskError('安装任务状态无法保存：' + stateError.message, 'AGY_INSTALL_TASK_STATE_WRITE_FAILED');
          persistenceErrors.set(task.taskId, failure);
          console.error('[agy-market:install-task] STATE PERSISTENCE FAILED', { taskId: task.taskId, error: stateError.message });
        }
      } finally {
        monitorStopped = true;
        clearInterval(monitor);
        await monitorPending;
        if (running.get(task.taskId) === entry) running.delete(task.taskId);
      }
    })();
  }

  async function startInstallTask({ source, expectedUpdateTarget = '', checkForUpdate = false, restoreTarget = null }, retryOf, requestKey = '') {
    if (stopping) throw new Error('安装服务正在关闭');
    if (typeof source !== 'string' || !source.trim() || source.length > 4096) throw new Error('无效的安装来源');
    if (typeof expectedUpdateTarget !== 'string' || expectedUpdateTarget && !/^[a-f0-9]{64}$/.test(expectedUpdateTarget)) {
      throw new Error('更新目标无效，请重新检查更新');
    }
    if (typeof checkForUpdate !== 'boolean') throw new Error('无效的更新检查选项');
    if (restoreTarget) {
      restoreTarget = validateBackupItem(restoreTarget, { requirePinned: true });
      if (source !== restoreTarget.id || expectedUpdateTarget || checkForUpdate) throw new Error('备份恢复目标与安装请求不一致');
    }
    if (requestKey && !/^restore_[a-f0-9]{64}$/.test(requestKey)) throw new Error('无效的恢复任务键');
    const suffix = requestKey || Date.now() + '_' + randomUUID().replaceAll('-', '');
    const now = new Date().toISOString();
    const task = { format: 1, taskId: 'task_' + suffix, jobId: 'job_' + suffix,
      status: 'preparing', options: { source: source.trim(), expectedUpdateTarget, checkForUpdate, ...(restoreTarget ? { restoreTarget } : {}) },
      progress: { phase: 'queued', receivedBytes: 0, totalBytes: null },
      owner: owner(), createdAt: now, updatedAt: now, ...(retryOf ? { retryOf } : {}) };
    let progressAt = 0;
    let phase = '';
    pendingLaunches++;
    try {
      const reused = await locked(async (store) => {
        if (requestKey && await readMarketUpdateJson(path.join(store.dir, task.taskId + '.json'))) {
          const previous = await read(store, task.taskId);
          if (JSON.stringify(previous.options) !== JSON.stringify(task.options)) throw new Error('恢复任务键已用于其他安装目标');
          return clone(await recover(store, previous));
        }
        await save(store, task);
        return null;
      });
      if (reused) return reused;
      launch(task, (signal) => prepare({ ...task.options, jobId: task.jobId, signal,
        onProgress: async (progress) => {
          signal.throwIfAborted();
          if (progress.phase === phase && Date.now() - progressAt < 250) return;
          await locked(async (store) => {
            const current = await read(store, task.taskId);
            assertOwned(current, 'preparing');
            if (current.cancelRequestedAt) throw taskError('安装已取消', 'AGY_INSTALL_CANCELLED');
            current.progress = progress;
            await save(store, current);
          });
          if (progress.phase !== phase) console.error('[agy-market:install-task] Phase', { taskId: task.taskId, phase: progress.phase });
          phase = progress.phase;
          progressAt = Date.now();
        } }));
    } finally { pendingLaunches--; }
    console.error('[agy-market:install-task] Created task', { taskId: task.taskId, jobId: task.jobId });
    return clone(task);
  }

  async function getInstallTask(taskId) {
    return locked(async (store) => clone(await recover(store, await read(store, taskId))));
  }

  async function listInstallTasks({ includeHistory = false, hideDismissed = false } = {}) {
    return locked(async (store) => {
      const tasks = await all(store);
      const recent = new Set(tasks.filter((task) => TERMINAL.has(task.status)).slice(0, TASK_HISTORY_LIMIT).map((task) => task.taskId));
      const seen = new Set();
      const installedSources = new Set();
      const historical = new Set();
      for (const task of tasks) {
        if (task.status === 'cancelled') continue;
        const { source, restoreTarget, expectedUpdateTarget } = task.options;
        const key = JSON.stringify([source, restoreTarget || null, expectedUpdateTarget || '']);
        if (task.status === 'installed' && !restoreTarget) installedSources.add(source);
        const superseded = seen.has(key) || (!restoreTarget && installedSources.has(source));
        if (superseded && DISMISSIBLE.has(task.status)) historical.add(task.taskId);
        seen.add(key);
      }
      return { tasks: tasks.filter(task => {
        if (ACTIVE.has(task.status)) return true;
        if (!includeHistory && (!recent.has(task.taskId) || task.historyDismissedAt)) return false;
        return !(hideDismissed && DISMISSIBLE.has(task.status) && task.failureDismissedAt);
      })
        .map(({ result, ...task }) => clone({
          ...task, ...(historical.has(task.taskId) && { historicalFailure: true }),
          ...(result?.activationGuide ? { activationGuide: result.activationGuide } : {})
        })) };
    });
  }

  async function dismissInstallTasks(taskIds, scope) {
    if (!['notifications', 'history'].includes(scope)) throw new Error('无效的安装记录清除范围');
    const history = scope === 'history';
    const field = history ? 'historyDismissedAt' : 'failureDismissedAt';
    if (!Array.isArray(taskIds) || !taskIds.length || taskIds.length > TASK_HISTORY_LIMIT ||
        new Set(taskIds).size !== taskIds.length) throw new Error('请指定要清除的安装记录，每条限选一次');
    const ids = taskIds.map(checkedId);
    return locked(async store => {
      const pending = [];
      for (const id of ids) {
        const task = await read(store, id);
        if (!(history ? TERMINAL : DISMISSIBLE).has(task.status)) {
          throw taskError(history ? '只能清除已结束的安装记录' : '只能清除失败或中断的安装提醒', 'AGY_INSTALL_TASK_NOT_DISMISSIBLE');
        }
        if (!task[field]) pending.push(task);
      }
      const dismissedAt = new Date().toISOString();
      let dismissedCount = 0;
      for (const task of pending) {
        try {
          await writeJson(path.join(store.dir, task.taskId + '.json'), { ...task, [field]: dismissedAt });
          dismissedCount++;
        } catch (error) {
          console.error('[agy-market:install-task] Dismissal failed', { scope, taskId: task.taskId, dismissedCount, error: error.message });
          throw taskError(`已清除 ${dismissedCount} 条，其余未能清除：${error.message}`, 'AGY_INSTALL_DISMISS_FAILED');
        }
      }
      console.error('[agy-market:install-task] Dismissed install entries', { scope, ids, dismissedCount });
      return { dismissedCount };
    });
  }

  async function cancelInstallTask(taskId) {
    const task = await locked(async (store) => {
      const current = await recover(store, await read(store, taskId));
      if (current.status === 'installing') throw new Error('安装事务正在提交，不能取消；请等待完成');
      if (TERMINAL.has(current.status)) return current;
      current.cancelRequestedAt = new Date().toISOString();
      if (current.status === 'awaiting-confirmation') {
        await cancel(current.jobId);
        current.status = 'cancelled';
        delete current.result;
      }
      await save(store, current);
      return current;
    });
    running.get(taskId)?.controller.abort(taskError('安装已取消', 'AGY_INSTALL_CANCELLED'));
    return clone(task);
  }

  async function retryInstallTask(taskId) {
    const task = await getInstallTask(taskId);
    if (!['failed', 'interrupted', 'cancelled'].includes(task.status)) throw new Error('只有失败、中断或取消的任务可以重试');
    // A restore retry belongs to the same queue entry. Repeated clicks on the
    // same failed attempt reuse its child; the queue follows retryOf receipts.
    const requestKey = taskId.startsWith('task_restore_')
      ? 'restore_' + createHash('sha256').update('retry:' + taskId).digest('hex') : '';
    return startInstallTask(task.options, taskId, requestKey);
  }

  async function commitInstallTask({ taskId, ...args }) {
    if (stopping) throw new Error('安装服务正在关闭');
    pendingLaunches++;
    try {
      const prepared = await getInstallTask(taskId);
      if (prepared.status !== 'awaiting-confirmation') throw new Error('安装任务未在等待确认，请刷新任务状态');
      if (args.jobId !== undefined && args.jobId !== prepared.jobId) throw new Error('安装任务与确认的暂存包不匹配');
      // Risk checks and optional package hashing may read many files; keep the shared task lease short.
      await validateCommit({ ...args, jobId: prepared.jobId });
      const task = await locked(async (store) => {
        const current = await recover(store, await read(store, taskId));
        if (current.status !== 'awaiting-confirmation') throw new Error('安装任务未在等待确认，请刷新任务状态');
        if (current.jobId !== prepared.jobId) throw new Error('安装任务与确认的暂存包不匹配');
        current.status = 'installing';
        current.owner = owner();
        current.progress = { phase: 'installing', receivedBytes: 0, totalBytes: null };
        delete current.error;
        await save(store, current);
        return current;
      });
      launch(task, () => commit({ ...args, jobId: task.jobId }), args);
      return clone(task);
    } finally { pendingLaunches--; }
  }

  async function initializeInstallTasks() { return listInstallTasks(); }
  async function getProtectedInstallJobIds() {
    return (await listInstallTasks()).tasks.filter((task) => ACTIVE.has(task.status)).map((task) => task.jobId);
  }
  async function shutdownInstallTasks() {
    stopping = true;
    while (pendingLaunches) await delay(1);
    for (const entry of running.values()) {
      if (entry.status === 'preparing') entry.controller.abort(taskError('安装服务关闭；请重试未完成的任务。', 'AGY_INSTALL_INTERRUPTED'));
    }
    await Promise.all([...running.values()].map((entry) => entry.promise));
  }
  return { startInstallTask, getInstallTask, listInstallTasks, dismissInstallTasks, cancelInstallTask, retryInstallTask,
    commitInstallTask, initializeInstallTasks, getProtectedInstallJobIds, shutdownInstallTasks };
}

export const { startInstallTask, getInstallTask, listInstallTasks, dismissInstallTasks, cancelInstallTask, retryInstallTask,
  commitInstallTask, initializeInstallTasks, getProtectedInstallJobIds, shutdownInstallTasks } = createInstallTaskManager();
