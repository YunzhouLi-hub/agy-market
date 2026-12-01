import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateCatalog } from '../../shared/src/index.mjs';
import { fetchWithFallback } from './network.mjs';
import { atomicWriteJson, ensureMarketDirs, loadSettings, readJsonSafe } from './state.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_CANDIDATES = [
  path.resolve(__dirname, '../vendor/registry-data/catalog.json'),
  path.resolve(__dirname, '../../registry/data/catalog.json')
];

let memoryCatalog = null;
let memoryCatalogHome = '';
let memoryCatalogUrl = '';
let bundledSeedCache = null;
const catalogRefreshes = new Map();
const repositoryMetadataCache = new Map();
const haystackCache = new WeakMap();
const OFFICIAL_CATALOG_URL = 'https://github.com/YunzhouLi-hub/agy-market/releases/download/catalog-latest/catalog.json';

function catalogHash(catalog) {
  return crypto.createHash('sha256').update(JSON.stringify(catalog)).digest('hex');
}

export const CATALOG_STALE_MS = 6 * 60 * 60 * 1000;

export function invalidateCatalogMemoryCache() {
  memoryCatalog = null;
  memoryCatalogHome = '';
  memoryCatalogUrl = '';
}

export function isCatalogStale(syncedAt, maxAgeMs = CATALOG_STALE_MS) {
  if (!syncedAt) return true;
  const ts = Date.parse(syncedAt);
  if (!Number.isFinite(ts)) return true;
  return Date.now() - ts > maxAgeMs;
}

export async function loadBundledSeedCatalog() {
  if (bundledSeedCache) return bundledSeedCache;
  for (const candidate of BUNDLED_CANDIDATES) {
    try {
      const raw = await fs.readFile(candidate, 'utf8');
      bundledSeedCache = JSON.parse(raw);
      return bundledSeedCache;
    } catch {
      // try next path
    }
  }
  return {
    schemaVersion: '1.0.0',
    generatedAt: new Date().toISOString(),
    itemCount: 0,
    items: []
  };
}

export async function getCatalog({ forceRefresh = false, preferLocal = false, fetchImpl } = {}) {
  const p = await ensureMarketDirs();
  const settings = await loadSettings();

  if (!forceRefresh && memoryCatalog && memoryCatalogHome === p.root && memoryCatalogUrl === settings.catalogUrl) {
    return { ...memoryCatalog, isStale: Boolean(memoryCatalog.staleWarning) || isCatalogStale(memoryCatalog.syncedAt) };
  }

  const meta = await readJsonSafe(p.catalogMetaFile, {});
  const storedCatalog = meta.catalogUrl === settings.catalogUrl && meta.sha256
    ? await readJsonSafe(p.catalogCacheFile, null)
    : null;
  const cached = storedCatalog && catalogHash(storedCatalog) === meta.sha256 ? storedCatalog : null;
  if (storedCatalog && !cached) console.error('[agy-market] cached catalog checksum mismatch');
  const bundled = !forceRefresh ? await loadBundledSeedCatalog() : null;

  const cachedTimestamp = meta.syncedAt || cached?.generatedAt || '';
  const cacheIsOlderThanBundled = Boolean(
    cached &&
    bundled?.items?.length > 0 &&
    String(bundled.generatedAt || '') > String(cachedTimestamp)
  );

  if (!forceRefresh && cached && !cacheIsOlderThanBundled) {
    const syncedAt = meta.syncedAt || cached.generatedAt;
    memoryCatalog = {
      catalog: cached,
      source: 'cache',
      syncedAt,
      isStale: isCatalogStale(syncedAt),
      staleWarning: ''
    };
    memoryCatalogHome = p.root;
    memoryCatalogUrl = settings.catalogUrl;
    return memoryCatalog;
  }

  // Fast instant path: return newer or initial bundled seed catalog immediately when local/startup prefers speed
  if (!forceRefresh && (preferLocal || cacheIsOlderThanBundled)) {
    const chosen = bundled || (await loadBundledSeedCatalog());
    memoryCatalog = {
      catalog: chosen,
      source: 'bundled-seed',
      syncedAt: chosen.generatedAt,
      isStale: isCatalogStale(chosen.generatedAt),
      staleWarning: ''
    };
    memoryCatalogHome = p.root;
    memoryCatalogUrl = settings.catalogUrl;
    return memoryCatalog;
  }

  const refreshKey = JSON.stringify([p.root, settings.catalogUrl]);
  if (catalogRefreshes.has(refreshKey)) return catalogRefreshes.get(refreshKey);
  const refresh = (async () => {
    try {
      const headers = {};
      if (meta.etag && !forceRefresh) headers['If-None-Match'] = meta.etag;
      const catalogUrl = new URL(settings.catalogUrl);
      const redirectOrigins = [catalogUrl.origin];
      if (catalogUrl.href === OFFICIAL_CATALOG_URL) redirectOrigins.push('https://release-assets.githubusercontent.com');
      const { data, sourceKey } = await fetchWithFallback(settings.catalogUrl, {
        expect: 'json',
        timeoutMs: 25000,
        headers,
        settings,
        directOnly: true,
        redirectOrigins,
        fetchImpl
      });
      const validation = validateCatalog(data);
      if (!validation.valid) {
        throw new Error(`Invalid remote catalog: ${validation.errors.join('; ')}`);
      }
      for (const item of data.items) delete item.localIconPath;
      await atomicWriteJson(p.catalogCacheFile, data);
      const syncedAt = new Date().toISOString();
      await atomicWriteJson(p.catalogMetaFile, {
        syncedAt,
        sourceKey,
        catalogUrl: settings.catalogUrl,
        sha256: catalogHash(data)
      });
      memoryCatalog = {
        catalog: data,
        source: 'remote',
        syncedAt,
        isStale: false,
        staleWarning: ''
      };
      memoryCatalogHome = p.root;
      memoryCatalogUrl = settings.catalogUrl;
      console.error('[agy-market:catalog] Index synced', data.itemCount, data.generatedAt);
      return memoryCatalog;
    } catch (err) {
      console.error(`[agy-market] catalog refresh failed: ${err.message}`);
      if (cached) {
        memoryCatalog = {
          catalog: cached,
          source: 'cache',
          syncedAt: meta.syncedAt || cached.generatedAt,
          isStale: true,
          staleWarning: `远程索引拉取失败，当前展示本地缓存目录（${err.message}）`
        };
        memoryCatalogHome = p.root;
        memoryCatalogUrl = settings.catalogUrl;
        return memoryCatalog;
      }
      const bundled = await loadBundledSeedCatalog();
      memoryCatalog = {
        catalog: bundled,
        source: 'bundled-seed',
        syncedAt: bundled.generatedAt,
        isStale: true,
        staleWarning: `远程索引拉取失败，当前展示内置种子目录（${err.message}）`
      };
      memoryCatalogHome = p.root;
      memoryCatalogUrl = settings.catalogUrl;
      return memoryCatalog;
    }
  })().finally(() => catalogRefreshes.delete(refreshKey));
  catalogRefreshes.set(refreshKey, refresh);
  return refresh;
}

export async function getCatalogRepositoryMetadata(id, { fetchImpl } = {}) {
  const { catalog } = await getCatalog({ preferLocal: true });
  const repo = catalog.items.find((item) => item.id === id)?.repo;
  const match = /^https:\/\/(?:www\.)?github\.com\/([a-z0-9][a-z0-9-]{0,38})\/((?!\.{1,2}\/?$)[a-z0-9_.-]{1,100})\/?$/i.exec(repo?.url || '');
  if (!match) return { metadata: null };
  const [, owner, repositoryName] = match;
  const name = repositoryName.replace(/\.git$/i, '');
  if (!name || name === '.' || name === '..') return { metadata: null };
  const api = `https://api.github.com/repos/${owner}/${name}`;
  const rootPackage = !repo.subdir;
  const key = api.toLowerCase() + (rootPackage ? '/release' : '');
  const cached = repositoryMetadataCache.get(key);
  if (cached?.expiresAt > Date.now()) return { metadata: { ...await cached.request, repoUrl: repo.url } };
  if (repositoryMetadataCache.size >= 256) repositoryMetadataCache.delete(repositoryMetadataCache.keys().next().value);

  const entry = { expiresAt: Date.now() + 60_000 };
  entry.request = (async () => {
    const options = { expect: 'json', directOnly: true, timeoutMs: 6000, maxBytes: 1024 * 1024, fetchImpl };
    const repository = fetchWithFallback(api, options).then(({ data }) => {
      if (!Number.isSafeInteger(data?.stargazers_count) || data.stargazers_count < 0) {
        throw new Error('Invalid GitHub star count');
      }
      return { stars: data.stargazers_count, defaultBranch: data.default_branch };
    });
    const release = rootPackage
      ? fetchWithFallback(`${api}/releases/latest`, options).then(({ data }) => {
          if (typeof data?.tag_name !== 'string' || !data.tag_name.trim() || data.tag_name.length > 128) {
            throw new Error('Invalid GitHub release tag');
          }
          return data.tag_name;
        }).catch((error) => {
          if (error.httpStatus === 404) return null;
          throw error;
        })
      : null;
    const [stats, version] = await Promise.allSettled([repository, release]);
    const warnings = [stats, version].filter((result) => result.status === 'rejected').map((result) => result.reason.message);
    if (warnings.length) console.warn('[agy-market:catalog] Repository metadata lookup failed', owner + '/' + name, warnings);
    else entry.expiresAt = Date.now() + 15 * 60_000;
    return {
      stars: stats.status === 'fulfilled' ? stats.value.stars : null,
      defaultBranch: stats.status === 'fulfilled' ? stats.value.defaultBranch : null,
      releaseTag: version.status === 'fulfilled' ? version.value : null,
      warning: warnings.join(' · ')
    };
  })();
  repositoryMetadataCache.set(key, entry);
  return { metadata: { ...await entry.request, repoUrl: repo.url } };
}

export function classifyCatalogSection(item) {
  if (!item) return 'plugins';
  if (item.category === 'theme-patch' || item.type === 'patch') return 'themes';
  if (item.type === 'mcp' || item.type === 'skill' || item.category === 'skills-mcp') return 'skills-mcp';
  return 'plugins';
}

export function classifyCatalogDomain(item) {
  const sec = classifyCatalogSection(item);
  if (sec === 'skills-mcp') {
    return item.type === 'mcp' ? 'mcp' : 'skill';
  }
  if (sec === 'themes') {
    const txt = `${item.id || ''} ${item.name || ''} ${item.summary?.['zh-CN'] || ''} ${item.summary?.en || ''} ${(item.tags || []).join(' ')}`.toLowerCase();
    if (
      txt.includes('theme') ||
      txt.includes('主题') ||
      txt.includes('美化') ||
      txt.includes('wallpaper') ||
      txt.includes('font') ||
      txt.includes('icon') ||
      txt.includes('color') ||
      txt.includes('powerline') ||
      txt.includes('statusline') ||
      txt.includes('catppuccin') ||
      txt.includes('dracula') ||
      txt.includes('nord') ||
      txt.includes('gruvbox') ||
      txt.includes('tokyo')
    ) {
      return 'theme';
    }
    return 'patch';
  }
  const txt = `${item.id || ''} ${item.name || ''} ${item.summary?.['zh-CN'] || ''} ${item.category || ''} ${item.type || ''}`.toLowerCase();
  if (txt.includes('safety') || txt.includes('security') || txt.includes('audit') || txt.includes('guard')) return 'security';
  if (item.category === 'account-env' || txt.includes('account') || txt.includes('quota-switch') || txt.includes('proxy') || txt.includes('env')) return 'account';
  if (item.type === 'sidecar' || txt.includes('sidebar') || txt.includes('hangar') || txt.includes('studio') || txt.includes('card') || txt.includes('ui') || txt.includes('hud')) return 'ui';
  if (item.category === 'monitor' || txt.includes('usage') || txt.includes('quota') || txt.includes('token') || txt.includes('perf') || txt.includes('capsule') || txt.includes('monitor')) return 'usage';
  return 'workflow';
}

export function computeSectionAndDomainCounts(items) {
  const sectionCounts = { all: items.length, plugins: 0, themes: 0, 'skills-mcp': 0 };
  const domainCounts = {
    plugins: { all: 0, ui: 0, usage: 0, workflow: 0, account: 0, security: 0 },
    'skills-mcp': { all: 0, mcp: 0, skill: 0 },
    themes: { all: 0, theme: 0, patch: 0 }
  };
  for (const item of items) {
    const sec = classifyCatalogSection(item);
    const dom = classifyCatalogDomain(item);
    sectionCounts[sec] = (sectionCounts[sec] || 0) + 1;
    if (domainCounts[sec]) {
      domainCounts[sec].all += 1;
      domainCounts[sec][dom] = (domainCounts[sec][dom] || 0) + 1;
    }
  }
  return { sectionCounts, domainCounts };
}

export function filterCatalogItems(
  items,
  {
    query = '',
    category = 'all',
    section = 'all',
    domain = 'all',
    type = 'all',
    platform = 'all',
    riskHint = 'all',
    statusFilter = 'all',
    installedIds = null,
    updatableIds = null,
    sort = 'featured',
    ids = null
  } = {}
) {
  const q = String(query || '').trim().toLowerCase();
  const idSet = Array.isArray(ids) ? new Set(ids) : null;
  const instSet = Array.isArray(installedIds) ? new Set(installedIds) : null;
  const updSet = Array.isArray(updatableIds) ? new Set(updatableIds) : null;
  const filtered = items.filter((item) => {
    if (idSet && !idSet.has(item.id)) return false;
    if (statusFilter === 'installed' && instSet && !instSet.has(item.id)) return false;
    if (statusFilter === 'not-installed' && instSet && instSet.has(item.id)) return false;
    if (statusFilter === 'updatable' && (!updSet || !updSet.has(item.id))) return false;
    if (section && section !== 'all' && classifyCatalogSection(item) !== section) return false;
    if (domain && domain !== 'all' && classifyCatalogDomain(item) !== domain) return false;
    if (category && category !== 'all' && item.category !== category) return false;
    if (type && type !== 'all' && item.type !== type) return false;
    if (platform && platform !== 'all' && !(item.platforms || []).includes(platform)) return false;
    if (riskHint && riskHint !== 'all' && item.riskHint !== riskHint) return false;
    if (!q) return true;
    let haystack = haystackCache.get(item);
    if (haystack === undefined) {
      haystack = [
        item.id,
        item.name,
        item.displayName?.['zh-CN'],
        item.displayName?.en,
        item.summary?.['zh-CN'],
        item.summary?.en,
        item.repo?.owner,
        ...(item.tags || [])
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      haystackCache.set(item, haystack);
    }
    const tokens = q.split(/\s+/).filter(Boolean);
    return tokens.every((tok) => haystack.includes(tok));
  });

  if (sort === 'stars') {
    filtered.sort((a, b) => (b.stats?.stars || 0) - (a.stats?.stars || 0));
  } else if (sort === 'recent') {
    filtered.sort((a, b) =>
      String(b.latest?.publishedAt || '').localeCompare(String(a.latest?.publishedAt || ''))
    );
  } else {
    filtered.sort((a, b) => {
      const w = (b.featuredWeight || 0) - (a.featuredWeight || 0);
      if (w !== 0) return w;
      return (b.stats?.stars || 0) - (a.stats?.stars || 0);
    });
  }

  return filtered;
}

export function sanitizeReadmeText(markdown) {
  return String(markdown || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(['"]).*?\1/gi, '');
}

export async function fetchReadme(readmeUrl, opts = {}) {
  if (!readmeUrl) return { markdown: '', fallback: true };
  try {
    const { data } = await fetchWithFallback(readmeUrl, {
      expect: 'text',
      timeoutMs: 10000,
      ...opts
    });
    return { markdown: sanitizeReadmeText(data), fallback: false };
  } catch {
    return { markdown: '', fallback: true };
  }
}
