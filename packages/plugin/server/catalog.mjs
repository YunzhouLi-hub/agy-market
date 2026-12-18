import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATALOG_SCHEMA_VERSION, catalogAliasIds, catalogScreenshotUrls, extractCatalogScreenshots, migrateRankedCatalogTitles, PLUGIN_DOMAINS, removeCatalogAliases, validateCatalog, verifiedCatalogCommit } from '../../shared/src/index.mjs';
import { fetchWithFallback } from './network.mjs';
import { atomicWriteJson, ensureMarketDirs, getMarketPaths, loadSettings, readJsonSafe } from './state.mjs';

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
const automaticCatalogAttempts = new Map();
const readmeCache = new Map();
const repositoryMetadataCache = new Map();
const haystackCache = new WeakMap();
const OFFICIAL_CATALOG_URL = 'https://github.com/YunzhouLi-hub/agy-market/releases/download/catalog-latest/catalog.json';
const INTAKE_COUNT_FIELDS = ['checked', 'accepted', 'rejected', 'reviewRequired', 'deferred', 'pending', 'verifiedTotal'];
const INTAKE_DISCOVERY_FIELDS = ['dshProbes', 'dshCandidates', 'discoveryWarnings'];

function catalogHash(catalog) {
  return crypto.createHash('sha256').update(JSON.stringify(catalog)).digest('hex');
}

function normalizeCatalog(catalog, source) {
  const { catalog: migrated, repaired } = migrateRankedCatalogTitles(catalog);
  const items = removeCatalogAliases(migrated.items);
  if (repaired) console.error('[agy-market:catalog] Repaired legacy ranking titles', { source, repaired });
  return items.length !== migrated.items.length ? { ...migrated, items, itemCount: items.length } : migrated;
}

export const CATALOG_STALE_MS = 6 * 60 * 60 * 1000;

export function invalidateCatalogMemoryCache() {
  memoryCatalog = null;
  memoryCatalogHome = '';
  memoryCatalogUrl = '';
  automaticCatalogAttempts.clear();
  readmeCache.clear();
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
      bundledSeedCache = normalizeCatalog(JSON.parse(raw), 'bundled-seed');
      return bundledSeedCache;
    } catch {
      // try next path
    }
  }
  return {
    schemaVersion: CATALOG_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    itemCount: 0,
    items: []
  };
}

export async function getCatalog({ forceRefresh = false, preferLocal = false, refreshIfStale = false, fetchImpl } = {}) {
  if (refreshIfStale && !forceRefresh) {
    const local = await getCatalog({ preferLocal: true, fetchImpl });
    if (!local.isStale) return { ...local, refreshStatus: 'reused' };
    const key = JSON.stringify([getMarketPaths().root, (await loadSettings()).catalogUrl]);
    const previous = automaticCatalogAttempts.get(key);
    if (previous?.request) return previous.request;
    if (previous?.retryAt > Date.now()) return { ...local, refreshStatus: 'reused' };
    if (automaticCatalogAttempts.size >= 32) automaticCatalogAttempts.delete(automaticCatalogAttempts.keys().next().value);
    const attempt = {};
    attempt.request = getCatalog({ forceRefresh: true, fetchImpl }).then((result) => ({
      ...result, refreshStatus: result.staleWarning ? 'failed' : 'synced'
    })).finally(() => {
      attempt.request = null;
      attempt.retryAt = Date.now() + 15 * 60_000;
    });
    automaticCatalogAttempts.set(key, attempt);
    return attempt.request;
  }
  const p = await ensureMarketDirs();
  const settings = await loadSettings();

  if (!forceRefresh && memoryCatalog && memoryCatalogHome === p.root && memoryCatalogUrl === settings.catalogUrl) {
    return { ...memoryCatalog, isStale: Boolean(memoryCatalog.staleWarning) || isCatalogStale(memoryCatalog.syncedAt) };
  }

  const meta = await readJsonSafe(p.catalogMetaFile, {});
  const storedCatalog = meta.catalogUrl === settings.catalogUrl && meta.sha256
    ? await readJsonSafe(p.catalogCacheFile, null)
    : null;
  const cached = storedCatalog && catalogHash(storedCatalog) === meta.sha256 ? normalizeCatalog(storedCatalog, 'cache') : null;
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
      const { data: received, sourceKey } = await fetchWithFallback(settings.catalogUrl, {
        expect: 'json',
        timeoutMs: 25000,
        headers,
        settings,
        directOnly: true,
        redirectOrigins,
        fetchImpl
      });
      const validation = validateCatalog(received);
      if (!validation.valid) {
        throw new Error(`Invalid remote catalog: ${validation.errors.join('; ')}`);
      }
      const data = normalizeCatalog(received, 'remote');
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
      readmeCache.clear();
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
  const item = catalog.items.find((item) => item.id === id);
  const repo = item?.repo;
  const match = /^https:\/\/(?:www\.)?github\.com\/([a-z0-9][a-z0-9-]{0,38})\/((?!\.{1,2}\/?$)[a-z0-9_.-]{1,100})\/?$/i.exec(repo?.url || '');
  if (!match) return { metadata: null };
  const [, owner, repositoryName] = match;
  const name = repositoryName.replace(/\.git$/i, '');
  if (!name || name === '.' || name === '..') return { metadata: null };
  const api = `https://api.github.com/repos/${owner}/${name}`;
  const rootPackage = !repo.subdir && item.type !== 'skill' && item.compatibility !== 'convertible-manifest';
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
  if (PLUGIN_DOMAINS.some((domain) => domain.id !== 'all' && domain.id === item.discoveryDomain)) return item.discoveryDomain;
  if (item.type === 'sidecar') return 'ui';
  const identity = [item.name, ...(item.tags || []), item.displayName?.en, item.displayName?.['zh-CN']].join(' ').replace(/_/g, ' ').toLowerCase();
  const description = [item.summary?.en, item.summary?.['zh-CN']].join(' ').toLowerCase();
  return PLUGIN_DOMAIN_RULES.find(([, expression]) => expression.test(identity))?.[0]
    || (item.category === 'account-env' ? 'account' : item.category === 'monitor' ? 'usage' : '')
    || PLUGIN_DOMAIN_RULES.find(([, expression]) => expression.test(description))?.[0] || 'workflow';
}

const PLUGIN_DOMAIN_RULES = [
  ['security', /\b(?:security|safety|audit|guard|sandbox|permissions?|secrets?)\b|安全|权限审查|密钥检测/],
  ['memory', /\b(?:memory|knowledge[ -]base|rag|obsidian|vector[ -]store|embeddings?)\b|知识库|长期记忆|向量库/],
  ['conversation', /\b(?:chat|conversation|sessions?|messages?|transcript|history)\b|会话|聊天|对话记录/],
  ['usage', /\b(?:quota|usage|telemetry|monitor|billing|performance|accelerator|token[ -](?:counter|usage))\b|用量|计费|额度|监控|遥测|加速/],
  ['account', /\b(?:oauth|providers?|accounts?|model[ -](?:switch|router)|proxy)\b|模型接入|模型切换|账号/],
  ['remote', /\b(?:ssh|wsl|remote[ -](?:dev|workspace|desktop)|mobile|android|ios)\b|远程工作区|移动端|远程桌面/],
  ['web', /\b(?:browser|web[ -]search|scrap(?:e|ing|er)|playwright|puppeteer|crawl(?:er|ing)?)\b|网页搜索|浏览器|爬虫/],
  ['media', /\b(?:image|video|audio|design|diagram|figma|multimodal|speech|vision)\b|设计|绘图|音频|视频|多模态/],
  ['documents', /\b(?:docs?|documentation|pdf|markdown|slides?|spreadsheet|office|excel|powerpoint)\b|文档|表格|演示文稿/],
  ['integration', /\b(?:notifications?|webhooks?|slack|discord|dingtalk|feishu|telegram|integration)\b|通知|钉钉|飞书|集成/],
  ['development', /\b(?:git|github|debug(?:ger|ging)?|tests?|linter|refactor|coding|code[ -]review|database|sql|docker|terminal)\b|代码|开发|调试|测试|数据库/],
  ['ui', /\b(?:ui|sidebar|hangar|dashboard|hud|statusline|widget)\b|侧栏|界面|仪表盘|状态栏/]
];

export function catalogPresentation(item) {
  return {
    catalogDomain: classifyCatalogDomain(item),
    catalogAliases: catalogAliasIds(item),
    screenshots: catalogScreenshotUrls({ ...item, screenshots: [...(item.screenshots || []), ...(item.readmePreview?.screenshots || [])] }),
    functionDescription: item.functionDescription,
    readmePreview: item.readmePreview ? { text: item.readmePreview.text, screenshots: catalogScreenshotUrls({ ...item, screenshots: item.readmePreview.screenshots }) } : undefined,
    metadataProvenance: item.metadataProvenance,
    compatibility: item.compatibility,
    compatibilityRequirement: item.compatibilityRequirement,
    verifiedInstall: item.verifiedInstall,
    verifiedCommit: verifiedCatalogCommit(item)
  };
}

export function catalogIntakePresentation(catalog) {
  const intake = catalog.intake;
  if (intake === undefined) return { intake: null, intakeStatus: 'unavailable' };
  const timestamp = typeof intake?.generatedAt === 'string' ? Date.parse(intake.generatedAt) : NaN;
  const generatedAt = Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : '';
  const fields = [...INTAKE_COUNT_FIELDS, ...INTAKE_DISCOVERY_FIELDS.filter((field) => intake?.[field] !== undefined)];
  if (intake?.version !== 1 || !generatedAt ||
      (intake.generatedAt !== generatedAt && intake.generatedAt !== generatedAt.replace(/\.000Z$/, 'Z')) ||
      timestamp !== Date.parse(catalog.generatedAt) ||
      (intake.storagePeakPercent !== undefined && (!Number.isInteger(intake.storagePeakPercent) ||
        intake.storagePeakPercent < 0 || intake.storagePeakPercent > 100)) ||
      fields.some((field) => !Number.isSafeInteger(intake[field]) || intake[field] < 0) ||
      intake.checked !== intake.accepted + intake.rejected + intake.reviewRequired + intake.deferred ||
      !Array.isArray(catalog.items) || intake.verifiedTotal !== catalog.items.filter(verifiedCatalogCommit).length) {
    return { intake: null, intakeStatus: 'invalid' };
  }
  return {
    intake: {
      version: 1,
      generatedAt,
      ...Object.fromEntries(fields.map((field) => [field, intake[field]])),
      ...(intake.storagePeakPercent === undefined ? {} : { storagePeakPercent: intake.storagePeakPercent }),
      ...(intake.attempts === undefined ? {} : { attempts: presentIntakeAttempts(intake.attempts) }),
      ...(intake.unresolved === undefined ? {} : { unresolved: presentUnresolvedIntake(intake.unresolved) }),
      ...(intake.batch === undefined ? {} : { batch: presentIntakeBatch(intake.batch) })
    },
    intakeStatus: 'available'
  };
}

function presentUnresolvedIntake(unresolved) {
  if (!unresolved || ['total', 'reviewRequired', 'deferred'].some((key) =>
    !Number.isSafeInteger(unresolved[key]) || unresolved[key] < 0) ||
    unresolved.total !== unresolved.reviewRequired + unresolved.deferred ||
    !Array.isArray(unresolved.items) || unresolved.items.length > 96 || unresolved.items.length > unresolved.total ||
    unresolved.items.some((item) => !['review-required', 'deferred'].includes(item?.status)) ||
    unresolved.truncated !== (unresolved.items.length < unresolved.total)) {
    throw new Error('Invalid unresolved catalog intake results');
  }
  return { total: unresolved.total, reviewRequired: unresolved.reviewRequired, deferred: unresolved.deferred,
    truncated: unresolved.truncated, items: presentIntakeAttempts(unresolved.items) };
}

function presentIntakeAttempts(attempts) {
  if (!Array.isArray(attempts)) throw new Error('Invalid catalog intake attempts');
  return attempts.slice(0, 96).map((entry) => {
    if (!entry || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/?$/.test(entry.url) ||
        !['accepted', 'rejected', 'review-required', 'deferred'].includes(entry.status)) {
      throw new Error('Invalid catalog intake attempt source or status');
    }
    const result = { url: entry.url, status: entry.status };
    for (const field of ['subdir', 'origin', 'reason', 'reasonCode', 'commitSha']) {
      if (typeof entry[field] === 'string') result[field] = entry[field].slice(0, field === 'reason' ? 1200 : 512);
    }
    if (Number.isFinite(entry.elapsedMs) && entry.elapsedMs >= 0) result.elapsedMs = entry.elapsedMs;
    if (entry.retryAt && Number.isFinite(Date.parse(entry.retryAt))) result.retryAt = entry.retryAt;
    if (entry.checkedAt && Number.isFinite(Date.parse(entry.checkedAt))) result.checkedAt = entry.checkedAt;
    return result;
  });
}

function presentIntakeBatch(batch) {
  if (!batch || typeof batch !== 'object') throw new Error('Invalid catalog intake batch');
  const result = {};
  for (const field of ['batchLimit', 'concurrency', 'budgetMs', 'averageElapsedMs', 'backlog']) {
    if (Number.isFinite(batch[field]) && batch[field] >= 0) result[field] = batch[field];
  }
  if (typeof batch.stopReason === 'string') result.stopReason = batch.stopReason.slice(0, 256);
  if (batch.retryAt && Number.isFinite(Date.parse(batch.retryAt))) result.retryAt = batch.retryAt;
  return result;
}

export function computeSectionAndDomainCounts(items) {
  const sectionCounts = { all: items.length, plugins: 0, themes: 0, 'skills-mcp': 0 };
  const domainCounts = {
    plugins: Object.fromEntries(PLUGIN_DOMAINS.map(({ id }) => [id, 0])),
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
    verifiedOnly = false,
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
    if (verifiedOnly === true && !verifiedCatalogCommit(item)) return false;
    const aliases = catalogAliasIds(item);
    if (idSet && !idSet.has(item.id) && !aliases.some((id) => idSet.has(id))) return false;
    const installed = instSet?.has(item.id) || aliases.some((id) => instSet?.has(id));
    if (statusFilter === 'installed' && instSet && !installed) return false;
    if (statusFilter === 'not-installed' && installed) return false;
    if (statusFilter === 'updatable' && !updSet?.has(item.id) && !aliases.some((id) => updSet?.has(id))) return false;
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

function readRepositoryReadme(readmeUrl, opts) {
  const key = JSON.stringify([getMarketPaths().root, readmeUrl]);
  const maxBytes = opts.maxBytes ?? 4 * 1024 * 1024;
  const existing = readmeCache.get(key);
  if (!opts.signal && existing?.expiresAt > Date.now() && existing.fetchImpl === opts.fetchImpl &&
      (existing.maxBytes === maxBytes || (existing.bytes !== undefined && existing.bytes <= maxBytes))) {
    return existing.request;
  }
  const entry = { fetchImpl: opts.fetchImpl, maxBytes, expiresAt: Date.now() + 15 * 60_000 };
  entry.request = fetchWithFallback(readmeUrl, { expect: 'text', timeoutMs: 10000, ...opts })
    .then(({ data }) => {
      entry.bytes = Buffer.byteLength(data, 'utf8');
      if (entry.bytes > 512 * 1024 && readmeCache.get(key) === entry) readmeCache.delete(key);
      return sanitizeReadmeText(data);
    }).catch((error) => {
      entry.expiresAt = Date.now() + 60_000;
      throw error;
    });
  if (!opts.signal) {
    if (readmeCache.size >= 32) readmeCache.delete(readmeCache.keys().next().value);
    readmeCache.set(key, entry);
  }
  return entry.request;
}

export async function fetchReadme(readmeUrl, opts = {}) {
  if (!readmeUrl) return { markdown: '', fallback: true };
  try {
    return { markdown: await readRepositoryReadme(readmeUrl, opts), fallback: false };
  } catch (error) {
    console.warn('[agy-market:catalog] Could not load README', error.message);
    return { markdown: '', fallback: true };
  }
}

export async function fetchCatalogPreviewImages(item, opts = {}) {
  const { owner, name } = item?.repo || {};
  if (!/^[\w.-]+$/.test(owner || '') || !/^[\w.-]+$/.test(name || '') || !item.readmeUrl) return [];
  const readme = new URL(item.readmeUrl);
  const prefix = ('/' + owner + '/' + name + '/').toLowerCase();
  if (readme.origin !== 'https://raw.githubusercontent.com' || readme.username || readme.password ||
      !readme.pathname.toLowerCase().startsWith(prefix)) return [];
  const markdown = await readRepositoryReadme(readme.href, {
    timeoutMs: 7000,
    maxBytes: 512 * 1024,
    ...opts
  });
  return extractCatalogScreenshots(markdown, item, readme.href);
}
