import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installPrepare, installCommit } from '../server/installer.mjs';
import { loadInstalledState, saveInstalledState } from '../server/state.mjs';
import { createTarGzBuffer } from '../server/tar.mjs';

async function setup(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-preservation-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  return home;
}

const prepare = (version, files = {}) => installPrepare({
  source: 'example/preservation', validateHostCli: false,
  archiveBuffer: createTarGzBuffer(Object.entries({
    'plugin.json': JSON.stringify({ name: 'preservation', version }), ...files
  }).map(([name, content]) => ({ path: 'repo/' + name, content })))
});

test('updates preserve local data but remove unchanged obsolete package files', async (t) => {
  await setup(t);
  const first = await prepare('1.0.0', { 'obsolete.txt': 'old package', 'config.json': '{}' });
  await installCommit({ jobId: first.jobId });
  await fs.mkdir(path.join(first.targetPath, 'data'));
  await fs.mkdir(path.join(first.targetPath, 'notes'));
  for (const [file, content] of Object.entries({
    '.env': 'AUDIT_DUMMY=1', 'data/items.json': '[1]', 'notes/private.txt': 'local note',
    'config.json': '{"local":true}'
  })) await fs.writeFile(path.join(first.targetPath, file), content);
  const next = await prepare('1.1.0', { 'config.json': '{}', 'new.txt': 'new package' });
  assert.equal(next.localFiles.preserved.length, 4);
  const result = await installCommit({ jobId: next.jobId, acceptUpdateReview: true });
  assert.equal(await fs.readFile(path.join(result.targetPath, '.env'), 'utf8'), 'AUDIT_DUMMY=1');
  assert.equal(await fs.readFile(path.join(result.targetPath, 'data/items.json'), 'utf8'), '[1]');
  assert.equal(await fs.readFile(path.join(result.targetPath, 'notes/private.txt'), 'utf8'), 'local note');
  assert.equal(await fs.readFile(path.join(result.targetPath, 'config.json'), 'utf8'), '{"local":true}');
  await assert.rejects(fs.access(path.join(result.targetPath, 'obsolete.txt')), { code: 'ENOENT' });
  const inventory = (await loadInstalledState()).records[first.id].packageInventory;
  assert.ok(inventory.files['new.txt']);
  assert.equal(Object.hasOwn(inventory.files, '.env'), false);
  assert.equal(await fs.readFile(path.join(result.backupExistingPath, '.env'), 'utf8'), 'AUDIT_DUMMY=1');
});

test('local file collisions and modified program files stop before replacement', async (t) => {
  await setup(t);
  const first = await prepare('1.0.0', { 'program.txt': 'original' });
  await installCommit({ jobId: first.jobId });
  await fs.writeFile(path.join(first.targetPath, 'local.txt'), 'private');
  await assert.rejects(prepare('1.1.0', { 'local.txt': 'package' }), /AGY_LOCAL_FILE_CONFLICT.*local.txt/);
  assert.equal(await fs.readFile(path.join(first.targetPath, 'local.txt'), 'utf8'), 'private');
  await fs.writeFile(path.join(first.targetPath, 'program.txt'), 'edited locally');
  await assert.rejects(prepare('1.1.0', { 'program.txt': 'new package' }), /AGY_LOCAL_FILE_CONFLICT.*program.txt/);
  assert.equal(JSON.parse(await fs.readFile(path.join(first.targetPath, 'plugin.json'))).version, '1.0.0');
});

test('legacy extra files require review and become local data outside the new package receipt', async (t) => {
  await setup(t);
  const first = await prepare('1.0.0', { 'unknown.txt': 'legacy file' });
  await installCommit({ jobId: first.jobId });
  const state = await loadInstalledState();
  delete state.records[first.id].packageInventory;
  await saveInstalledState(state);
  const next = await prepare('1.1.0');
  assert.equal(next.localFiles.legacy, true);
  assert.equal(next.updateComparison.requiresManualReview, true);
  await assert.rejects(installCommit({ jobId: next.jobId }), /确认更新/);
  await installCommit({ jobId: next.jobId, acceptUpdateReview: true });
  assert.equal(await fs.readFile(path.join(first.targetPath, 'unknown.txt'), 'utf8'), 'legacy file');
  assert.equal(Object.hasOwn((await loadInstalledState()).records[first.id].packageInventory.files, 'unknown.txt'), false);
});

test('legacy configuration alone still requires an explicit preservation review', async (t) => {
  await setup(t);
  const first = await prepare('1.0.0');
  await installCommit({ jobId: first.jobId });
  const state = await loadInstalledState();
  delete state.records[first.id].packageInventory;
  await saveInstalledState(state);
  await fs.writeFile(path.join(first.targetPath, '.env'), 'LOCAL=1');
  const next = await prepare('1.1.0');
  assert.equal(next.localFiles.requiresReview, true);
  await assert.rejects(installCommit({ jobId: next.jobId }), /确认更新/);
  await installCommit({ jobId: next.jobId, acceptUpdateReview: true });
  assert.equal(await fs.readFile(path.join(first.targetPath, '.env'), 'utf8'), 'LOCAL=1');
});

test('file to directory collisions with local data are rejected', async (t) => {
  await setup(t);
  const first = await prepare('1.0.0');
  await installCommit({ jobId: first.jobId });
  await fs.writeFile(path.join(first.targetPath, '.env'), 'AUDIT_DUMMY=1');
  await assert.rejects(prepare('1.1.0', { '.env/config': 'not a data file' }), /AGY_LOCAL_FILE_CONFLICT.*\.env/);
});

test('data edits after scanning are retained but newly added files require a new review', async (t) => {
  await setup(t);
  const first = await prepare('1.0.0');
  await installCommit({ jobId: first.jobId });
  await fs.writeFile(path.join(first.targetPath, '.env'), 'BEFORE=1');
  const next = await prepare('1.1.0');
  await fs.writeFile(path.join(first.targetPath, '.env'), 'AFTER=2');
  await installCommit({ jobId: next.jobId });
  assert.equal(await fs.readFile(path.join(first.targetPath, '.env'), 'utf8'), 'AFTER=2');
  const another = await prepare('1.2.0');
  await fs.writeFile(path.join(first.targetPath, 'new-local.txt'), 'new');
  await assert.rejects(installCommit({ jobId: another.jobId }), /本地文件清单在扫描后发生变化/);
  assert.equal(JSON.parse(await fs.readFile(path.join(first.targetPath, 'plugin.json'))).version, '1.1.0');
  assert.equal(await fs.readFile(path.join(first.targetPath, 'new-local.txt'), 'utf8'), 'new');
});

test('malformed file receipts fail visibly and env example files remain owned by the package', async (t) => {
  await setup(t);
  const first = await prepare('1.0.0', { '.env.example': 'OLD=1' });
  await installCommit({ jobId: first.jobId });
  const next = await prepare('1.1.0', { '.env.example': 'NEW=2' });
  assert.equal(next.localFiles.preserved.length, 0);
  await installCommit({ jobId: next.jobId });
  assert.equal(await fs.readFile(path.join(first.targetPath, '.env.example'), 'utf8'), 'NEW=2');
  const state = await loadInstalledState();
  state.records[first.id].packageInventory.files['../outside'] = 'a'.repeat(64);
  await saveInstalledState(state);
  await assert.rejects(prepare('1.2.0'), /无效路径/);
});
