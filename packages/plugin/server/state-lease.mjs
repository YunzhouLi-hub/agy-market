import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { assertMarketUpdateDir, marketUpdateProcessAlive, readMarketUpdateJson } from './market-update-worker.mjs';
import { atomicWriteJson, ensureMarketDirs } from './state.mjs';

const leases = {
  'market-release': ['AGY_MARKET_RELEASE_BUSY', '市场正式版检查'],
  'catalog-refresh': ['AGY_CATALOG_REFRESH_BUSY', '市场目录同步'],
  settings: ['AGY_SETTINGS_BUSY', '设置保存'],
  'readme-language': ['AGY_README_LANGUAGE_BUSY', '文档语言偏好读写'],
  'backup-restore': ['AGY_BACKUP_RESTORE_BUSY', '备份恢复队列'],
  'install-task': ['AGY_INSTALL_TASK_BUSY', '扩展安装任务'],
  'extension-install': ['AGY_INSTALL_STATE_BUSY', '扩展安装'],
  'update-check': ['AGY_UPDATE_CHECK_BUSY', '扩展更新检查'],
  'update-schedule': ['AGY_UPDATE_SCHEDULE_BUSY', '扩展更新调度'],
  'extension-annotations': ['AGY_ANNOTATIONS_BUSY', '扩展分组备注']
};

// Publish a fully initialized claim atomically; a dead owner is recoverable.
export async function withStateLease(name, operation, { root: requestedRoot } = {}) {
  const type = /^readme-language-[a-f0-9]{64}$/.test(name) ? 'readme-language' : name;
  if (!Object.hasOwn(leases, type)) throw new Error('Unknown state lease');
  const [code, label] = leases[type];
  const configuredRoot = requestedRoot || (await ensureMarketDirs()).root;
  await fs.mkdir(configuredRoot, { recursive: true });
  const root = path.join(await fs.realpath(path.dirname(configuredRoot)), path.basename(configuredRoot));
  await assertMarketUpdateDir(root);
  const lock = path.join(root, '.' + name);
  const ownerFile = path.join(lock, 'owner.json');
  const claim = await fs.mkdtemp(path.join(root, '.' + name + '-claim-'));
  let acquired = false;
  let operationFailure;
  try {
    await atomicWriteJson(path.join(claim, 'owner.json'), { pid: process.pid, token: randomUUID() });
    for (let attempt = 0; !acquired; attempt++) {
      try { await fs.rename(claim, lock); acquired = true; }
      catch (error) {
        if (!['EPERM', 'EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
        // Windows uses EPERM when the destination is still owned. The owner may
        // release it before validation; retry atomic acquisition in that gap.
        // A persistent permissions failure still propagates after bounded tries.
        let observed;
        try {
          observed = await fs.lstat(lock);
          await assertMarketUpdateDir(lock);
        }
        catch (validationError) {
          const current = await fs.lstat(lock).catch((statError) => {
            if (statError.code === 'ENOENT') return null;
            throw statError;
          });
          // Windows realpath can finish after a concurrent atomic release and
          // return the retired name. Retry only when that observed inode moved.
          const changed = !current || observed && (current.ino !== observed.ino || current.dev !== observed.dev);
          if (!changed) throw validationError;
          if (attempt < 3) continue;
          throw error;
        }
        const owner = await readMarketUpdateJson(ownerFile);
        if (!owner || !Number.isSafeInteger(owner.pid) || typeof owner.token !== 'string' || marketUpdateProcessAlive(owner.pid)) {
          throw Object.assign(new Error(`${code}: ${label}正在进行，或锁需要检查：${lock}`, { cause: error }), { code });
        }
        const recovery = path.join(lock, 'recovering');
        try { await fs.mkdir(recovery); }
        catch (recoveryError) {
          if (recoveryError.code === 'ENOENT' && attempt < 3) continue;
          if (recoveryError.code !== 'EEXIST') throw recoveryError;
          throw Object.assign(new Error(`${code}: 另一进程正在恢复${label}。`, { cause: recoveryError }), { code });
        }
        if ((await readMarketUpdateJson(ownerFile))?.token !== owner.token) {
          await fs.rmdir(recovery);
          throw Object.assign(new Error(`${code}: 另一进程已接手${label}。`), { code });
        }
        const expired = path.join(root, '.' + name + '-expired-' + randomUUID());
        await fs.rename(lock, expired);
        await fs.rm(expired, { recursive: true });
        console.error('[agy-market:state-lease] Cleared interrupted lease', { name, pid: owner.pid });
        // Reacquire through the same atomic path: another contender may win.
        if (attempt >= 3) throw Object.assign(new Error(`${code}: ${label}锁竞争，请重试。`), { code });
      }
    }
    try { return await operation(); }
    catch (error) { operationFailure = error; throw error; }
  } finally {
    if (acquired) {
      // Remove the shared name atomically before recursive cleanup. On POSIX,
      // another claim can replace an empty directory between unlink and rmdir.
      const released = path.join(root, '.' + name + '-released-' + randomUUID());
      try {
        for (let attempt = 0; ; attempt++) {
          try { await fs.rename(lock, released); break; }
          catch (error) {
            // Contenders briefly open owner.json to inspect this lease. Windows
            // may deny the directory rename until those readers close handles.
            if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 4) throw error;
            console.error('[agy-market:state-lease] Waiting for lease readers', { name, attempt: attempt + 1, code: error.code });
            await delay(20 * 2 ** attempt);
          }
        }
        await fs.rm(released, { recursive: true });
      } catch (error) {
        console.error('[agy-market:state-lease] Release failed', { name, lock, released, error: error.message });
        if (operationFailure) {
          throw new AggregateError([operationFailure, error],
            `State lease operation and release failed: ${operationFailure.message}; ${error.message}`, { cause: operationFailure });
        }
        throw error;
      }
    } else {
      await fs.rm(claim, { recursive: true, force: true });
    }
  }
}
