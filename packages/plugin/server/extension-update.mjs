import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  assertMarketUpdateDir,
  marketUpdatePackageDigest as packageDigest,
  marketUpdateProcessAlive,
  readMarketUpdateJson,
  replacePackageFiles
} from './market-update-worker.mjs';
import { atomicWriteJson, ensureMarketDirs, EXTENSION_UPDATE_STORAGE_DIR } from './state.mjs';

const finalOrder = ['SKILL.md', 'mcp_config.json', path.join('.antigravity-plugin', 'plugin.json'), 'plugin.json'];
const sha256 = /^[a-f0-9]{64}$/;

async function updateDirectoryPresent(directory) {
  try {
    await assertMarketUpdateDir(directory);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// Multiple MCP processes can share installed.json. Keep the package swap and
// installed-record write under the same lease across all modifying operations.
export async function withExtensionInstallLease(operation) {
  const configuredRoot = (await ensureMarketDirs()).root;
  const marketRoot = path.join(await fs.realpath(path.dirname(configuredRoot)), path.basename(configuredRoot));
  await assertMarketUpdateDir(marketRoot);
  const lock = path.join(marketRoot, '.extension-install');
  const ownerFile = path.join(lock, 'owner.json');
  const claim = await fs.mkdtemp(path.join(marketRoot, '.extension-install-claim-'));
  let acquired = false;
  try {
    await atomicWriteJson(path.join(claim, 'owner.json'), { pid: process.pid, token: randomUUID() });
    try {
      await fs.rename(claim, lock);
    } catch (error) {
      if (!await updateDirectoryPresent(lock)) throw error;
      const owner = await readMarketUpdateJson(ownerFile);
      if (!owner || !Number.isSafeInteger(owner.pid) || typeof owner.token !== 'string' ||
          marketUpdateProcessAlive(owner.pid)) {
        throw new Error('AGY_INSTALL_STATE_BUSY: 扩展安装正在进行，或安装锁需要检查：' + lock, { cause: error });
      }
      // A second recovery must not remove a lease already claimed by a new process.
      const recovery = path.join(lock, 'recovering');
      await fs.mkdir(recovery);
      if ((await readMarketUpdateJson(ownerFile))?.token !== owner.token) {
        await fs.rmdir(recovery);
        throw new Error('AGY_INSTALL_STATE_BUSY: 另一进程已接手扩展安装。');
      }
      const expired = path.join(marketRoot, '.extension-install-expired-' + randomUUID());
      await fs.rename(lock, expired);
      await fs.rm(expired, { recursive: true });
      console.error('[agy-market:extension-update] Cleared interrupted installation lease', owner.pid);
      await fs.rename(claim, lock);
    }
    acquired = true;
    return await operation();
  } finally {
    await fs.rm(acquired ? lock : claim, { recursive: true, force: true });
  }
}

async function updatePaths(targetPath) {
  let parent;
  try {
    parent = await fs.realpath(path.dirname(targetPath));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const target = path.join(parent, path.basename(targetPath));
  const key = process.platform === 'win32' ? target.toLowerCase() : target;
  const id = createHash('sha256').update(key).digest('hex').slice(0, 24);
  const storage = path.join(parent, EXTENSION_UPDATE_STORAGE_DIR);
  const root = path.join(storage, 'pending-' + id);
  return { storage, target, id, root, backup: path.join(root, 'package'), journal: path.join(root, 'update.json') };
}

function trace(phase, paths, jobId, extra = {}) {
  console.error('[agy-market:extension-update]', { phase, jobId, target: paths.target, ...extra });
}

function recoveryRequired(paths, jobId, cause) {
  trace('recovery-required', paths, jobId, { backup: paths.backup, error: cause?.message });
  return Object.assign(new Error(
    'AGY_EXTENSION_UPDATE_RECOVERY_REQUIRED: 上一次扩展更新未完成，请先恢复完整备份再重试。备份目录：' + paths.backup,
    { cause }
  ), { code: 'AGY_EXTENSION_UPDATE_RECOVERY_REQUIRED' });
}

async function preserveUserConfig(paths, staged, jobId) {
  const backupConfig = path.join(paths.backup, 'config.json');
  let stat;
  try {
    stat = await fs.lstat(backupConfig);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (!stat.isFile()) throw new Error('现有扩展的 config.json 不是普通文件，无法安全保留。');
  await fs.copyFile(backupConfig, path.join(staged, 'config.json'));
  trace('preserved-user-config', paths, jobId, { relativePath: 'config.json' });
}

async function archiveBackup(paths, jobId) {
  const archive = path.join(paths.storage, 'backup-' + paths.id + '-' + jobId);
  await fs.rename(paths.root, archive);
  const backupPath = path.join(archive, 'package');
  trace('committed', paths, jobId, { backup: backupPath });
  return backupPath;
}

// A stopped process may leave a journal after the filesystem or the installed
// record was changed. Reconcile only states whose package and record agree.
export async function reconcileExtensionUpdate(targetPath, records = {}) {
  const paths = await updatePaths(targetPath);
  if (!paths) return;
  if (!await updateDirectoryPresent(paths.storage) || !await updateDirectoryPresent(paths.root)) return;
  const state = await readMarketUpdateJson(paths.journal);
  if (!state && (await fs.readdir(paths.root)).length === 0) {
    await fs.rmdir(paths.root);
    trace('discarded-empty-transaction', paths);
    return;
  }
  if (!state || !/^job_[a-z0-9_]+$/i.test(state.jobId) || typeof state.extensionId !== 'string') {
    throw recoveryRequired(paths, state?.jobId, new Error('Invalid update journal'));
  }
  const recorded = Object.hasOwn(records, state.extensionId) && records[state.extensionId]?.lastUpdateJobId === state.jobId;
  if (state.phase === 'backing-up' && !recorded) {
    await fs.rm(paths.root, { recursive: true });
    trace('discarded-incomplete-backup', paths, state.jobId);
    return;
  }
  if (state.phase !== 'applying' || !sha256.test(state.previousDigest) || !sha256.test(state.nextDigest)) {
    throw recoveryRequired(paths, state.jobId, new Error('Invalid update phase or checksum'));
  }
  let current;
  try {
    await assertMarketUpdateDir(paths.target);
    current = await packageDigest(paths.target);
  } catch (error) {
    throw recoveryRequired(paths, state.jobId, error);
  }
  if (recorded && current === state.nextDigest) {
    try {
      await assertMarketUpdateDir(paths.backup);
      if (await packageDigest(paths.backup) !== state.previousDigest) throw new Error('The recorded backup failed verification');
      await archiveBackup(paths, state.jobId);
    } catch (error) {
      throw recoveryRequired(paths, state.jobId, error);
    }
  } else if (!recorded && current === state.previousDigest) {
    await fs.rm(paths.root, { recursive: true });
    trace('verified-recovered-package', paths, state.jobId);
  } else {
    throw recoveryRequired(paths, state.jobId, new Error('On-disk package and installed record do not agree'));
  }
}

export async function prepareExtensionUpdate({ targetPath, source, jobId, extensionId, rename }) {
  const paths = await updatePaths(targetPath);
  if (!paths) throw new Error('扩展安装目录在更新前消失，请重新扫描：' + targetPath);
  const staged = await fs.realpath(source);
  await assertMarketUpdateDir(paths.target);
  await fs.mkdir(paths.storage, { recursive: true, mode: 0o700 });
  await assertMarketUpdateDir(paths.storage);
  await fs.mkdir(paths.root, { mode: 0o700 });
  const state = { jobId, extensionId, phase: 'backing-up' };
  try {
    await atomicWriteJson(paths.journal, state);
    trace('backing-up', paths, jobId);
    state.previousDigest = await packageDigest(paths.target);
    await fs.cp(paths.target, paths.backup, { recursive: true, force: false, errorOnExist: true });
    await assertMarketUpdateDir(paths.backup);
    if (await packageDigest(paths.backup) !== state.previousDigest ||
        await packageDigest(paths.target) !== state.previousDigest) {
      throw new Error('旧版扩展在备份期间发生变化，无法验证完整备份。');
    }
    await preserveUserConfig(paths, staged, jobId);
    state.nextDigest = await packageDigest(staged);
  } catch (error) {
    trace('backup-failed', paths, jobId, { error: error.message });
    await fs.rm(paths.root, { recursive: true });
    throw error;
  }

  const replace = (sourcePath) => replacePackageFiles({
    target: paths.target, source: sourcePath, jobDir: paths.root, rename, finalOrder
  });
  let replacing = false;
  return {
    async apply() {
      await assertMarketUpdateDir(paths.target);
      if (await packageDigest(staged) !== state.nextDigest || await packageDigest(paths.target) !== state.previousDigest) {
        throw new Error('扩展文件在更新前发生变化，请重新扫描。');
      }
      state.phase = 'applying';
      await atomicWriteJson(paths.journal, state);
      trace('replacing-files', paths, jobId, { backup: paths.backup });
      replacing = true;
      await replace(staged);
      if (await packageDigest(paths.target) !== state.nextDigest) throw new Error('落盘扩展未通过完整性核验。');
      trace('verified-package', paths, jobId);
    },
    async rollback() {
      if (replacing) {
        try {
          await assertMarketUpdateDir(paths.backup);
          if (await packageDigest(paths.backup) !== state.previousDigest) throw new Error('旧版备份未通过完整性核验。');
          await replace(paths.backup);
          if (await packageDigest(paths.target) !== state.previousDigest) throw new Error('恢复后的扩展未通过完整性核验。');
          trace('rolled-back', paths, jobId);
        } catch (error) {
          throw recoveryRequired(paths, jobId, error);
        }
      }
      await fs.rm(paths.root, { recursive: true });
    },
    async commit() {
      try {
        return await archiveBackup(paths, jobId);
      } catch (error) {
        trace('backup-archive-failed', paths, jobId, { backup: paths.backup, error: error.message });
        return paths.backup;
      }
    }
  };
}
