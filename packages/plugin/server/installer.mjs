import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseGitHubUrl, sanitizeDirName } from '../../shared/src/index.mjs';
import { buildActivationGuide } from './agy-bridge.mjs';
import { createPatchSnapshot } from './backup.mjs';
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
import { safeExtractTarGz } from './tar.mjs';

const pendingJobs = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

    const { catalog } = await getCatalog({ fetchImpl });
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

      await safeExtractTarGz(tarball, extractedDir, {
        stripComponents: 1,
        subdir: sourceMeta.subdir || ''
      });

      if (!(await dirExists(stagingDir))) {
        throw new Error(`仓库中未找到指定子目录: ${sourceMeta.subdir}`);
      }
    }

    const preScan = await scanDirectory(stagingDir, { forcePatchHighRisk });
    const conversionReport = await convertIfNeeded(stagingDir, preScan.sourceFormat);
    const scanReport = conversionReport
      ? await scanDirectory(stagingDir, { forcePatchHighRisk })
      : preScan;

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
  const samePartitionTmp = path.join(parentDir, `.${job.installDirName}.agymarket-${Date.now()}.tmp`);
  let backupExistingPath = '';

  try {
    await copyDirRecursive(job.stagingDir, samePartitionTmp);

    if (await dirExists(job.targetPath)) {
      backupExistingPath = `${job.targetPath}.bak-${Date.now()}`;
      await fs.rename(job.targetPath, backupExistingPath);
    }

    await fs.rename(samePartitionTmp, job.targetPath);

    // Clean old backup if this was a managed upgrade; preserve if user asked backup-and-overwrite
    if (backupExistingPath && !job.hasUnmanagedConflict) {
      await removeWithRetry(backupExistingPath).catch(() => {});
    }

    const state = await loadInstalledState();
    const now = new Date().toISOString();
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

    return {
      success: true,
      id: job.sourceMeta.id,
      targetPath: job.targetPath,
      snapshotId: createdSnapshotId,
      backupExistingPath: job.hasUnmanagedConflict ? backupExistingPath : '',
      activationGuide
    };
  } catch (err) {
    // Rollback on failure
    await fs.rm(samePartitionTmp, { recursive: true, force: true }).catch(() => {});
    if (backupExistingPath && !(await dirExists(job.targetPath))) {
      await fs.rename(backupExistingPath, job.targetPath).catch(() => {});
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

export async function uninstallItem({ id }) {
  const state = await loadInstalledState();
  const record = state.records?.[id];
  if (!record) {
    throw new Error(`未找到由 AGY Market 纳管的安装记录: ${id}`);
  }

  if (await dirExists(record.targetPath)) {
    await removeWithRetry(record.targetPath);
  }

  delete state.records[id];
  await saveInstalledState(state);

  return {
    success: true,
    id,
    removedPath: record.targetPath,
    activationGuide: {
      mode: 'restart-if-needed',
      message: '已卸载并清理目录。若该插件包含 MCP 或 Sidecar，请重启 Antigravity 释放残留进程。'
    }
  };
}
