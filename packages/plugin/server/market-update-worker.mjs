import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// Copied next to the staged package so it can run independently of the active plugin.
export const MARKET_UPDATE_DIR = '.agy-market-self-update';
const MARKET_REPOSITORY = 'https://github.com/yunzhouli-hub/agy-market';
const MAX_SHUTDOWN_WAIT_MS = 24 * 60 * 60 * 1000;
const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

export function sameMarketPath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export async function assertMarketUpdateDir(dir) {
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !sameMarketPath(await fs.realpath(dir), dir)) {
    throw new Error('AGY Market update requires a regular directory: ' + dir);
  }
}

export async function getMarketUpdatePaths(runningRoot, configuredPluginsDir, { starting = false } = {}) {
  if (!sameMarketPath(path.basename(runningRoot), 'agy-market')) return null;
  const home = path.resolve(configuredPluginsDir, '../../..');
  // Canonicalize the home prefix for Windows 8.3 aliases. Reject redirects below it.
  const pluginsDir = path.join(await fs.realpath(home), path.relative(home, configuredPluginsDir));
  const target = path.join(pluginsDir, 'agy-market');
  if (starting) {
    // The entry point may have started just before the previous directory was renamed.
    if (!sameMarketPath(runningRoot, target) &&
        !sameMarketPath(runningRoot, path.join(configuredPluginsDir, 'agy-market'))) return null;
  } else if (!sameMarketPath(await fs.realpath(runningRoot), target)) {
    return null;
  }
  await assertMarketUpdateDir(pluginsDir);
  if (!starting) await assertMarketUpdateDir(target);
  const root = path.join(pluginsDir, MARKET_UPDATE_DIR);
  return { target, root, jobDir: path.join(root, 'pending'), resultFile: path.join(root, 'result.json') };
}

export async function readMarketUpdateJson(file) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Invalid AGY Market update file: ' + file);
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function writeMarketUpdateJson(file, data) {
  const temporary = file + '.' + randomUUID();
  await fs.writeFile(temporary, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.unlink(temporary).catch((cleanupError) => {
      console.error('[agy-market:self-update] Could not clean state file:', cleanupError.message);
    });
    throw error;
  }
}

export async function readMarketManifest(root) {
  const manifest = await readMarketUpdateJson(path.join(root, 'plugin.json'));
  if (manifest?.name !== 'agy-market' || !versionPattern.test(manifest.version) ||
      String(manifest.repository).toLowerCase() !== MARKET_REPOSITORY) {
    throw new Error('Invalid AGY Market package manifest');
  }
  return manifest;
}

export async function marketUpdatePackageDigest(root) {
  const digest = createHash('sha256');
  async function walk(directory) {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const filename = path.join(directory, entry.name);
      const relative = path.relative(root, filename);
      if (entry.isDirectory()) {
        digest.update(JSON.stringify(['dir', relative]));
        await walk(filename);
      } else if (entry.isFile()) {
        const hash = createHash('sha256').update(await fs.readFile(filename)).digest('hex');
        digest.update(JSON.stringify(['file', relative, hash]));
      } else {
        throw new Error('Unsupported staged package entry: ' + relative);
      }
    }
  }
  await walk(root);
  return digest.digest('hex');
}

export function marketUpdateProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

export function marketUpdateDecisionPath(jobDir, jobId) {
  if (typeof jobId !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(jobId)) {
    throw new Error('Invalid AGY Market update job ID');
  }
  return path.join(jobDir, 'decision-' + jobId);
}

export function marketUpdateWorkerPath(jobDir, jobId) {
  return jobId ? marketUpdateDecisionPath(jobDir, jobId) + '.worker.json' : path.join(jobDir, 'worker.json');
}

async function validateJobDir(jobDir) {
  if (path.basename(jobDir) !== 'pending' || path.basename(path.dirname(jobDir)) !== MARKET_UPDATE_DIR) {
    throw new Error('Invalid AGY Market update staging directory');
  }
  await assertMarketUpdateDir(jobDir);
}

export async function finishMarketUpdateBeforeStart(runningRoot, pluginsDir) {
  const paths = await getMarketUpdatePaths(runningRoot, pluginsDir, { starting: true });
  if (!paths) return;
  const { target, root, jobDir } = paths;
  try {
    await assertMarketUpdateDir(root);
    await validateJobDir(jobDir);
  } catch (error) {
    if (error.code === 'ENOENT') return assertMarketUpdateDir(target);
    throw error;
  }

  const stateFile = path.join(jobDir, 'state.json');
  const deadline = Date.now() + 20000;
  let waiting = false;
  for (;;) {
    let state;
    let worker;
    try {
      state = await readMarketUpdateJson(stateFile);
      if (!['queued', 'applying'].includes(state?.status)) break;
      worker = await readMarketUpdateJson(marketUpdateWorkerPath(jobDir, state.jobId));
    } catch (error) {
      await assertMarketUpdateDir(target);
      console.error('[agy-market:self-update] Could not read pending update at MCP startup', error);
      return;
    }
    const launching = !!state.jobId && state.ready !== true && marketUpdateProcessAlive(state.ownerPid);
    if (!marketUpdateProcessAlive(worker?.pid) && !launching) {
      console.error('[agy-market:self-update] Staged update has no running installer; retry from AGY Market', state.version);
      break;
    }
    if (!waiting) {
      console.error('[agy-market:self-update] Checking activation before loading MCP service', state.version);
      const relativeCwd = path.relative(target, process.cwd());
      if (!path.isAbsolute(relativeCwd) && relativeCwd !== '..' && !relativeCwd.startsWith('..' + path.sep)) {
        process.chdir(path.dirname(target));
      }
      waiting = true;
    }
    if (Date.now() >= deadline) throw new Error('AGY Market update did not finish during MCP service startup; see the update log');
    await delay(100);
  }
  await assertMarketUpdateDir(target);
}

async function moveCurrentInstall(rename, target, backupPath) {
  const deadline = Date.now() + 12000;
  for (;;) {
    try {
      await rename(target, backupPath);
      return;
    } catch (error) {
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(error.code) || Date.now() >= deadline) throw error;
      console.warn('[agy-market:self-update] Waiting for the installation directory to unlock', error.code);
      await delay(650);
    }
  }
}

export async function applyMarketSelfUpdate(jobDir, { rename = fs.rename, expectedJobId } = {}) {
  await validateJobDir(jobDir);
  const root = path.dirname(jobDir);
  const target = path.join(path.dirname(root), 'agy-market');
  const candidate = path.join(jobDir, 'agy-market');
  const stateFile = path.join(jobDir, 'state.json');
  const state = await readMarketUpdateJson(stateFile);
  if (state?.status !== 'queued' || !versionPattern.test(state.version) || !versionPattern.test(state.installedVersion) ||
      (expectedJobId && state.jobId !== expectedJobId)) {
    throw new Error('AGY Market update is not ready to install');
  }
  const backupPath = path.join(root, 'backup-' + state.installedVersion + '-' + randomUUID());
  const lastResult = path.join(root, 'result.json');
  const details = { version: state.version, jobId: state.jobId };
  let moved = false;
  let result;

  try {
    await assertMarketUpdateDir(target);
    await assertMarketUpdateDir(candidate);
    if ((await readMarketManifest(target)).version !== state.installedVersion ||
        (await readMarketManifest(candidate)).version !== state.version) {
      throw new Error('AGY Market versions changed before installation');
    }
    if (await marketUpdatePackageDigest(candidate) !== state.packageDigest) {
      throw new Error('Staged AGY Market package failed its integrity check');
    }
    await writeMarketUpdateJson(stateFile, { ...state, status: 'applying', backupPath });
    console.info('[agy-market:self-update] Activating', state.version, 'with backup at', backupPath);
    await moveCurrentInstall(rename, target, backupPath);
    moved = true;
    await rename(candidate, target);
    result = { status: 'installed', ...details, backupPath };
  } catch (error) {
    result = { status: 'failed', ...details, error: error.message };
    if (moved) {
      try {
        await rename(backupPath, target);
        console.info('[agy-market:self-update] Restored', state.installedVersion);
      } catch (rollbackError) {
        result = { ...result, backupPath, error: error.message + '; rollback failed: ' + rollbackError.message };
      }
    }
  }

  await writeMarketUpdateJson(lastResult, result);
  if (result.status === 'failed') console.error('[agy-market:self-update] Installation failed', result);
  else console.info('[agy-market:self-update] Installed', result);
  if (result.status === 'failed' && result.backupPath) {
    await writeMarketUpdateJson(stateFile, result);
  } else {
    await clearMarketUpdateJob(jobDir, result);
  }
  return result;
}

export async function clearMarketUpdateJob(jobDir, result) {
  try {
    await fs.rm(jobDir, { recursive: true, force: true });
  } catch (error) {
    console.error('[agy-market:self-update] Could not remove staging directory:', error.message);
    await writeMarketUpdateJson(path.join(jobDir, 'state.json'), result);
  }
}

async function runWorker(jobDir, expectedJobId) {
  await validateJobDir(jobDir);
  const stateFile = path.join(jobDir, 'state.json');
  const state = await readMarketUpdateJson(stateFile);
  if (state?.status !== 'queued' || !expectedJobId || state.jobId !== expectedJobId ||
      !Number.isSafeInteger(state.ownerPid) || state.ownerPid < 1) {
    throw new Error('Invalid AGY Market update request');
  }
  await writeMarketUpdateJson(marketUpdateWorkerPath(jobDir, state.jobId), { pid: process.pid });
  console.info('[agy-market:self-update] Waiting for service', state.ownerPid, 'before installing', state.version);
  const decision = marketUpdateDecisionPath(jobDir, state.jobId);
  const cancellation = path.join(decision, 'cancel.json');
  const isCurrent = async () => {
    const current = await readMarketUpdateJson(stateFile);
    return current?.jobId === state.jobId && current.status === 'queued';
  };
  const cancel = async () => {
    const result = { status: 'cancelled', version: state.version, jobId: state.jobId };
    console.info('[agy-market:self-update] Discarding verified update', state.version, state.jobId);
    await writeMarketUpdateJson(path.join(path.dirname(jobDir), 'result.json'), result);
    await clearMarketUpdateJob(jobDir, result);
  };
  const deadline = Date.now() + MAX_SHUTDOWN_WAIT_MS;
  while (marketUpdateProcessAlive(state.ownerPid)) {
    if (!await isCurrent()) {
      console.info('[agy-market:self-update] Staging job was replaced or removed', state.jobId);
      return;
    }
    if ((await readMarketUpdateJson(cancellation))?.jobId === state.jobId) return cancel();
    if (Date.now() >= deadline) {
      const result = { status: 'failed', version: state.version, jobId: state.jobId, error: 'Timed out waiting for the AGY Market service to stop' };
      await writeMarketUpdateJson(path.join(path.dirname(jobDir), 'result.json'), result);
      console.error('[agy-market:self-update]', result.error);
      await clearMarketUpdateJob(jobDir, result);
      return;
    }
    await delay(350);
  }
  const decisionDeadline = Date.now() + 1000;
  while (await isCurrent()) {
    // Cancellation, retry and activation share the same decision directory.
    const won = await fs.mkdir(decision, { mode: 0o700 }).then(() => true, (error) => {
      if (error.code !== 'EEXIST') throw error;
      return false;
    });
    if (won) return applyMarketSelfUpdate(jobDir, { expectedJobId: state.jobId });
    if ((await readMarketUpdateJson(cancellation))?.jobId === state.jobId) return cancel();
    if (Date.now() >= decisionDeadline) throw new Error('Another process took the update decision without confirming cancellation');
    await delay(50);
  }
}

if (process.argv[1] && sameMarketPath(path.resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  runWorker(path.dirname(fileURLToPath(import.meta.url)), process.argv[2]).catch((error) => {
    console.error('[agy-market:self-update] Worker stopped:', error);
    process.exitCode = 1;
  });
}
