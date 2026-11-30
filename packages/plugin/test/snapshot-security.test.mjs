import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createPatchSnapshot,
  listPatchSnapshots,
  recordPostPatchHashes,
  restorePatchSnapshot
} from '../server/backup.mjs';

async function withPatchFixture(run) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-snapshot-security-'));
  const app = path.join(home, 'Antigravity');
  const previousHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  const previousPatchRoots = process.env.AGY_MARKET_PATCH_ROOTS;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  process.env.AGY_MARKET_PATCH_ROOTS = app;
  try {
    await fs.mkdir(app);
    await run({ home, app, snapshots: path.join(home, '.agy-market', 'snapshots') });
  } finally {
    if (previousHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previousHome;
    if (previousPatchRoots === undefined) delete process.env.AGY_MARKET_PATCH_ROOTS;
    else process.env.AGY_MARKET_PATCH_ROOTS = previousPatchRoots;
    await fs.rm(home, { recursive: true, force: true });
  }
}

test('snapshot accepts registered application files and rejects unrelated files and IDs', async () => {
  await withPatchFixture(async ({ app, home }) => {
    const asset = path.join(app, 'asset.txt');
    const unrelated = path.join(home, 'unrelated.txt');
    await Promise.all([fs.writeFile(asset, 'app'), fs.writeFile(unrelated, 'unrelated')]);
    await assert.rejects(createPatchSnapshot('demo', [unrelated]), /允许的 Antigravity 安装目录/);
    assert.deepEqual(await listPatchSnapshots(), []);
    await assert.rejects(restorePatchSnapshot('invalid identifier', { force: true }), /快照 ID/);

    const snapshot = await createPatchSnapshot('Demo plugin', [asset]);
    assert.match(snapshot.snapshotId, /^[a-f0-9-]{36}$/);
    assert.equal(snapshot.pluginId, 'Demo plugin');
    assert.equal((await listPatchSnapshots()).length, 1);
  });
});

test('snapshot refuses a linked directory outside the registered application root', async () => {
  await withPatchFixture(async ({ app, home }) => {
    const other = path.join(home, 'other');
    await fs.mkdir(other);
    await fs.writeFile(path.join(other, 'asset.txt'), 'unrelated');
    await fs.symlink(other, path.join(app, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(createPatchSnapshot('demo', [path.join(app, 'linked', 'asset.txt')]), /链接/);
  });
});

test('snapshot refuses redirected snapshot storage', async () => {
  await withPatchFixture(async ({ home, app, snapshots }) => {
    const unrelated = path.join(home, 'unrelated');
    await fs.mkdir(unrelated);
    await fs.mkdir(path.dirname(snapshots));
    await fs.symlink(unrelated, snapshots, process.platform === 'win32' ? 'junction' : 'dir');
    const asset = path.join(app, 'asset.txt');
    await fs.writeFile(asset, 'app');
    await assert.rejects(createPatchSnapshot('demo', [asset]), /链接/);
    assert.deepEqual(await fs.readdir(unrelated), []);
  });
});

test('restore verifies all backup hashes before updating any files, including forced restore', async () => {
  await withPatchFixture(async ({ app, snapshots }) => {
    const originals = [path.join(app, 'first.txt'), path.join(app, 'second.txt')];
    await Promise.all(originals.map((file) => fs.writeFile(file, 'original')));
    const snapshot = await createPatchSnapshot('demo', originals);
    await Promise.all(originals.map((file) => fs.writeFile(file, 'patched')));
    await recordPostPatchHashes(snapshot.snapshotId);
    await fs.writeFile(path.join(snapshots, snapshot.snapshotId, 'files', 'file_1.bak'), 'corrupted');

    await assert.rejects(restorePatchSnapshot(snapshot.snapshotId, { force: true }), /SHA-256/);
    assert.deepEqual(await Promise.all(originals.map((file) => fs.readFile(file, 'utf8'))), ['patched', 'patched']);
    assert.deepEqual((await fs.readdir(app)).sort(), ['first.txt', 'second.txt']);
  });
});

test('restore rolls back earlier files if replacement of a later file fails', async (t) => {
  await withPatchFixture(async ({ app }) => {
    const originals = [path.join(app, 'first.txt'), path.join(app, 'second.txt')];
    await Promise.all(originals.map((file) => fs.writeFile(file, 'original')));
    const snapshot = await createPatchSnapshot('demo', originals);
    await Promise.all(originals.map((file) => fs.writeFile(file, 'patched')));
    await recordPostPatchHashes(snapshot.snapshotId);
    const rename = fs.rename;
    t.mock.method(fs, 'rename', async (from, to) => {
      if (path.basename(to) === 'second.txt') throw new Error('simulated application file lock');
      return rename(from, to);
    });

    await assert.rejects(restorePatchSnapshot(snapshot.snapshotId), /simulated application file lock/);
    assert.deepEqual(await Promise.all(originals.map((file) => fs.readFile(file, 'utf8'))), ['patched', 'patched']);
    assert.deepEqual((await fs.readdir(app)).sort(), ['first.txt', 'second.txt']);
  });
});

test('ordinary snapshot restore requires a recorded post-patch hash', async () => {
  await withPatchFixture(async ({ app }) => {
    const asset = path.join(app, 'asset.txt');
    await fs.writeFile(asset, 'original');
    const snapshot = await createPatchSnapshot('demo', [asset]);
    const result = await restorePatchSnapshot(snapshot.snapshotId);
    assert.equal(result.restored, false);
    assert.equal(result.conflicts[0].code, 'post-patch-hash-missing');
    assert.equal(result.conflicts[0].path, await fs.realpath(asset));
    assert.equal(await fs.readFile(asset, 'utf8'), 'original');
    assert.equal((await restorePatchSnapshot(snapshot.snapshotId, { force: true })).restored, true);
    const recordings = await Promise.allSettled([
      recordPostPatchHashes(snapshot.snapshotId), recordPostPatchHashes(snapshot.snapshotId)
    ]);
    assert.equal(recordings.filter((recording) => recording.status === 'fulfilled').length, 1);
    await assert.rejects(recordPostPatchHashes(snapshot.snapshotId), /已记录补丁后哈希/);
  });
});

test('existing snapshot IDs remain readable and use the same safety checks', async () => {
  await withPatchFixture(async ({ app, snapshots }) => {
    const asset = path.join(app, 'asset.txt');
    await fs.writeFile(asset, 'original');
    const snapshot = await createPatchSnapshot('demo', [asset]);
    const legacyId = 'demo-patch_1796000000000';
    const legacyPath = path.join(snapshots, legacyId);
    await fs.rename(path.join(snapshots, snapshot.snapshotId), legacyPath);
    await fs.writeFile(path.join(legacyPath, 'snapshot-meta.json'), JSON.stringify({ ...snapshot, snapshotId: legacyId }));
    await fs.writeFile(asset, 'patched');
    await recordPostPatchHashes(legacyId);
    assert.equal((await restorePatchSnapshot(legacyId)).restored, true);
    assert.equal(await fs.readFile(asset, 'utf8'), 'original');
  });
});
