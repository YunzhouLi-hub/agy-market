import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ensureMarketDirs, loadInstalledState } from './state.mjs';

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export async function exportBackupManifest() {
  const state = await loadInstalledState();
  const items = Object.values(state.records || {}).map((r) => ({
    id: r.id,
    installDirName: r.installDirName,
    type: r.type,
    repoUrl: r.source?.repoUrl || '',
    branch: r.source?.branch || 'main',
    subdir: r.source?.subdir || '',
    commitSha: r.source?.installedCommitSha || '',
    version: r.source?.installedVersion || ''
  }));
  return {
    schemaVersion: '1.0.0',
    exportedAt: new Date().toISOString(),
    itemCount: items.length,
    items
  };
}

export async function dryRunImportManifest(manifest) {
  if (!manifest || !Array.isArray(manifest.items)) {
    throw new Error('无效的备份清单格式（缺少 items 数组）');
  }
  const state = await loadInstalledState();
  const records = state.records || {};
  const plan = {
    toInstall: [],
    toUpdate: [],
    skipped: []
  };

  for (const item of manifest.items) {
    const existing = records[item.id];
    if (!existing) {
      plan.toInstall.push(item);
    } else if (
      item.commitSha &&
      existing.source?.installedCommitSha &&
      item.commitSha !== existing.source.installedCommitSha
    ) {
      plan.toUpdate.push({
        ...item,
        currentCommitSha: existing.source.installedCommitSha
      });
    } else {
      plan.skipped.push(item);
    }
  }

  return plan;
}

/**
 * High-risk patch snapshot: copies target files with SHA-256 checksums before modification.
 */
export async function createPatchSnapshot(pluginId, filePaths) {
  const p = await ensureMarketDirs();
  const snapshotId = `${pluginId}_${Date.now()}`;
  const snapDir = path.join(p.snapshotsDir, snapshotId);
  await fs.mkdir(path.join(snapDir, 'files'), { recursive: true });

  const entries = [];
  for (let i = 0; i < filePaths.length; i += 1) {
    const origPath = path.resolve(filePaths[i]);
    const buf = await fs.readFile(origPath);
    const backupName = `file_${i}.bak`;
    await fs.writeFile(path.join(snapDir, 'files', backupName), buf);
    entries.push({
      originalPath: origPath,
      backupName,
      originalSha256: sha256Buffer(buf),
      postPatchSha256: ''
    });
  }

  const meta = {
    schemaVersion: '1.0.0',
    snapshotId,
    pluginId,
    createdAt: new Date().toISOString(),
    entries
  };
  await fs.writeFile(path.join(snapDir, 'snapshot-meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');
  return meta;
}

export async function recordPostPatchHashes(snapshotId) {
  const p = await ensureMarketDirs();
  const metaPath = path.join(p.snapshotsDir, snapshotId, 'snapshot-meta.json');
  const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
  for (const entry of meta.entries) {
    const buf = await fs.readFile(entry.originalPath);
    entry.postPatchSha256 = sha256Buffer(buf);
  }
  await fs.writeFile(metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');
  return meta;
}

export async function restorePatchSnapshot(snapshotId, { force = false } = {}) {
  const p = await ensureMarketDirs();
  const snapDir = path.join(p.snapshotsDir, snapshotId);
  const meta = JSON.parse(await fs.readFile(path.join(snapDir, 'snapshot-meta.json'), 'utf8'));

  const conflicts = [];
  for (const entry of meta.entries) {
    try {
      const currentBuf = await fs.readFile(entry.originalPath);
      const currentHash = sha256Buffer(currentBuf);
      if (entry.postPatchSha256 && currentHash !== entry.postPatchSha256) {
        conflicts.push({
          path: entry.originalPath,
          reason: '检测到目标文件在打补丁后已发生变化（可能是客户端已升级）'
        });
      }
    } catch {
      conflicts.push({
        path: entry.originalPath,
        reason: '目标文件已不存在'
      });
    }
  }

  if (conflicts.length > 0 && !force) {
    return { restored: false, conflicts };
  }

  for (const entry of meta.entries) {
    const bakBuf = await fs.readFile(path.join(snapDir, 'files', entry.backupName));
    await fs.mkdir(path.dirname(entry.originalPath), { recursive: true });
    await fs.writeFile(entry.originalPath, bakBuf);
  }

  return { restored: true, conflicts: [], restoredCount: meta.entries.length };
}
