import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseGitHubUrl, sanitizeDirName } from '../../shared/src/index.mjs';
import { buildActivationGuide, listInstalledExtensions, validateWithAgyCli } from './agy-bridge.mjs';
import { createPatchSnapshot, restorePatchSnapshot } from './backup.mjs';
import { getCatalog } from './catalog.mjs';
import { convertIfNeeded } from './converter.mjs';
import { fetchWithFallback } from './network.mjs';
import { scanDirectory } from './scanner.mjs';
import {
  ensureMarketDirs,
  getMarketPaths,
  loadInstalledState,
  loadSettings,
  saveInstalledState
} from './state.mjs';
import { safeExtractArchive } from './tar.mjs';

const pendingJobs = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function renameWithRetry(src, dest, retries = 5) {
  let lastErr;
  for (let i = 0; i < retries; i += 1) {
    try {
      await fs.rename(src, dest);
      return;
    } catch (err) {
      lastErr = err;
      if (err.code === 'EXDEV') {
        await copyDirRecursive(src, dest);
        await removeWithRetry(src).catch(() => {});
        return;
      }
      if (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'ENOTEMPTY') {
        await sleep(140 * Math.pow(2, i));
        continue;
      }
      throw err;
    }
  }
  // Fallback when Antigravity / Defender keeps directory handles inside watched plugins folder
  if (lastErr && (lastErr.code === 'EPERM' || lastErr.code === 'EBUSY' || lastErr.code === 'EACCES')) {
    await copyDirRecursive(src, dest);
    await removeWithRetry(src).catch(() => {});
    return;
  }
  throw lastErr;
}

async function copyDirRecursive(src, dest) {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(s, d);
    } else if (entry.isFile()) {
      await fs.copyFile(s, d);
    }
  }
}

async function removeWithRetry(targetPath, retries = 3) {
  let lastErr;
  for (let i = 0; i < retries; i += 1) {
    try {
      await fs.rm(targetPath, { recursive: true, force: true });
      return;
    } catch (err) {
      lastErr = err;
      if (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') {
        await sleep(250 * (i + 1));
        continue;
      }
      throw err;
    }
  }
  const wrapped = new Error(
    `无法删除目录 ${targetPath}（文件可能正被 Antigravity 进程占用，请先停用插件或重启客户端后重试）：${lastErr?.message}`
  );
  wrapped.code = lastErr?.code;
  throw wrapped;
}

async function resolveTargetDir(type, stagingDir, fallbackName) {
  const p = getMarketPaths();
  let preferredName = fallbackName;
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(stagingDir, 'plugin.json'), 'utf8'));
    if (manifest.name) preferredName = manifest.name;
  } catch {
    // ignore
  }
  const dirName = sanitizeDirName(preferredName);
  const baseMap = {
    plugin: p.geminiPluginsDir,
    mcp: p.geminiPluginsDir,
    skill: p.geminiSkillsDir,
    sidecar: p.geminiSidecarsDir,
    patch: p.patchesDir
  };
  const parentDir = baseMap[type] || p.geminiPluginsDir;
  return { dirName, targetPath: path.join(parentDir, dirName) };
}

async function dirExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function fetchSubdirViaContentsApi(sourceMeta, targetRoot, { fetchImpl, headers = {} } = {}) {
  const maxFiles = 40;
  let downloaded = 0;

  async function walk(relSubdir, outBase) {
    const encodedPath = relSubdir.split('/').map(encodeURIComponent).join('/');
    const apiUrl = `https://api.github.com/repos/${sourceMeta.owner}/${sourceMeta.repoName}/contents/${encodedPath}?ref=${encodeURIComponent(sourceMeta.branch)}`;
    const { data: entries } = await fetchWithFallback(apiUrl, {
      expect: 'json',
      timeoutMs: 10000,
      headers: { Accept: 'application/vnd.github+json', ...headers },
      fetchImpl
    });
    if (!Array.isArray(entries)) {
      throw new Error('Contents API did not return directory array');
    }
    await fs.mkdir(outBase, { recursive: true });
    for (const entry of entries) {
      if (!entry.name || entry.name === '.' || entry.name === '..' || entry.name.includes('/') || entry.name.includes('\\')) {
        throw new Error(`Unsafe entry name: ${entry.name}`);
      }
      const dest = path.join(outBase, entry.name);
      if (entry.type === 'dir') {
        await walk(`${relSubdir}/${entry.name}`, dest);
      } else if (entry.type === 'file' && entry.download_url) {
        downloaded += 1;
        if (downloaded > maxFiles) {
          throw new Error('Subdir exceeds fast-fetch file limit; falling back to tarball');
        }
        const { buffer } = await fetchWithFallback(entry.download_url, {
          expect: 'binary',
          timeoutMs: 15000,
          fetchImpl
        });
        await fs.writeFile(dest, buffer);
      }
    }
  }

  await walk(sourceMeta.subdir, targetRoot);
  if (downloaded === 0) {
    throw new Error('No files downloaded via Contents API');
  }
  return downloaded;
}

/**
 * Phase 1 of installation: download tarball to isolated tmp/, safely extract, convert if needed, and scan.
 * Never touches ~/.gemini/config/ until installCommit() is called.
 */
export async function installPrepare({
  source, // catalog item ID or GitHub URL
  archiveBuffer = null, // optional pre-fetched buffer for tests/offline
  fetchImpl
}) {
  const p = await ensureMarketDirs();
  const jobId = `job_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const jobRoot = path.join(p.tmpDir, jobId);
  const extractedDir = path.join(jobRoot, 'extracted');

  try {
    let sourceMeta;
    let forcePatchHighRisk = false;

    const { catalog } = await getCatalog({ preferLocal: true, fetchImpl });
    const catalogMatch = catalog.items.find((i) => i.id === source);

    if (catalogMatch) {
      sourceMeta = {
        type: 'catalog',
        id: catalogMatch.id,
        name: catalogMatch.name,
        repoUrl: catalogMatch.repo.url,
        owner: catalogMatch.repo.owner,
        repoName: catalogMatch.repo.name,
        branch: catalogMatch.repo.defaultBranch || 'main',
        subdir: catalogMatch.repo.subdir || '',
        version: catalogMatch.latest?.version || '',
        commitSha: catalogMatch.latest?.commitSha || ''
      };
      forcePatchHighRisk = catalogMatch.type === 'patch' || catalogMatch.category === 'theme-patch';
    } else {
      const parsed = parseGitHubUrl(source);
      sourceMeta = {
        type: 'sideload',
        id: `${parsed.owner}__${parsed.name}${parsed.subdir ? `__${sanitizeDirName(parsed.subdir)}` : ''}`,
        name: parsed.subdir ? path.basename(parsed.subdir) : parsed.name,
        repoUrl: parsed.url,
        owner: parsed.owner,
        repoName: parsed.name,
        branch: parsed.branch,
        subdir: parsed.subdir,
        version: parsed.branch,
        commitSha: ''
      };
    }

    let tarball = archiveBuffer;
    let stagingDir = sourceMeta.subdir
      ? path.resolve(extractedDir, sourceMeta.subdir)
      : extractedDir;
    let downloadedViaFastSubdir = false;

    if (!tarball && sourceMeta.subdir) {
      try {
        const settings = await loadSettings();
        const headers = settings.githubToken ? { Authorization: `Bearer ${settings.githubToken}` } : {};
        await fetchSubdirViaContentsApi(sourceMeta, stagingDir, { fetchImpl, headers });
        downloadedViaFastSubdir = true;
      } catch {
        // Clean partial fast-fetch and fall back to tarball
        await fs.rm(extractedDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    if (!downloadedViaFastSubdir) {
      if (!tarball) {
        const explicitTreeBranch = sourceMeta.type === 'sideload' && /\/tree\//i.test(source);
        const tryDownloadBranch = async (branchName) => {
          const tarballUrl = `https://codeload.github.com/${sourceMeta.owner}/${sourceMeta.repoName}/tar.gz/${branchName}`;
          return fetchWithFallback(tarballUrl, {
            expect: 'archive',
            timeoutMs: sourceMeta.subdir ? 90000 : 45000,
            fetchImpl
          });
        };
        try {
          const res = await tryDownloadBranch(sourceMeta.branch);
          tarball = res.buffer;
        } catch (err) {
          if (sourceMeta.type === 'sideload' && !explicitTreeBranch && sourceMeta.branch === 'main') {
            const res = await tryDownloadBranch('master');
            sourceMeta.branch = 'master';
            if (sourceMeta.version === 'main') sourceMeta.version = 'master';
            tarball = res.buffer;
          } else {
            throw err;
          }
        }
      }

      await safeExtractArchive(tarball, extractedDir, {
        stripComponents: 1,
        subdir: sourceMeta.subdir || ''
      });

      if (!(await dirExists(stagingDir))) {
        const topDirs = await fs
          .readdir(extractedDir, { withFileTypes: true })
          .then((list) => list.filter((e) => e.isDirectory()).map((e) => e.name).slice(0, 12))
          .catch(() => []);
        const hint = topDirs.length ? `（仓内顶层目录：${topDirs.join(', ')}）` : '';
        throw new Error(`仓库中未找到指定子目录: ${sourceMeta.subdir}${hint}`);
      }
    }

    const preScan = await scanDirectory(stagingDir, { forcePatchHighRisk });
    const conversionReport = await convertIfNeeded(stagingDir, preScan.sourceFormat);
    const scanReport = conversionReport
      ? await scanDirectory(stagingDir, { forcePatchHighRisk })
      : preScan;

    const topLevelEntries =
      scanReport.sourceFormat === 'patch-script' && !sourceMeta.subdir
        ? await fs
            .readdir(stagingDir, { withFileTypes: true })
            .then((list) => list.slice(0, 15).map((e) => (e.isDirectory() ? `${e.name}/` : e.name)))
            .catch(() => [])
        : [];

    const settings = await loadSettings();
    const blockInstallScripts = settings.blockInstallScripts !== false;
    scanReport.blockInstallScripts = blockInstallScripts;

    const hostValidation =
      scanReport.detectedType === 'plugin'
        ? await validateWithAgyCli(stagingDir)
        : { ran: false, valid: null, output: '' };

    const { dirName, targetPath } = await resolveTargetDir(
      scanReport.detectedType,
      stagingDir,
      sourceMeta.name
    );

    const state = await loadInstalledState();
    const isManaged = Boolean(state.records?.[sourceMeta.id]);
    const hasUnmanagedConflict = !isManaged && (await dirExists(targetPath));

    const job = {
      jobId,
      jobRoot,
      stagingDir,
      sourceMeta,
      conversionReport,
      scanReport,
      hostValidation,
      blockInstallScripts,
      installDirName: dirName,
      targetPath,
      hasUnmanagedConflict,
      createdAt: Date.now()
    };
    pendingJobs.set(jobId, job);
    await fs.writeFile(path.join(jobRoot, '.job.json'), JSON.stringify(job), 'utf8');

    return {
      jobId,
      id: sourceMeta.id,
      detectedType: scanReport.detectedType,
      installDirName: dirName,
      targetPath,
      hasUnmanagedConflict,
      conversionReport,
      hostValidation,
      topLevelEntries,
      scanReport
    };
  } catch (err) {
    await fs.rm(jobRoot, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

async function loadPendingJob(jobId) {
  if (!/^job_[a-z0-9_]+$/i.test(String(jobId || ''))) {
    return null;
  }
  const inMemory = pendingJobs.get(jobId);
  if (inMemory) return inMemory;
  try {
    const p = getMarketPaths();
    const raw = await fs.readFile(path.join(p.tmpDir, jobId, '.job.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed?.jobId === jobId && parsed.stagingDir) {
      pendingJobs.set(jobId, parsed);
      return parsed;
    }
  } catch {
    // not found on disk
  }
  return null;
}

export async function installCommit({
  jobId,
  acceptRisk = false,
  conflictPolicy = 'abort', // 'abort' | 'backup-and-overwrite'
  snapshotPaths = []
}) {
  const job = await loadPendingJob(jobId);
  if (!job) {
    throw new Error(`安装任务不存在或已过期: ${jobId}`);
  }

  if (job.scanReport.requiresExplicitRiskAck && !acceptRisk) {
    throw new Error('高风险扩展必须勾选明确风险确认（acceptRisk=true）后方可安装');
  }

  if (job.hasUnmanagedConflict && conflictPolicy !== 'backup-and-overwrite') {
    throw new Error(
      `目标目录已存在手动安装的扩展（${job.targetPath}），请选择备份后覆盖或取消安装`
    );
  }

  let createdSnapshotId = null;
  if (Array.isArray(snapshotPaths) && snapshotPaths.length > 0) {
    const cleanPaths = snapshotPaths.map((p) => String(p || '').trim()).filter(Boolean);
    if (cleanPaths.length > 0) {
      const snap = await createPatchSnapshot(job.sourceMeta.id, cleanPaths);
      createdSnapshotId = snap.snapshotId;
    }
  }

  const parentDir = path.dirname(job.targetPath);
  await fs.mkdir(parentDir, { recursive: true });
  const stageCommitDir = path.join(job.jobRoot, 'commit-stage');
  await fs.rm(stageCommitDir, { recursive: true, force: true }).catch(() => {});
  const resolvedTmpRoot = path.resolve(stageCommitDir);
  let backupExistingPath = '';
  const quarantinedScripts = [];

  try {
    await copyDirRecursive(job.stagingDir, stageCommitDir);

    if (job.blockInstallScripts !== false) {
      for (const rel of job.scanReport?.capabilities?.installScripts || []) {
        if (String(rel).includes('#')) continue;
        const absScript = path.resolve(stageCommitDir, rel);
        if (!absScript.startsWith(resolvedTmpRoot + path.sep)) continue;
        try {
          await fs.rename(absScript, `${absScript}.blocked`);
          quarantinedScripts.push(rel);
        } catch {
          // Skip if missing
        }
      }
    }

    if (await dirExists(job.targetPath)) {
      backupExistingPath = `${job.targetPath}.bak-${Date.now()}`;
      await renameWithRetry(job.targetPath, backupExistingPath);
    }

    await renameWithRetry(stageCommitDir, job.targetPath);

    // Clean old backup if this was a managed upgrade; preserve if user asked backup-and-overwrite
    if (backupExistingPath && !job.hasUnmanagedConflict) {
      await removeWithRetry(backupExistingPath).catch(() => {});
    }

    const state = await loadInstalledState();
    const now = new Date().toISOString();
    const scanCaps = job.scanReport?.capabilities || {};
    const installedCapabilities = [
      ...(scanCaps.hooks?.length ? ['hooks'] : []),
      ...(scanCaps.mcpServers?.length ? ['mcp'] : []),
      ...(scanCaps.sidecars?.length ? ['sidecar'] : []),
      ...(scanCaps.installScripts?.length ? ['install-script'] : [])
    ];
    state.records[job.sourceMeta.id] = {
      id: job.sourceMeta.id,
      installDirName: job.installDirName,
      targetPath: job.targetPath,
      type: job.scanReport.detectedType,
      source: {
        type: job.sourceMeta.type,
        repoUrl: job.sourceMeta.repoUrl,
        branch: job.sourceMeta.branch,
        subdir: job.sourceMeta.subdir,
        installedVersion: job.sourceMeta.version,
        installedCommitSha: job.sourceMeta.commitSha
      },
      convertedFrom: job.conversionReport?.sourceFormat || null,
      lastScanRisk: job.scanReport.riskLevel,
      installedCapabilities,
      snapshotId: createdSnapshotId || state.records[job.sourceMeta.id]?.snapshotId || null,
      installedAt: state.records[job.sourceMeta.id]?.installedAt || now,
      updatedAt: now
    };
    await saveInstalledState(state);

    const activationGuide = await buildActivationGuide(
      job.scanReport.detectedType,
      job.installDirName,
      job.targetPath
    );
    if (quarantinedScripts.length > 0) {
      activationGuide.mode = 'manual-patch';
      activationGuide.message += ` 已按安全策略隔离构建脚本为 *.blocked（未执行）：${quarantinedScripts.join(', ')}。`;
    }

    return {
      success: true,
      id: job.sourceMeta.id,
      targetPath: job.targetPath,
      snapshotId: createdSnapshotId,
      quarantinedScripts,
      backupExistingPath: job.hasUnmanagedConflict ? backupExistingPath : '',
      activationGuide
    };
  } catch (err) {
    // Rollback on failure
    await fs.rm(stageCommitDir, { recursive: true, force: true }).catch(() => {});
    if (backupExistingPath && !(await dirExists(job.targetPath))) {
      await renameWithRetry(backupExistingPath, job.targetPath).catch(() => {});
    }
    throw err;
  } finally {
    pendingJobs.delete(jobId);
    await fs.rm(job.jobRoot, { recursive: true, force: true }).catch(() => {});
  }
}

export async function installCancel(jobId) {
  const job = await loadPendingJob(jobId);
  pendingJobs.delete(jobId);
  if (job?.jobRoot) {
    await fs.rm(job.jobRoot, { recursive: true, force: true }).catch(() => {});
  } else if (/^job_[a-z0-9_]+$/i.test(String(jobId || ''))) {
    const p = getMarketPaths();
    await fs.rm(path.join(p.tmpDir, jobId), { recursive: true, force: true }).catch(() => {});
  }
  return { cleaned: true };
}

function isInsideAllowedExtensionRoot(targetPath) {
  const p = getMarketPaths();
  const resolved = path.resolve(targetPath);
  const roots = [p.geminiPluginsDir, p.geminiSkillsDir, p.agentsSkillsDir, p.geminiSidecarsDir, p.patchesDir].map((r) =>
    path.resolve(r) + path.sep
  );
  return roots.some((root) => resolved.startsWith(root));
}

export async function adoptInstalledExtensions({ ids = null, adoptAll = false } = {}) {
  const discovered = await listInstalledExtensions();
  const idSet = Array.isArray(ids) && ids.length > 0 ? new Set(ids) : null;
  const targets = discovered.filter(
    (item) =>
      !item.managed &&
      item.existsOnDisk &&
      (adoptAll || (idSet && idSet.has(item.id)))
  );

  if (targets.length === 0) {
    const state = await loadInstalledState();
    return {
      adoptedCount: 0,
      skippedCount: 0,
      recordsCount: Object.keys(state.records || {}).length,
      adoptedIds: []
    };
  }

  const state = await loadInstalledState();
  state.records = state.records || {};
  const now = new Date().toISOString();
  const adoptedIds = [];
  let skippedCount = 0;

  for (const item of targets) {
    if (!isInsideAllowedExtensionRoot(item.targetPath)) {
      skippedCount += 1;
      continue;
    }

    // Choose matched catalog ID if not already occupied by another installed path
    const sameResolvedPath = (a, b) => {
      const ra = path.resolve(a || '');
      const rb = path.resolve(b || '');
      return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
    };
    let recordId = item.id;
    if (
      item.matchedCatalogId &&
      (!state.records[item.matchedCatalogId] ||
        sameResolvedPath(state.records[item.matchedCatalogId].targetPath, item.targetPath))
    ) {
      recordId = item.matchedCatalogId;
    }
    if (state.records[recordId] && !sameResolvedPath(state.records[recordId].targetPath, item.targetPath)) {
      recordId = item.id;
    }

    let scanReport = { riskLevel: 'low', capabilities: {} };
    try {
      scanReport = await scanDirectory(item.targetPath);
    } catch {
      // keep fallback risk
    }

    const scanCaps = scanReport.capabilities || {};
    const installedCapabilities = [
      ...(scanCaps.hooks?.length ? ['hooks'] : []),
      ...(scanCaps.mcpServers?.length ? ['mcp'] : []),
      ...(scanCaps.sidecars?.length ? ['sidecar'] : []),
      ...(scanCaps.installScripts?.length ? ['install-script'] : [])
    ];

    state.records[recordId] = {
      id: recordId,
      installDirName: item.installDirName,
      targetPath: item.targetPath,
      type: item.type,
      source: {
        type: item.matchedCatalogId ? 'catalog-adopted' : item.matchedRepoUrl ? 'github-adopted' : 'local-adopted',
        repoUrl: item.matchedRepoUrl || '',
        branch: item.matchedBranch || 'main',
        subdir: item.matchedSubdir || '',
        installedVersion: item.version || 'local',
        installedCommitSha: ''
      },
      convertedFrom: null,
      lastScanRisk: scanReport.riskLevel || 'low',
      installedCapabilities,
      snapshotId: state.records[recordId]?.snapshotId || null,
      adoptedAt: now,
      installedAt: state.records[recordId]?.installedAt || now,
      updatedAt: now
    };
    adoptedIds.push(recordId);
  }

  await saveInstalledState(state);
  return {
    adoptedCount: adoptedIds.length,
    skippedCount,
    recordsCount: Object.keys(state.records).length,
    adoptedIds
  };
}

export async function uninstallItem({ id, restoreSnapshot = false, forceRestore = false }) {
  const state = await loadInstalledState();
  const record = state.records?.[id];
  if (!record) {
    throw new Error(`未找到由 AGY Market 纳管的安装记录: ${id}`);
  }
  if (record.installDirName === 'agy-market') {
    throw new Error('不能在 AGY Market 界面内卸载正在运行 Market 自身的扩展本体。');
  }
  if (!isInsideAllowedExtensionRoot(record.targetPath)) {
    throw new Error('安全策略拦截：该目录超出允许管理的扩展根路径范围。');
  }

  if (await dirExists(record.targetPath)) {
    await removeWithRetry(record.targetPath);
  }

  let snapshotRestoreResult = null;
  if (restoreSnapshot && record.snapshotId) {
    try {
      snapshotRestoreResult = await restorePatchSnapshot(record.snapshotId, { force: Boolean(forceRestore) });
    } catch (err) {
      snapshotRestoreResult = { restored: false, error: err.message };
    }
  }

  delete state.records[id];
  await saveInstalledState(state);

  let message = '已卸载并清理目录。若该插件包含 MCP 或 Sidecar，请重启 Antigravity 释放残留进程。';
  if (snapshotRestoreResult?.restored) {
    message = `已卸载扩展并同步无损还原安装前快照（恢复 ${snapshotRestoreResult.restoredCount} 个文件）。`;
  } else if (snapshotRestoreResult && !snapshotRestoreResult.restored) {
    message = `已卸载扩展，但快照还原因客户端变更暂停（请在「设置与备份」确认强行还原或手动检查）。`;
  } else if (record.snapshotId) {
    message += ` 关联快照 ${record.snapshotId} 已保留在「设置与备份」中。`;
  }

  return {
    success: true,
    id,
    removedPath: record.targetPath,
    snapshotId: record.snapshotId || null,
    snapshotRestoreResult,
    activationGuide: {
      mode: 'restart-if-needed',
      message
    }
  };
}
