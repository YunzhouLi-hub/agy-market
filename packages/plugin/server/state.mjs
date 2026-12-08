import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseWebDavUrl } from './outbound.mjs';

export const UNINSTALL_STAGING_PREFIX = '.agy-uninstall-';
export const EXTENSION_UPDATE_STORAGE_DIR = '.agy-extension-updates';
export const UPDATE_CHECK_INTERVAL_HOURS = Object.freeze([1, 3, 6, 12, 24]);
const pendingSettingsWrites = new Map();

export function getHomeDir() {
  return process.env.AGY_MARKET_HOME_OVERRIDE || os.homedir();
}

export function getMarketPaths() {
  const home = getHomeDir();
  const root = path.join(home, '.agy-market');
  const geminiConfig = path.join(home, '.gemini', 'config');
  return {
    root,
    settingsFile: path.join(root, 'settings.json'),
    installedFile: path.join(root, 'installed.json'),
    updateResultsFile: path.join(root, 'update-check-results.json'),
    annotationsFile: path.join(root, 'extension-annotations.json'),
    cacheDir: path.join(root, 'cache'),
    catalogCacheFile: path.join(root, 'cache', 'catalog.json'),
    catalogMetaFile: path.join(root, 'cache', 'catalog.meta.json'),
    assetsCacheDir: path.join(root, 'cache', 'assets'),
    snapshotsDir: path.join(root, 'snapshots'),
    patchesDir: path.join(root, 'patches'),
    tmpDir: path.join(root, 'tmp'),
    // Antigravity target directories (NEVER write config.json!)
    geminiConfigDir: geminiConfig,
    geminiPluginsDir: path.join(geminiConfig, 'plugins'),
    geminiSkillsDir: path.join(geminiConfig, 'skills'),
    agentsSkillsDir: path.join(home, '.agents', 'skills'),
    geminiSidecarsDir: path.join(geminiConfig, 'sidecars')
  };
}

export const DEFAULT_SETTINGS = {
  schemaVersion: '1.0.0',
  language: 'zh-CN',
  theme: 'dark',
  savedIds: [],
  activeThemeId: '',
  blockInstallScripts: true,
  autoCheckUpdates: false,
  updateCheckIntervalHours: 6,
  autoInstallMarketUpdates: false,
  backupRetentionCount: 3,
  routeOrder: ['proxy', 'direct', 'mirror'],
  proxyPrefix: '',
  mirrors: [
    'https://ghfast.top/',
    'https://ghproxy.net/'
  ],
  githubToken: '',
  gistId: '',
  webdavUrl: '',
  webdavUser: '',
  catalogUrl:
    process.env.AGY_MARKET_CATALOG_URL ||
    'https://github.com/YunzhouLi-hub/agy-market/releases/download/catalog-latest/catalog.json'
};

export async function ensureMarketDirs() {
  const p = getMarketPaths();
  await Promise.all([
    fs.mkdir(p.root, { recursive: true }),
    fs.mkdir(p.cacheDir, { recursive: true }),
    fs.mkdir(p.assetsCacheDir, { recursive: true }),
    fs.mkdir(p.snapshotsDir, { recursive: true }),
    fs.mkdir(p.patchesDir, { recursive: true }),
    fs.mkdir(p.tmpDir, { recursive: true })
  ]);
  return p;
}

export async function atomicWriteJson(filePath, data, { beforeReplace } = {}) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    if (beforeReplace) await beforeReplace();
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    try {
      await fs.rm(tmpPath, { force: true });
    } catch (cleanupError) {
      console.error('[agy-market] state write cleanup failed', cleanupError.code);
    }
    throw err;
  }
}

export async function readJsonSafe(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}

export async function loadSettings() {
  const p = await ensureMarketDirs();
  const saved = await readJsonSafe(p.settingsFile, {});
  return { ...DEFAULT_SETTINGS, ...saved };
}

export function publicSettings({ githubToken, webdavUrl, ...settings }) {
  const result = { ...settings, hasGitHubToken: Boolean(githubToken), webdavUrl: '', webdavUrlNeedsReview: false };
  if (webdavUrl) {
    try {
      result.webdavUrl = parseWebDavUrl(webdavUrl).href;
    } catch {
      result.webdavUrlNeedsReview = true;
    }
  }
  return result;
}

export async function saveSettings(patch) {
  const p = await ensureMarketDirs();
  const write = async () => {
    const current = await readJsonSafe(p.settingsFile, {});
    const next = { ...DEFAULT_SETTINGS, ...current, ...patch, schemaVersion: '1.0.0' };
    await atomicWriteJson(p.settingsFile, next);
    return next;
  };
  const previous = pendingSettingsWrites.get(p.settingsFile);
  // A failed write is reported to its caller. Later settings changes can still proceed.
  const pending = previous ? previous.then(write, write) : write();
  pendingSettingsWrites.set(p.settingsFile, pending);
  try {
    return await pending;
  } finally {
    if (pendingSettingsWrites.get(p.settingsFile) === pending) pendingSettingsWrites.delete(p.settingsFile);
  }
}

export async function loadInstalledState() {
  const p = await ensureMarketDirs();
  return readJsonSafe(p.installedFile, {
    schemaVersion: '1.0.0',
    records: {}
  });
}

export function isAdoptedRecord(record) {
  return ['local-adopted', 'catalog-adopted', 'github-adopted'].includes(record?.source?.type);
}

export function hasConfirmedAdoptedSource(record) {
  return record?.source?.binding === 'confirmed' && Boolean(record.source.repoUrl);
}

export async function saveInstalledState(state) {
  const p = await ensureMarketDirs();
  await atomicWriteJson(p.installedFile, {
    schemaVersion: '1.0.0',
    records: state.records || {}
  });
}

export async function cleanupStaleTmpDirs(maxAgeMs = 60 * 60 * 1000) {
  const protectedJobIds = new Set(typeof maxAgeMs === 'object' ? maxAgeMs.protectedJobIds || [] : []);
  if (typeof maxAgeMs === 'object') maxAgeMs = maxAgeMs.maxAgeMs ?? 60 * 60 * 1000;
  const p = await ensureMarketDirs();
  const now = Date.now();
  try {
    const entries = await fs.readdir(p.tmpDir, { withFileTypes: true });
    for (const entry of entries) {
      if (protectedJobIds.has(entry.name)) continue;
      const full = path.join(p.tmpDir, entry.name);
      try {
        const stat = await fs.stat(full);
        if (now - stat.mtimeMs > maxAgeMs) {
          await fs.rm(full, { recursive: true, force: true });
        }
      } catch {
        // ignore transient cleanup errors
      }
    }
  } catch {
    // ignore
  }
}
