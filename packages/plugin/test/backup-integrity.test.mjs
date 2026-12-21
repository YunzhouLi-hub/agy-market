import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { dryRunImportManifest, syncBackupToGist } from '../server/backup.mjs';
import { validateBackupItem } from '../server/backup-format.mjs';
import { saveInstalledState, loadInstalledState, ensureMarketDirs, atomicWriteJson } from '../server/state.mjs';
import { installPrepare, installCommit } from '../server/installer.mjs';
import { createInstallTaskManager } from '../server/install-tasks.mjs';
import { createBackupRestoreService } from '../server/backup-restore.mjs';

export const target = { id: 'catalog_skill', repoUrl: 'https://github.com/example/mono', branch: 'main',
  subdir: 'skills/one', commitSha: 'a'.repeat(40), type: 'skill', installDirName: 'one', version: '1.0.0' };

async function home(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-backup-integrity-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('restore plans preserve pinned subdirectory targets and block ambiguous legacy backups', async (t) => {
  await home(t);
  const plan = await dryRunImportManifest({ items: [target, { id: 'legacy', repoUrl: target.repoUrl }] });
  assert.equal(plan.toInstall.length, 1);
  assert.deepEqual(plan.toInstall[0].restoreTarget, validateBackupItem(target, { requirePinned: true }));
  assert.equal(plan.needsSourceConfirmation.length, 1);
  await assert.rejects(dryRunImportManifest({ items: [target, target] }), /重复/);
  await assert.rejects(dryRunImportManifest({ items: [{ ...target, subdir: '../escape' }] }), /无效/);
  await saveInstalledState({ records: { [target.id]: { id: target.id, type: target.type, source: {
    repoUrl: 'https://github.com/other/repo', installedCommitSha: target.commitSha
  } } } });
  const conflict = await dryRunImportManifest({ items: [target] });
  assert.equal(conflict.skipped.length, 0);
  assert.equal(conflict.needsSourceConfirmation.length, 1);
});

test('pinned restore cannot bypass Git verification with an unverified archive', async (t) => {
  await home(t);
  await assert.rejects(installPrepare({ source: target.id, restoreTarget: target, archiveBuffer: Buffer.from('bad') }), /固定提交.*校验/);
});

test('same commit with changed branch or directory needs review; a missing installation is not skipped', async (t) => {
  const dir = await home(t);
  const record = { id: target.id, type: target.type, installDirName: target.installDirName,
    targetPath: path.join(dir, 'missing'), source: { repoUrl: target.repoUrl, branch: target.branch,
      subdir: target.subdir, installedCommitSha: target.commitSha } };
  await saveInstalledState({ records: { [target.id]: record } });
  await assert.rejects(dryRunImportManifest({ items: [target] }), /超出扩展目录范围/);
  record.targetPath = path.join(dir, '.gemini', 'config', 'skills', target.installDirName);
  await saveInstalledState({ records: { [target.id]: record } });
  assert.equal((await dryRunImportManifest({ items: [target] })).toUpdate.length, 1);
  for (const changed of [{ ...target, branch: 'develop' }, { ...target, installDirName: 'other' }]) {
    const result = await dryRunImportManifest({ items: [changed] });
    assert.equal(result.skipped.length, 0);
    assert.equal(result.needsSourceConfirmation.length, 1);
  }
});

test('Gist reports remote success and the recovery ID when local settings cannot be saved', async (t) => {
  const dir = await home(t);
  await assert.rejects(syncBackupToGist({ token: 'test', fetchImpl: async (_url, options) => {
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.redirect, 'manual');
    await fs.mkdir(path.join(dir, '.agy-market', 'settings.json'), { recursive: true });
    return new Response(JSON.stringify({ id: 'abc123' }));
  } }), /abc123.*本机/);
});

test('restore installs only the backed-up subdirectory at its fixed commit and preserves identity', async (t) => {
  await home(t);
  const body = Buffer.from('---\nname: one\ndescription: Fixture skill\n---\n# Fixture\n');
  const blob = createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex');
  const tree = ['b'.repeat(40), 'c'.repeat(40), 'd'.repeat(40)];
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(url);
    let data;
    if (url.endsWith('/commits/' + target.commitSha)) data = { sha: target.commitSha, commit: { tree: { sha: tree[0] } } };
    else if (url.endsWith('/git/trees/' + tree[0])) data = { sha: tree[0], truncated: false, tree: [{ type: 'tree', path: 'skills', sha: tree[1] }] };
    else if (url.endsWith('/git/trees/' + tree[1])) data = { sha: tree[1], truncated: false, tree: [{ type: 'tree', path: 'one', sha: tree[2] }] };
    else if (url.endsWith('/git/trees/' + tree[2] + '?recursive=1')) data = { sha: tree[2], truncated: false, tree: [{ type: 'blob', mode: '100644', path: 'SKILL.md', size: body.length, sha: blob }] };
    else if (url === `https://raw.githubusercontent.com/example/mono/${target.commitSha}/skills/one/SKILL.md`) return new Response(body);
    else throw new Error('Unexpected request: ' + url);
    return new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
  };
  const prepared = await installPrepare({ source: target.id, restoreTarget: target, fetchImpl, validateHostCli: false });
  assert.equal(prepared.id, target.id);
  assert.equal(prepared.installDirName, target.installDirName);
  await installCommit({ jobId: prepared.jobId, acceptRisk: false, conflictPolicy: 'abort' });
  const record = (await loadInstalledState()).records[target.id];
  assert.equal(record.source.installedCommitSha, target.commitSha);
  assert.equal(record.source.branch, 'main');
  assert.equal(record.source.subdir, 'skills/one');
  assert.deepEqual(await fs.readdir(record.targetPath), ['SKILL.md']);
  assert.ok(requests.every((url) => !url.endsWith('/commits/main')));
});

test('restore queue survives lost replies without duplicate downloads and accounts for failures', async (t) => {
  let manager;
  t.after(async () => { await manager?.shutdownInstallTasks(); });
  await home(t);
  const paths = await ensureMarketDirs();
  let preparations = 0;
  manager = createInstallTaskManager({ prepare: async (args) => {
    preparations++;
    assert.equal(args.restoreTarget.commitSha, target.commitSha);
    if (args.source === 'second') throw new Error('fixture transfer failed');
    await fs.mkdir(path.join(paths.tmpDir, args.jobId), { recursive: true });
    await atomicWriteJson(path.join(paths.tmpDir, args.jobId, '.job.json'), { jobId: args.jobId });
    return { jobId: args.jobId };
  }, cancel: async () => {} });
  const options = { start: manager.startInstallTask, status: manager.getInstallTask, cancel: manager.cancelInstallTask,
    tasks: manager.listInstallTasks, retry: manager.retryInstallTask };
  const first = createBackupRestoreService(options);
  const { run } = await first.operate({ action: 'create', manifest: { items: [target, { ...target, id: 'second' }] } });
  const started = await first.operate({ action: 'next', id: run.id });
  const reopened = createBackupRestoreService(options);
  const again = await reopened.operate({ action: 'next', id: run.id });
  assert.equal(again.task.taskId, started.task.taskId);
  for (let i = 0; i < 100 && (await manager.getInstallTask(started.task.taskId)).status === 'preparing'; i++) await delay(10);
  assert.equal(preparations, 1);
  assert.equal((await reopened.operate()).run.counts.review, 1);
  await manager.cancelInstallTask(started.task.taskId);
  const second = await reopened.operate({ action: 'next', id: run.id });
  for (let i = 0; i < 100 && (await manager.getInstallTask(second.task.taskId)).status === 'preparing'; i++) await delay(10);
  const report = (await reopened.operate()).run;
  assert.equal(report.counts.failed, 1);
  assert.equal(report.counts.cancelled, 1);
  assert.equal(report.counts.installed, 0);
  await reopened.operate({ action: 'retry', id: run.id });
  assert.equal((await reopened.operate()).run.entries.filter((entry) => entry.retryRequestedFor).length, 2);
  const retry = await reopened.operate({ action: 'next', id: run.id });
  assert.notEqual(retry.task.taskId, started.task.taskId);
  assert.equal((await manager.retryInstallTask(started.task.taskId)).taskId, retry.task.taskId);
  for (let i = 0; i < 100 && (await manager.getInstallTask(retry.task.taskId)).status === 'preparing'; i++) await delay(10);
  await manager.cancelInstallTask(retry.task.taskId);
  const fromTaskCenter = await manager.retryInstallTask(retry.task.taskId);
  assert.equal((await manager.retryInstallTask(retry.task.taskId)).taskId, fromTaskCenter.taskId);
  assert.equal((await reopened.operate({ action: 'next', id: run.id })).task.taskId, fromTaskCenter.taskId);
  for (let i = 0; i < 100 && (await manager.getInstallTask(fromTaskCenter.taskId)).status === 'preparing'; i++) await delay(10);
  await reopened.operate({ action: 'cancel', id: run.id });
  assert.equal((await manager.getInstallTask(fromTaskCenter.taskId)).status, 'cancelled');
});

test('cancel remaining queue leaves an in-flight commit alone and never dispatches the next item', async (t) => {
  await home(t);
  const tasks = [];
  const service = createBackupRestoreService({ tasks: async () => ({ tasks }),
    start: async (options, _retryOf, key) => {
      const task = { taskId: 'task_' + key, options, status: 'installing' };
      tasks.push(task);
      return task;
    }, cancel: async () => { assert.fail('must not cancel filesystem commit'); } });
  const { run } = await service.operate({ action: 'create', manifest: { items: [target, { ...target, id: 'later' }] } });
  await service.operate({ action: 'next', id: run.id });
  const cancelled = await service.operate({ action: 'cancel', id: run.id });
  assert.equal(cancelled.run.cancelled, true);
  assert.equal(cancelled.run.entries[0].status, 'installing');
  assert.equal(cancelled.run.entries[1].status, 'cancelled');
  assert.equal((await service.operate({ action: 'next', id: run.id })).task, undefined);
  assert.equal(tasks.length, 1);
});
