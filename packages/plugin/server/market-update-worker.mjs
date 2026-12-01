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

export async function readMarketUpdateJson(file) {
  let stat;
  try {
    stat = await fs.lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Invalid AGY Market update file: ' + file);
  return JSON.parse(await fs.readFile(file, 'utf8'));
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

async function validateJobDir(jobDir) {
  if (path.basename(jobDir) !== 'pending' || path.basename(path.dirname(jobDir)) !== MARKET_UPDATE_DIR) {
    throw new Error('Invalid AGY Market update staging directory');
  }
  await assertMarketUpdateDir(jobDir);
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

export async function applyMarketSelfUpdate(jobDir, { rename = fs.rename } = {}) {
  await validateJobDir(jobDir);
  const root = path.dirname(jobDir);
  const target = path.join(path.dirname(root), 'agy-market');
  const candidate = path.join(jobDir, 'agy-market');
  const stateFile = path.join(jobDir, 'state.json');
  const state = await readMarketUpdateJson(stateFile);
  if (state?.status !== 'queued' || !versionPattern.test(state.version) || !versionPattern.test(state.installedVersion)) {
    throw new Error('AGY Market update is not ready to install');
  }
  const backupPath = path.join(root, 'backup-' + state.installedVersion + '-' + randomUUID());
  const lastResult = path.join(root, 'result.json');
  const details = { version: state.version };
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

async function runWorker(jobDir) {
  await validateJobDir(jobDir);
  const state = await readMarketUpdateJson(path.join(jobDir, 'state.json'));
  if (state?.status !== 'queued' || !Number.isSafeInteger(state.ownerPid) || state.ownerPid < 1) {
    throw new Error('Invalid AGY Market update request');
  }
  await writeMarketUpdateJson(path.join(jobDir, 'worker.json'), { pid: process.pid });
  console.info('[agy-market:self-update] Waiting for service', state.ownerPid, 'before installing', state.version);
  const deadline = Date.now() + MAX_SHUTDOWN_WAIT_MS;
  while (marketUpdateProcessAlive(state.ownerPid)) {
    if (Date.now() >= deadline) {
      const result = { status: 'failed', version: state.version, error: 'Timed out waiting for the AGY Market service to stop' };
      await writeMarketUpdateJson(path.join(path.dirname(jobDir), 'result.json'), result);
      console.error('[agy-market:self-update]', result.error);
      await clearMarketUpdateJob(jobDir, result);
      return;
    }
    await delay(350);
  }
  await applyMarketSelfUpdate(jobDir);
}

if (process.argv[1] && sameMarketPath(path.resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  runWorker(path.dirname(fileURLToPath(import.meta.url))).catch((error) => {
    console.error('[agy-market:self-update] Worker stopped:', error);
    process.exitCode = 1;
  });
}
