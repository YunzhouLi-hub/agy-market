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

export function invalidateCatalogMemoryCache() {
  memoryCatalog = null;
}

export async function loadBundledSeedCatalog() {
  for (const candidate of BUNDLED_CANDIDATES) {
    try {
      const raw = await fs.readFile(candidate, 'utf8');
      return JSON.parse(raw);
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

export async function getCatalog({ forceRefresh = false, fetchImpl } = {}) {
  const p = await ensureMarketDirs();
  const settings = await loadSettings();

  if (!forceRefresh && memoryCatalog) {
    return memoryCatalog;
  }

  const cached = await readJsonSafe(p.catalogCacheFile, null);
  const meta = await readJsonSafe(p.catalogMetaFile, {});

  if (forceRefresh || !cached) {
    try {
      const headers = {};
      if (meta.etag && !forceRefresh) headers['If-None-Match'] = meta.etag;
      const { data, sourceKey } = await fetchWithFallback(settings.catalogUrl, {
        expect: 'json',
        timeoutMs: 12000,
        headers,
        settings,
        fetchImpl
      });
      const validation = validateCatalog(data);
      if (!validation.valid) {
        throw new Error(`Invalid remote catalog: ${validation.errors.join('; ')}`);
      }
      await atomicWriteJson(p.catalogCacheFile, data);
      await atomicWriteJson(p.catalogMetaFile, {
        syncedAt: new Date().toISOString(),
        sourceKey
      });
      memoryCatalog = {
        catalog: data,
        source: 'remote',
        syncedAt: new Date().toISOString(),
        staleWarning: ''
      };
      return memoryCatalog;
    } catch (err) {
      if (cached) {
        memoryCatalog = {
          catalog: cached,
          source: 'cache',
          syncedAt: meta.syncedAt || cached.generatedAt,
          staleWarning: `远程索引拉取失败，当前展示本地缓存目录（${err.message}）`
        };
        return memoryCatalog;
      }
      const bundled = await loadBundledSeedCatalog();
      memoryCatalog = {
        catalog: bundled,
        source: 'bundled-seed',
        syncedAt: bundled.generatedAt,
        staleWarning: '当前处于离线或无缓存状态，已自动加载内置精选种子目录'
      };
      return memoryCatalog;
    }
  }

  memoryCatalog = {
    catalog: cached,
    source: 'cache',
    syncedAt: meta.syncedAt || cached.generatedAt,
    staleWarning: ''
  };
  return memoryCatalog;
}

export function filterCatalogItems(
  items,
  { query = '', category = 'all', type = 'all', platform = 'all', riskHint = 'all', sort = 'featured' } = {}
) {
  const q = String(query || '').trim().toLowerCase();
  const filtered = items.filter((item) => {
    if (category && category !== 'all' && item.category !== category) return false;
    if (type && type !== 'all' && item.type !== type) return false;
    if (platform && platform !== 'all' && !(item.platforms || []).includes(platform)) return false;
    if (riskHint && riskHint !== 'all' && item.riskHint !== riskHint) return false;
    if (!q) return true;
    const haystack = [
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
    return haystack.includes(q);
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
