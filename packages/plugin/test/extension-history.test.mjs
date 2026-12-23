import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installPrepare, installCommit } from '../server/installer.mjs';
import { cancelExtensionRollback, deleteExtensionBackup, listExtensionBackups, listExtensionHistory, prepareExtensionRollback, commitExtensionRollback } from '../server/extension-history.mjs';
import { extensionUpdatePaths, prepareExtensionUpdate, reconcileExtensionUpdate, retainExtensionBackups,
  removeExtensionStorageDirectory, withExtensionInstallLease } from '../server/extension-update.mjs';
import { getMarketPaths, loadInstalledState, saveInstalledState, saveSettings } from '../server/state.mjs';
import { createTarGzBuffer } from '../server/tar.mjs';

async function setup(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-history-'));
  const prior = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    if (prior === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = prior;
    await fs.rm(home, { recursive: true, force: true });
  });
  return home;
}

async function install(version, files = {}) {
  const job = await installPrepare({ source: 'example/history', validateHostCli: false,
    archiveBuffer: createTarGzBuffer(Object.entries({
      'plugin.json': JSON.stringify({ name: 'history', version }), 'program.txt': 'program-' + version, ...files
    }).map(([name, content]) => ({ path: 'repo/' + name, content }))) });
  await installCommit({ jobId: job.jobId, acceptUpdateReview: true });
  return job;
}

const latest = async (id) => (await listExtensionBackups({ id })).backups[0];
const commit = (review) => commitExtensionRollback({ rollbackId: review.rollbackId, acceptRollbackReview: true });

test('取消回退只清理选中的预览，其他窗口的预览仍保护原备份', async (t) => {
  await setup(t);
  const { id, targetPath } = await install('1.0.0');
  await install('2.0.0');
  const backup = await latest(id);
  const { backupId } = backup;
  const a = await prepareExtensionRollback({ id, backupId });
  const b = await prepareExtensionRollback({ id, backupId });
  assert.equal(a.canCancel, true);
  assert.equal((await latest(id)).canDelete, false);
  await assert.rejects(cancelExtensionRollback({ ...a, id: 'other' }), /不匹配/);
  await assert.rejects(cancelExtensionRollback({ ...a, backupId: 'other' }), /不匹配/);
  await assert.rejects(cancelExtensionRollback({ ...a, rollbackId: '../outside' }), /编号/);
  assert.equal((await cancelExtensionRollback(a)).status, 'cancelled');
  await assert.rejects(commit(a));
  assert.equal((await latest(id)).canDelete, false);
  assert.equal((await cancelExtensionRollback(b)).status, 'cancelled');
  assert.equal((await latest(id)).canDelete, true);
  assert.equal(await fs.readFile(path.join(targetPath, 'program.txt'), 'utf8'), 'program-2.0.0');
  assert.equal(await fs.readFile(path.join(backup.backupPath, 'program.txt'), 'utf8'), 'program-1.0.0');
  const c = await prepareExtensionRollback({ id, backupId });
  const receipt = await commit(c);
  await assert.rejects(cancelExtensionRollback(c), /已提交/);
  assert.deepEqual(await commit(c), receipt);
});

test('历史和完整备份按备份编号指向同一历史版本', async (t) => {
  await setup(t);
  const { id } = await install('1.0.0');
  await install('1.1.0');
  await install('2.0.0');
  const history = await listExtensionHistory({ limit: 1 });
  assert.equal(history.total, 2);
  assert.equal(history.entries.length, 1);
  const list = await listExtensionBackups({ id });
  assert.equal(list.currentVersion, '2.0.0');
  const entry = history.entries[0];
  const backup = list.backups.find(item => item.backupId === entry.backupId);
  assert.equal(backup.version, '1.1.0');
  assert.equal(backup.version, entry.previousVersion);
  assert.equal(backup.nextVersion, entry.version);
});

test('rollback restores old program and receipt while retaining current config, data, and extra files', async (t) => {
  await setup(t);
  const first = await install('1.0.0', { 'config.json': '{}', 'data/deleted.json': 'old', 'old-only.txt': 'old' });
  const oldRecord = structuredClone((await loadInstalledState()).records[first.id]);
  await fs.writeFile(path.join(first.targetPath, 'old-note.txt'), 'old local note');
  await install('2.0.0', { 'config.json': '{}', 'new-only.txt': 'new' });
  await fs.writeFile(path.join(first.targetPath, 'config.json'), '{"current":true}');
  await fs.writeFile(path.join(first.targetPath, 'data/items.json'), '[2]');
  await fs.unlink(path.join(first.targetPath, 'data/deleted.json'));
  await fs.unlink(path.join(first.targetPath, 'old-note.txt'));
  await fs.writeFile(path.join(first.targetPath, 'current-note.txt'), 'keep me');
  const backup = await latest(first.id);
  assert.equal(backup.canRollback, true);
  const review = await prepareExtensionRollback({ id: first.id, backupId: backup.backupId });
  assert.ok(review.localFiles.preserved.some((item) => item.path === 'current-note.txt'));
  await assert.rejects(commitExtensionRollback({ rollbackId: review.rollbackId }), /先确认/);
  const result = await commit(review);
  assert.equal(result.status, 'rolled-back');
  assert.equal(await fs.readFile(path.join(first.targetPath, 'program.txt'), 'utf8'), 'program-1.0.0');
  assert.equal(await fs.readFile(path.join(first.targetPath, 'config.json'), 'utf8'), '{"current":true}');
  assert.equal(await fs.readFile(path.join(first.targetPath, 'data/items.json'), 'utf8'), '[2]');
  assert.equal(await fs.readFile(path.join(first.targetPath, 'current-note.txt'), 'utf8'), 'keep me');
  for (const absent of ['data/deleted.json', 'old-note.txt', 'new-only.txt']) await assert.rejects(fs.access(path.join(first.targetPath, absent)), { code: 'ENOENT' });
  const restored = (await loadInstalledState()).records[first.id];
  assert.deepEqual(restored.source, oldRecord.source);
  assert.deepEqual(restored.packageInventory, oldRecord.packageInventory);
  assert.equal((await latest(first.id)).operation, 'rollback');
  assert.deepEqual(await commit(review), result);
});

test('rollback rejects changed programs, stale previews, changed ownership, and staged tampering', async (t) => {
  await setup(t);
  const first = await install('1.0.0');
  await install('2.0.0');
  const backup = await latest(first.id);
  await fs.writeFile(path.join(first.targetPath, 'program.txt'), 'edited');
  await assert.rejects(prepareExtensionRollback({ id: first.id, backupId: backup.backupId }), /AGY_LOCAL_FILE_CONFLICT/);
  await fs.writeFile(path.join(first.targetPath, 'program.txt'), 'program-2.0.0');
  const stale = await prepareExtensionRollback({ id: first.id, backupId: backup.backupId });
  await fs.writeFile(path.join(first.targetPath, 'config.json'), '{"afterPreview":true}');
  await assert.rejects(commit(stale), /预览后发生变化/);
  const staged = await prepareExtensionRollback({ id: first.id, backupId: backup.backupId });
  await fs.writeFile(path.join(getMarketPaths().root, 'rollback-previews', staged.rollbackId, 'package', 'program.txt'), 'tampered');
  await assert.rejects(commit(staged), /暂存包完整性/);
  const ownership = await prepareExtensionRollback({ id: first.id, backupId: backup.backupId });
  const state = await loadInstalledState();
  state.records[first.id].source.branch = 'changed';
  await saveInstalledState(state);
  await assert.rejects(commit(ownership), /预览后发生变化/);
  assert.equal(await fs.readFile(path.join(first.targetPath, 'program.txt'), 'utf8'), 'program-2.0.0');
});

test('legacy and tampered backups remain visible but cannot be restored automatically', async (t) => {
  await setup(t);
  const first = await install('1.0.0');
  await install('2.0.0');
  const backup = await latest(first.id);
  const paths = await extensionUpdatePaths(first.targetPath);
  const journalPath = path.join(paths.storage, backup.backupId, 'archive.json');
  const journal = JSON.parse(await fs.readFile(journalPath));
  delete journal.previousRecord;
  await fs.writeFile(journalPath, JSON.stringify(journal));
  assert.equal((await latest(first.id)).canRollback, false);
  await assert.rejects(prepareExtensionRollback({ id: first.id, backupId: backup.backupId }), /历史安装记录/);
  await fs.writeFile(path.join(paths.storage, backup.backupId, 'package', 'program.txt'), 'tampered');
  assert.match((await latest(first.id)).unavailableReason, /完整性/);
});

test('backup changed after preview is rejected before installed files change', async (t) => {
  await setup(t);
  const first = await install('1.0.0');
  await install('2.0.0');
  const backup = await latest(first.id);
  const review = await prepareExtensionRollback({ id: first.id, backupId: backup.backupId });
  const paths = await extensionUpdatePaths(first.targetPath);
  await fs.writeFile(path.join(paths.storage, backup.backupId, 'package', 'program.txt'), 'tampered');
  await assert.rejects(commit(review), /完整性/);
  assert.equal(await fs.readFile(path.join(first.targetPath, 'program.txt'), 'utf8'), 'program-2.0.0');
});

test('retention bounds verified completed backups and protects active reviews and pending recovery', async (t) => {
  const home = await setup(t);
  const first = await install('1.0.0');
  await install('2.0.0');
  const oldest = await latest(first.id);
  const review = await prepareExtensionRollback({ id: first.id, backupId: oldest.backupId });
  await saveSettings({ backupRetentionCount: 1 });
  await install('3.0.0');
  assert.equal((await listExtensionBackups({ id: first.id })).backups.length, 2);
  const previewFile = path.join(getMarketPaths().root, 'rollback-previews', review.rollbackId, 'review.json');
  const receipt = JSON.parse(await fs.readFile(previewFile));
  receipt.expiresAt = new Date(0).toISOString();
  await fs.writeFile(previewFile, JSON.stringify(receipt));
  const record = (await loadInstalledState()).records[first.id];
  const stage = path.join(home, 'staged');
  await fs.cp(first.targetPath, stage, { recursive: true });
  const transaction = await prepareExtensionUpdate({ targetPath: first.targetPath, source: stage, jobId: 'job_pending_test',
    extensionId: first.id, previousRecord: record, previousInventory: record.packageInventory });
  await withExtensionInstallLease(() => retainExtensionBackups(first.targetPath, first.id));
  let listed = (await listExtensionBackups({ id: first.id })).backups;
  assert.equal(listed.length, 3);
  assert.ok(listed.some((entry) => entry.status === 'recovery-required'));
  await transaction.rollback();
  await withExtensionInstallLease(() => retainExtensionBackups(first.targetPath, first.id));
  listed = (await listExtensionBackups({ id: first.id })).backups;
  assert.equal(listed.length, 1);
  assert.notEqual(listed[0].backupId, oldest.backupId);
});

test('retention preserves unverified backups and rejects unsafe recursive removal paths', async (t) => {
  await setup(t);
  await saveSettings({ backupRetentionCount: 1 });
  const first = await install('1.0.0');
  await install('2.0.0');
  const oldest = await latest(first.id);
  const paths = await extensionUpdatePaths(first.targetPath);
  await fs.writeFile(path.join(paths.storage, oldest.backupId, 'package', 'program.txt'), 'tampered');
  await install('3.0.0');
  assert.equal((await listExtensionBackups({ id: first.id })).backups.length, 2);
  await assert.rejects(removeExtensionStorageDirectory(paths.storage, first.targetPath), /超出存储目录/);
  await assert.rejects(removeExtensionStorageDirectory(paths.storage, paths.storage), /超出存储目录/);
  await assert.rejects(prepareExtensionRollback({ id: first.id, backupId: '../outside' }), /无效/);
});

test('committed transaction interrupted before archive is reconciled without losing rollback receipt', async (t) => {
  const home = await setup(t);
  const first = await install('1.0.0');
  const state = await loadInstalledState();
  const record = state.records[first.id];
  const stage = path.join(home, 'staged');
  await fs.cp(first.targetPath, stage, { recursive: true });
  await fs.writeFile(path.join(stage, 'program.txt'), 'new');
  const transaction = await prepareExtensionUpdate({ targetPath: first.targetPath, source: stage, jobId: 'job_crash_test',
    extensionId: first.id, previousRecord: record, previousInventory: record.packageInventory });
  await transaction.apply();
  state.records[first.id] = { ...record, lastUpdateJobId: 'job_crash_test' };
  await saveInstalledState(state);
  await reconcileExtensionUpdate(first.targetPath, state.records);
  const backup = await latest(first.id);
  assert.equal(backup.canRollback, true);
  assert.equal(backup.status, 'completed');
});

test('a legacy committed transaction rechecks its pinned program after local files change, without rewriting the installation', async (t) => {
  const home = await setup(t);
  const first = await install('1.0.0');
  const state = await loadInstalledState();
  const record = state.records[first.id];
  const stage = path.join(home, 'staged');
  await fs.cp(first.targetPath, stage, { recursive: true });
  await fs.writeFile(path.join(stage, 'program.txt'), 'new');
  const program = await Promise.all(['program.txt', 'plugin.json'].map(async (filename) => {
    const data = await fs.readFile(path.join(stage, filename));
    return { path: filename, mode: '100644', type: 'blob', size: data.length,
      sha: createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex') };
  }));
  const jobId = 'job_legacy_recorded';
  const transaction = await prepareExtensionUpdate({ targetPath: first.targetPath, source: stage, jobId, extensionId: first.id });
  await transaction.apply();
  const pin = 'a'.repeat(40);
  const treeSha = 'b'.repeat(40);
  const legacy = { ...record, lastUpdateJobId: jobId, source: { ...record.source, installedCommitSha: pin } };
  delete legacy.packageInventory;
  state.records[first.id] = legacy;
  await saveInstalledState(state);
  const paths = await extensionUpdatePaths(first.targetPath);
  const jobPaths = await extensionUpdatePaths(first.targetPath, jobId);
  await fs.rename(jobPaths.root, paths.root);
  const journal = JSON.parse(await fs.readFile(paths.journal));
  // v0.1.26 already wrote this receipt before Windows rejected directory rename.
  journal.phase = 'completed';
  journal.completedAt = '2026-12-09T03:00:17.846Z';
  journal.nextRecord = legacy;
  delete journal.targetPath;
  await fs.writeFile(paths.journal, JSON.stringify(journal));
  await fs.writeFile(path.join(first.targetPath, '.runtime-cache'), 'runtime state');
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/commits/' + pin)) return Response.json({ sha: pin, commit: { tree: { sha: treeSha } } });
    assert.ok(String(url).endsWith(`/git/trees/${treeSha}?recursive=1`));
    return Response.json({ sha: treeSha, truncated: false, tree: program });
  };
  assert.equal((await latest(first.id)).canReconcile, true);
  await fs.writeFile(path.join(first.targetPath, 'program.txt'), 'bad');
  await assert.rejects(reconcileExtensionUpdate(first.targetPath, state.records, { fetchImpl }), { code: 'AGY_EXTENSION_UPDATE_RECOVERY_REQUIRED' });
  assert.equal((await latest(first.id)).canDelete, false);
  await fs.writeFile(path.join(first.targetPath, 'program.txt'), 'new');
  const result = await reconcileExtensionUpdate(first.targetPath, state.records, { fetchImpl });
  assert.equal(result.evidence, 'pinned-git-tree');
  assert.equal(result.backupPath, paths.backup);
  assert.equal(await fs.readFile(path.join(first.targetPath, '.runtime-cache'), 'utf8'), 'runtime state');
  assert.equal(await fs.readFile(path.join(first.targetPath, 'program.txt'), 'utf8'), 'new');
  assert.deepEqual((await loadInstalledState()).records[first.id], legacy);
  const archived = await latest(first.id);
  assert.equal(archived.canDelete, true);
  assert.equal(archived.canReconcile, false);
  const next = await install('2.0.0');
  assert.equal(await fs.readFile(path.join(next.targetPath, 'program.txt'), 'utf8'), 'program-2.0.0');
  const backups = (await listExtensionBackups({ id: first.id })).backups;
  assert.equal(backups.length, 2);
  assert.ok(backups.some((backup) => backup.backupId.startsWith('txn-')));
  assert.ok(backups.some((backup) => backup.backupId === archived.backupId && backup.canDelete));
  await deleteExtensionBackup({ id: first.id, backupId: archived.backupId, confirmDelete: true });
  assert.equal((await listExtensionBackups({ id: first.id })).backups.length, 1);
});

test('confirmed deletion removes only its archived backup and protects active rollback previews', async (t) => {
  await setup(t);
  const first = await install('1.0.0');
  await install('2.0.0');
  const backup = await latest(first.id);
  const args = { id: first.id, backupId: backup.backupId };
  await assert.rejects(deleteExtensionBackup(args), /确认/);
  await assert.rejects(deleteExtensionBackup({ ...args, backupId: '../outside', confirmDelete: true }), /归档/);
  const review = await prepareExtensionRollback(args);
  assert.equal((await latest(first.id)).canDelete, false);
  await assert.rejects(deleteExtensionBackup({ ...args, confirmDelete: true }), /回退预览/);
  const previewFile = path.join(getMarketPaths().root, 'rollback-previews', review.rollbackId, 'review.json');
  const receipt = JSON.parse(await fs.readFile(previewFile));
  await fs.writeFile(previewFile, JSON.stringify({ ...receipt, expiresAt: new Date(0).toISOString() }));
  const root = path.dirname(backup.backupPath);
  const journalPath = path.join(root, 'archive.json');
  const journal = JSON.parse(await fs.readFile(journalPath));
  // Older versions archived by renaming the transaction with its applying phase intact.
  delete journal.targetPath;
  delete journal.previousRecord;
  await fs.writeFile(path.join(root, 'update.json'), JSON.stringify({ ...journal, phase: 'applying' }));
  await fs.unlink(journalPath);
  const paths = await extensionUpdatePaths(first.targetPath);
  args.backupId = `backup-${paths.id}-${journal.jobId}`;
  await fs.rename(path.dirname(backup.backupPath), path.join(paths.storage, args.backupId));
  assert.equal((await latest(first.id)).canRollback, false);
  assert.equal((await latest(first.id)).canDelete, true);
  assert.deepEqual(await deleteExtensionBackup({ ...args, confirmDelete: true }), { ...args, status: 'deleted' });
  assert.deepEqual((await listExtensionBackups({ id: first.id })).backups, []);
  assert.equal(await fs.readFile(path.join(first.targetPath, 'program.txt'), 'utf8'), 'program-2.0.0');
});

test('history reads metadata only and exposes unreadable journals separately', async (t) => {
  await setup(t);
  const first = await install('1.0.0');
  await install('2.0.0');
  const backup = await latest(first.id);
  const paths = await extensionUpdatePaths(first.targetPath);
  await fs.writeFile(path.join(paths.storage, backup.backupId, 'package', 'program.txt'), 'tampered');
  const metadata = await listExtensionHistory();
  assert.equal(metadata.scope, 'retained-backups');
  assert.equal(metadata.entries.length, 1);
  assert.equal(metadata.entries[0].status, 'completed');
  assert.equal(metadata.errors.length, 0);
  assert.equal((await latest(first.id)).canRollback, false);
  await fs.writeFile(path.join(paths.storage, backup.backupId, 'archive.json'), '{broken');
  const broken = await listExtensionHistory();
  assert.equal(broken.entries[0].status, 'unavailable');
  assert.equal(broken.errors[0].extensionId, first.id);
  await reconcileExtensionUpdate(first.targetPath, (await loadInstalledState()).records);
});

test('backup directory redirects cannot be restored or recursively cleaned', async (t) => {
  const home = await setup(t);
  const first = await install('1.0.0');
  await install('2.0.0');
  const backup = await latest(first.id);
  const paths = await extensionUpdatePaths(first.targetPath);
  const archive = path.join(paths.storage, backup.backupId);
  const moved = path.join(home, 'outside-backup');
  await fs.rename(archive, moved);
  try {
    await fs.symlink(moved, archive, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    t.skip('Windows sandbox does not permit junction creation');
    return;
  }
  assert.equal((await latest(first.id)).canRollback, false);
  await assert.rejects(removeExtensionStorageDirectory(paths.storage, archive), /regular directory/);
  assert.equal(await fs.readFile(path.join(moved, 'package', 'program.txt'), 'utf8'), 'program-1.0.0');
});

test('edited installed records cannot redirect backup operations outside extension roots', async (t) => {
  const home = await setup(t);
  const first = await install('1.0.0');
  await install('2.0.0');
  const backup = await latest(first.id);
  const state = await loadInstalledState();
  state.records[first.id].targetPath = home;
  await saveInstalledState(state);
  await assert.rejects(listExtensionBackups({ id: first.id }), /超出扩展目录范围/);
  await assert.rejects(prepareExtensionRollback({ id: first.id, backupId: backup.backupId }), /超出扩展目录范围/);
});

test('retention canonicalizes the configured home alias but rejects redirected preview directories', async (t) => {
  const home = await setup(t);
  const first = await install('1.0.0');
  await install('2.0.0');
  const backup = await latest(first.id);
  await prepareExtensionRollback({ id: first.id, backupId: backup.backupId });
  const alias = path.join(home, 'home-alias');
  try {
    await fs.symlink(await fs.realpath(home), alias, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    t.skip('Windows sandbox does not permit junction creation');
    return;
  }
  try {
    process.env.AGY_MARKET_HOME_OVERRIDE = alias;
    await withExtensionInstallLease(() => retainExtensionBackups(first.targetPath, first.id));
    const previews = path.join(await fs.realpath(getMarketPaths().root), 'rollback-previews');
    const moved = path.join(home, 'redirected-previews');
    await fs.rename(previews, moved);
    await fs.symlink(moved, previews, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      await assert.rejects(withExtensionInstallLease(() => retainExtensionBackups(first.targetPath, first.id)), /regular directory/);
    } finally {
      await fs.unlink(previews);
    }
  } finally {
    process.env.AGY_MARKET_HOME_OVERRIDE = home;
    await fs.unlink(alias);
  }
});
