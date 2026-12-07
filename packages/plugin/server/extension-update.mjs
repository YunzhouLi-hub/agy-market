import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  assertMarketUpdateDir,
  marketUpdatePackageDigest as packageDigest,
  marketUpdatePackageInventory,
  readMarketUpdateJson,
  replacePackageFiles
} from './market-update-worker.mjs';
import { atomicWriteJson, EXTENSION_UPDATE_STORAGE_DIR } from './state.mjs';
import { planExtensionFiles, preserveExtensionFiles } from './extension-files.mjs';
import { withStateLease } from './state-lease.mjs';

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
  return withStateLease('extension-install', operation);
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

export async function prepareExtensionUpdate({ targetPath, source, jobId, extensionId, rename, previousInventory, localFiles }) {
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
    const plan = await planExtensionFiles(paths.backup, await marketUpdatePackageInventory(staged), previousInventory);
    if (localFiles && JSON.stringify(plan) !== JSON.stringify(localFiles)) {
      throw new Error('本地文件清单在扫描后发生变化，请重新扫描并确认更新');
    }
    await preserveExtensionFiles(paths.backup, staged, plan);
    trace('preserved-local-files', paths, jobId, { count: plan.preserved.length, legacy: plan.legacy });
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
