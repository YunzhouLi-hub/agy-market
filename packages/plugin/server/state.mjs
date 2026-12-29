import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { withStateLease } from './state-lease.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseWebDavUrl } from './outbound.mjs';

export const UNINSTALL_STAGING_PREFIX = '.agy-uninstall-';
export const EXTENSION_UPDATE_STORAGE_DIR = '.agy-extension-updates';
export const UPDATE_CHECK_INTERVAL_HOURS = Object.freeze([1, 3, 6, 12, 24]);
const pendingSettingsWrites = new Map();
const pendingReadmePreferences = new Map();
export const README_LANGUAGES = Object.freeze(['auto', 'zh-CN', 'en']);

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
  assetCacheMiB: 300,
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

export async function accessReadmePreference(id, language) {
  const root = path.join(getMarketPaths().root, 'readme-languages');
  const key = crypto.createHash('sha256').update(id).digest('hex');
  const file = path.join(root, key + '.json');
  const access = async () => {
    const value = language === undefined ? await readJsonSafe(file, 'auto') : language;
    if (!README_LANGUAGES.includes(value)) throw new Error('Invalid README language');
    if (language !== undefined) await atomicWriteJson(file, value);
    return { language: value };
  };
  const run = async () => {
    const start = Date.now();
    for (let attempt = 1; ; attempt++) {
      try {
        return await withStateLease('readme-language-' + key, access, { root });
      } catch (error) {
        if (error.code !== 'AGY_README_LANGUAGE_BUSY' || Date.now() - start >= 3000) {
          console.error('[agy-market:readme] Preference access failed', { key, attempt, error: error.message });
          throw error;
        }
        if (attempt === 1) console.error('[agy-market:readme] Waiting for preference lease', { key });
        await delay(Math.min(100, 10 * attempt));
      }
    }
  };
  const previous = pendingReadmePreferences.get(file);
  const pending = previous ? previous.then(run, run) : run();
  pendingReadmePreferences.set(file, pending);
  try {
    return await pending;
  } finally {
    if (pendingReadmePreferences.get(file) === pending) pendingReadmePreferences.delete(file);
  }
}

export async function loadSettings() {
  const p = await ensureMarketDirs();
  const saved = await readJsonSafe(p.settingsFile, {});
  return { ...DEFAULT_SETTINGS, ...saved };
}

export function publicSettings({ githubToken, webdavUrl, fieldRevisions, ...settings }) {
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

function changeFavorites(ids, change) {
  const action = change && Object.keys(change);
  if (!action || action.length !== 1 || !['add', 'remove'].includes(action[0])) throw new Error('收藏操作无效');
  const values = change[action[0]];
  if (!Array.isArray(values) || !values.length || !values.every(id => typeof id === 'string' && id.trim())) {
    throw new Error('收藏 ID 无效');
  }
  const result = new Set(ids);
  for (const id of values) {
    if (action[0] === 'add') result.add(id.trim());
    else result.delete(id.trim());
  }
  return [...result];
}

export async function saveSettings(patch, { favoriteChange, expectedRevision, expectedFieldRevisions = {} } = {}) {
  const p = await ensureMarketDirs();
  const persist = async () => {
    const current = await readJsonSafe(p.settingsFile, {});
    const keys = Object.keys(patch);
    if (favoriteChange !== undefined) keys.push('savedIds');
    for (const key of keys) {
      const revision = expectedFieldRevisions[key] ?? expectedRevision;
      if (revision === undefined) continue;
      const invalid = !Number.isSafeInteger(revision) || revision < 0 || revision > (current.settingsRevision ?? 0);
      const stale = (current.fieldRevisions?.[key] ?? 0) > revision;
      const changed = key === 'savedIds' && favoriteChange !== undefined || JSON.stringify(current[key]) !== JSON.stringify(patch[key]);
      if (invalid || (stale && changed)) {
        throw Object.assign(new Error('设置已被其他窗口修改，请重新加载后再保存'), { code: 'AGY_SETTINGS_CONFLICT' });
      }
    }
    const next = { ...DEFAULT_SETTINGS, ...current, ...patch, schemaVersion: '1.0.0',
      settingsRevision: (current.settingsRevision ?? 0) + 1 };
    if (favoriteChange !== undefined) {
      if (patch.savedIds !== undefined) throw new Error('收藏操作与完整列表不能同时提交');
      next.savedIds = changeFavorites(next.savedIds, favoriteChange);
    }
    next.fieldRevisions = { ...current.fieldRevisions };
    for (const key of keys) {
      if (JSON.stringify(current[key] ?? DEFAULT_SETTINGS[key]) !== JSON.stringify(next[key])) {
        next.fieldRevisions[key] = next.settingsRevision;
      }
    }
    await atomicWriteJson(p.settingsFile, next);
    return next;
  };
  const write = async () => {
    const start = Date.now();
    for (let attempt = 0; ; attempt++) {
      try {
        return await withStateLease('settings', persist, { root: p.root });
      } catch (error) {
        if (error.code !== 'AGY_SETTINGS_BUSY' || Date.now() - start >= 3000) {
          console.error('[agy-market:settings] Save failed', { pid: process.pid, code: error.code, elapsedMs: Date.now() - start });
          throw error;
        }
        if (!attempt) console.error('[agy-market:settings] Waiting for settings lease', { pid: process.pid });
        await delay(Math.min(100, 10 * (attempt + 1)));
      }
    }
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
