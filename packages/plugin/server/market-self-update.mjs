import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  assertMarketUpdateDir,
  clearMarketUpdateJob,
  MARKET_UPDATE_DIR,
  marketUpdatePackageDigest,
  marketUpdateProcessAlive,
  readMarketManifest,
  readMarketUpdateJson,
  sameMarketPath,
  writeMarketUpdateJson
} from './market-update-worker.mjs';
import { fetchWithFallback } from './network.mjs';
import { getMarketPaths, loadSettings } from './state.mjs';
import { safeExtractZip } from './tar.mjs';
import { checkOfficialMarketRelease, OFFICIAL_MARKET_REPOSITORY } from './updater.mjs';

const RELEASES = 'https://github.com/' + OFFICIAL_MARKET_REPOSITORY + '/releases/download';
const RUNNING_ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');
const WORKER = new URL('./market-update-worker.mjs', import.meta.url);
const REQUIRED_PACKAGE_FILES = [
  'server/index.mjs', 'web/dist/app.html', 'mcp_config.json',
  'vendor/shared/src/index.mjs', 'vendor/registry-data/catalog.json'
];

async function updatePaths(options) {
  const runningRoot = path.resolve(options.runningRoot || RUNNING_ROOT);
  if (!sameMarketPath(path.basename(runningRoot), 'agy-market')) return null;
  const configuredPluginsDir = path.resolve(options.pluginsDir || getMarketPaths().geminiPluginsDir);
  const home = path.resolve(configuredPluginsDir, '../../..');
  // Windows can spell the user's home with an 8.3 alias. Canonicalize only that
  // prefix so redirects beneath the home directory still fail validation.
  const pluginsDir = path.join(await fs.realpath(home), path.relative(home, configuredPluginsDir));
  const target = path.join(pluginsDir, 'agy-market');
  if (!sameMarketPath(await fs.realpath(runningRoot), target)) return null;
  await assertMarketUpdateDir(pluginsDir);
  await assertMarketUpdateDir(target);
  const root = path.join(pluginsDir, MARKET_UPDATE_DIR);
  return { target, root, jobDir: path.join(root, 'pending'), resultFile: path.join(root, 'result.json') };
}

async function directoryPresent(dir) {
  try {
    await assertMarketUpdateDir(dir);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function readStatus(paths) {
  if (!await directoryPresent(paths.root)) return { status: 'idle' };
  if (!await directoryPresent(paths.jobDir)) return (await readMarketUpdateJson(paths.resultFile)) || { status: 'idle' };
  const state = await readMarketUpdateJson(path.join(paths.jobDir, 'state.json'));
  if (!state && Date.now() - (await fs.stat(paths.jobDir)).mtimeMs < 30000) return { status: 'preparing' };
  const { status, error, version, backupPath } = state || {};
  if (status === 'failed' || status === 'installed') return { status, error, version, backupPath };
  const worker = await readMarketUpdateJson(path.join(paths.jobDir, 'worker.json'));
  if (marketUpdateProcessAlive(worker?.pid ?? state?.ownerPid)) return { status, version };
  return {
    status: 'interrupted', version, backupPath,
    error: 'The AGY Market update process stopped before reporting a result'
  };
}

export async function getMarketUpdateStatus(options = {}) {
  const paths = await updatePaths(options);
  if (!paths) return { status: 'unsupported' };
  return readStatus(paths);
}

function checksumFor(file, checksums) {
  const matches = checksums.split(/\r?\n/).flatMap((line) => {
    const match = /^([a-f\d]{64})\s+\*?(\S+)\s*$/i.exec(line);
    return match?.[2] === file ? [match[1].toLowerCase()] : [];
  });
  if (matches.length !== 1) throw new Error('Official release has no unique SHA-256 checksum for ' + file);
  return matches[0];
}

async function downloadPackage(version, fetchImpl) {
  const tag = 'v' + version;
  const filename = 'agy-market-' + tag + '.zip';
  const base = RELEASES + '/' + tag;
  const options = { directOnly: true, redirectOrigins: ['https://release-assets.githubusercontent.com'], fetchImpl };
  const { data: checksums } = await fetchWithFallback(base + '/sha256sums.txt', {
    ...options, expect: 'text', timeoutMs: 8000, maxBytes: 64 * 1024
  });
  const expected = checksumFor(filename, checksums);
  const { data: zip } = await fetchWithFallback(base + '/' + filename, {
    ...options, expect: 'archive', timeoutMs: 40000, maxBytes: 64 * 1024 * 1024
  });
  if (createHash('sha256').update(zip).digest('hex') !== expected) {
    throw new Error('Official AGY Market ZIP failed SHA-256 verification');
  }
  return zip;
}

async function launchUpdateWorker(jobDir) {
  const script = path.join(jobDir, 'market-update-worker.mjs');
  await fs.copyFile(WORKER, script);
  const root = path.dirname(jobDir);
  const log = await fs.open(path.join(root, 'worker.log'), 'a', 0o600);
  try {
    const child = spawn(process.execPath, [script], {
      cwd: path.dirname(root), detached: true, windowsHide: true,
      stdio: ['ignore', log.fd, log.fd]
    });
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    });
    const deadline = Date.now() + 5000;
    while ((await readMarketUpdateJson(path.join(jobDir, 'worker.json')))?.pid !== child.pid) {
      if (child.exitCode !== null || child.signalCode !== null || Date.now() >= deadline) {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        throw new Error('AGY Market update worker did not start; see the update log');
      }
      await delay(50);
    }
    child.unref();
  } finally {
    await log.close();
  }
}

async function claimJob(paths, version) {
  const { jobDir } = paths;
  try {
    await fs.mkdir(jobDir, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const state = await readStatus(paths);
    if (state.status === 'queued' && state.version === version) return state;
    const retryable = (['interrupted', 'failed'].includes(state.status) && !state.backupPath) || state.status === 'installed';
    if (!retryable) throw new Error(state.error || 'An AGY Market update is already pending');

    // Only one caller may replace an abandoned staging directory.
    await fs.mkdir(path.join(jobDir, 'recovery'), { mode: 0o700 });
    try {
      await fs.rm(jobDir, { recursive: true, force: true });
    } catch (cleanupError) {
      console.error('[agy-market:self-update] Could not clear previous staging directory', cleanupError);
      throw cleanupError;
    }
    await fs.mkdir(jobDir, { mode: 0o700 });
    console.error('[agy-market:self-update] Cleared previous staging state', state.status, state.version);
  }
  return null;
}

export async function stageMarketSelfUpdate({ expectedVersion, automatic = false } = {}, options = {}) {
  if (typeof expectedVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(expectedVersion)) {
    throw new Error('Check the official AGY Market version before installing');
  }
  if (automatic && (await loadSettings()).autoInstallMarketUpdates !== true) {
    throw new Error('Automatic AGY Market installation is disabled');
  }
  const paths = await updatePaths(options);
  if (!paths) throw new Error('In-app update supports the installed global AGY Market plugin');
  const { target, root, jobDir, resultFile } = paths;
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  await assertMarketUpdateDir(root);

  const existing = await claimJob(paths, expectedVersion);
  if (existing) return existing;

  const ownerPid = process.pid;
  const stateFile = path.join(jobDir, 'state.json');
  try {
    await writeMarketUpdateJson(stateFile, { status: 'preparing', ownerPid, version: expectedVersion });
    const { version: installedVersion } = await readMarketManifest(target);
    const release = await checkOfficialMarketRelease({
      fetchImpl: options.fetchImpl, manifestPath: path.join(target, 'plugin.json'), requireAvailable: true
    });
    if (release.status !== 'update-available' || release.latestVersion !== expectedVersion) {
      throw new Error('AGY Market release changed; check for updates again');
    }
    console.error('[agy-market:self-update] Downloading official release', expectedVersion);
    const zip = await downloadPackage(expectedVersion, options.fetchImpl);
    await safeExtractZip(zip, jobDir, { stripComponents: 0, subdir: 'agy-market', maxBytes: 128 * 1024 * 1024, maxFiles: 1500 });
    const candidate = path.join(jobDir, 'agy-market');
    if ((await readMarketManifest(candidate)).version !== expectedVersion) {
      throw new Error('Official ZIP manifest version does not match the selected release');
    }
    for (const file of REQUIRED_PACKAGE_FILES) {
      const stat = await fs.stat(path.join(candidate, file));
      if (!stat.isFile() || !stat.size) throw new Error('Invalid official package file: ' + file);
    }
    const packageDigest = await marketUpdatePackageDigest(candidate);
    await writeMarketUpdateJson(stateFile, { status: 'queued', ownerPid, installedVersion, version: expectedVersion, packageDigest });
    await (options.launchWorker || launchUpdateWorker)(jobDir);
    console.error('[agy-market:self-update] Verified and queued', expectedVersion);
    return { status: 'queued', version: expectedVersion };
  } catch (error) {
    console.error('[agy-market:self-update] Preparation failed', expectedVersion, error);
    const failure = { status: 'failed', version: expectedVersion, error: error.message };
    await writeMarketUpdateJson(resultFile, failure);
    await clearMarketUpdateJob(jobDir, failure);
    throw error;
  }
}
