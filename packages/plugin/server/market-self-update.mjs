import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  assertMarketUpdateDir,
  clearMarketUpdateJob,
  getMarketUpdatePaths,
  inspectAbandonedFileUpdate,
  marketUpdateDecisionPath,
  marketUpdatePackageDigest,
  marketUpdateProcessAlive,
  marketUpdateWorkerPath,
  readMarketManifest,
  readMarketUpdateJson,
  writeMarketUpdateJson
} from './market-update-worker.mjs';
import { fetchWithFallback } from './network.mjs';
import { releaseConfig } from './release-config.mjs';
import { downloadSignedPackage } from './release-channels.mjs';
import { checkOfficialMarketRelease, recordMarketPackageFailure, withVerifiedMarketRelease } from './market-release.mjs';
import { getMarketPaths, loadSettings } from './state.mjs';
import { safeExtractZip } from './tar.mjs';
import { OFFICIAL_MARKET_REPOSITORY } from './update-policy.mjs';

const RELEASES = 'https://github.com/' + OFFICIAL_MARKET_REPOSITORY + '/releases/download';
const RUNNING_ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');
const WORKER = new URL('./market-update-worker.mjs', import.meta.url);
const activeJobs = new Map();
const REQUIRED_PACKAGE_FILES = [
  'server/mcp-supervisor.mjs',
  'server/index.mjs', 'server/runtime.mjs', 'server/market-update-worker.mjs', 'web/dist/app.html', 'mcp_config.json',
  'vendor/shared/src/index.mjs', 'vendor/registry-data/catalog.json'
];

async function updatePaths(options) {
  const runningRoot = path.resolve(options.runningRoot || RUNNING_ROOT);
  const configuredPluginsDir = path.resolve(options.pluginsDir || getMarketPaths().geminiPluginsDir);
  return getMarketUpdatePaths(runningRoot, configuredPluginsDir);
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
  if (!state) {
    const directory = await fs.stat(paths.jobDir).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!directory) return (await readMarketUpdateJson(paths.resultFile)) || { status: 'idle' };
    if (Date.now() - directory.mtimeMs < 30000) return { status: 'preparing' };
  }
  const { status, error, version, backupPath, jobId } = state || {};
  if (status === 'release-changed') return { status, version, jobId, release: state.release };
  if (status === 'failed' && backupPath) {
    const verified = await inspectAbandonedFileUpdate(paths, state);
    if (verified) return verified;
  }
  if (['failed', 'installed', 'cancelled'].includes(status)) return { status, error, version, backupPath, jobId };
  const worker = await readMarketUpdateJson(marketUpdateWorkerPath(paths.jobDir, jobId));
  const ownerMayBePreparing = jobId ? state.ready !== true : !worker;
  if (marketUpdateProcessAlive(worker?.pid) || (ownerMayBePreparing && marketUpdateProcessAlive(state?.ownerPid))) {
    const active = activeJobs.get(paths.jobDir);
    const progress = status === 'preparing' && active?.id === jobId ? active?.progress : undefined;
    const canCancel = status === 'preparing'
      ? !!active?.cancellable && active.id === jobId
      : status === 'queued' && state.ready === true && !!worker;
    return { status, version, jobId, canCancel, ...(progress ? { progress } : {}) };
  }
  // The worker publishes its result before atomically retiring the job directory.
  // A reader may have captured queued state just before that retirement.
  const completed = await readMarketUpdateJson(paths.resultFile);
  if (jobId && completed?.jobId === jobId && completed.version === version &&
      ['cancelled', 'installed', 'failed'].includes(completed.status)) return completed;
  const verified = await inspectAbandonedFileUpdate(paths, state);
  if (verified) return verified;
  return {
    status: 'interrupted', version, backupPath, jobId,
    error: 'The AGY Market update process stopped before reporting a result'
  };
}

export async function getMarketUpdateStatus(options = {}) {
  const paths = await updatePaths(options);
  if (!paths) return { status: 'unsupported' };
  return readStatus(paths);
}

export async function cancelMarketSelfUpdate({ jobId } = {}, options = {}) {
  const paths = await updatePaths(options);
  if (!paths) throw new Error('In-app update supports the installed global AGY Market plugin');
  const decision = marketUpdateDecisionPath(paths.jobDir, jobId);
  const state = await readStatus(paths);
  if (state.jobId !== jobId) throw new Error('The AGY Market update job changed; check its current status');
  if (state.status === 'cancelled') return state;
  if (!state.canCancel) throw new Error('The AGY Market update can no longer be cancelled');

  if (state.status === 'preparing') {
    const active = activeJobs.get(paths.jobDir);
    if (active?.id !== jobId || !active.cancellable) throw new Error('The AGY Market update is changing stages; try again');
    active.controller.abort(new Error('AGY Market update cancelled'));
    return active.promise;
  }

  try {
    await fs.mkdir(decision, { mode: 0o700 });
  } catch (error) {
    if (!['EEXIST', 'ENOENT'].includes(error.code)) throw error;
    const latest = await readStatus(paths);
    if (latest.jobId === jobId && latest.status === 'cancelled') return latest;
    throw new Error('The AGY Market update is already being cancelled or has started installing', { cause: error });
  }
  try {
    await writeMarketUpdateJson(path.join(decision, 'cancel.json'), { jobId });
  } catch (error) {
    await fs.rmdir(decision).catch((cleanupError) => {
      console.error('[agy-market:self-update] Could not release the cancellation decision', jobId, cleanupError);
    });
    throw error;
  }
  console.info('[agy-market:self-update] Requested cancellation', state.version, jobId);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const latest = await readStatus(paths);
    if (latest.jobId === jobId && latest.status === 'cancelled') return latest;
    if (latest.jobId !== jobId || latest.status !== 'queued') break;
    await delay(100);
  }
  throw new Error('The update worker did not confirm cancellation; check the current update status');
}

async function downloadPackage({ latestVersion: version, taggedSha256: sha256, manifest }, fetchImpl, signal, reportProgress) {
  if (!sha256) throw new Error('Missing verified SHA-256 for AGY Market v' + version);
  const tag = 'v' + version;
  const filename = 'agy-market-' + tag + '.zip';
  const base = RELEASES + '/' + tag;
  const options = { directOnly: true, redirectOrigins: ['https://release-assets.githubusercontent.com'], fetchImpl, signal };
  const { data: zip } = await fetchWithFallback(base + '/' + filename, {
    ...options, expect: 'archive', timeoutMs: 40000, maxBytes: 64 * 1024 * 1024,
    onProgress: (bytes) => reportProgress({ phase: 'downloading', ...bytes })
  });
  reportProgress({ phase: 'verifying' });
  if ((manifest && zip.length !== manifest.size) || createHash('sha256').update(zip).digest('hex') !== sha256) {
    throw Object.assign(new Error('Official AGY Market ZIP failed SHA-256 verification (invalid-zip-sha256)'), {
      code: 'invalid-zip-sha256'
    });
  }
  return zip;
}

async function downloadVerifiedPackage(release, jobDir, options, report) {
  try {
    return releaseConfig.publicKey
      ? await downloadSignedPackage(release, releaseConfig, jobDir, options, report)
      : await downloadPackage(release, options.fetchImpl, options.signal, report);
  } catch (error) {
    if (error.code !== 'invalid-zip-sha256') throw error;
    try {
      await recordMarketPackageFailure(release);
    } catch (cacheError) {
      throw new AggregateError([error, cacheError], error.message + ' · ' + cacheError.message);
    }
    throw error;
  }
}

async function launchUpdateWorker(jobDir, jobId) {
  const script = path.join(jobDir, 'market-update-worker.mjs');
  await fs.copyFile(WORKER, script);
  const root = path.dirname(jobDir);
  const log = await fs.open(path.join(root, 'worker.log'), 'a', 0o600);
  try {
    const child = spawn(process.execPath, [script, jobId], {
      cwd: path.dirname(root), detached: true, windowsHide: true,
      stdio: ['ignore', log.fd, log.fd]
    });
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    });
    const deadline = Date.now() + 5000;
    while ((await readMarketUpdateJson(marketUpdateWorkerPath(jobDir, jobId)))?.pid !== child.pid) {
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
    const retryable = (['interrupted', 'failed'].includes(state.status) && !state.backupPath) ||
      ['installed', 'cancelled', 'release-changed'].includes(state.status);
    if (!retryable) throw new Error(state.error || 'An AGY Market update is already pending');

    // Only one caller may replace an abandoned staging directory.
    const recovery = path.join(jobDir, 'recovery');
    await fs.mkdir(recovery, { mode: 0o700 });
    let decision;
    try {
      if (state.status === 'interrupted' && state.jobId) {
        const lock = marketUpdateDecisionPath(jobDir, state.jobId);
        try {
          // A worker registering after the first status read must also claim this decision.
          await fs.mkdir(lock, { mode: 0o700 });
          decision = lock;
        } catch (lockError) {
          if (lockError.code !== 'EEXIST') throw lockError;
        }
      }
      const current = await readStatus(paths);
      if (current.status !== state.status || current.jobId !== state.jobId || current.version !== state.version) {
        if (decision) await fs.rmdir(decision);
        await fs.rmdir(recovery);
        throw new Error('The AGY Market update job changed during retry');
      }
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
  const { root, jobDir } = paths;
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  await assertMarketUpdateDir(root);
  const existing = await claimJob(paths, expectedVersion);
  if (existing) return existing;

  const job = { id: randomUUID(), controller: new AbortController(), cancellable: true };
  activeJobs.set(jobDir, job);
  job.promise = prepareMarketUpdate(paths, expectedVersion, automatic, options, job);
  return job.promise;
}

async function prepareMarketUpdate({ target, jobDir, resultFile }, expectedVersion, automatic, options, job) {
  const { id: jobId, controller: { signal } } = job;
  const ownerPid = process.pid;
  const stateFile = path.join(jobDir, 'state.json');
  try {
    await writeMarketUpdateJson(stateFile, { status: 'preparing', ownerPid, version: expectedVersion, jobId });
    if (automatic) {
      const lastResult = await readMarketUpdateJson(resultFile);
      if (lastResult?.status === 'cancelled' && lastResult.version === expectedVersion) {
        job.cancellable = false;
        await clearMarketUpdateJob(jobDir, { ...lastResult, jobId });
        return lastResult;
      }
    }
    const { version: installedVersion } = await readMarketManifest(target);
    const release = await checkOfficialMarketRelease({
      fetchImpl: options.fetchImpl, manifestPath: path.join(target, 'plugin.json'), requireAvailable: true, expectedVersion, signal
    });
    if (release.status !== 'update-available' || release.latestVersion !== expectedVersion) {
      signal.throwIfAborted();
      job.cancellable = false;
      const result = { status: 'release-changed', version: expectedVersion, jobId, release };
      console.info('[agy-market:self-update] Release selection changed', expectedVersion, release.latestVersion, release.status, jobId);
      await writeMarketUpdateJson(resultFile, result);
      await clearMarketUpdateJob(jobDir, result);
      return result;
    }
    console.error('[agy-market:self-update] Downloading official release', expectedVersion);
    let startedAt;
    const report = progress => {
      if (!startedAt || job.progress?.source !== progress.source) startedAt = Date.now();
      const elapsed = Date.now() - startedAt;
      const bytesPerSecond = elapsed >= 500 && progress.receivedBytes ? Math.round(progress.receivedBytes * 1000 / elapsed) : 0;
      job.progress = bytesPerSecond ? { ...progress, bytesPerSecond } : progress;
    };
    const zip = await downloadVerifiedPackage(release, jobDir, { signal, fetchImpl: options.fetchImpl }, report);
    signal.throwIfAborted();
    await safeExtractZip(zip, jobDir, { stripComponents: 0, subdir: 'agy-market', maxBytes: 128 * 1024 * 1024, maxFiles: 1500 });
    const candidate = path.join(jobDir, 'agy-market');
    if (releaseConfig.publicKey) {
      const config = await fs.readFile(path.join(candidate, 'server', 'release-config.mjs'), 'utf8');
      const pinned = /^export const releaseConfig = Object\.freeze\((\{.+\})\);\s*$/.exec(config);
      if (!pinned || JSON.parse(pinned[1]).publicKey !== releaseConfig.publicKey) {
        throw new Error('Release signing key changed');
      }
    }
    if ((await readMarketManifest(candidate)).version !== expectedVersion) {
      throw new Error('Official ZIP manifest version does not match the selected release');
    }
    for (const file of REQUIRED_PACKAGE_FILES) {
      const stat = await fs.stat(path.join(candidate, file));
      if (!stat.isFile() || !stat.size) throw new Error('Invalid official package file: ' + file);
    }
    const packageDigest = await marketUpdatePackageDigest(candidate);
    await withVerifiedMarketRelease(release, zip.length, signal, async () => {
      job.cancellable = false;
      const queued = { status: 'queued', ownerPid, installedVersion, version: expectedVersion, packageDigest, jobId };
      await writeMarketUpdateJson(stateFile, queued);
      await (options.launchWorker || launchUpdateWorker)(jobDir, jobId);
      await writeMarketUpdateJson(stateFile, { ...queued, ready: true });
    });
    console.error('[agy-market:self-update] Verified and queued', expectedVersion);
    const hot = process.argv[2] === '--agy-market-runtime' && !options.launchWorker;
    return { status: 'queued', version: expectedVersion, jobId, canCancel: !hot && !options.launchWorker,
      ...(hot ? { activation: 'hot' } : {}) };
  } catch (error) {
    job.cancellable = false;
    const current = await readMarketUpdateJson(stateFile);
    if (current && current.jobId !== jobId) {
      console.error('[agy-market:self-update] Preparation lost ownership of the staging directory', jobId, error);
      throw error;
    }
    const cancelled = signal.aborted && error === signal.reason;
    const result = { status: cancelled ? 'cancelled' : 'failed', version: expectedVersion, jobId };
    if (cancelled) console.info('[agy-market:self-update] Cancelled preparation', expectedVersion, jobId);
    else {
      console.error('[agy-market:self-update] Preparation failed', expectedVersion, jobId, error);
      result.error = error.message;
    }
    await writeMarketUpdateJson(resultFile, result);
    await clearMarketUpdateJob(jobDir, result);
    if (cancelled) return result;
    throw error;
  } finally {
    if (activeJobs.get(jobDir) === job) activeJobs.delete(jobDir);
  }
}
