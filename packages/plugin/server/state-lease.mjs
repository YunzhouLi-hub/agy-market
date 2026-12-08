import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertMarketUpdateDir, marketUpdateProcessAlive, readMarketUpdateJson } from './market-update-worker.mjs';
import { atomicWriteJson, ensureMarketDirs } from './state.mjs';

const leases = {
  'install-task': ['AGY_INSTALL_TASK_BUSY', '扩展安装任务'],
  'extension-install': ['AGY_INSTALL_STATE_BUSY', '扩展安装'],
  'update-check': ['AGY_UPDATE_CHECK_BUSY', '扩展更新检查'],
  'update-schedule': ['AGY_UPDATE_SCHEDULE_BUSY', '扩展更新调度'],
  'extension-annotations': ['AGY_ANNOTATIONS_BUSY', '扩展分组备注']
};

// Publish a fully initialized claim atomically; a dead owner is recoverable.
export async function withStateLease(name, operation, { root: requestedRoot } = {}) {
  if (!Object.hasOwn(leases, name)) throw new Error('Unknown state lease');
  const [code, label] = leases[name];
  const configuredRoot = requestedRoot || (await ensureMarketDirs()).root;
  await fs.mkdir(configuredRoot, { recursive: true });
  const root = path.join(await fs.realpath(path.dirname(configuredRoot)), path.basename(configuredRoot));
  await assertMarketUpdateDir(root);
  const lock = path.join(root, '.' + name);
  const ownerFile = path.join(lock, 'owner.json');
  const claim = await fs.mkdtemp(path.join(root, '.' + name + '-claim-'));
  let acquired = false;
  try {
    await atomicWriteJson(path.join(claim, 'owner.json'), { pid: process.pid, token: randomUUID() });
    for (let attempt = 0; !acquired; attempt++) {
      try { await fs.rename(claim, lock); acquired = true; }
      catch (error) {
        if (!['EPERM', 'EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
        // Windows uses EPERM when the destination is still owned. The owner may
        // release it before validation; retry atomic acquisition in that gap.
        // A persistent permissions failure still propagates after bounded tries.
        try { await assertMarketUpdateDir(lock); }
        catch (validationError) {
          if (validationError.code !== 'ENOENT') throw validationError;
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
    return await operation();
  } finally {
    await fs.rm(acquired ? lock : claim, { recursive: true, force: true });
  }
}
