import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPatchSnapshot, recordPostPatchHashes, restorePatchSnapshot } from '../server/backup.mjs';
import { installCommit, installPrepare, uninstallItem } from '../server/installer.mjs';
import { createTarGzBuffer } from '../server/tar.mjs';

test('installer prepare -> commit -> conflict protection -> uninstall works in isolated HOME', async () => {
  const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-home-'));
  const prevHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = fakeHome;

  try {
    const skillTar = createTarGzBuffer([
      { path: 'repo-main/SKILL.md', content: '---\nname: hello\n---\n# Hello Skill\n' }
    ]);

    const prep = await installPrepare({
      source: 'https://github.com/org/hello-skill',
      archiveBuffer: skillTar
    });
    assert.equal(prep.detectedType, 'skill');
    assert.equal(prep.scanReport.riskLevel, 'low');

    const jobMetaFile = path.join(fakeHome, '.agy-market', 'tmp', prep.jobId, '.job.json');
    await fs.access(jobMetaFile);

    const res = await installCommit({ jobId: prep.jobId, acceptRisk: false });
    assert.equal(res.success, true);
    assert.ok(res.targetPath.includes(path.join('.gemini', 'config', 'skills', 'hello-skill')));
    await assert.rejects(() => fs.access(jobMetaFile));

    // Verify config.json was NEVER created or touched
    await assert.rejects(() =>
      fs.access(path.join(fakeHome, '.gemini', 'config', 'config.json'))
    );

    const removed = await uninstallItem({ id: prep.id });
    assert.equal(removed.success, true);
    await assert.rejects(() => fs.access(res.targetPath));

    // Unmanaged conflict detection
    await fs.mkdir(res.targetPath, { recursive: true });
    await fs.writeFile(path.join(res.targetPath, 'manual.txt'), 'user-file', 'utf8');
    const prep2 = await installPrepare({
      source: 'https://github.com/org/hello-skill',
      archiveBuffer: skillTar
    });
    assert.equal(prep2.hasUnmanagedConflict, true);
    await assert.rejects(
      () => installCommit({ jobId: prep2.jobId, conflictPolicy: 'abort' }),
      /已存在手动安装的扩展/
    );

    // Pre-patch snapshotPaths integration in installCommit
    const targetToProtect = path.join(fakeHome, 'client-app.asar');
    await fs.writeFile(targetToProtect, 'original-asar-bytes', 'utf8');
    const patchTar = createTarGzBuffer([
      { path: 'repo-main/install.sh', content: '#!/bin/sh\necho patch\n' }
    ]);
    const prep3 = await installPrepare({
      source: 'https://github.com/org/demo-patch',
      archiveBuffer: patchTar
    });
    const commit3 = await installCommit({
      jobId: prep3.jobId,
      acceptRisk: true,
      snapshotPaths: [targetToProtect]
    });
    assert.ok(commit3.snapshotId);
    const snapMeta = path.join(fakeHome, '.agy-market', 'snapshots', commit3.snapshotId, 'snapshot-meta.json');
    await fs.access(snapMeta);
  } finally {
    if (prevHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = prevHome;
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});

test('high-risk patch snapshot restores cleanly and detects upstream client upgrade', async () => {
  const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-snap-'));
  const prevHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = fakeHome;

  try {
    const targetFile = path.join(fakeHome, 'client-resource.txt');
    await fs.writeFile(targetFile, 'original-v1', 'utf8');

    const snap = await createPatchSnapshot('zh-patch', [targetFile]);
    await fs.writeFile(targetFile, 'patched-v1', 'utf8');
    await recordPostPatchHashes(snap.snapshotId);

    // Simulate client upgrade changing the file unexpectedly
    await fs.writeFile(targetFile, 'client-upgraded-v2', 'utf8');
    const blocked = await restorePatchSnapshot(snap.snapshotId);
    assert.equal(blocked.restored, false);
    assert.equal(blocked.conflicts.length, 1);

    // Force restore succeeds
    const forced = await restorePatchSnapshot(snap.snapshotId, { force: true });
    assert.equal(forced.restored, true);
    assert.equal(await fs.readFile(targetFile, 'utf8'), 'original-v1');
  } finally {
    if (prevHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = prevHome;
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});
