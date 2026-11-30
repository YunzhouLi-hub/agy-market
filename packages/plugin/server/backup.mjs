import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ensureMarketDirs, loadInstalledState, loadSettings, saveSettings } from './state.mjs';

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export async function exportBackupManifest() {
  const [state, settings] = await Promise.all([loadInstalledState(), loadSettings()]);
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
  // Never include tokens or passwords in exported manifest
  return {
    schemaVersion: '1.0.0',
    exportedAt: new Date().toISOString(),
    itemCount: items.length,
    items,
    preferences: {
      savedIds: Array.isArray(settings.savedIds) ? settings.savedIds : [],
      activeThemeId: settings.activeThemeId || '',
      proxyPrefix: settings.proxyPrefix || '',
      mirrors: Array.isArray(settings.mirrors) ? settings.mirrors : [],
      routeOrder: Array.isArray(settings.routeOrder) ? settings.routeOrder : ['proxy', 'direct', 'mirror']
    }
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
    skipped: [],
    hasPreferences: Boolean(manifest.preferences && typeof manifest.preferences === 'object')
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

export async function applyBackupPreferences(manifest) {
  const prefs = manifest?.preferences;
  if (!prefs || typeof prefs !== 'object') {
    return { applied: false };
  }
  const patch = {};
  if (Array.isArray(prefs.savedIds)) {
    patch.savedIds = [...new Set(prefs.savedIds.map((x) => String(x || '').trim()).filter(Boolean))];
  }
  if (typeof prefs.activeThemeId === 'string') patch.activeThemeId = prefs.activeThemeId;
  if (typeof prefs.proxyPrefix === 'string') patch.proxyPrefix = prefs.proxyPrefix.trim();
  if (Array.isArray(prefs.mirrors)) {
    patch.mirrors = prefs.mirrors.map((m) => String(m || '').trim()).filter((m) => /^https?:\/\//i.test(m));
  }
  if (Array.isArray(prefs.routeOrder)) {
    const allowed = new Set(['proxy', 'direct', 'mirror']);
    const clean = prefs.routeOrder.map((x) => String(x || '').trim()).filter((x) => allowed.has(x));
    if (clean.length > 0) patch.routeOrder = [...new Set(clean)];
  }
  const next = await saveSettings(patch);
  return { applied: true, settings: next };
}

/**
 * Push backup-manifest.json to a GitHub Private Gist (create or update existing gistId).
 */
export async function syncBackupToGist({
  token,
  gistId = '',
  fetchImpl = globalThis.fetch
} = {}) {
  const settings = await loadSettings();
  const authToken = (token || settings.githubToken || '').trim();
  if (!authToken) {
    throw new Error('缺少 GitHub Token，请先在设置中配置具备 gist 权限的 PAT');
  }

  const manifest = await exportBackupManifest();
  const url = gistId
    ? `https://api.github.com/gists/${encodeURIComponent(gistId)}`
    : 'https://api.github.com/gists';
  const method = gistId ? 'PATCH' : 'POST';

  const res = await fetchImpl(url, {
    method,
    headers: {
      'User-Agent': 'agy-market/0.1.0',
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${authToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      description: 'AGY Market installed extensions backup manifest',
      public: false,
      files: {
        'agy-market-backup.json': {
          content: JSON.stringify(manifest, null, 2) + '\n'
        }
      }
    })
  });

  if (!res.ok) {
    throw new Error(`GitHub Gist 同步失败（HTTP ${res.status}）`);
  }
  const data = await res.json();
  if (data.id && !gistId) {
    await saveSettings({ gistId: data.id }).catch(() => {});
  }
  return {
    gistId: data.id,
    htmlUrl: data.html_url || '',
    updatedAt: data.updated_at || new Date().toISOString(),
    itemCount: manifest.itemCount
  };
}

export async function pullBackupFromGist({
  token,
  gistId,
  fetchImpl = globalThis.fetch
} = {}) {
  if (!gistId) throw new Error('请提供要拉取的 Gist ID');
  const settings = await loadSettings();
  const authToken = (token || settings.githubToken || '').trim();
  const headers = {
    'User-Agent': 'agy-market/0.1.0',
    Accept: 'application/vnd.github+json'
  };
  if (authToken) headers.Authorization = `Bearer ${authToken}`;

  const res = await fetchImpl(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
    headers
  });
  if (!res.ok) {
    throw new Error(`拉取 GitHub Gist 失败（HTTP ${res.status}）`);
  }
  const data = await res.json();
  const file = data.files?.['agy-market-backup.json'];
  if (!file?.content) {
    throw new Error('该 Gist 中未找到 agy-market-backup.json');
  }
  const manifest = JSON.parse(file.content);
  const dryRun = await dryRunImportManifest(manifest);
  return { manifest, dryRun };
}

/**
 * Push / pull backup-manifest.json via WebDAV (HTTP PUT / GET with Basic Auth).
 */
export async function syncBackupToWebDav({
  url,
  username = '',
  password = '',
  fetchImpl = globalThis.fetch
} = {}) {
  if (!url) throw new Error('请提供 WebDAV 目标文件 URL');
  const manifest = await exportBackupManifest();
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  if (username || password) {
    headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  }
  const res = await fetchImpl(url, {
    method: 'PUT',
    headers,
    body: JSON.stringify(manifest, null, 2) + '\n'
  });
  if (!res.ok) {
    throw new Error(`WebDAV 上传失败（HTTP ${res.status}）`);
  }
  return { uploaded: true, url, itemCount: manifest.itemCount, exportedAt: manifest.exportedAt };
}

export async function pullBackupFromWebDav({
  url,
  username = '',
  password = '',
  fetchImpl = globalThis.fetch
} = {}) {
  if (!url) throw new Error('请提供 WebDAV 文件 URL');
  const headers = {};
  if (username || password) {
    headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  }
  const res = await fetchImpl(url, { method: 'GET', headers });
  if (!res.ok) {
    throw new Error(`WebDAV 拉取失败（HTTP ${res.status}）`);
  }
  const manifest = JSON.parse(await res.text());
  const dryRun = await dryRunImportManifest(manifest);
  return { manifest, dryRun };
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
  await fs.writeFile(
    path.join(snapDir, 'snapshot-meta.json'),
    JSON.stringify(meta, null, 2) + '\n',
    'utf8'
  );
  return meta;
}

export async function listPatchSnapshots() {
  const p = await ensureMarketDirs();
  const snapshots = [];
  try {
    const entries = await fs.readdir(p.snapshotsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const meta = JSON.parse(
          await fs.readFile(path.join(p.snapshotsDir, entry.name, 'snapshot-meta.json'), 'utf8')
        );
        snapshots.push(meta);
      } catch {
        // skip incomplete snapshot
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  snapshots.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return snapshots;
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
