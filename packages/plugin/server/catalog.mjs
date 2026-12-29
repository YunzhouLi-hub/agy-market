import { setTimeout as delay } from 'node:timers/promises';
import { withStateLease } from './state-lease.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyCatalogSection, catalogAliasIds, catalogScreenshotUrls, extractCatalogScreenshots, migrateRankedCatalogTitles, PLUGIN_DOMAINS, removeCatalogAliases, validateCatalog, verifiedCatalogCommit } from '../../shared/src/index.mjs';
import { catalogDescription, catalogPreview } from './catalog-content.mjs';
import { fetchWithFallback, withMediaCacheRequest } from './network.mjs';
import { atomicWriteJson, ensureMarketDirs, getMarketPaths, loadSettings, readJsonSafe } from './state.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_CANDIDATES = [
  path.resolve(__dirname, '../vendor/registry-data/catalog.json'),
  path.resolve(__dirname, '../../registry/data/catalog.json')
];

let memoryCatalog = null;
let bundledSeedCache = null;
const catalogRefreshes = new Map();
const readmeCache = new Map();
const repositoryMetadataCache = new Map();
const searchFieldsCache = new WeakMap();
const snapshotIndexes = new WeakMap();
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
  clearReadmeCache();
}

export function clearReadmeCache() {
  readmeCache.clear();
}

export function isCatalogStale(syncedAt, maxAgeMs = CATALOG_STALE_MS) {
  if (!syncedAt) return true;
  const ts = Date.parse(syncedAt);
  if (!Number.isFinite(ts)) return true;
  return Date.now() - ts > maxAgeMs;
}

function checkedSnapshot(doc, source) {
  if (!/^1\.\d+\.\d+$/.test(doc?.schemaVersion) || !Number.isFinite(Date.parse(doc.generatedAt)) ||
      !Array.isArray(doc.items) || !doc.items.length) throw new Error('Invalid ' + source + ' catalog schema or generation time');
  const result = validateCatalog(doc);
  if (!result.valid) throw new Error('Invalid ' + source + ' catalog: ' + result.errors.slice(0, 4).join('; '));
  const catalog = normalizeCatalog(doc, source);
  if (catalog.intake !== undefined && catalogIntakePresentation(catalog).intakeStatus === 'invalid') {
    throw new Error('Invalid ' + source + ' catalog intake summary');
  }
  return catalog;
}

export async function readBundledCandidates(paths) {
  const failures = [];
  for (const file of paths) {
    try {
      return checkedSnapshot(JSON.parse(await fs.readFile(file, 'utf8')), 'bundled-seed');
    } catch (error) {
      const code = error instanceof SyntaxError ? 'JSON' : error.code || 'schema';
      failures.push(code + ': ' + error.message);
      if (code !== 'ENOENT') console.error('[agy-market:catalog] Invalid bundled snapshot', file, code, error.message);
    }
  }
  throw new Error('内置目录不可用 · ' + failures.join(' / '));
}

export async function loadBundledSeedCatalog() {
  if (!bundledSeedCache) bundledSeedCache = await readBundledCandidates(BUNDLED_CANDIDATES);
  return bundledSeedCache;
}

export function validateRemoteSnapshot(received, local, official) {
  const data = checkedSnapshot(received, 'remote');
  if (local && (official || local.source !== 'bundled-seed') &&
      Date.parse(data.generatedAt) < Date.parse(local.catalog.generatedAt)) {
    throw new Error('Rejected older catalog ' + data.generatedAt + ' < ' + local.catalog.generatedAt);
  }
  return data;
}

async function readSyncState(paths) {
  try {
    const meta = await readJsonSafe(paths.catalogMetaFile, {});
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error('Invalid catalog metadata');
    const { failures = [], ...snapshot } = meta;
    if (!Array.isArray(failures) || failures.some(item => !/^[a-f0-9]{64}$/.test(item?.sourceId) ||
        typeof item.lastError !== 'string' || !Number.isFinite(Date.parse(item.retryAt)) ||
        !Number.isFinite(Date.parse(item.lastAttemptAt)))) {
      throw new Error('Invalid catalog failure history');
    }
    return { snapshot, failures };
  } catch (error) {
    console.error('[agy-market:catalog] Metadata read failed', error.message);
    return { snapshot: {}, failures: [], readError: '目录同步记录不可用 · ' + error.message };
  }
}

function sourceMeta({ snapshot, failures, readError }, url) {
  if (readError) return { readError };
  const local = snapshot.catalogUrl === url ? snapshot : {};
  const sourceId = catalogHash(url);
  const failure = failures.find(item => item.sourceId === sourceId);
  if (!failure) return local;
  const { lastAttemptAt, retryAt, lastError } = failure;
  return { ...local, lastAttemptAt, retryAt, lastError };
}

function statusOf(snapshot, meta, warnings) {
  const staleWarning = [...warnings, meta.lastError].filter(Boolean).join(' · ');
  const isStale = Boolean(staleWarning) || isCatalogStale(snapshot.catalog.generatedAt) ||
    (snapshot.source !== 'bundled-seed' && isCatalogStale(meta.syncedAt));
  return { ...snapshot, syncedAt: meta.syncedAt, lastAttemptAt: meta.lastAttemptAt,
    retryAt: meta.retryAt, staleWarning, isStale };
}

async function readLocal(paths, url, meta) {
  const warnings = meta.readError ? [meta.readError] : [];
  let cached, bundled;
  if (meta.sha256) {
    try {
      const stored = await readJsonSafe(paths.catalogCacheFile, null);
      if (!stored || catalogHash(stored) !== meta.sha256) throw new Error('目录缓存缺失或摘要不匹配');
      cached = checkedSnapshot(stored, 'cache');
    } catch (error) {
      console.error('[agy-market:catalog] Invalid cache', error.message);
      warnings.push('目录缓存不可用 · ' + (error instanceof SyntaxError ? 'JSON ' : '') + error.message);
    }
  }
  try { bundled = await loadBundledSeedCatalog(); }
  catch (error) {
    console.error('[agy-market:catalog] Seed unavailable', error.message);
    warnings.push(error.message);
  }
  if (!cached && !bundled) return { warnings };
  const useCache = cached && (!bundled || url !== OFFICIAL_CATALOG_URL ||
    Date.parse(cached.generatedAt) >= Date.parse(bundled.generatedAt));
  return { warnings, snapshot: useCache ? { catalog:cached, source:'cache' } : { catalog:bundled, source:'bundled-seed' } };
}

function remember(key, meta, local) {
  memoryCatalog = { key, revision: JSON.stringify(meta), read: Promise.resolve(local) };
  return statusOf(local.snapshot, meta, local.warnings);
}

async function readLocalOnce(paths, url, key, meta) {
  const revision = JSON.stringify(meta);
  if (memoryCatalog?.key === key && memoryCatalog.revision === revision) return memoryCatalog.read;
  const entry = { key, revision, read: readLocal(paths, url, meta) };
  memoryCatalog = entry;
  let local;
  try {
    local = await entry.read;
    return local;
  } finally {
    if (!local?.snapshot && memoryCatalog === entry) memoryCatalog = null;
  }
}

async function withRefreshLease(root, operation) {
  const deadline = performance.now() + 30000;
  for (;;) {
    try { return await withStateLease('catalog-refresh', operation, { root }); }
    catch (error) {
      if (error.code !== 'AGY_CATALOG_REFRESH_BUSY' || performance.now() >= deadline) throw error;
      await delay(200);
    }
  }
}

async function downloadSnapshot(settings, local, fetchImpl) {
  const url = new URL(settings.catalogUrl);
  const official = url.href === OFFICIAL_CATALOG_URL;
  const redirectOrigins = [url.origin];
  if (official) redirectOrigins.push('https://release-assets.githubusercontent.com');
  const { data: received, sourceKey } = await fetchWithFallback(settings.catalogUrl, {
    expect:'json', timeoutMs:25000, settings, directOnly:true, redirectOrigins, fetchImpl
  });
  const catalog = validateRemoteSnapshot(received, local, official);
  for (const item of catalog.items) delete item.localIconPath;
  return { catalog, sourceKey };
}

const retryDelay = 15 * 60_000;

async function syncCatalog(paths, settings, key, initial, fetchImpl) {
  const { catalogUrl } = settings;
  const state = await readSyncState(paths);
  const meta = sourceMeta(state, catalogUrl);
  const sourceId = catalogHash(catalogUrl);
  const others = state.failures.filter(item => item.sourceId !== sourceId);
  const local = await readLocal(paths, catalogUrl, meta);
  if (local.snapshot && (meta.lastAttemptAt !== initial.lastAttemptAt || meta.sha256 !== initial.sha256) &&
      (meta.lastAttemptAt || meta.sha256)) {
    return { ...remember(key, meta, local), refreshStatus:meta.lastError ? 'failed' : 'synced' };
  }
  const lastAttemptAt = new Date(Date.now()).toISOString();
  let received;
  try { received = await downloadSnapshot(settings, local.snapshot, fetchImpl); }
  catch (error) {
    console.error('[agy-market:catalog] Refresh failed', error.message);
    const attempt = { sourceId, lastAttemptAt, retryAt:new Date(Date.now() + retryDelay).toISOString(),
      lastError:'远程索引拉取失败 · ' + error.message };
    const failures = [attempt, ...others].slice(0, 8);
    const failed = sourceMeta({ snapshot:state.snapshot, failures }, catalogUrl);
    await atomicWriteJson(paths.catalogMetaFile, { ...state.snapshot, failures });
    if (!local.snapshot) throw new Error([...local.warnings, failed.lastError].join(' · '), { cause:error });
    return { ...remember(key, failed, local), refreshStatus:'failed' };
  }
  const { catalog, sourceKey } = received;
  const syncedAt = new Date(Date.now()).toISOString();
  const next = { syncedAt, sourceKey, catalogUrl, lastAttemptAt, sha256:catalogHash(catalog) };
  if (isCatalogStale(catalog.generatedAt)) next.retryAt = new Date(Date.now() + retryDelay).toISOString();
  await atomicWriteJson(paths.catalogCacheFile, catalog);
  await atomicWriteJson(paths.catalogMetaFile, { ...next, failures:others });
  readmeCache.clear();
  console.error('[agy-market:catalog] Index synced', catalog.itemCount, catalog.generatedAt);
  const updated = { snapshot:{ catalog, source:'remote' }, warnings:[] };
  return { ...remember(key, next, updated), refreshStatus:'synced' };
}

export async function getCatalog({ forceRefresh = false, preferLocal = false, refreshIfStale = false, fetchImpl } = {}) {
  const paths = await ensureMarketDirs();
  const settings = await loadSettings();
  const url = settings.catalogUrl;
  const key = JSON.stringify([paths.root, url]);
  const meta = sourceMeta(await readSyncState(paths), url);
  if (!forceRefresh) {
    const local = await readLocalOnce(paths, url, key, meta);
    if (local.snapshot) {
      const current = statusOf(local.snapshot, meta, local.warnings);
      if (refreshIfStale) {
        if (!current.isStale || Date.parse(meta.retryAt) > Date.now()) return { ...current, refreshStatus:'reused' };
      } else if (preferLocal || current.source !== 'bundled-seed' || meta.sha256 || Date.parse(meta.retryAt) > Date.now()) {
        return current;
      }
    } else if (preferLocal || Date.parse(meta.retryAt) > Date.now()) {
      throw new Error([...local.warnings, meta.lastError].filter(Boolean).join(' · '));
    }
  }
  if (!catalogRefreshes.has(key)) {
    const refresh = withRefreshLease(paths.root, () => syncCatalog(paths, settings, key, meta, fetchImpl))
      .finally(() => catalogRefreshes.delete(key));
    catalogRefreshes.set(key, refresh);
  }
  return catalogRefreshes.get(key);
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

export { classifyCatalogSection };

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
    screenshots: catalogScreenshotUrls({ ...item, screenshots: [...(item.screenshots || []), ...(item.readmePreview?.screenshots || []), ...catalogPreview(item)] }),
    functionDescription: catalogDescription(item),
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
  for (const field of ['batchLimit', 'concurrency', 'budgetMs', 'averageElapsedMs', 'backlog', 'oldestWaitMs', 'reused', 'windows']) {
    if (Number.isFinite(batch[field]) && batch[field] >= 0) result[field] = batch[field];
  }
  if (batch.reasons) {
    result.reasons = Object.fromEntries(Object.entries(batch.reasons).filter(([code, count]) =>
      /^[a-z][a-z-]{0,63}$/.test(code) && Number.isSafeInteger(count) && count > 0).slice(0, 32));
  }
  if (batch.queues) {
    const fields = ['first', 'recheck', 'retry', 'review'];
    if (fields.some(key => !Number.isSafeInteger(batch.queues[key]) || batch.queues[key] < 0) ||
        fields.reduce((sum, key) => sum + batch.queues[key], 0) !== result.backlog) throw new Error('Invalid intake queue counts');
    result.queues = Object.fromEntries(fields.map(key => [key, batch.queues[key]]));
  }
  if (batch.sections) {
    result.sections = {};
    for (const key of ['plugins', 'themes', 'skills-mcp']) {
      if (!batch.sections[key]) continue;
      const { total, verified, net, verifiedNet } = batch.sections[key];
      if (![total, verified].every(Number.isSafeInteger) || total < 0 || verified < 0 || verified > total ||
          [net, verifiedNet].some(value => value !== null && !Number.isSafeInteger(value))) throw new Error('Invalid intake section counts');
      result.sections[key] = { total, verified, net, verifiedNet };
    }
  }
  if (typeof batch.stopReason === 'string') result.stopReason = batch.stopReason.slice(0, 256);
  if (batch.retryAt && Number.isFinite(Date.parse(batch.retryAt))) result.retryAt = batch.retryAt;
  return result;
}

function emptyCatalogCounts() {
  const sectionCounts = { all: 0, plugins: 0, themes: 0, 'skills-mcp': 0 };
  const domainCounts = {
    plugins: Object.fromEntries(PLUGIN_DOMAINS.map(({ id }) => [id, 0])),
    'skills-mcp': { all: 0, mcp: 0, skill: 0 },
    themes: { all: 0, theme: 0, patch: 0 }
  };
  return { sectionCounts, domainCounts };
}

function countCatalogItem(counts, section, domain) {
  counts.sectionCounts.all++;
  counts.sectionCounts[section]++;
  const domains = counts.domainCounts[section];
  domains.all++;
  domains[domain] = (domains[domain] || 0) + 1;
}

export function computeSectionAndDomainCounts(items) {
  const counts = emptyCatalogCounts();
  for (const item of items) countCatalogItem(counts, classifyCatalogSection(item), classifyCatalogDomain(item));
  return counts;
}

function searchFields(item) {
  let fields = searchFieldsCache.get(item);
  if (fields) return fields;
  const text = values => values.filter(Boolean).join(' ').toLowerCase();
  const names = [item.name, item.displayName?.['zh-CN'], item.displayName?.en, item.id, item.repo?.name]
    .filter(Boolean).map(name => name.toLowerCase().replace(/[-_\s]+/g, ' '));
  const identifiers = text([item.id, item.name, item.repo?.name, item.displayName?.['zh-CN'], item.displayName?.en]);
  const labels = text([...catalogAliasIds(item), item.repo?.owner, ...(item.tags || [])]);
  const description = text([item.summary?.['zh-CN'], item.summary?.en, catalogDescription(item)?.['zh-CN'], item.functionDescription?.en]);
  fields = { names, identifiers, labels, all: [identifiers, labels, description].join(' ') };
  searchFieldsCache.set(item, fields);
  return fields;
}

function relevance(fields, phrase, tokens) {
  if (phrase && fields.names.includes(phrase)) return 5;
  if (phrase && fields.names.some(name => name.startsWith(phrase))) return 4;
  if (tokens.every(token => fields.identifiers.includes(token))) return 3;
  if (tokens.every(token => fields.labels.includes(token))) return 2;
  return tokens.every(token => fields.all.includes(token)) ? 1 : 0;
}

function groupRepositories(items) {
  const groups = new Map();
  for (const item of items) {
    const key = item.repo?.url?.toLowerCase() || item.id;
    const group = groups.get(key);
    if (group) group.repositoryCount++;
    else groups.set(key, { ...item, repositoryCount: 1 });
  }
  return [...groups.values()];
}

function interleave(items, key) {
  const groups = new Map();
  const rows = [];
  for (const item of items) {
    const group = key(item);
    const index = groups.get(group) || 0;
    groups.set(group, index + 1);
    (rows[index] ??= []).push(item);
  }
  return rows.flat();
}

function recommendationPool(sorted) {
  const unique = new Map();
  for (const item of sorted) {
    const key = item.repo?.url?.toLowerCase() || item.id;
    if (!unique.has(key)) unique.set(key, item);
  }
  const domains = interleave(unique.values(), classifyCatalogDomain);
  return interleave(domains, classifyCatalogSection);
}

export function filterCatalogItems(items, options) {
  return searchCatalog(items, options).items;
}

function snapshotIndex(items) {
  const cached = snapshotIndexes.get(items);
  if (cached) return cached;
  const all = emptyCatalogCounts();
  const verified = emptyCatalogCounts();
  const categories = { all: items.length };
  const rows = items.map(item => {
    const section = classifyCatalogSection(item);
    const domain = classifyCatalogDomain(item);
    const checked = Boolean(verifiedCatalogCommit(item));
    countCatalogItem(all, section, domain);
    if (checked) countCatalogItem(verified, section, domain);
    categories[item.category] = (categories[item.category] || 0) + 1;
    return { section, domain, checked };
  });
  const index = { rows, all, verified, categories };
  snapshotIndexes.set(items, index);
  return index;
}

export function searchCatalogSnapshot(catalog, options) {
  const index = snapshotIndex(catalog.items);
  return {
    ...searchItems(catalog.items, options, index),
    sectionCounts: { ...index.all.sectionCounts },
    categoryCounts: { ...index.categories }
  };
}

export function searchCatalog(items, options) {
  return searchItems(items, options, null);
}

function searchItems(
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
    groupByRepo = false,
    repository = '',
    installedIds = null,
    updatableIds = null,
    sort = 'featured',
    ids = null
  } = {},
  index
) {
  const q = String(query || '').trim().toLowerCase();
  const tokens = q.split(/\s+/);
  const phrase = q.replace(/[-_\s]+/g, ' ').trim();
  const scores = new Map();
  const repoKey = repository.toLowerCase();
  let verifiedCount = 0;
  const idSet = Array.isArray(ids) ? new Set(ids) : null;
  const instSet = Array.isArray(installedIds) ? new Set(installedIds) : null;
  const updSet = Array.isArray(updatableIds) ? new Set(updatableIds) : null;
  const reuseCounts = index && !q && !repoKey && !idSet &&
    [category, type, platform, riskHint, statusFilter].every(value => !value || value === 'all');
  const counts = reuseCounts ? structuredClone(verifiedOnly ? index.verified : index.all) : emptyCatalogCounts();
  const filtered = items.filter((item, position) => {
    if (repoKey && item.repo?.url?.toLowerCase() !== repoKey) return false;
    const aliases = idSet || instSet || updSet ? catalogAliasIds(item) : [];
    if (idSet && !idSet.has(item.id) && !aliases.some((id) => idSet.has(id))) return false;
    const installed = instSet && (instSet.has(item.id) || aliases.some((id) => instSet.has(id)));
    if (statusFilter === 'installed' && instSet && !installed) return false;
    if (statusFilter === 'not-installed' && installed) return false;
    if (statusFilter === 'updatable' && !updSet?.has(item.id) && !aliases.some((id) => updSet?.has(id))) return false;
    if (category && category !== 'all' && item.category !== category) return false;
    if (type && type !== 'all' && item.type !== type) return false;
    if (platform && platform !== 'all' && !(item.platforms || []).includes(platform)) return false;
    if (riskHint && riskHint !== 'all' && item.riskHint !== riskHint) return false;
    if (q) {
      const score = relevance(searchFields(item), phrase, tokens);
      if (!score) return false;
      scores.set(item, score);
    }
    const row = index?.rows[position];
    const verified = row?.checked ?? Boolean(verifiedCatalogCommit(item));
    if (verifiedOnly && !verified) return false;
    const itemSection = row?.section ?? classifyCatalogSection(item);
    const itemDomain = row?.domain ?? classifyCatalogDomain(item);
    if (!reuseCounts) countCatalogItem(counts, itemSection, itemDomain);
    if (section && section !== 'all' && itemSection !== section) return false;
    if (domain && domain !== 'all' && itemDomain !== domain) return false;
    if (verified) verifiedCount++;
    return true;
  });

  if (sort === 'stars') {
    filtered.sort((a, b) => (b.stats?.stars || 0) - (a.stats?.stars || 0));
  } else if (sort === 'recent') {
    filtered.sort((a, b) =>
      String(b.latest?.publishedAt || '').localeCompare(String(a.latest?.publishedAt || ''))
    );
  } else {
    filtered.sort((a, b) => {
      const rank = q ? scores.get(b) - scores.get(a) : 0;
      if (rank) return rank;
      const w = (b.featuredWeight || 0) - (a.featuredWeight || 0);
      if (w !== 0) return w;
      return (b.stats?.stars || 0) - (a.stats?.stars || 0);
    });
  }

  return {
    items: sort === 'recommended' ? recommendationPool(filtered) : groupByRepo ? groupRepositories(filtered) : filtered,
    matchCounts: counts.sectionCounts,
    domainCounts: counts.domainCounts,
    verifiedCount
  };
}

export function sanitizeReadmeText(markdown) {
  return String(markdown || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(['"]).*?\1/gi, '');
}

function readRepositoryReadme(readmeUrl, opts, retryFailed) {
  const key = JSON.stringify([getMarketPaths().root, readmeUrl]);
  const maxBytes = opts.maxBytes ?? 4 * 1024 * 1024;
  const existing = readmeCache.get(key);
  if (!opts.forceRefresh && !opts.signal && existing?.expiresAt > Date.now() && !(retryFailed && existing.failed) && existing.fetchImpl === opts.fetchImpl &&
      (existing.maxBytes === maxBytes || (existing.bytes !== undefined && existing.bytes <= maxBytes))) {
    return existing.request;
  }
  const entry = { fetchImpl: opts.fetchImpl, maxBytes, expiresAt: Date.now() + 15 * 60_000 };
  entry.request = fetchWithFallback(readmeUrl, { expect: 'text', timeoutMs: 10000, ...opts })
    .then(({ data }) => {
      entry.bytes = Buffer.byteLength(data, 'utf8');
      if (entry.bytes > 512 * 1024 && readmeCache.get(key) === entry) readmeCache.delete(key);
      const markdown = sanitizeReadmeText(data);
      if (!markdown.trim()) throw new Error('Empty README response');
      return markdown;
    }).catch((error) => {
      entry.failed = true;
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
    return { markdown: await readRepositoryReadme(readmeUrl, opts, true), fallback: false };
  } catch (error) {
    console.warn('[agy-market:catalog] Could not load README', error.message);
    return { markdown: '', fallback: true };
  }
}

export async function cachedCatalogPreviews(item, generatedAt, opts = {}) {
  if (!item?.readmeUrl) return [];
  const key = catalogHash([generatedAt, item.id, item.readmeUrl, verifiedCatalogCommit(item), item.latest?.commitSha]);
  const target = path.join(getMarketPaths().assetsCacheDir, 'preview_' + key + '.json');
  return withMediaCacheRequest(target, opts, request => loadCatalogPreviews(item, opts, target, request));
}

async function loadCatalogPreviews(item, opts, target, { current, save }) {
  try {
    const cached = opts.forceRefresh ? null : await readJsonSafe(target, null);
    if (cached && Date.now() - cached.savedAt < CATALOG_STALE_MS) {
      const urls = catalogScreenshotUrls({ ...item, screenshots: cached.urls });
      if (JSON.stringify(urls) !== JSON.stringify(cached.urls)) throw new Error('Invalid cached preview URLs');
      const now = new Date();
      await fs.utimes(target, now, now);
      return urls;
    }
  } catch (error) {
    console.warn('[agy-market:catalog] Cannot reuse README previews', item.id, error.message);
  }
  if (!current()) return [];
  const urls = await fetchCatalogPreviewImages(item, opts);
  await save({ savedAt: Date.now(), urls });
  return urls;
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
  }, false);
  return extractCatalogScreenshots(markdown, item, readme.href);
}
