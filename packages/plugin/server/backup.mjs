import crypto from 'node:crypto';
import { inspectActivationFiles } from './agy-bridge.mjs';
import { inspectInstalledProgram } from './extension-files.mjs';
import { constants, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { disposeResponse, parseWebDavUrl, readResponseBuffer } from './outbound.mjs';
import { getHomeDir, getMarketPaths, hasConfirmedAdoptedSource, isAdoptedRecord, loadInstalledState, loadSettings, saveSettings } from './state.mjs';
import { sameBackupSource, validateBackupItem, validateBackupManifest } from './backup-format.mjs';

function pinnedRestoreTarget(item) {
  const target = validateBackupItem(item, { requirePinned: true });
  if (target.repoUrl.toLowerCase() === 'https://github.com/yunzhouli-hub/agy-market' && !target.subdir) {
    throw new Error('AGY Market 自身请使用专用版本检查和正式安装包更新');
  }
  return target;
}

export async function exportBackupManifest({ summaryOnly = false } = {}) {
  const { exportBackupOrganization } = await import('./management.mjs');
  const [state, settings] = await Promise.all([loadInstalledState(), loadSettings()]);
  const items = Object.values(state.records || {}).map((r) => {
    const sourceRequiresConfirmation = isAdoptedRecord(r) && !hasConfirmedAdoptedSource(r);
    const source = sourceRequiresConfirmation ? null : r.source;
    return {
      id: r.id,
      installDirName: r.installDirName,
      type: r.type,
      repoUrl: source?.repoUrl || '',
      branch: source?.branch || 'main',
      subdir: source?.subdir || '',
      commitSha: source?.installedCommitSha || '',
      version: r.source?.installedVersion || '',
      ...(sourceRequiresConfirmation ? { sourceRequiresConfirmation: true } : {})
    };
  });
  if (summaryOnly) {
    const reasons = new Map();
    for (const item of items) {
      try { pinnedRestoreTarget(item); }
      catch (error) { reasons.set(error.message, (reasons.get(error.message) || 0) + 1); }
    }
    const unconfirmedCount = [...reasons.values()].reduce((sum, count) => sum + count, 0);
    return { itemCount: items.length, pinnedCount: items.length - unconfirmedCount, unconfirmedCount,
      reasons: Object.fromEntries(reasons) };
  }
  // Never include tokens or passwords in exported manifest
  return {
    schemaVersion: '1.1.0',
    exportedAt: new Date().toISOString(),
    itemCount: items.length,
    items,
    organization: await exportBackupOrganization(),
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
  manifest = validateBackupManifest(manifest);
  if (manifest.organization !== undefined) {
    const { validateBackupOrganization } = await import('./management.mjs');
    validateBackupOrganization(manifest.organization);
  }
  const state = await loadInstalledState();
  const records = state.records || {};
  const plan = {
    toInstall: [],
    toUpdate: [],
    skipped: [],
    needsSourceConfirmation: [],
    hasOrganization: Boolean(manifest.organization),
    hasPreferences: Boolean(manifest.preferences && typeof manifest.preferences === 'object')
  };

  const { targetDirectoryExists } = await import('./installer.mjs');
  for (const item of manifest.items) {
    let restoreTarget;
    try { restoreTarget = pinnedRestoreTarget(item); }
    catch (error) {
      plan.needsSourceConfirmation.push({ ...item, reason: error.message });
      continue;
    }
    const existing = Object.hasOwn(records, item.id) ? records[item.id] : null;
    if (existing && (!sameBackupSource(item, existing) ||
        isAdoptedRecord(existing) && !hasConfirmedAdoptedSource(existing))) {
      plan.needsSourceConfirmation.push({ ...item, reason: '本机扩展来源、类型、目录或跟踪分支与备份不一致，请先核对' });
      continue;
    }
    const existsOnDisk = existing?.targetPath && await targetDirectoryExists(existing.targetPath);
    if (!existing) {
      plan.toInstall.push({ ...item, restoreTarget });
    } else if (!existsOnDisk) {
      plan.toUpdate.push({
        ...item, restoreTarget,
        currentCommitSha: existing.source.installedCommitSha
      });
    } else {
      const integrity = await inspectInstalledProgram(existing.targetPath, existing.packageInventory);
      if (integrity.untrackedProgram) {
        plan.needsSourceConfirmation.push({ ...item, reason: '原安装记录缺少文件清单，无法核对本地程序修改' });
        continue;
      }
      if (item.commitSha !== existing.source?.installedCommitSha && !integrity.modified.length) {
        plan.toUpdate.push({ ...item, restoreTarget, currentCommitSha: existing.source.installedCommitSha });
        continue;
      }
      const { issues } = await inspectActivationFiles(item.type, existing.targetPath);
      const invalid = issues.find(issue => issue.code !== 'MISSING_ENTRY');
      if (integrity.modified.length || invalid) {
        const reason = invalid?.message || '本地程序文件已修改：' + integrity.modified.slice(0, 5).join('、');
        plan.needsSourceConfirmation.push({ ...item, reason });
      } else if (issues.length || integrity.missing.length) {
        const reason = issues[0]?.message || '缺少程序文件：' + integrity.missing.slice(0, 5).join('、');
        plan.toUpdate.push({ ...item, restoreTarget, currentCommitSha: item.commitSha, reason });
      } else if (!integrity.count) {
        plan.needsSourceConfirmation.push({ ...item, reason: '原安装记录缺少文件清单，无法核对程序完整性' });
      } else {
        plan.skipped.push(item);
      }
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
  expectedRevision,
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
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
    headers: {
      'User-Agent': 'agy-market/0.1.22',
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
    await disposeResponse(res);
    throw new Error(`GitHub Gist 同步失败（HTTP ${res.status}）`);
  }
  const data = JSON.parse((await readResponseBuffer(res, 8 * 1024 * 1024)).toString('utf8'));
  if (typeof data.id !== 'string' || !data.id) throw new Error('GitHub Gist 响应缺少 ID，无法确认备份结果');
  let savedRevision;
  if (data.id && !gistId) {
    try { savedRevision = (await saveSettings({ gistId: data.id }, { expectedRevision })).settingsRevision; }
    catch (cause) {
      console.error('[agy-market:backup] Gist uploaded but local ID persistence failed', { gistId: data.id, code: cause.code });
      throw Object.assign(new Error(`备份已上传到 Gist ${data.id}，但本机未能保存该 ID；请记录此 ID 后重试保存设置`, { cause }),
        { code: 'BACKUP_GIST_LOCAL_SAVE_FAILED', gistId: data.id });
    }
  }
  return {
    gistId: data.id,
    savedRevision,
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
    'User-Agent': 'agy-market/0.1.22',
    Accept: 'application/vnd.github+json'
  };
  if (authToken) headers.Authorization = `Bearer ${authToken}`;

  const res = await fetchImpl(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
    headers, redirect: 'manual', signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) {
    await disposeResponse(res);
    throw new Error(`拉取 GitHub Gist 失败（HTTP ${res.status}）`);
  }
  const data = JSON.parse((await readResponseBuffer(res, 8 * 1024 * 1024)).toString('utf8'));
  const file = data.files?.['agy-market-backup.json'];
  if (file?.truncated) throw new Error('GitHub 返回的备份内容已截断，请下载完整清单后导入');
  if (!file?.content) {
    throw new Error('该 Gist 中未找到 agy-market-backup.json');
  }
  const manifest = JSON.parse(file.content);
  const dryRun = await dryRunImportManifest(manifest);
  return { manifest, dryRun };
}

const WEBDAV_TIMEOUT_MS = 15_000;
const MAX_WEBDAV_BACKUP_BYTES = 4 * 1024 * 1024;

async function requestWebDavFile(url, { method, username, password, body, fetchImpl }) {
  const headers = {};
  if (username || password) headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json; charset=utf-8';
  const signal = AbortSignal.timeout(WEBDAV_TIMEOUT_MS);
  const action = method === 'PUT' ? '上传' : '拉取';
  let response;
  try {
    response = await fetchImpl(url.href, { method, headers, body, redirect: 'manual', signal });
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      throw new Error(`WebDAV ${action}收到重定向（HTTP ${response.status}），请填写最终的 HTTPS 文件 URL`);
    }
    if (!response.ok) throw new Error(`WebDAV ${action}失败（HTTP ${response.status}）`);
    if (method === 'GET') return await readResponseBuffer(response, MAX_WEBDAV_BACKUP_BYTES);
  } catch (error) {
    if (signal.aborted) throw new Error(`WebDAV ${action}超时（${WEBDAV_TIMEOUT_MS / 1000} 秒）`, { cause: error });
    if (error.code === 'RESPONSE_TOO_LARGE') {
      throw new Error('WebDAV 备份超过 4 MiB 大小限制', { cause: error });
    }
    if (error instanceof TypeError && error.cause?.code) {
      throw new Error(`WebDAV ${action}连接失败（${error.cause.code}）`, { cause: error });
    }
    throw error;
  } finally {
    disposeResponse(response);
  }
}

export async function syncBackupToWebDav({
  url,
  username = '',
  password = '',
  fetchImpl = globalThis.fetch
} = {}) {
  const target = parseWebDavUrl(url);
  const manifest = await exportBackupManifest();
  const body = JSON.stringify(manifest, null, 2) + '\n';
  if (Buffer.byteLength(body) > MAX_WEBDAV_BACKUP_BYTES) throw new Error('WebDAV 备份超过 4 MiB 大小限制');
  await requestWebDavFile(target, { method: 'PUT', username, password, body, fetchImpl });
  return { uploaded: true, url, itemCount: manifest.itemCount, exportedAt: manifest.exportedAt };
}

export async function pullBackupFromWebDav({
  url,
  username = '',
  password = '',
  fetchImpl = globalThis.fetch
} = {}) {
  const target = parseWebDavUrl(url);
  const bytes = await requestWebDavFile(target, { method: 'GET', username, password, fetchImpl });
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    throw new Error('WebDAV 文件不是有效的备份 JSON', { cause: error });
  }
  const dryRun = await dryRunImportManifest(manifest);
  return { manifest, dryRun };
}


const MAX_SNAPSHOT_FILES = 256;
const SNAPSHOT_ID_PATTERN = /^(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|[^\u0000-\u001f\u007f/\\<>:"|?*]{1,196}_[0-9]{13})$/i;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const SNAPSHOT_METADATA = 'snapshot-meta.json';

function isSnapshotId(id) {
  return typeof id === 'string' && SNAPSHOT_ID_PATTERN.test(id);
}

function isInside(root, target) {
  const relative = path.relative(root, target);
  return Boolean(relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

function absoluteFilePath(file) {
  // Require a local disk path on Windows, excluding device paths and alternate data streams.
  if (typeof file !== 'string' || !path.isAbsolute(file) || /[\u0000-\u001f]/.test(file)) {
    throw new Error('快照路径必须是本机绝对路径');
  }
  if (process.platform === 'win32' && (
    !/^[a-z]:[\\/]/i.test(file) ||
    file.slice(3).split(/[\\/]/).some((part) =>
      /[<>:"|?*]|[ .]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)
    )
  )) {
    throw new Error('快照路径包含 Windows 设备名或无效字符');
  }
  return path.normalize(file);
}

async function checkedPath(fullPath, kind, allowMissing = false) {
  let stat;
  try {
    stat = await fs.lstat(fullPath);
  } catch (err) {
    if (allowMissing && err.code === 'ENOENT') {
      await checkedPath(path.dirname(fullPath), 'directory');
      return null;
    }
    throw err;
  }
  if (stat.isSymbolicLink() || path.relative(fullPath, await fs.realpath(fullPath))) {
    throw new Error('快照路径包含符号链接或目录联接');
  }
  if (kind === 'directory' ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) {
    throw new Error('快照路径类型无效或文件存在硬链接');
  }
  return stat;
}

async function snapshotStorage() {
  const paths = getMarketPaths();
  const home = await fs.realpath(path.resolve(getHomeDir()));
  const market = path.join(home, path.basename(paths.root));
  const snapshots = path.join(market, path.basename(paths.snapshotsDir));
  for (const dir of [market, snapshots]) {
    try {
      await fs.mkdir(dir, { mode: 0o700 });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    await checkedPath(dir, 'directory');
  }
  if (process.platform !== 'win32') await fs.chmod(snapshots, 0o700);
  return { home, snapshots };
}

async function allowedPatchRoots(home, filePaths) {
  const configured = (process.env.AGY_MARKET_PATCH_ROOTS || '').split(path.delimiter).filter(Boolean).map(absoluteFilePath);
  const localApp = process.env.LOCALAPPDATA;
  const programFiles = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean);
  const defaults = {
    win32: [
      ...(localApp ? [path.join(localApp, 'Programs', 'Antigravity')] : []),
      ...programFiles.map((base) => path.join(base, 'Antigravity'))
    ],
    darwin: ['/Applications/Antigravity.app', path.join(home, 'Applications', 'Antigravity.app')],
    linux: ['/opt/Antigravity', '/opt/antigravity', '/usr/share/antigravity']
  };
  const broadRoots = [
    localApp, ...programFiles, process.env.APPDATA, process.env.SystemRoot, os.tmpdir(),
    '/Applications', '/etc', '/home', '/opt', '/tmp', '/usr', '/usr/share', '/var', path.join(home, 'Applications')
  ].filter(Boolean);
  const reserved = [
    '.agy-market', '.ssh', '.aws', '.gemini', '.gnupg', '.config', '.agents', '.codex'
  ].map((name) => path.join(home, name));
  const locations = configured.length ? configured : (defaults[process.platform] || []).filter((candidate) =>
    filePaths.some((file) => isInside(candidate, absoluteFilePath(file)))
  );
  const roots = [];
  for (const candidate of new Set(locations)) {
    const stat = await fs.lstat(candidate);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Antigravity 安装根目录必须是普通目录');
    const root = await fs.realpath(candidate);
    if (
      root === path.parse(root).root || !path.relative(root, home) || isInside(root, home) ||
      broadRoots.some((broad) => !path.relative(root, broad)) ||
      reserved.some((dir) => !path.relative(root, dir) || isInside(dir, root) || isInside(root, dir))
    ) {
      throw new Error('快照根目录不能覆盖用户目录、凭据目录或通用安装目录');
    }
    roots.push({ root, declared: candidate });
  }
  return roots;
}

async function patchTarget(file, roots, allowMissing = false) {
  const fullPath = absoluteFilePath(file);
  for (const { root, declared } of roots) {
    const base = isInside(root, fullPath) ? root : declared;
    if (!isInside(base, fullPath)) continue;
    const canonical = path.join(root, path.relative(base, fullPath));
    return { path: canonical, stat: await checkedPath(canonical, 'file', allowMissing) };
  }
  throw new Error('快照目标不在允许的 Antigravity 安装目录内');
}

async function openCheckedFile(file) {
  const handle = await fs.open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || file.stat.dev !== stat.dev || file.stat.ino !== stat.ino) {
      throw new Error('快照文件在校验后发生变化');
    }
    return handle;
  } catch (err) {
    await handle.close();
    throw err;
  }
}

async function digestFile(file, destination, mode = 0o600) {
  const handle = await openCheckedFile(file);
  try {
    const hash = crypto.createHash('sha256');
    const stream = handle.createReadStream({ autoClose: false });
    if (destination) {
      const digest = new Transform({
        transform(chunk, _encoding, done) {
          hash.update(chunk);
          done(null, chunk);
        }
      });
      await pipeline(stream, digest, createWriteStream(destination, { flags: 'wx', mode }));
    } else {
      for await (const chunk of stream) hash.update(chunk);
    }
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

async function readSnapshot(snapshots, id) {
  if (!isSnapshotId(id)) throw new Error('无效的快照 ID');
  const dir = path.join(snapshots, id);
  await checkedPath(dir, 'directory');
  const metadata = path.join(dir, SNAPSHOT_METADATA);
  const stat = await checkedPath(metadata, 'file');
  if (stat.size > 1024 * 1024) throw new Error('快照元数据超过大小限制');
  const handle = await openCheckedFile({ path: metadata, stat });
  let meta;
  try {
    meta = JSON.parse(await handle.readFile('utf8'));
  } finally {
    await handle.close();
  }
  if (meta?.schemaVersion !== '1.0.0' || meta.snapshotId !== id || typeof meta.pluginId !== 'string' ||
      typeof meta.createdAt !== 'string' || !Array.isArray(meta.entries) ||
      meta.entries.length === 0 || meta.entries.length > MAX_SNAPSHOT_FILES ||
      !meta.entries.every((entry, i) =>
        typeof entry?.originalPath === 'string' && entry.backupName === backupFileName(i) &&
        typeof entry.originalSha256 === 'string' && SHA256_PATTERN.test(entry.originalSha256) &&
        typeof entry.postPatchSha256 === 'string' &&
        (!entry.postPatchSha256 || SHA256_PATTERN.test(entry.postPatchSha256)) &&
        (entry.originalMode === undefined || (Number.isInteger(entry.originalMode) && entry.originalMode >= 0 && entry.originalMode <= 0o777)))) {
    throw new Error('无效的快照元数据');
  }
  return { dir, metadata, meta };
}

function backupFileName(index) {
  return 'file_' + index + '.bak';
}

async function cleanupAfterFailure(error, cleanup) {
  try {
    await cleanup();
  } catch (cleanupError) {
    throw new AggregateError([error, cleanupError], error.message + '，且清理快照临时文件失败');
  }
  throw error;
}

async function unlinkStagedFile(file) {
  if (!file) return;
  try {
    await fs.unlink(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

async function cleanRestorePlan(staged) {
  const results = await Promise.allSettled(staged.flatMap(({ pending, previous }) =>
    [unlinkStagedFile(pending), unlinkStagedFile(previous)]
  ));
  const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
  if (errors.length) throw new AggregateError(errors, '无法清理全部快照还原临时文件');
}

async function getTargets(filePaths, roots, allowMissing = false) {
  const targets = [];
  for (const file of filePaths) {
    const target = await patchTarget(file, roots, allowMissing);
    if (targets.some((other) => !path.relative(other.path, target.path))) {
      throw new Error('同一快照不能重复包含同一文件');
    }
    targets.push(target);
  }
  return targets;
}

export async function stagePatchSnapshot(pluginId, filePaths) {
  if (typeof pluginId !== 'string' || !pluginId.trim() || pluginId.length > 200) throw new Error('无效的快照插件 ID');
  if (!Array.isArray(filePaths) || filePaths.length === 0 || filePaths.length > MAX_SNAPSHOT_FILES) {
    throw new Error('每个快照必须包含 1 至 ' + MAX_SNAPSHOT_FILES + ' 个文件');
  }
  const { home, snapshots } = await snapshotStorage();
  const roots = await allowedPatchRoots(home, filePaths);
  const targets = await getTargets(filePaths, roots);
  const snapshotId = crypto.randomUUID();
  const pending = await fs.mkdtemp(path.join(snapshots, '.pending-'));
  try {
    const files = path.join(pending, 'files');
    await fs.mkdir(files, { mode: 0o700 });
    const entries = [];
    for (const [index, target] of targets.entries()) {
      const backupName = backupFileName(index);
      entries.push({
        originalPath: target.path,
        backupName,
        originalSha256: await digestFile(target, path.join(files, backupName)),
        postPatchSha256: '',
        originalMode: target.stat.mode & 0o777
      });
    }
    const meta = { schemaVersion: '1.0.0', snapshotId, pluginId, createdAt: new Date().toISOString(), entries };
    await fs.writeFile(path.join(pending, SNAPSHOT_METADATA), JSON.stringify(meta, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    return {
      async publish() {
        await fs.rename(pending, path.join(snapshots, snapshotId));
        return meta;
      },
      discard: () => fs.rm(pending, { recursive: true, force: true })
    };
  } catch (err) {
    return cleanupAfterFailure(err, () => fs.rm(pending, { recursive: true, force: true }));
  }
}

export async function createPatchSnapshot(pluginId, filePaths) {
  const staged = await stagePatchSnapshot(pluginId, filePaths);
  try {
    return await staged.publish();
  } catch (error) {
    return cleanupAfterFailure(error, staged.discard);
  }
}

export async function listPatchSnapshots() {
  const { snapshots } = await snapshotStorage();
  const entries = await fs.readdir(snapshots);
  const snapshotsList = [];
  for (const id of entries.filter(isSnapshotId)) {
    const { meta } = await readSnapshot(snapshots, id);
    snapshotsList.push(meta);
  }
  return snapshotsList.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function recordPostPatchHashes(snapshotId) {
  const { home, snapshots } = await snapshotStorage();
  const { dir } = await readSnapshot(snapshots, snapshotId);
  const lock = path.join(dir, '.post-patch-recording');
  try {
    await fs.writeFile(lock, '', { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code === 'EEXIST') throw new Error('此快照正在记录，或上次记录未正常结束', { cause: err });
    throw err;
  }
  try {
    const { metadata, meta } = await readSnapshot(snapshots, snapshotId);
    if (meta.entries.some((entry) => entry.postPatchSha256)) {
      throw new Error('此快照已记录补丁后哈希。如需记录下一次补丁，请新建快照');
    }
    const originalPaths = meta.entries.map((entry) => entry.originalPath);
    const roots = await allowedPatchRoots(home, originalPaths);
    const targets = await getTargets(originalPaths, roots);
    for (const [index, target] of targets.entries()) {
      meta.entries[index].postPatchSha256 = await digestFile(target);
    }
    const pending = metadata + '.' + crypto.randomUUID() + '.tmp';
    try {
      await fs.writeFile(pending, JSON.stringify(meta, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      await fs.rename(pending, metadata);
    } catch (err) {
      return await cleanupAfterFailure(err, () => unlinkStagedFile(pending));
    }
    return meta;
  } finally {
    await unlinkStagedFile(lock);
  }
}

export async function restorePatchSnapshot(snapshotId, { force = false } = {}) {
  const { home, snapshots } = await snapshotStorage();
  const { dir, meta } = await readSnapshot(snapshots, snapshotId);
  const originalPaths = meta.entries.map((entry) => entry.originalPath);
  const roots = await allowedPatchRoots(home, originalPaths);
  const targets = await getTargets(originalPaths, roots, true);
  if (force !== true) {
    const conflicts = [];
    for (const [index, target] of targets.entries()) {
      const expected = meta.entries[index].postPatchSha256;
      if (!target.stat) {
        conflicts.push({ path: target.path, code: 'target-missing', reason: '目标文件已不存在' });
      } else if (!expected) {
        conflicts.push({ path: target.path, code: 'post-patch-hash-missing', reason: '未记录补丁后的 SHA-256，无法确认当前文件状态' });
      } else if (await digestFile(target) !== expected) {
        conflicts.push({ path: target.path, code: 'target-changed', reason: '目标文件在记录补丁后哈希之后已发生变化' });
      }
    }
    if (conflicts.length) return { restored: false, conflicts };
  }

  const files = path.join(dir, 'files');
  await checkedPath(files, 'directory');
  const staged = [];
  const applied = [];
  try {
    // Validate and stage every backup before replacing any application file.
    for (const [index, target] of targets.entries()) {
      const entry = meta.entries[index];
      const backup = path.join(files, backupFileName(index));
      const stat = await checkedPath(backup, 'file');
      const pending = path.join(path.dirname(target.path), '.agy-restore-' + crypto.randomUUID());
      const item = { target: target.path, pending, previous: '' };
      staged.push(item);
      const mode = target.stat ? target.stat.mode & 0o777 : entry.originalMode ?? 0o600;
      if (await digestFile({ path: backup, stat }, pending) !== entry.originalSha256) {
        throw new Error('快照备份 SHA-256 校验失败：' + backupFileName(index));
      }
      if (process.platform !== 'win32') await fs.chmod(pending, mode);
      if (target.stat) {
        item.previous = pending + '.previous';
        await digestFile(target, item.previous);
        if (process.platform !== 'win32') await fs.chmod(item.previous, mode);
      }
    }
    for (const target of targets) {
      const current = await checkedPath(target.path, 'file', true);
      if (Boolean(current) !== Boolean(target.stat) || (current &&
          (current.dev !== target.stat.dev || current.ino !== target.stat.ino ||
           current.mtimeMs !== target.stat.mtimeMs || current.size !== target.stat.size))) {
        throw new Error('快照目标在还原准备期间发生变化');
      }
    }
    for (const item of staged) {
      await fs.rename(item.pending, item.target);
      applied.push(item);
    }
  } catch (err) {
    const rollbackErrors = [];
    for (const item of applied.reverse()) {
      try {
        if (item.previous) await fs.rename(item.previous, item.target);
        else await fs.unlink(item.target);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
        if (item.previous) {
          console.error('[snapshot] Rollback copy retained at %s', item.previous);
          item.previous = '';
        }
      }
    }
    const error = rollbackErrors.length
      ? new AggregateError([err, ...rollbackErrors], err.message + '，且无法完全撤销快照还原')
      : err;
    return cleanupAfterFailure(error, () => cleanRestorePlan(staged));
  }
  await cleanRestorePlan(staged);
  return { restored: true, conflicts: [], restoredCount: targets.length };
}
