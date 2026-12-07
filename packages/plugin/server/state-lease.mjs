import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertMarketUpdateDir, marketUpdateProcessAlive, readMarketUpdateJson } from './market-update-worker.mjs';
import { atomicWriteJson, ensureMarketDirs } from './state.mjs';

const leases = {
  'extension-install': ['AGY_INSTALL_STATE_BUSY', '扩展安装'],
  'update-check': ['AGY_UPDATE_CHECK_BUSY', '扩展更新检查']
};

// Publish a fully initialized claim atomically; a dead owner is recoverable.
export async function withStateLease(name, operation) {
  if (!Object.hasOwn(leases, name)) throw new Error('Unknown state lease');
  const [code, label] = leases[name];
  const configuredRoot = (await ensureMarketDirs()).root;
  const root = path.join(await fs.realpath(path.dirname(configuredRoot)), path.basename(configuredRoot));
  await assertMarketUpdateDir(root);
  const lock = path.join(root, '.' + name);
  const ownerFile = path.join(lock, 'owner.json');
  const claim = await fs.mkdtemp(path.join(root, '.' + name + '-claim-'));
  let acquired = false;
  try {
    await atomicWriteJson(path.join(claim, 'owner.json'), { pid: process.pid, token: randomUUID() });
    try {
      await fs.rename(claim, lock);
    } catch (error) {
      try { await assertMarketUpdateDir(lock); }
      catch (validationError) {
        if (validationError.code === 'ENOENT') throw error;
        throw validationError;
      }
      const owner = await readMarketUpdateJson(ownerFile);
      if (!owner || !Number.isSafeInteger(owner.pid) || typeof owner.token !== 'string' || marketUpdateProcessAlive(owner.pid)) {
        throw Object.assign(new Error(`${code}: ${label}正在进行，或锁需要检查：${lock}`, { cause: error }), { code });
      }
      // Competing recovery must never remove a newly claimed lease.
      const recovery = path.join(lock, 'recovering');
      await fs.mkdir(recovery);
      if ((await readMarketUpdateJson(ownerFile))?.token !== owner.token) {
        await fs.rmdir(recovery);
        throw Object.assign(new Error(`${code}: 另一进程已接手${label}。`), { code });
      }
      const expired = path.join(root, '.' + name + '-expired-' + randomUUID());
      await fs.rename(lock, expired);
      await fs.rm(expired, { recursive: true });
      console.error('[agy-market:state-lease] Cleared interrupted lease', { name, pid: owner.pid });
      await fs.rename(claim, lock);
    }
    acquired = true;
    return await operation();
  } finally {
    await fs.rm(acquired ? lock : claim, { recursive: true, force: true });
  }
}
