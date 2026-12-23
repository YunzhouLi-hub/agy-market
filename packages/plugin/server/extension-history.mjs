import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isRepositorySubdir } from '../../shared/src/index.mjs';
import { atomicWriteJson, ensureMarketDirs, getMarketPaths, loadInstalledState, loadSettings, saveInstalledState } from './state.mjs';
import { assertMarketUpdateDir, marketUpdatePackageDigest as packageDigest,
  marketUpdatePackageInventory, readMarketUpdateJson } from './market-update-worker.mjs';
import { extensionUpdatePaths, prepareExtensionUpdate, readExtensionBackupEntries, reconcileExtensionUpdate,
  protectedExtensionBackupIds, removeExtensionStorageDirectory, retainExtensionBackups, withExtensionInstallLease } from './extension-update.mjs';
import { planExtensionFiles } from './extension-files.mjs';

const fingerprint = (record) => createHash('sha256').update(JSON.stringify(record)).digest('hex');
const samePath = (left, right) => process.platform === 'win32'
  ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
  : path.resolve(left) === path.resolve(right);
const mutableData = (name) => /^(?:config\.json$|\.env(?:\.[^/]+)?$|data\/)/i.test(name) &&
  !/^\.env\.(?:example|sample|template)$/i.test(name);
const trace = (phase, data) => console.error('[agy-market:extension-rollback]', { phase, ...data });
const archiveId = /^(?:(?:backup|txn)-[a-f0-9]{24}-job_[a-z0-9_]+|pending-[a-f0-9]{24})$/i;

async function assertOwnedTarget(targetPath) {
  const market = getMarketPaths();
  const allowed = [market.geminiPluginsDir, market.geminiSkillsDir, market.agentsSkillsDir, market.geminiSidecarsDir, market.patchesDir];
  if (!allowed.some((root) => {
    const relative = path.relative(root, targetPath);
    return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  })) throw new Error('回退目标超出扩展目录范围');
  const home = path.dirname(market.root);
  const realHome = await fs.realpath(home);
  if (!samePath(await fs.realpath(path.dirname(targetPath)), path.join(realHome, path.relative(home, path.dirname(targetPath))))) {
    throw new Error('回退目标的父目录指向其他位置');
  }
}

async function ownerFor(id, state) {
  if (typeof id !== 'string' || !Object.hasOwn(state.records, id)) throw new Error('扩展安装记录不存在');
  const record = state.records[id];
  if (record.id !== id || typeof record.targetPath !== 'string' || !path.isAbsolute(record.targetPath)) {
    throw new Error('扩展安装记录缺少有效身份或目标路径');
  }
  await assertOwnedTarget(record.targetPath);
  if (Object.entries(state.records).some(([key, item]) => key !== id && item?.targetPath && samePath(item.targetPath, record.targetPath))) {
    throw new Error('多个扩展安装记录指向同一目录，无法确认回退目标归属');
  }
  const paths = await extensionUpdatePaths(record.targetPath);
  if (!paths) throw new Error('扩展安装目录不存在');
  await assertMarketUpdateDir(paths.target);
  return record;
}

function unavailable(entry, record) {
  const journal = entry.journal;
  if (entry.pending) return '存在未完成事务，需要先恢复或核对备份';
  if (entry.error) return entry.error;
  if (!record.packageInventory) return '当前安装记录缺少程序文件清单，请先完成可追溯的更新';
  if (journal?.phase !== 'completed') return '历史备份缺少已完成事务凭据，需人工恢复';
  if (journal.extensionId !== record.id || journal.targetPath !== entry.paths.target ||
      journal.previousRecord?.id !== record.id || !journal.previousRecord?.targetPath ||
      !samePath(journal.previousRecord.targetPath, record.targetPath)) return '备份缺少可核对的历史安装记录或目标归属';
  if (!journal.previousRecord.packageInventory) return '历史安装记录缺少程序文件清单，无法安全区分旧配置和程序';
  return '';
}

async function selectedBackup(record, backupId) {
  if (typeof backupId !== 'string' || !archiveId.test(backupId)) {
    throw new Error('无效的扩展备份编号');
  }
  const entry = (await readExtensionBackupEntries(record.targetPath)).find((item) => item.backupId === backupId);
  if (!entry) throw new Error('扩展备份已不存在，请刷新备份列表');
  const reason = unavailable(entry, record);
  if (reason) throw new Error('无法回退：' + reason);
  return entry;
}

function backupDeletionReason(entry, record, protectedIds) {
  if (entry.pending) return '待恢复事务的备份不能删除';
  if (protectedIds.has(entry.backupId)) return '备份正在被有效的回退预览使用';
  const journal = entry.journal;
  const expectedName = entry.backupId.startsWith('backup-')
    ? entry.backupId === `backup-${entry.paths.id}-${journal?.jobId}`
    : entry.backupId === `pending-${entry.paths.id}` || entry.backupId === `txn-${entry.paths.id}-${journal?.jobId}`;
  if (!archiveId.test(entry.backupId) || !journal || !['applying', 'completed'].includes(journal.phase) ||
      journal.extensionId !== record.id || !expectedName ||
      (journal.targetPath !== undefined && journal.targetPath !== entry.paths.target)) return '无法核对备份归属';
  return '';
}

export async function listExtensionBackups({ id }) {
  return withExtensionInstallLease(async () => {
    const state = await loadInstalledState();
    const record = await ownerFor(id, state);
    const entries = await readExtensionBackupEntries(record.targetPath);
    const protectedIds = entries.some((entry) => !entry.pending) ? await protectedExtensionBackupIds(record.targetPath, id) : new Set();
    return { id, currentVersion: record.source?.installedVersion || '', retentionCount: (await loadSettings()).backupRetentionCount ?? 3,
      backups: entries.map((entry) => {
        const reason = unavailable(entry, record);
        const deleteReason = backupDeletionReason(entry, record, protectedIds);
        return { backupId: entry.backupId, createdAt: entry.journal?.completedAt || entry.journal?.createdAt || null,
          version: entry.journal?.previousRecord?.source?.installedVersion || '',
          nextVersion: entry.journal?.nextRecord?.source?.installedVersion || '',
          source: entry.journal?.previousRecord?.source || null, targetPath: record.targetPath, backupPath: path.join(entry.root, 'package'),
          operation: entry.journal?.operation || 'update', canRollback: !reason, canDelete: !deleteReason, deleteReason,
          canReconcile: entry.pending && !entry.error && entry.journal?.extensionId === id &&
            ['applying', 'completed'].includes(entry.journal.phase) && entry.journal.jobId === record.lastUpdateJobId,
          status: entry.pending ? 'recovery-required' : reason ? 'unavailable' : 'completed', unavailableReason: reason };
      }) };
  });
}

export async function deleteExtensionBackup({ id, backupId, confirmDelete }) {
  if (confirmDelete !== true) throw new Error('请先确认永久删除该备份');
  if (typeof backupId !== 'string' || !archiveId.test(backupId)) throw new Error('只能删除已归档的扩展备份');
  return withExtensionInstallLease(async () => {
    const record = await ownerFor(id, await loadInstalledState());
    const entries = await readExtensionBackupEntries(record.targetPath, { verifyPackage: false });
    const backup = entries.find((entry) => entry.backupId === backupId);
    if (!backup) throw new Error('扩展备份已不存在，请刷新备份列表');
    const reason = backupDeletionReason(backup, record, await protectedExtensionBackupIds(record.targetPath, id));
    if (reason) throw new Error('无法删除备份：' + reason);
    try {
      await removeExtensionStorageDirectory(backup.paths.storage, backup.root);
      trace('backup-deleted', { id, backupId });
      return { id, backupId, status: 'deleted' };
    } catch (error) {
      trace('backup-delete-failed', { id, backupId, error: error.message });
      throw error;
    }
  });
}

export async function reconcileExtensionBackup({ id, backupId }) {
  return withExtensionInstallLease(async () => {
    const state = await loadInstalledState();
    const record = await ownerFor(id, state);
    const entries = await readExtensionBackupEntries(record.targetPath, { verifyPackage: false });
    const backup = entries.find((entry) => entry.pending && entry.backupId === backupId);
    if (!backup?.journal || backup.journal.extensionId !== id || backup.journal.jobId !== record.lastUpdateJobId ||
        !['applying', 'completed'].includes(backup.journal.phase)) throw new Error('没有可核对并归档的已提交事务');
    const result = await reconcileExtensionUpdate(record.targetPath, state.records);
    if (result?.status !== 'reconciled') throw new Error('待恢复事务已变化，请刷新备份列表');
    return { id, backupId, ...result };
  });
}

// Management overview reads receipt metadata only. Opening a backup or preparing
// a rollback performs the full package verification separately.
export async function listExtensionHistory({ limit = 100 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('历史记录数量必须为 1 到 500 的整数');
  const state = await loadInstalledState();
  const entries = [];
  const errors = [];
  for (const [extensionId, record] of Object.entries(state.records)) {
    try {
      if (!record?.targetPath || !path.isAbsolute(record.targetPath)) throw new Error('安装记录缺少有效目标路径');
      for (const entry of await readExtensionBackupEntries(record.targetPath, { verifyPackage: false })) {
        if (entry.error) errors.push({ extensionId, error: entry.error, backupId: entry.backupId });
        const unavailableReason = unavailable(entry, record);
        entries.push({ extensionId, backupId: entry.backupId, unavailableReason,
          createdAt: entry.journal?.completedAt || entry.journal?.createdAt || null,
          version: entry.journal?.nextRecord?.source?.installedVersion || '',
          previousVersion: entry.journal?.previousRecord?.source?.installedVersion || '',
          operation: entry.journal?.operation || 'update',
          status: entry.pending ? 'recovery-required' : unavailableReason ? 'unavailable' : 'completed' });
      }
    } catch (error) {
      errors.push({ extensionId, error: error.message });
    }
  }
  entries.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || b.backupId.localeCompare(a.backupId));
  return { entries: entries.slice(0, limit), total: entries.length, errors, scope: 'retained-backups' };
}

async function previewPaths(rollbackId) {
  if (!/^job_rollback_[a-f0-9]{32}$/.test(rollbackId)) throw new Error('无效的扩展回退编号');
  const market = await ensureMarketDirs();
  const root = path.join(await fs.realpath(market.root), 'rollback-previews');
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  await assertMarketUpdateDir(root);
  const directory = path.join(root, rollbackId);
  return { root, directory, stage: path.join(directory, 'package'), review: path.join(directory, 'review.json') };
}

async function cleanupExpiredPreviews(root) {
  for (const name of await fs.readdir(root)) {
    if (!/^job_rollback_[a-f0-9]{32}$/.test(name)) continue;
    const directory = path.join(root, name);
    await assertMarketUpdateDir(directory);
    const review = await readMarketUpdateJson(path.join(directory, 'review.json'));
    // A missing receipt may belong to an interrupted prepare. Leave it visible
    // on disk instead of inferring that its contents are safe to discard.
    if (review && Date.parse(review.expiresAt) <= Date.now()) {
      await removeExtensionStorageDirectory(root, directory);
      trace('expired-preview-removed', { rollbackId: name });
    }
  }
}

// Reconstruct only receipt-owned program files. Old mutable data and extra files
// stay in the backup, including deleted data which must never be resurrected.
async function stagePreviousProgram(entry, stage) {
  const inventory = entry.journal.previousRecord.packageInventory;
  if (inventory?.version !== 1 || !inventory.files || typeof inventory.files !== 'object' || Array.isArray(inventory.files)) {
    throw new Error('历史程序文件清单无效');
  }
  const seen = new Set();
  const actual = await marketUpdatePackageInventory(path.join(entry.root, 'package'));
  for (const [name, hash] of Object.entries(inventory.files)) {
    const key = process.platform === 'win32' ? name.toLowerCase() : name;
    if (!isRepositorySubdir(name) || !/^[a-f0-9]{64}$/.test(hash) || seen.has(key)) throw new Error('历史文件清单包含无效路径、摘要或重复文件');
    seen.add(key);
    if (mutableData(name)) continue;
    if (actual.files[name] !== hash) throw new Error('备份程序文件与历史清单不一致：' + name);
    const destination = path.join(stage, ...name.split('/'));
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(path.join(entry.root, 'package', ...name.split('/')), destination);
  }
}

export async function prepareExtensionRollback({ id, backupId }) {
  return withExtensionInstallLease(async () => {
    const state = await loadInstalledState();
    const record = await ownerFor(id, state);
    await reconcileExtensionUpdate(record.targetPath, state.records);
    const entry = await selectedBackup(record, backupId);
    const rollbackId = 'job_rollback_' + randomUUID().replaceAll('-', '');
    const preview = await previewPaths(rollbackId);
    await cleanupExpiredPreviews(preview.root);
    await fs.mkdir(preview.directory, { mode: 0o700 });
    try {
      await fs.mkdir(preview.stage, { mode: 0o700 });
      await stagePreviousProgram(entry, preview.stage);
      const incoming = await marketUpdatePackageInventory(preview.stage);
      const localFiles = await planExtensionFiles(record.targetPath, incoming, record.packageInventory);
      const review = { rollbackId, id, backupId, targetPath: record.targetPath,
        currentVersion: record.source?.installedVersion || '', previousVersion: entry.journal.previousRecord.source?.installedVersion || '',
        currentSource: record.source || null, previousSource: entry.journal.previousRecord.source || null,
        localFiles, risk: { requiresConfirmation: true }, expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        recordFingerprint: fingerprint(record), currentDigest: await packageDigest(record.targetPath),
        stagingDigest: await packageDigest(preview.stage), backupDigest: entry.journal.previousDigest,
        journalFingerprint: fingerprint(entry.journal) };
      await atomicWriteJson(preview.review, review);
      trace('prepared', { id, rollbackId, backupId, preservedFiles: localFiles.preserved.length });
      const { recordFingerprint, currentDigest, stagingDigest, backupDigest, journalFingerprint, ...result } = review;
      return { ...result, canCancel: true };
    } catch (error) {
      await removeExtensionStorageDirectory(preview.root, preview.directory);
      trace('prepare-failed', { id, rollbackId, error: error.message });
      throw error;
    }
  });
}

export async function cancelExtensionRollback({ id, backupId, rollbackId }) {
  return withExtensionInstallLease(async () => {
    const preview = await previewPaths(rollbackId);
    try {
      await assertMarketUpdateDir(preview.directory);
      const review = await readMarketUpdateJson(preview.review);
      if (!review || review.rollbackId !== rollbackId || !id || review.id !== id || !backupId || review.backupId !== backupId) {
        throw new Error('回退预览与扩展或备份不匹配');
      }
      if (review.result || review.committedDigest || (await loadInstalledState()).records[id]?.lastUpdateJobId === rollbackId) {
        throw new Error('回退已提交，无法取消预览');
      }
      await removeExtensionStorageDirectory(preview.root, preview.directory);
      trace('preview-cancelled', { id, backupId, rollbackId });
      return { id, backupId, rollbackId, status: 'cancelled' };
    } catch (error) {
      trace('cancel-failed', { id, backupId, rollbackId, error: error.message });
      throw error;
    }
  });
}

export async function commitExtensionRollback({ rollbackId, acceptRollbackReview }) {
  if (acceptRollbackReview !== true) throw new Error('请先确认扩展回退及本地文件保留清单');
  return withExtensionInstallLease(async () => {
    const preview = await previewPaths(rollbackId);
    await assertMarketUpdateDir(preview.directory);
    const review = await readMarketUpdateJson(preview.review);
    if (!review || review.rollbackId !== rollbackId || !(Date.parse(review.expiresAt) > Date.now())) throw new Error('回退预览已失效，请重新预览');
    const state = await loadInstalledState();
    const record = await ownerFor(review.id, state);
    await reconcileExtensionUpdate(record.targetPath, state.records);
    if (record.lastUpdateJobId === rollbackId) {
      if (review.committedDigest && await packageDigest(record.targetPath) === review.committedDigest) return review.result;
      throw new Error('回退已落盘，请刷新安装状态；当前文件需要重新核对');
    }
    if (fingerprint(record) !== review.recordFingerprint || record.targetPath !== review.targetPath ||
        await packageDigest(record.targetPath) !== review.currentDigest) throw new Error('扩展记录或本地文件在预览后发生变化，请重新预览回退');
    await assertMarketUpdateDir(preview.stage);
    if (await packageDigest(preview.stage) !== review.stagingDigest) throw new Error('回退暂存包完整性校验失败，请重新预览');
    const entry = await selectedBackup(record, review.backupId);
    if (entry.journal.previousDigest !== review.backupDigest || fingerprint(entry.journal) !== review.journalFingerprint) {
      throw new Error('备份记录在预览后发生变化，请重新预览');
    }
    let transaction;
    let committed = false;
    try {
      transaction = await prepareExtensionUpdate({ targetPath: record.targetPath, source: preview.stage,
        jobId: rollbackId, extensionId: review.id, previousInventory: record.packageInventory,
        previousRecord: record, localFiles: review.localFiles, operation: 'rollback' });
      await transaction.apply();
      state.records[review.id] = { ...entry.journal.previousRecord, targetPath: record.targetPath,
        updatedAt: new Date().toISOString(), lastInstallJobId: rollbackId, lastUpdateJobId: rollbackId };
      await saveInstalledState(state);
      committed = true;
      const backupExistingPath = await transaction.commit(state.records[review.id]);
      const result = { id: review.id, status: 'rolled-back', success: true,
        version: state.records[review.id].source?.installedVersion || '', targetPath: record.targetPath, backupExistingPath };
      review.committedDigest = await packageDigest(record.targetPath);
      review.result = result;
      // Completed reviews no longer pin their source backup against retention.
      review.expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
      await atomicWriteJson(preview.review, review);
      await retainExtensionBackups(record.targetPath, review.id);
      trace('committed', { id: review.id, rollbackId, backupExistingPath });
      return result;
    } catch (error) {
      trace('failed', { id: review.id, rollbackId, committed, error: error.message });
      if (transaction && !committed) {
        try { await transaction.rollback(); }
        catch (rollbackError) { throw new AggregateError([error, rollbackError], '回退失败且恢复未完成：' + rollbackError.message); }
      }
      throw error;
    }
  });
}
