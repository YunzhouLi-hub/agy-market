import crypto from 'node:crypto';
import { sameBackupSource, validateBackupItem } from './backup-format.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { compareRiskLevel, isPortablePathSegment, isRepositorySubdir, parseGitHubUrl, sanitizeDirName, verifiedCatalogCommit } from '../../shared/src/index.mjs';
import { buildActivationGuide, listInstalledExtensions, validateWithAgyCli } from './agy-bridge.mjs';
import { restorePatchSnapshot, stagePatchSnapshot } from './backup.mjs';
import { getCatalog } from './catalog.mjs';
import { convertIfNeeded } from './converter.mjs';
import { prepareExtensionUpdate, reconcileExtensionUpdate, retainExtensionBackups, withExtensionInstallLease } from './extension-update.mjs';
import { planExtensionFiles } from './extension-files.mjs';
import { readPackageTree, resolvePackageCommit, tryDownloadPackageFiles, verifyPackageFiles } from './github-package.mjs';
import { marketUpdatePackageDigest as packageDigest, marketUpdatePackageInventory } from './market-update-worker.mjs';
import { fetchWithFallback } from './network.mjs';
import { INVALID_PLUGIN_MANIFEST, readAntigravityPluginManifest, readExtensionVersion } from './plugin-manifest.mjs';
import { installedCommit, localManifest, localSourceProblem, matchesManifest } from './update-manifest.mjs';
import { detectExtensionStructure, scanDirectory } from './scanner.mjs';
import {
  ensureMarketDirs,
  getMarketPaths,
  hasConfirmedAdoptedSource,
  isAdoptedRecord,
  loadInstalledState,
  loadSettings,
  readJsonSafe,
  saveInstalledState,
  UNINSTALL_STAGING_PREFIX
} from './state.mjs';
import { safeExtractArchive } from './tar.mjs';
import { checkOfficialMarketRelease, fetchWhatChanged, OFFICIAL_MARKET_REPOSITORY } from './updater.mjs';
import { installationFingerprint } from './update-results.mjs';
import { isUpdateSkipped, updateTargetKey, updateDirection, needsDirectionReview } from './update-policy.mjs';

const pendingJobs = new Map();
const INSTALL_JOB_FORMAT = 5;
const officialMarketRepository = OFFICIAL_MARKET_REPOSITORY.toLowerCase();
let activeInstallJob = null;
let installStateQueue = Promise.resolve();

async function withInstallStateLock(operation) {
  const previous = installStateQueue;
  let release;
  installStateQueue = new Promise((resolve) => { release = resolve; });
  await previous;
  try {
    return await withExtensionInstallLease(operation);
  } finally {
    release();
  }
}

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
      if (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'ENOTEMPTY') {
        await sleep(140 * Math.pow(2, i));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function moveStagedPackage(source, destination) {
  try {
    await renameWithRetry(source, destination);
    return;
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
  }
  const relay = await fs.mkdtemp(path.join(path.dirname(destination), '.agy-install-'));
  try {
    const payload = path.join(relay, 'payload');
    await copyDirRecursive(source, payload);
    await renameWithRetry(payload, destination);
  } finally {
    await fs.rm(relay, { recursive: true, force: true }).catch((err) => {
      console.error('[agy-market] cross-volume staging cleanup failed', err.code);
    });
  }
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
  const native = await readAntigravityPluginManifest(stagingDir);
  const dirName = sanitizeDirName(native?.manifest.name || fallbackName);
  if (!isPortablePathSegment(dirName)) throw new Error('扩展清单包含无效的安装目录名');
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

function sameResolvedPath(a, b) {
  const ra = path.resolve(a || '');
  const rb = path.resolve(b || '');
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function installedOwner(state, source, targetPath) {
  const records = state.records || {};
  const own = Object.hasOwn(records, source.id) ? records[source.id] : null;
  if (Object.values(records).some((record) => record !== own && sameResolvedPath(record.targetPath, targetPath))) {
    throw new Error('目标目录已由另一个扩展纳管');
  }
  if (own && !sameResolvedPath(own.targetPath, targetPath)) throw new Error('更新目标与原安装目录不一致');
  if (isAdoptedRecord(own) && !hasConfirmedAdoptedSource(own)) {
    throw new Error('请先在已安装扩展中确认更新来源');
  }
  if (own?.source?.repoUrl) {
    const previousRepo = parseGitHubUrl(own.source.repoUrl).url.toLowerCase();
    if (previousRepo !== source.repoUrl.toLowerCase() || (own.source.subdir || '') !== source.subdir ||
        (isAdoptedRecord(own) && own.source.branch && own.source.branch !== source.branch)) {
      throw new Error('更新来源与原安装记录不一致，请重新选择安装来源');
    }
  }
  return own;
}

export async function targetDirectoryExists(targetPath) {
  const home = path.dirname(getMarketPaths().root);
  if (!isInsideAllowedExtensionRoot(targetPath)) throw new Error('安装目标超出扩展目录范围');
  const realHome = await fs.realpath(home);
  for (let parent = path.dirname(targetPath); !sameResolvedPath(parent, home); parent = path.dirname(parent)) {
    try {
      if (!sameResolvedPath(await fs.realpath(parent), path.join(realHome, path.relative(home, parent)))) {
        throw new Error('安装目标的父目录指向其他位置');
      }
      break;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  try {
    const stat = await fs.lstat(targetPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('安装目标必须是普通目录');
    }
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

function computeRiskDiff(scanReport, baselineReport) {
  const newFindingsList = Array.isArray(scanReport?.findings) ? scanReport.findings : [];
  if (!baselineReport) {
    return {
      hasBaseline: false,
      totalFindingsCount: newFindingsList.length,
      unchangedFindingsCount: 0,
      newFindingsCount: newFindingsList.length,
      newFindings: newFindingsList,
      addedCapabilities: null
    };
  }

  const baselineCounts = new Map();
  const findingKey = (finding) => JSON.stringify([
    finding.ruleId, finding.severity, finding.file, finding.evidence, finding.evidenceKey
  ]);
  for (const bf of baselineReport.findings || []) {
    const sig = findingKey(bf);
    baselineCounts.set(sig, (baselineCounts.get(sig) || 0) + 1);
  }

  const newFindings = [];
  for (const nf of newFindingsList) {
    const sig = findingKey(nf);
    const rem = baselineCounts.get(sig) || 0;
    if (rem > 0) {
      baselineCounts.set(sig, rem - 1);
    } else {
      newFindings.push(nf);
    }
  }

  const addedCapabilities = {};
  const capabilityKey = (value) => typeof value === 'object' && value.configurationKey
    ? JSON.stringify([value.file, value.name, value.event, value.configurationKey])
    : JSON.stringify(value);
  for (const [kind, current] of Object.entries(scanReport.capabilities)) {
    const old = new Set((baselineReport.capabilities[kind] || []).map(capabilityKey));
    addedCapabilities[kind] = current.filter((value) => !old.has(capabilityKey(value)));
  }

  return {
    hasBaseline: true,
    totalFindingsCount: newFindingsList.length,
    unchangedFindingsCount: newFindingsList.length - newFindings.length,
    newFindingsCount: newFindings.length,
    newFindings,
    addedCapabilities
  };
}

async function readExtensionVersionFromDir(dirPath) {
  const native = await readAntigravityPluginManifest(dirPath);
  return (await readExtensionVersion(dirPath, native)).version;
}

async function verifyUpdateInstallation(record, paths, source, targetKey) {
  const local = await localManifest(record, paths);
  const saved = await readJsonSafe(paths.updateResultsFile, null);
  const entry = saved?.entries?.[record.id];
  const problem = localSourceProblem(local, source.repoUrl);
  if (problem || entry && (entry.fingerprint !== installationFingerprint(record) ||
      entry.update?.targetKey !== targetKey || !matchesManifest(entry.update, local, record))) {
    console.error('[agy-market:install] Stale update request', { id:record.id, reason:problem || 'changed-since-check' });
    throw new Error('AGY_UPDATE_TARGET_CHANGED: 安装版本、来源或更新目标已变更，请重新检查更新');
  }
  return local?.manifestFingerprint;
}

async function readInstalledVersion(targetPath, jobId) {
  try {
    return { version: await readExtensionVersionFromDir(targetPath), invalid: false };
  } catch (error) {
    if (error.code !== INVALID_PLUGIN_MANIFEST) throw error;
    console.error(`[agy-market] installed manifest invalid job=${jobId} path=${targetPath}`, error.message);
    return { version: '', invalid: true };
  }
}

function isDirectOfficialMarketRoot(source) {
  const input = String(source || '').trim();
  if (input.replace(/\.git$/i, '').toLowerCase() === officialMarketRepository) return true;
  if (!/^https?:\/\/(?:www\.)?github\.com\//i.test(input)) return false;
  const [owner, repo] = new URL(input).pathname.split('/').filter(Boolean);
  if ([owner, repo?.replace(/\.git$/i, '')].join('/').toLowerCase() !== officialMarketRepository) return false;
  return !parseGitHubUrl(input).subdir;
}

/**
 * Download, safely extract, convert, and scan an installation candidate in a temporary directory.
 * Official AGY Market repository links return release information instead of an installation job.
 */
export async function installPrepare({
  source, // catalog item ID or GitHub URL
  expectedUpdateTarget = '',
  checkForUpdate = false,
  restoreTarget = null,
  archiveBuffer = null, // optional pre-fetched buffer for tests/offline
  fetchImpl,
  validateHostCli = true,
  signal,
  onProgress,
  jobId = `job_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
}) {
  if (restoreTarget !== null) {
    restoreTarget = validateBackupItem(restoreTarget, { requirePinned: true });
    if (source !== restoreTarget.id || expectedUpdateTarget || checkForUpdate) throw new Error('备份恢复目标与安装请求不一致');
    if (archiveBuffer) throw new Error('固定提交恢复必须执行 Git 树和文件哈希校验');
  }
  if (typeof jobId !== 'string' || !/^job_[a-z0-9_]+$/i.test(jobId)) throw new Error('Invalid install job ID');
  const checkpoint = async (phase, progress = {}) => {
    signal?.throwIfAborted();
    await onProgress?.({ phase, receivedBytes: 0, totalBytes: null, ...progress });
    signal?.throwIfAborted();
  };
  await checkpoint('resolving');
  if (expectedUpdateTarget !== '' && (typeof expectedUpdateTarget !== 'string' || !/^[a-f0-9]{64}$/.test(expectedUpdateTarget))) {
    throw new Error('更新目标无效，请重新检查更新');
  }
  const p = await ensureMarketDirs();
  if (isDirectOfficialMarketRoot(source)) return { officialRelease: await checkOfficialMarketRelease({ fetchImpl, signal }) };
  const jobRoot = path.join(p.tmpDir, jobId);
  const extractedDir = path.join(jobRoot, 'extracted');

  try {
    let sourceMeta;
    let forcePatchHighRisk = false;
    let useDefaultBranch = false;
    let verifiedCommit = '';

    const { catalog } = await getCatalog({ preferLocal: true, fetchImpl });
    const catalogMatch = catalog.items.find((i) => i.id === source);
    const records = (await loadInstalledState()).records || {};
    const recorded = Object.hasOwn(records, source) ? records[source] : null;
    if (expectedUpdateTarget && !recorded) throw new Error('更新记录已不存在，请重新检查更新');
    if (expectedUpdateTarget && await isUpdateSkipped(source, expectedUpdateTarget)) {
      throw new Error('该更新已跳过，请先恢复提醒后再更新');
    }

    const adopted = isAdoptedRecord(recorded);
    if (restoreTarget) {
      if (recorded && !sameBackupSource(restoreTarget, recorded)) throw new Error('备份目标与本机来源、目录或跟踪分支不一致，请先核对');
      const declared = parseGitHubUrl(restoreTarget.repoUrl);
      sourceMeta = { type: 'sideload', id: restoreTarget.id, name: restoreTarget.installDirName,
        repoUrl: declared.url, owner: declared.owner, repoName: declared.name,
        branch: restoreTarget.branch, subdir: restoreTarget.subdir, version: '', commitSha: '' };
      verifiedCommit = restoreTarget.commitSha;
      forcePatchHighRisk = restoreTarget.type === 'patch';
      console.error(`[agy-market:backup] Preparing pinned restore job=${jobId} id=${sourceMeta.id} commit=${verifiedCommit} subdir=${sourceMeta.subdir}`);
    } else if (adopted || (recorded?.source?.repoUrl && (!catalogMatch || expectedUpdateTarget || checkForUpdate))) {
      if (adopted && !hasConfirmedAdoptedSource(recorded)) throw new Error('请先在已安装扩展中确认更新来源');
      const declared = parseGitHubUrl(recorded.source.repoUrl);
      useDefaultBranch = !recorded.source.branch;
      sourceMeta = {
        type: recorded.source.type,
        id: recorded.id,
        name: recorded.installDirName,
        repoUrl: declared.url,
        owner: declared.owner,
        repoName: declared.name,
        branch: recorded.source.branch || declared.branch,
        subdir: recorded.source.subdir || '',
        version: !adopted && catalogMatch &&
          catalogMatch.repo.url.toLowerCase() === declared.url.toLowerCase() &&
          (catalogMatch.repo.defaultBranch || 'main') === (recorded.source.branch || declared.branch) &&
          (catalogMatch.repo.subdir || '') === (recorded.source.subdir || '') ? catalogMatch.latest?.version || '' : '',
        commitSha: ''
      };
      forcePatchHighRisk = recorded.type === 'patch';
    } else if (catalogMatch) {
      const declaredRepo = parseGitHubUrl(catalogMatch.repo.url);
      if (`${declaredRepo.owner}/${declaredRepo.name}`.toLowerCase() !==
          `${catalogMatch.repo.owner}/${catalogMatch.repo.name}`.toLowerCase()) {
        throw new Error('目录声明的 GitHub 仓库与实际安装来源不一致');
      }
      sourceMeta = {
        type: 'catalog',
        id: catalogMatch.id,
        name: catalogMatch.name,
        repoUrl: declaredRepo.url,
        owner: catalogMatch.repo.owner,
        repoName: catalogMatch.repo.name,
        branch: catalogMatch.repo.defaultBranch || 'main',
        subdir: catalogMatch.repo.subdir ?? '',
        version: catalogMatch.latest?.version || '',
        commitSha: ''
      };
      forcePatchHighRisk = catalogMatch.type === 'patch' || catalogMatch.category === 'theme-patch';
      if (catalogMatch.verifiedInstall !== undefined) {
        verifiedCommit = verifiedCatalogCommit(catalogMatch);
        if (!verifiedCommit) throw new Error('目录条目的安装核验记录无效');
      }
    } else {
      const parsed = parseGitHubUrl(source);
      const input = String(source).trim();
      const urlParts = new URL(/^https?:\/\//i.test(input) ? input : parsed.url)
        .pathname.split('/').filter(Boolean);
      useDefaultBranch = !['tree', 'blob'].includes(urlParts[2]);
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

    if (!sourceMeta.subdir &&
        (`${sourceMeta.owner}/${sourceMeta.repoName}`).toLowerCase() === officialMarketRepository) {
      return { officialRelease: await checkOfficialMarketRelease({ fetchImpl, signal }) };
    }

    if (!isRepositorySubdir(sourceMeta.subdir)) {
      throw new Error('Unsafe repository subdirectory');
    }
    const stagingDir = path.resolve(extractedDir, sourceMeta.subdir);
    const relativeStage = path.relative(extractedDir, stagingDir);
    if (sourceMeta.subdir && (!relativeStage || relativeStage === '..' ||
        relativeStage.startsWith(`..${path.sep}`) || path.isAbsolute(relativeStage))) {
      throw new Error('Repository subdirectory escapes installation staging');
    }
    const manifestFingerprint = expectedUpdateTarget
      ? await verifyUpdateInstallation(recorded, p, sourceMeta, expectedUpdateTarget) : undefined;
    const settings = await loadSettings();
    let commit = null;
    let files = null;
    let downloadedViaFastSubdir = false;
    if (!archiveBuffer) {
      commit = await resolvePackageCommit(
        verifiedCommit ? { ...sourceMeta, branch: verifiedCommit } : sourceMeta,
        { token: settings.githubToken, fetchImpl, useDefaultBranch, signal }
      );
      if (verifiedCommit && commit.sha !== verifiedCommit) throw new Error('安装来源与目录核验的提交不一致');
      if (!verifiedCommit) sourceMeta.branch = commit.branch;
      sourceMeta.commitSha = commit.sha;
      if (checkForUpdate && recorded?.source?.installedCommitSha === commit.sha &&
          recorded.source.installedVersion && await targetDirectoryExists(recorded.targetPath)) {
        installedOwner({ records }, sourceMeta, recorded.targetPath);
        const { version } = await readInstalledVersion(recorded.targetPath, jobId);
        if (version === recorded.source.installedVersion &&
            (!expectedUpdateTarget || expectedUpdateTarget === updateTargetKey(sourceMeta, commit.sha, version) ||
              expectedUpdateTarget === updateTargetKey(sourceMeta, '', version))) {
          return { latestInstalledVersion: version };
        }
      }
      await checkpoint('reading-tree');
      files = await readPackageTree(commit, sourceMeta.subdir);
      await checkpoint('downloading');
      downloadedViaFastSubdir = await tryDownloadPackageFiles(sourceMeta, commit, files, stagingDir, fetchImpl, {
        signal, onProgress: (progress) => checkpoint('downloading', progress)
      });
    }
    if (!downloadedViaFastSubdir) {
      await fs.rm(extractedDir, { recursive: true, force: true });
      const tarball = archiveBuffer || (await fetchWithFallback(
        `https://codeload.github.com/${sourceMeta.owner}/${sourceMeta.repoName}/tar.gz/${commit.sha}`,
        { expect: 'archive', timeoutMs: sourceMeta.subdir ? 35000 : 20000, directOnly: true, fetchImpl, signal,
          onProgress: (progress) => checkpoint('downloading', progress) }
      )).buffer;
      await checkpoint('extracting');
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
    await checkpoint('verifying');
    if (files) {
      const { restoredLineEndings } = await verifyPackageFiles(stagingDir, files, {
        allowArchiveCrlf: !downloadedViaFastSubdir
      });
      console.error(`[agy-market] verified package job=${jobId} commit=${commit.sha} files=${files.size} restoredLineEndings=${restoredLineEndings}`);
    }

    await checkpoint('scanning');
    const preScan = await scanDirectory(stagingDir, { forcePatchHighRisk, forInstall: true });
    await checkpoint('converting');
    const conversionReport = await convertIfNeeded(stagingDir, preScan.sourceFormat);
    await checkpoint('scanning');
    const scanReport = conversionReport
      ? await scanDirectory(stagingDir, { forcePatchHighRisk })
      : preScan;
    if (restoreTarget && scanReport.detectedType !== restoreTarget.type) throw new Error('备份声明类型与固定提交的实际扩展类型不一致');
    console.error(`[agy-market] scanned package job=${jobId} type=${scanReport.detectedType} format=${scanReport.sourceFormat} risk=${scanReport.riskLevel} findings=${scanReport.findings.length}`);

    const topLevelEntries =
      scanReport.sourceFormat === 'patch-script' && !sourceMeta.subdir
        ? await fs
            .readdir(stagingDir, { withFileTypes: true })
            .then((list) => list.slice(0, 15).map((e) => (e.isDirectory() ? `${e.name}/` : e.name)))
            .catch(() => [])
        : [];

    const blockInstallScripts = settings.blockInstallScripts !== false;
    scanReport.blockInstallScripts = blockInstallScripts;

    await checkpoint('validating');
    const hostValidation =
      validateHostCli && scanReport.detectedType === 'plugin'
        ? await validateWithAgyCli(stagingDir)
        : { ran: false, valid: null, output: '' };

    const state = await loadInstalledState();
    await checkpoint('comparing');
    const existing = Object.hasOwn(state.records || {}, sourceMeta.id) ? state.records[sourceMeta.id] : null;
    if (restoreTarget && existing && !sameBackupSource(restoreTarget, existing)) throw new Error('备份目标与本机安装记录不一致，请重新预览');
    let { dirName, targetPath } = await resolveTargetDir(
      scanReport.detectedType,
      stagingDir,
      sourceMeta.name
    );
    if (restoreTarget && !existing) {
      dirName = restoreTarget.installDirName;
      targetPath = path.join(path.dirname(targetPath), dirName);
    }
    if (existing) {
      if (!isInsideAllowedExtensionRoot(existing.targetPath)) {
        throw new Error('升级后的扩展类型或安装目录与原记录不一致');
      }
      targetPath = existing.targetPath;
      dirName = path.basename(targetPath);
    }
    const existingRecord = installedOwner(state, sourceMeta, targetPath);
    const targetExistsOnDisk = await targetDirectoryExists(targetPath);
    const hasUnmanagedConflict = !existingRecord && targetExistsOnDisk;
    const packageInventory = await marketUpdatePackageInventory(stagingDir);
    if (blockInstallScripts) {
      for (const relative of scanReport.capabilities?.installScripts || []) {
        packageInventory.files[relative + '.blocked'] = packageInventory.files[relative];
        delete packageInventory.files[relative];
      }
    }
    const localFiles = targetExistsOnDisk
      ? await planExtensionFiles(targetPath, packageInventory, existingRecord?.packageInventory)
      : null;
    const baselineReport = targetExistsOnDisk ? await scanDirectory(targetPath, { forcePatchHighRisk }) : null;
    // Older adoption records used the plugins directory type even for native MCP or Skill layouts.
    const matchesLegacyAdoption = isAdoptedRecord(existingRecord) && existingRecord.type === 'plugin' &&
      ['mcp', 'skill'].includes(scanReport.detectedType) && baselineReport?.detectedType === scanReport.detectedType;
    if (existingRecord && existingRecord.type !== scanReport.detectedType && !matchesLegacyAdoption) {
      throw new Error('升级后的扩展类型或安装目录与原记录不一致');
    }

    const incomingManifestVersion = await readExtensionVersionFromDir(stagingDir);
    const genericBranchSet = new Set(['main', 'master', 'local', '']);
    const resolvedTargetVersion = incomingManifestVersion || (!genericBranchSet.has(sourceMeta.version) ? sourceMeta.version : '') || sourceMeta.branch || 'main';
    if (expectedUpdateTarget &&
        expectedUpdateTarget !== updateTargetKey(sourceMeta, sourceMeta.commitSha, resolvedTargetVersion) &&
        expectedUpdateTarget !== updateTargetKey(sourceMeta, '', resolvedTargetVersion)) {
      throw new Error('AGY_UPDATE_TARGET_CHANGED: 上游目标有变化，请重新检查更新');
    }
    sourceMeta.version = resolvedTargetVersion;

    const isAlreadyInstalled = Boolean(existingRecord || targetExistsOnDisk);
    const { version: diskVersion, invalid: installedManifestInvalid } = targetExistsOnDisk
      ? await readInstalledVersion(targetPath, jobId)
      : { version: '', invalid: false };
    const currentVersion = diskVersion || existingRecord?.source?.installedVersion || '';
    const currentCommitSha = existingRecord ? installedCommit(existingRecord, diskVersion) : '';

    let whatChanged = { source: 'none', title: '', summary: '' };
    if (commit && isAlreadyInstalled) {
      whatChanged = await fetchWhatChanged(sourceMeta.owner, sourceMeta.repoName, {
        branch: commit.sha,
        currentCommitSha,
        targetCommitSha: commit.sha,
        targetTag: !sourceMeta.subdir && catalogMatch?.latest?.commitSha === commit.sha ? catalogMatch.latest.tag || '' : '',
        token: settings.githubToken,
        fetchImpl,
        signal
      });
    }

    const targetCommitSha = sourceMeta.commitSha || '';
    const direction = isAlreadyInstalled
      ? updateDirection(currentVersion, incomingManifestVersion, currentCommitSha, targetCommitSha,
        whatChanged.history ?? (commit?.parents?.some(parent => parent.sha === currentCommitSha) ? 'ahead' : undefined))
      : 'new-install';
    const directionReview = isAlreadyInstalled && needsDirectionReview(direction);
    let updateStatus = !isAlreadyInstalled ? 'new-install' : direction === 'current' ? 'up-to-date'
      : direction === 'unknown' && !targetCommitSha ? 'reinstall' : 'update-available';

    const riskDiff = computeRiskDiff(scanReport, baselineReport);
    const requiresManualReview = isAlreadyInstalled &&
      (directionReview || localFiles?.requiresReview || installedManifestInvalid || !baselineReport || compareRiskLevel(scanReport.riskLevel, baselineReport.riskLevel) > 0 ||
        scanReport.requiresCoverageReview ||
        Object.values(riskDiff.addedCapabilities).some((entries) => entries.length > 0));
    if (updateStatus === 'up-to-date' && requiresManualReview) updateStatus = 'reinstall';

    const updateComparison = {
      isAlreadyInstalled,
      status: updateStatus,
      direction, directionReview,
      currentVersion: currentVersion || (currentCommitSha ? currentCommitSha.slice(0, 7) : ''),
      currentCommitSha,
      targetVersion: resolvedTargetVersion,
      targetCommitSha,
      publishedAt: commit?.date || catalogMatch?.latest?.publishedAt || '',
      whatChanged,
      riskDiff,
      requiresManualReview
    };

    const job = {
      format: INSTALL_JOB_FORMAT,
      installedFingerprint: installationFingerprint(existingRecord),
      diskVersion,
      jobId,
      ...(expectedUpdateTarget ? { expectedUpdateTarget, manifestFingerprint } : {}),
      jobRoot,
      stagingDir,
      stagingDigest: await packageDigest(stagingDir),
      sourceMeta,
      conversionReport,
      localFiles,
      scanReport,
      hostValidation,
      blockInstallScripts,
      installDirName: dirName,
      targetPath,
      hasUnmanagedConflict,
      updateComparison,
      matchesLegacyAdoption,
      createdAt: Date.now()
    };
    await checkpoint('prepared');
    await fs.writeFile(path.join(jobRoot, '.job.json'), JSON.stringify(job), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    pendingJobs.set(jobId, job);

    return {
      jobId,
      id: sourceMeta.id,
      detectedType: scanReport.detectedType,
      installDirName: dirName,
      targetPath,
      hasUnmanagedConflict,
      updateComparison,
      conversionReport,
      localFiles,
      hostValidation,
      topLevelEntries,
      scanReport
    };
  } catch (err) {
    if (err.code === 'AGY_WORKSPACE_ROOT') {
      console.error(`[agy-market] rejected workspace root job=${jobId} code=${err.code}`);
    }
    await fs.rm(jobRoot, { recursive: true, force: true }).catch((cleanupError) => {
      console.error('[agy-market] preparation cleanup failed', { jobId, error: cleanupError.message });
    });
    throw err;
  }
}

async function loadPendingJob(jobId) {
  if (typeof jobId !== 'string' || !/^job_[a-z0-9_]+$/i.test(jobId)) return null;
  const inMemory = pendingJobs.get(jobId);
  if (inMemory) return inMemory;
  const jobRoot = path.join(getMarketPaths().tmpDir, jobId);
  let raw;
  try {
    raw = await fs.readFile(path.join(jobRoot, '.job.json'), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const parsed = JSON.parse(raw);
  if (parsed?.format !== INSTALL_JOB_FORMAT || parsed.jobId !== jobId ||
      parsed.jobRoot !== jobRoot || !isRepositorySubdir(parsed.sourceMeta?.subdir) ||
      parsed.stagingDir !== path.join(jobRoot, 'extracted', parsed.sourceMeta.subdir) ||
      typeof parsed.stagingDigest !== 'string' || !/^[a-f0-9]{64}$/.test(parsed.stagingDigest) ||
      !parsed.scanReport || typeof parsed.targetPath !== 'string') {
    return null;
  }
  pendingJobs.set(jobId, parsed);
  return parsed;
}

export function installCommit(args) {
  return withInstallStateLock(() => commitPreparedInstall(args));
}

export async function validateInstallCommit({ jobId, acceptRisk = false, acceptCoverageReview = false,
  acceptUpdateReview = false, conflictPolicy = 'abort', verifyStaging = false }) {
  const job = await loadPendingJob(jobId);
  if (!job) throw new Error('安装任务不存在、已过期或需要按新校验流程重新扫描');
  if (job.expectedUpdateTarget && await isUpdateSkipped(job.sourceMeta.id, job.expectedUpdateTarget)) {
    throw new Error('该更新已跳过，请先恢复提醒后再更新');
  }
  if (job.scanReport.requiresExplicitRiskAck && acceptRisk !== true) {
    throw new Error('高风险扩展必须勾选明确风险确认（acceptRisk=true）后方可安装');
  }
  if (job.scanReport.requiresCoverageReview && acceptCoverageReview !== true) {
    throw new Error('扫描覆盖有限，请打开安全体检并确认未检查的内容后继续');
  }
  if (!['abort', 'backup-and-overwrite'].includes(conflictPolicy)) throw new Error('无效的安装冲突策略');
  if (job.hasUnmanagedConflict && conflictPolicy !== 'backup-and-overwrite') {
    throw new Error('目标目录已存在手动安装的扩展，请选择备份后覆盖或取消安装');
  }
  if (job.updateComparison?.requiresManualReview && acceptUpdateReview !== true) {
    throw new Error('风险、扫描覆盖、启动声明或本地文件保留需要审核，请打开安全体检确认更新');
  }
  if (verifyStaging && await packageDigest(job.stagingDir) !== job.stagingDigest) {
    throw new Error('安装暂存完整性校验失败，请重新下载并扫描');
  }
  return job;
}

async function commitPreparedInstall({
  jobId,
  acceptRisk = false,
  acceptCoverageReview = false,
  acceptUpdateReview = false,
  conflictPolicy = 'abort', // 'abort' | 'backup-and-overwrite'
  snapshotPaths = []
}) {
  const job = await validateInstallCommit({ jobId, acceptRisk, acceptCoverageReview, acceptUpdateReview, conflictPolicy });

  activeInstallJob = jobId;
  const stageCommitDir = path.join(job.jobRoot, 'commit-stage');
  let cleanupPath = '';
  let stateCommitted = false;
  let targetReplaced = false;
  let backupExistingPath = '';
  let extensionUpdate = null;
  let updatingExisting = false;
  let stagedSnapshot = null;
  const quarantinedScripts = [];

  function requireConflictApproval(hasUnmanagedConflict) {
    if (!hasUnmanagedConflict || conflictPolicy === 'backup-and-overwrite') return;
    throw new Error(
      `目标目录已存在手动安装的扩展（${job.targetPath}），请选择备份后覆盖或取消安装`
    );
  }

  try {
    const preflightState = await loadInstalledState();
    const preflightOwner = installedOwner(preflightState, job.sourceMeta, job.targetPath);
    const preflightExists = await targetDirectoryExists(job.targetPath);
    await reconcileExtensionUpdate(job.targetPath, preflightState.records);
    const local = job.expectedUpdateTarget ? await localManifest(preflightOwner, getMarketPaths()) : null;
    const diskVersion = local ? local.version : preflightExists ? (await readInstalledVersion(job.targetPath, jobId)).version : '';
    if (job.installedFingerprint !== installationFingerprint(preflightOwner) || job.diskVersion !== diskVersion ||
        job.manifestFingerprint !== local?.manifestFingerprint || localSourceProblem(local, job.sourceMeta.repoUrl)) {
      console.error('[agy-market:install] Stale preview', { jobId, id: job.sourceMeta.id });
      throw new Error('安装记录或本机版本已变更，请重新扫描后确认');
    }
    requireConflictApproval(!preflightOwner && preflightExists);
    if (job.updateComparison?.requiresManualReview && acceptUpdateReview !== true) {
      throw new Error('风险、扫描覆盖、启动声明或本地文件保留需要审核，请打开安全体检确认更新');
    }

    cleanupPath = job.jobRoot;
    await fs.rm(stageCommitDir, { recursive: true, force: true });
    await copyDirRecursive(job.stagingDir, stageCommitDir);
    if (await packageDigest(stageCommitDir) !== job.stagingDigest) {
      throw new Error('安装暂存完整性校验失败，请重新下载并扫描');
    }

    if (job.blockInstallScripts !== false) {
      for (const rel of job.scanReport?.capabilities?.installScripts || []) {
        const absScript = path.resolve(stageCommitDir, rel);
        if (!absScript.startsWith(stageCommitDir + path.sep)) {
          throw new Error('待隔离脚本超出安装暂存目录');
        }
        await fs.rename(absScript, `${absScript}.blocked`);
        quarantinedScripts.push(rel);
      }
    }

    const cleanPaths = Array.isArray(snapshotPaths) ? snapshotPaths.map((p) => String(p || '').trim()).filter(Boolean) : [];
    if (cleanPaths.length > 0) {
      try {
        stagedSnapshot = await stagePatchSnapshot(job.sourceMeta.id, cleanPaths);
      } catch (error) {
        cleanupPath = stageCommitDir;
        throw error;
      }
    }
    const state = await loadInstalledState();
    const owner = installedOwner(state, job.sourceMeta, job.targetPath);
    const targetExists = await targetDirectoryExists(job.targetPath);
    const hasUnmanagedConflict = targetExists && !owner;
    requireConflictApproval(hasUnmanagedConflict);
    const incomingType = job.scanReport.detectedType;
    if (owner && owner.type !== incomingType && !(job.matchesLegacyAdoption && isAdoptedRecord(owner) && owner.type === 'plugin')) {
      throw new Error('纳管记录的扩展类型已变更，请重新扫描');
    }
    if (job.matchesLegacyAdoption &&
        (!owner || !targetExists || (await detectExtensionStructure(job.targetPath)).detectedType !== incomingType)) {
      throw new Error('本地扩展的结构已变更，请重新扫描');
    }
    await fs.mkdir(path.dirname(job.targetPath), { recursive: true });
    const packageInventory = await marketUpdatePackageInventory(stageCommitDir);
    if (targetExists) {
      updatingExisting = true;
      extensionUpdate = await prepareExtensionUpdate({
        targetPath: job.targetPath, source: stageCommitDir, jobId, extensionId: job.sourceMeta.id, rename: renameWithRetry,
        previousInventory: owner?.packageInventory, previousRecord: owner, localFiles: job.localFiles
      });
      await extensionUpdate.apply();
    } else {
      await moveStagedPackage(stageCommitDir, job.targetPath);
      targetReplaced = true;
    }

    let createdSnapshotId = null;
    if (stagedSnapshot) {
      try {
        const snap = await stagedSnapshot.publish();
        createdSnapshotId = snap.snapshotId;
        stagedSnapshot = null;
      } catch (error) {
        cleanupPath = stageCommitDir;
        throw error;
      }
    }

    const now = new Date().toISOString();
    const scanCaps = job.scanReport?.capabilities || {};
    const installedCapabilities = [
      ...(scanCaps.hooks?.length ? ['hooks'] : []),
      ...(scanCaps.mcpServers?.length ? ['mcp'] : []),
      ...(scanCaps.sidecars?.length ? ['sidecar'] : []),
      ...(scanCaps.installScripts?.length || scanCaps.npmLifecycleHooks?.length ? ['install-script'] : [])
    ];
    state.records[job.sourceMeta.id] = {
      id: job.sourceMeta.id,
      installDirName: job.installDirName,
      targetPath: job.targetPath,
      type: job.scanReport.detectedType,
      source: {
        type: isAdoptedRecord(owner) ? owner.source.type : job.sourceMeta.type,
        repoUrl: job.sourceMeta.repoUrl,
        branch: job.sourceMeta.branch,
        subdir: job.sourceMeta.subdir,
        installedVersion: job.sourceMeta.version,
        installedCommitSha: job.sourceMeta.commitSha,
        ...(isAdoptedRecord(owner) ? { binding: owner.source.binding, catalogId: owner.source.catalogId } : {})
      },
      convertedFrom: job.conversionReport?.sourceFormat || null,
      lastScanRisk: job.scanReport.riskLevel,
      installedCapabilities,
      packageInventory,
      snapshotId: createdSnapshotId || state.records[job.sourceMeta.id]?.snapshotId || null,
      ...(owner?.adoptedAt ? { adoptedAt: owner.adoptedAt } : {}),
      installedAt: state.records[job.sourceMeta.id]?.installedAt || now,
      updatedAt: now,
      lastInstallJobId: jobId,
      ...(extensionUpdate ? { lastUpdateJobId: jobId } : {})
    };
    await saveInstalledState(state);
    stateCommitted = true;

    if (extensionUpdate) {
      backupExistingPath = await extensionUpdate.commit(state.records[job.sourceMeta.id]);
      await retainExtensionBackups(job.targetPath, job.sourceMeta.id);
    }

    let activationGuide;
    try {
      activationGuide = await buildActivationGuide(job.scanReport.detectedType, job.installDirName, job.targetPath);
    } catch (error) {
      console.error('[agy-market] installed extension inspection failed', { jobId, targetPath: job.targetPath, error: error.message });
      activationGuide = { mode: 'inspection-failed', status: 'inspection-failed',
        message: '扩展文件已安装，加载状态检查失败：' + error.message, error: error.message };
    }
    if (backupExistingPath) activationGuide.backupPath = backupExistingPath;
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
      backupExistingPath,
      activationGuide
    };
  } catch (err) {
    if (!stateCommitted) {
      try {
        if (extensionUpdate) await extensionUpdate.rollback();
        if (targetReplaced) await removeWithRetry(job.targetPath);
      } catch (rollbackError) {
        cleanupPath = job.jobRoot;
        console.error('[agy-market:extension-update] Rollback failed', { jobId, error: err, rollbackError });
        throw new AggregateError([err, rollbackError], '安装失败且回滚未完成：' + rollbackError.message);
      }
      if (updatingExisting && err.relativePath && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) {
        cleanupPath = stageCommitDir;
        console.error('[agy-market:extension-update] File replacement blocked', {
          jobId, targetPath: job.targetPath, relativePath: err.relativePath, code: err.code
        });
        throw Object.assign(new Error('AGY_INSTALL_TARGET_BUSY: file=' + err.relativePath, { cause: err }), {
          code: 'AGY_INSTALL_TARGET_BUSY'
        });
      }
    }
    throw err;
  } finally {
    if (stagedSnapshot) {
      await stagedSnapshot.discard().catch((error) => {
        console.error('[agy-market] uncommitted snapshot cleanup failed', { jobId, code: error.code });
      });
    }
    if (cleanupPath) {
      if (cleanupPath === job.jobRoot) pendingJobs.delete(jobId);
      await fs.rm(cleanupPath, { recursive: true, force: true }).catch((err) => {
        console.error('[agy-market] install staging cleanup failed', { jobId, cleanupPath, code: err.code });
      });
    }
    activeInstallJob = null;
  }
}

export async function installCancel(jobId) {
  if (typeof jobId !== 'string' || !/^job_[a-z0-9_]+$/i.test(jobId)) return { cleaned: false };
  if (activeInstallJob === jobId) throw new Error('安装任务正在提交');
  pendingJobs.delete(jobId);
  await fs.rm(path.join(getMarketPaths().tmpDir, jobId), { recursive: true, force: true });
  return { cleaned: true };
}

function getExtensionRoots() {
  const p = getMarketPaths();
  return [p.geminiPluginsDir, p.geminiSkillsDir, p.agentsSkillsDir, p.geminiSidecarsDir, p.patchesDir];
}

function isInsideAllowedExtensionRoot(targetPath) {
  return getExtensionRoots().some((root) => {
    const relative = path.relative(root, targetPath);
    return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  });
}

async function bindSource(state, item, candidate, branch) {
  const record = state.records?.[item.id];
  if (!record || !isAdoptedRecord(record) || hasConfirmedAdoptedSource(record) ||
      !sameResolvedPath(record.targetPath, item.targetPath) || !await targetDirectoryExists(item.targetPath)) {
    throw new Error('扩展纳管记录已变更，请刷新后重新确认来源');
  }
  record.source = {
    catalogId: candidate.catalogId, repoUrl: candidate.repoUrl, subdir: candidate.subdir,
    branch, type: candidate.catalogId ? 'catalog-adopted' : 'github-adopted',
    binding: 'confirmed', installedVersion: item.version || 'local', installedCommitSha: ''
  };
  record.updatedAt = new Date().toISOString();
}

export function adoptInstalledExtensions(args) {
  return withInstallStateLock(() => adoptExtensions(args));
}

async function adoptExtensions({ ids = null, adoptAll = false, confirmedSource, confirmedSources, fetchImpl } = {}) {
  const discovered = await listInstalledExtensions();
  if (confirmedSources !== undefined) {
    if (ids || adoptAll || confirmedSource !== undefined || !Array.isArray(confirmedSources) ||
        !confirmedSources.length || confirmedSources.length > 500) throw new Error('来源确认列表无效');
    const eligible = new Map(discovered.filter(item => item.managed && item.existsOnDisk && !item.isSelfHost)
      .map(item => [item.id, item]));
    const state = await loadInstalledState();
    const confirmedIds = [];
    for (const selected of confirmedSources) {
      const item = eligible.get(selected?.id);
      const candidate = item?.suggestedSource;
      if (!candidate?.branch || selected.installationFingerprint !== item.installationFingerprint ||
          ['catalogId', 'repoUrl', 'branch', 'subdir'].some(key => selected[key] !== candidate[key])) {
        throw new Error('更新来源已变更或不可确认，请刷新列表后重新核对：' + (selected?.id || ''));
      }
      await bindSource(state, item, candidate, candidate.branch);
      confirmedIds.push(item.id);
      eligible.delete(item.id);
    }
    await saveInstalledState(state);
    console.error('[agy-market] confirmed update sources', { count: confirmedIds.length });
    return { confirmedIds };
  }
  if (confirmedSource !== undefined) {
    if (adoptAll || !Array.isArray(ids) || ids.length !== 1) {
      throw new Error('必须单独确认每个扩展的更新来源');
    }
    const item = discovered.find((entry) => entry.id === ids[0] && entry.managed && entry.existsOnDisk);
    const candidate = item?.suggestedSource;
    if (!candidate || item.isSelfHost || !confirmedSource ||
        confirmedSource.installationFingerprint !== item.installationFingerprint ||
        confirmedSource.catalogId !== candidate.catalogId || confirmedSource.repoUrl !== candidate.repoUrl ||
        confirmedSource.subdir !== candidate.subdir) {
      throw new Error('更新来源已变更或不可确认，请刷新已安装列表并重新核对');
    }
    let branch = candidate.branch;
    if (!branch) {
      const { owner, name } = parseGitHubUrl(candidate.repoUrl);
      const { githubToken } = await loadSettings();
      const resolved = await resolvePackageCommit({ owner, repoName: name }, { token: githubToken, useDefaultBranch: true, fetchImpl });
      branch = resolved.branch;
      if (confirmedSource.branch === '') return { confirmed: false, source: { ...candidate, branch } };
    }
    if (confirmedSource.branch !== branch) {
      throw new Error('更新分支已变更，请刷新已安装列表并重新核对');
    }
    const state = await loadInstalledState();
    await bindSource(state, item, candidate, branch);
    await saveInstalledState(state);
    console.error('[agy-market] confirmed update source for adopted extension', item.id);
    return { confirmed: true, id: item.id };
  }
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

    const recordId = item.id;

    const scanReport = await scanDirectory(item.targetPath);
    const type = item.type === 'plugin' && ['mcp', 'skill'].includes(scanReport.detectedType) && scanReport.sourceFormat !== 'mcp-repo'
      ? scanReport.detectedType : item.type;

    const scanCaps = scanReport.capabilities || {};
    const installedCapabilities = [
      ...(scanCaps.hooks?.length ? ['hooks'] : []),
      ...(scanCaps.mcpServers?.length ? ['mcp'] : []),
      ...(scanCaps.sidecars?.length ? ['sidecar'] : []),
      ...(scanCaps.installScripts?.length || scanCaps.npmLifecycleHooks?.length ? ['install-script'] : [])
    ];

    state.records[recordId] = {
      id: recordId,
      installDirName: item.installDirName,
      targetPath: item.targetPath,
      type,
      source: {
        type: 'local-adopted',
        repoUrl: '',
        branch: '',
        subdir: '',
        installedVersion: item.version || 'local',
        installedCommitSha: ''
      },
      convertedFrom: null,
      lastScanRisk: scanReport.riskLevel,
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

export function uninstallItem(args) {
  return withInstallStateLock(() => uninstallRecordedItem(args));
}

async function uninstallRecordedItem({ id, restoreSnapshot = false, forceRestore = false }) {
  const state = await loadInstalledState();
  const records = state.records || {};
  const record = Object.hasOwn(records, id) ? records[id] : null;
  if (!record) {
    throw new Error(`未找到由 AGY Market 纳管的安装记录: ${id}`);
  }
  if (typeof record.targetPath !== 'string' || !path.isAbsolute(record.targetPath) || typeof record.installDirName !== 'string') {
    throw new Error('卸载记录缺少有效的扩展目录');
  }
  const target = path.resolve(record.targetPath);
  const targetName = path.basename(target);
  if (record.installDirName.toLowerCase() === 'agy-market' || targetName.toLowerCase() === 'agy-market') {
    throw new Error('不能在 AGY Market 界面内卸载正在运行 Market 自身的扩展本体。');
  }
  const parent = path.dirname(target);
  const namesMatch = process.platform === 'win32'
    ? targetName.toLowerCase() === record.installDirName.toLowerCase() : targetName === record.installDirName;
  if (!namesMatch || !getExtensionRoots().some((root) => sameResolvedPath(parent, root))) {
    throw new Error('安全策略拦截：该目录超出允许管理的扩展根路径范围。');
  }
  if (Object.values(records).some((other) => other !== record && sameResolvedPath(other.targetPath, target))) {
    throw new Error('多个安装记录指向同一扩展目录，请检查纳管记录后再卸载');
  }

  let quarantine;
  let staged = false;
  await reconcileExtensionUpdate(target, records);
  try {
    if (await targetDirectoryExists(target)) {
      quarantine = await fs.mkdtemp(path.join(parent, UNINSTALL_STAGING_PREFIX));
      if (!await targetDirectoryExists(quarantine) || !await targetDirectoryExists(target)) {
        throw new Error('扩展目录在卸载准备期间发生变化');
      }
      await renameWithRetry(target, path.join(quarantine, 'payload'));
      staged = true;
    }
    delete records[id];
    await saveInstalledState(state);
  } catch (error) {
    if (quarantine) {
      try {
        if (!await targetDirectoryExists(quarantine)) throw new Error('卸载暂存目录已不存在');
        if (staged) {
          if (await targetDirectoryExists(target)) throw new Error('原扩展目录已被占用');
          await renameWithRetry(path.join(quarantine, 'payload'), target);
        }
        await fs.rmdir(quarantine);
      } catch (rollbackError) {
        console.error('[agy-market] uninstall rollback failed', id, rollbackError.message);
        throw new AggregateError([error, rollbackError],
          `卸载失败（${error.message}），无法完整回滚（${rollbackError.message}）。请核对原目录和暂存路径 ${quarantine}`);
      }
    }
    throw error;
  }

  let cleanupWarning = null;
  if (quarantine) {
    try {
      if (await targetDirectoryExists(quarantine)) await removeWithRetry(quarantine);
    } catch (error) {
      console.error('[agy-market] uninstall cleanup failed', id, error.message);
      cleanupWarning = { path: quarantine, error: error.message };
    }
  }
  let snapshotRestoreResult = null;
  if (restoreSnapshot && record.snapshotId) {
    try {
      snapshotRestoreResult = await restorePatchSnapshot(record.snapshotId, { force: forceRestore === true });
    } catch (err) {
      snapshotRestoreResult = { restored: false, error: err.message };
    }
  }

  let message = '已卸载并清理目录。若该插件包含 MCP 或 Sidecar，请重启 Antigravity 释放残留进程。';
  if (snapshotRestoreResult?.restored) {
    message = `已卸载扩展并同步无损还原安装前快照（恢复 ${snapshotRestoreResult.restoredCount} 个文件）。`;
  } else if (snapshotRestoreResult && !snapshotRestoreResult.restored) {
    message = snapshotRestoreResult.error
      ? `已卸载扩展，快照还原失败：${snapshotRestoreResult.error}`
      : '已卸载扩展，快照还原需要核对目标状态。可在「设置与备份」查看冲突。';
  } else if (record.snapshotId) {
    message += ` 关联快照 ${record.snapshotId} 已保留在「设置与备份」中。`;
  }
  if (cleanupWarning) message += ` 扩展已移出原目录，暂存文件清理失败：${cleanupWarning.path}。`;

  return {
    success: true,
    id,
    removedPath: target,
    snapshotId: record.snapshotId || null,
    snapshotRestoreResult,
    ...(cleanupWarning ? { cleanupWarning } : {}),
    activationGuide: {
      mode: 'restart-if-needed',
      message
    }
  };
}
