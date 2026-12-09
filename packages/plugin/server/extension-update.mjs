import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isRepositorySubdir, parseGitHubUrl } from '../../shared/src/index.mjs';
import {
  assertMarketUpdateDir,
  marketUpdatePackageDigest as packageDigest,
  marketUpdatePackageInventory,
  readMarketUpdateJson,
  replacePackageFiles
} from './market-update-worker.mjs';
import { atomicWriteJson, EXTENSION_UPDATE_STORAGE_DIR, getMarketPaths, loadSettings } from './state.mjs';
import { isMutableExtensionFile, planExtensionFiles, preserveExtensionFiles } from './extension-files.mjs';
import { readPackageTree, resolvePackageCommit, verifyInstalledGitFiles } from './github-package.mjs';
import { withStateLease } from './state-lease.mjs';

const finalOrder = ['SKILL.md', 'mcp_config.json', path.join('.antigravity-plugin', 'plugin.json'), 'plugin.json'];
const sha256 = /^[a-f0-9]{64}$/;
const jobIdPattern = /^job_[a-z0-9_]+$/i;
const normalizedPath = (value) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);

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

function withTransactionRoot(paths, name) {
  const root = path.join(paths.storage, name);
  return { ...paths, root, backup: path.join(root, 'package'), journal: path.join(root, 'update.json'), archive: path.join(root, 'archive.json') };
}

export async function extensionUpdatePaths(targetPath, jobId) {
  if (jobId !== undefined && !jobIdPattern.test(jobId)) throw new Error('Invalid extension transaction job ID');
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
  return withTransactionRoot({ storage, target, id }, jobId ? `txn-${id}-${jobId}` : `pending-${id}`);
}

// Every recursive removal is bounded to this installation's sibling storage.
export async function removeExtensionStorageDirectory(storage, directory) {
  await assertMarketUpdateDir(storage);
  if (path.dirname(path.resolve(directory)) !== path.resolve(storage)) {
    throw new Error('扩展备份清理路径超出存储目录');
  }
  await assertMarketUpdateDir(directory);
  await packageDigest(directory); // Reject redirects anywhere in the tree before removal.
  await fs.rm(directory, { recursive: true });
}

function trace(phase, paths, jobId, extra = {}) {
  console.error('[agy-market:extension-update]', { phase, jobId, target: paths.target, ...extra });
}

function recoveryRequired(paths, jobId, cause) {
  trace('recovery-required', paths, jobId, { backup: paths.backup, error: cause?.message });
  return Object.assign(new Error(
    'AGY_EXTENSION_UPDATE_RECOVERY_REQUIRED: 上一次扩展更新尚未完成核对，请先查看恢复备份。' +
      (cause?.message ? ' 原因：' + cause.message + '。' : '') + ' 备份目录：' + paths.backup,
    { cause }
  ), { code: 'AGY_EXTENSION_UPDATE_RECOVERY_REQUIRED' });
}

async function archiveBackup(paths, jobId, installedRecord) {
  const state = await readMarketUpdateJson(paths.journal);
  if (state?.jobId !== jobId || installedRecord?.lastUpdateJobId !== jobId || installedRecord?.id !== state.extensionId) {
    throw new Error('备份事务与已提交的安装记录不一致');
  }
  state.phase = 'completed';
  state.targetPath = paths.target;
  state.completedAt ||= new Date().toISOString();
  state.nextRecord = structuredClone(installedRecord);
  // A Windows process may keep files in this directory open. Finalize the
  // journal atomically and leave the verified backup at its original path.
  await atomicWriteJson(paths.archive, state);
  trace('committed', paths, jobId, { backup: paths.backup, archivedInPlace: true });
  return paths.backup;
}

export async function readExtensionBackupEntries(targetPath, { verifyPackage = true, onlyTransactions = false } = {}) {
  const paths = await extensionUpdatePaths(targetPath);
  if (!paths || !await updateDirectoryPresent(paths.storage)) return [];
  const entries = [];
  for (const entry of await fs.readdir(paths.storage, { withFileTypes: true })) {
    const legacyPending = entry.name === `pending-${paths.id}`;
    const transaction = entry.name.startsWith(`txn-${paths.id}-`) && jobIdPattern.test(entry.name.slice(`txn-${paths.id}-`.length));
    const legacyArchive = entry.name.startsWith(`backup-${paths.id}-`);
    if (!legacyPending && !transaction && (!legacyArchive || onlyTransactions)) continue;
    const entryPaths = withTransactionRoot(paths, entry.name);
    const { root, backup, journal: journalPath } = entryPaths;
    let pending = !legacyArchive;
    let journal;
    let error;
    try {
      await assertMarketUpdateDir(root);
      if (pending) {
        const receipt = await fs.lstat(entryPaths.archive).catch((cause) => {
          if (cause.code === 'ENOENT') return null;
          throw cause;
        });
        if (receipt) {
          if (!receipt.isFile() || receipt.isSymbolicLink()) throw new Error('归档回执不是普通文件');
          // A separate atomic receipt distinguishes completed archives from active
          // transactions even if the contents of a historical receipt are damaged.
          pending = false;
          if (onlyTransactions) continue;
        }
      }
      journal = await readMarketUpdateJson(legacyArchive || pending ? journalPath : entryPaths.archive);
      if (!journal) throw new Error('备份缺少事务记录');
      if (!legacyArchive && !pending && (journal.phase !== 'completed' || journal.targetPath !== paths.target ||
          !jobIdPattern.test(journal.jobId) || !sha256.test(journal.previousDigest) || !sha256.test(journal.nextDigest) ||
          journal.nextRecord?.id !== journal.extensionId || journal.nextRecord?.lastUpdateJobId !== journal.jobId ||
          (!legacyPending && entry.name !== `txn-${paths.id}-${journal.jobId}`))) {
        journal = undefined;
        throw new Error('归档回执与扩展更新事务不一致');
      }
      if (verifyPackage) {
        await assertMarketUpdateDir(backup);
        if (!sha256.test(journal.previousDigest) || await packageDigest(backup) !== journal.previousDigest) {
          throw new Error('备份完整性校验失败');
        }
        const inventory = journal.previousRecord?.packageInventory;
        if (inventory !== undefined) {
          if (inventory?.version !== 1 || !inventory.files || typeof inventory.files !== 'object' || Array.isArray(inventory.files)) {
            throw new Error('备份中的历史程序文件清单无效');
          }
          const actual = await marketUpdatePackageInventory(backup);
          const seen = new Set();
          for (const [name, hash] of Object.entries(inventory.files)) {
            const key = process.platform === 'win32' ? name.toLowerCase() : name;
            if (!isRepositorySubdir(name) || !sha256.test(hash) || seen.has(key)) throw new Error('备份中的历史文件路径或摘要无效');
            seen.add(key);
            if (!isMutableExtensionFile(name) && actual.files[name] !== hash) throw new Error('备份程序文件与历史清单不一致：' + name);
          }
        }
      }
    } catch (cause) {
      error = cause.message;
    }
    if (!onlyTransactions || pending) entries.push({ backupId: entry.name, root, paths: entryPaths, journal, error, pending });
  }
  return entries.sort((a, b) => String(b.journal?.completedAt || b.journal?.createdAt || '').localeCompare(String(a.journal?.completedAt || a.journal?.createdAt || '')) || b.backupId.localeCompare(a.backupId));
}

// Must run under the extension-install lease. Unverifiable and recovery backups
// never qualify for automatic deletion, even when they exceed the configured cap.
export async function protectedExtensionBackupIds(targetPath, extensionId) {
  const protectedIds = new Set();
  // Match previewPaths: the configured home may use a Windows 8.3 alias. Only
  // normalize the trusted market root; redirected preview directories still fail.
  const reviews = path.join(await fs.realpath(getMarketPaths().root), 'rollback-previews');
  if (await updateDirectoryPresent(reviews)) {
    for (const name of await fs.readdir(reviews)) {
      if (!/^job_rollback_[a-f0-9]{32}$/.test(name)) continue;
      const root = path.join(reviews, name);
      await assertMarketUpdateDir(root);
      const review = await readMarketUpdateJson(path.join(root, 'review.json'));
      if (review?.id === extensionId && !review.result && review.targetPath === targetPath && Date.parse(review.expiresAt) > Date.now()) {
        protectedIds.add(review.backupId);
      }
    }
  }
  return protectedIds;
}

export async function retainExtensionBackups(targetPath, extensionId) {
  const count = (await loadSettings()).backupRetentionCount ?? 3;
  if (!Number.isInteger(count) || count < 1 || count > 20) throw new Error('备份保留数量必须为 1 到 20 的整数');
  const entries = await readExtensionBackupEntries(targetPath);
  if (entries.some((entry) => entry.pending)) return;
  const protectedIds = await protectedExtensionBackupIds(targetPath, extensionId);
  const safe = entries.filter(({ journal, error, pending, paths }) => !pending && !error &&
    journal?.phase === 'completed' && journal.extensionId === extensionId &&
    journal.targetPath === paths.target && journal.previousRecord?.id === extensionId &&
    journal.previousRecord?.targetPath === targetPath && journal.previousRecord?.packageInventory);
  for (const entry of safe.slice(count)) {
    if (protectedIds.has(entry.backupId)) continue;
    await removeExtensionStorageDirectory(entry.paths.storage, entry.root);
    trace('retention-removed', entry.paths, entry.journal.jobId, { backupId: entry.backupId, retentionCount: count });
  }
}

async function verifyCommittedProgram(target, record, fetchImpl) {
  if (record.packageInventory !== undefined) {
    const inventory = record.packageInventory;
    if (inventory?.version !== 1 || !inventory.files || typeof inventory.files !== 'object' || Array.isArray(inventory.files)) {
      throw new Error('已安装程序文件清单无效');
    }
    const current = await marketUpdatePackageInventory(target);
    let checked = 0;
    for (const [file, hash] of Object.entries(inventory.files)) {
      if (!isRepositorySubdir(file) || !file || !sha256.test(hash)) throw new Error('已安装程序文件清单无效');
      if (isMutableExtensionFile(file)) continue;
      if (current.files[file] !== hash) throw new Error('已安装程序与记录不一致：' + file);
      checked += 1;
    }
    if (!checked) throw new Error('安装记录没有可核对的程序文件');
    return { evidence: 'installed-inventory', files: checked };
  }
  const pin = record.source?.installedCommitSha;
  if (!/^[a-f0-9]{40}$/.test(pin) || record.convertedFrom) throw new Error('旧安装记录缺少可核对的原生 Git 提交');
  const { owner, name } = parseGitHubUrl(record.source.repoUrl);
  const subdir = record.source.subdir || '';
  if (!isRepositorySubdir(subdir)) throw new Error('安装记录中的仓库子目录无效');
  const { githubToken: token } = await loadSettings();
  const commit = await resolvePackageCommit({ owner, repoName: name, branch: pin }, { token, fetchImpl, signal: AbortSignal.timeout(30_000) });
  if (commit.sha !== pin) throw new Error('GitHub 返回的提交与已安装记录不同');
  const files = await readPackageTree(commit, subdir);
  for (const file of files.keys()) if (isMutableExtensionFile(file)) files.delete(file);
  if (!files.size) throw new Error('固定提交没有可核对的程序文件');
  await verifyInstalledGitFiles(target, files);
  return { evidence: 'pinned-git-tree', commit: pin, files: files.size };
}

// A stopped process may leave a journal after the filesystem or the installed
// record was changed. Reconcile only states whose package and record agree.
export async function reconcileExtensionUpdate(targetPath, records = {}, { fetchImpl } = {}) {
  const entries = await readExtensionBackupEntries(targetPath, { verifyPackage: false, onlyTransactions: true });
  if (!entries.length) return;
  const [{ paths, journal: state, error }] = entries;
  if (entries.length > 1) throw recoveryRequired(paths, state?.jobId, new Error('存在多笔未结束的扩展更新，请核对各事务备份。'));
  await assertMarketUpdateDir(paths.root);
  if (!state && (await fs.readdir(paths.root)).length === 0) {
    await fs.rmdir(paths.root);
    trace('discarded-empty-transaction', paths);
    return;
  }
  if (!state || !jobIdPattern.test(state.jobId) || typeof state.extensionId !== 'string' ||
      (path.basename(paths.root) !== `pending-${paths.id}` && path.basename(paths.root) !== `txn-${paths.id}-${state.jobId}`)) {
    throw recoveryRequired(paths, state?.jobId, new Error(error || 'Invalid update journal'));
  }
  const record = Object.hasOwn(records, state.extensionId) ? records[state.extensionId] : null;
  const recorded = record?.lastUpdateJobId === state.jobId;
  if (state.phase === 'backing-up' && !recorded) {
    await removeExtensionStorageDirectory(paths.storage, paths.root);
    trace('discarded-incomplete-backup', paths, state.jobId);
    return;
  }
  if (!['applying', 'completed'].includes(state.phase) || !sha256.test(state.previousDigest) || !sha256.test(state.nextDigest)) {
    throw recoveryRequired(paths, state.jobId, new Error('Invalid update phase or checksum'));
  }
  let current;
  try {
    await assertMarketUpdateDir(paths.target);
    current = await packageDigest(paths.target);
  } catch (error) {
    throw recoveryRequired(paths, state.jobId, error);
  }
  if (recorded) {
    try {
      if (record.id !== state.extensionId || typeof record.targetPath !== 'string' || normalizedPath(record.targetPath) !== normalizedPath(targetPath) ||
          (state.targetPath !== undefined && state.targetPath !== paths.target)) throw new Error('已安装记录与备份事务的目标不一致');
      await assertMarketUpdateDir(paths.backup);
      if (await packageDigest(paths.backup) !== state.previousDigest) throw new Error('The recorded backup failed verification');
      const verification = current === state.nextDigest ? { evidence: 'transaction-digest' } : await verifyCommittedProgram(paths.target, record, fetchImpl);
      trace('verified-committed-package', paths, state.jobId, verification);
      return { status: 'reconciled', backupPath: await archiveBackup(paths, state.jobId, record), evidence: verification.evidence };
    } catch (error) {
      throw recoveryRequired(paths, state.jobId, error);
    }
  } else if (!recorded && current === state.previousDigest) {
    await removeExtensionStorageDirectory(paths.storage, paths.root);
    trace('verified-recovered-package', paths, state.jobId);
  } else {
    throw recoveryRequired(paths, state.jobId, new Error('On-disk package and installed record do not agree'));
  }
}

export async function prepareExtensionUpdate({ targetPath, source, jobId, extensionId, rename = fs.rename, previousInventory, previousRecord, localFiles, operation = 'update' }) {
  if (typeof jobId !== 'string' || !jobIdPattern.test(jobId)) throw new Error('Invalid extension transaction job ID');
  const paths = await extensionUpdatePaths(targetPath, jobId);
  if (!paths) throw new Error('扩展安装目录在更新前消失，请重新扫描：' + targetPath);
  const staged = await fs.realpath(source);
  await assertMarketUpdateDir(paths.target);
  await fs.mkdir(paths.storage, { recursive: true, mode: 0o700 });
  await assertMarketUpdateDir(paths.storage);
  const [active] = await readExtensionBackupEntries(targetPath, { verifyPackage: false, onlyTransactions: true });
  if (active) throw recoveryRequired(active.paths, active.journal?.jobId, new Error('已有尚未结束的扩展更新'));
  await fs.mkdir(paths.root, { mode: 0o700 });
  const state = { jobId, extensionId, phase: 'backing-up', operation, targetPath: paths.target,
    createdAt: new Date().toISOString(), ...(previousRecord ? { previousRecord: structuredClone(previousRecord) } : {}) };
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
    await removeExtensionStorageDirectory(paths.storage, paths.root);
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
      await removeExtensionStorageDirectory(paths.storage, paths.root);
    },
    async commit(installedRecord) {
      try {
        return await archiveBackup(paths, jobId, installedRecord);
      } catch (error) {
        trace('backup-archive-failed', paths, jobId, { backup: paths.backup, error: error.message });
        throw error;
      }
    }
  };
}
