import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fetchWithFallback } from './network.mjs';
import { atomicWriteJson, getMarketPaths, loadSettings, readJsonSafe } from './state.mjs';
import { withStateLease } from './state-lease.mjs';
import { releaseConfig } from './release-config.mjs';
import { lookupManifest, readReleaseManifest } from './release-channels.mjs';
import { OFFICIAL_MARKET_REPOSITORY } from './update-policy.mjs';

const releases = 'https://github.com/' + OFFICIAL_MARKET_REPOSITORY + '/releases';
const compareVersions = new Intl.Collator('en', { numeric: true }).compare;
const minute = 60_000;
let session;

function releaseSession(token, installedVersion) {
  const root = getMarketPaths().root;
  const key = createHash('sha256').update(JSON.stringify([root, token, installedVersion, releaseConfig])).digest('hex');
  if (session?.key !== key) session = { key, root };
  return session;
}

function issue(error) {
  if (error.retryAt) return { code: 'rate-limit', retryAt: error.retryAt };
  if (error.httpStatus) return { code: 'HTTP ' + error.httpStatus };
  return { code: error.code || error.cause?.code || 'request-failed' };
}

async function apiVersion(token, options) {
  const headers = { 'Cache-Control': 'no-cache' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const { data } = await fetchWithFallback('https://api.github.com/repos/' + OFFICIAL_MARKET_REPOSITORY + '/releases?per_page=20', {
    ...options, headers, expect: 'json', maxBytes: 1024 * 1024
  });
  if (!Array.isArray(data)) throw Object.assign(new Error('Unexpected release metadata'), { code: 'invalid-release' });
  let version = '';
  for (const release of data) {
    const match = typeof release?.tag_name === 'string' && /^v(\d+\.\d+\.\d+)$/.exec(release.tag_name);
    if (!match || release.draft !== false || release.prerelease !== false || !Array.isArray(release.assets)) continue;
    const names = release.assets.map(asset => asset?.name);
    if (!names.includes('agy-market-' + release.tag_name + '.zip') || !names.includes('sha256sums.txt')) continue;
    if (!version || compareVersions(match[1], version) > 0) version = match[1];
  }
  if (!version) throw Object.assign(new Error('No official release with package and checksum'), { code: 'missing-assets' });
  return version;
}

function versionFromReleaseChecksum(text) {
  const match = /^[a-fA-F\d]{64}[ \t]+\*?agy-market-v(\d+\.\d+\.\d+)\.zip$/.exec(text.trim());
  if (!match) throw Object.assign(new Error('Invalid latest release checksum file'), { code: 'invalid-checksum' });
  return match[1];
}

async function lookupVersion(state, token, signal, fetchImpl) {
  const options = { directOnly: true, timeoutMs: 8000, signal, fetchImpl };
  const feed = await lookupManifest(releaseConfig, { signal, fetchImpl, timeoutMs: 5000 });
  if (feed.latestVersion || releaseConfig.publicKey) return feed;
  const diagnostics = feed.issues.every(failure => failure.code === 'HTTP 404') ? {} : { issues: feed.issues };
  let apiIssue = state.rateLimit;
  if (!(Date.parse(apiIssue?.retryAt) > Date.now())) {
    state.rateLimit = undefined;
    try {
      return { ...diagnostics, latestVersion: await apiVersion(token, options) };
    } catch (error) {
      signal?.throwIfAborted();
      apiIssue = issue(error);
      console.warn('[agy-market:updates] Official release API failed', apiIssue);
      if (apiIssue.retryAt) state.rateLimit = apiIssue;
    }
  }

  try {
    // The public latest asset redirects through the tagged release. Never forward API credentials.
    const { data } = await fetchWithFallback(releases + '/latest/download/sha256sums.txt', {
      ...options, expect: 'text', maxBytes: 64 * 1024, headers: { 'Cache-Control': 'no-cache' },
      redirectOrigins: ['https://github.com', 'https://release-assets.githubusercontent.com']
    });
    const latestVersion = versionFromReleaseChecksum(data);
    console.error('[agy-market:updates] Latest version from official checksum', latestVersion);
    return { ...diagnostics, latestVersion, source: 'release-checksum', apiIssue };
  } catch (error) {
    signal?.throwIfAborted();
    const assetIssue = issue(error);
    console.warn('[agy-market:updates] Latest release checksum unavailable', assetIssue);
    return { ...diagnostics, apiIssue, assetIssue };
  }
}

function earliestRetry(result) {
  const issues = [result.apiIssue, result.assetIssue, ...(result.issues || [])];
  const times = issues.map(i => Date.parse(i?.retryAt)).filter(Number.isFinite);
  return times.length ? Math.min(...times) : undefined;
}

function invalidSnapshot(reason) {
  throw Object.assign(new Error(reason), { code: 'invalid-release-cache' });
}

function validateSnapshot(result) {
  const validVersion = value => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value);
  const validIssue = issue => typeof issue?.code === 'string' &&
    (issue.code !== 'release-regression' || (validVersion(issue.observedVersion) && validVersion(result.lastKnownVersion))) &&
    (issue.code !== 'rate-limit' || Number.isFinite(Date.parse(issue.retryAt)));
  if (!Number.isSafeInteger(result?.checkedAt) || !Number.isSafeInteger(result.nextCheckAt)
      || result.nextCheckAt <= result.checkedAt || result.nextCheckAt - result.checkedAt > 30 * minute
      || (result.latestVersion !== undefined && !validVersion(result.latestVersion))
      || (result.lastKnownVersion !== undefined && !validVersion(result.lastKnownVersion))
      || (result.issues !== undefined && (!Array.isArray(result.issues) || result.issues.length > 10 ||
          !result.issues.every(i => validIssue(i) && typeof i.source === 'string')))
      || (result.cacheIssue !== undefined && result.cacheIssue?.code !== 'invalid-release-cache')
      || (result.apiIssue !== undefined && !validIssue(result.apiIssue))
      || (result.assetIssue !== undefined && !validIssue(result.assetIssue))
      || (!result.latestVersion && !result.apiIssue && !result.assetIssue && !result.issues?.length)) {
    invalidSnapshot('Invalid market release cache entry');
  }
  if (result.manifest || (result.latestVersion && releaseConfig.publicKey)) {
    const manifest = readReleaseManifest(result.manifest, releaseConfig.publicKey);
    if (manifest.version !== result.latestVersion) invalidSnapshot('Cached release version mismatch');
  }
  return result;
}

async function readSnapshot(state) {
  const file = path.join(state.root, 'market-release.json');
  try {
    const saved = await readJsonSafe(file, undefined);
    if (saved === undefined) return {};
    if (typeof saved?.key !== 'string') invalidSnapshot('Missing market release cache key');
    if (saved.key !== state.key) return {};
    return { cached: validateSnapshot(saved.result) };
  } catch (error) {
    if (!(error instanceof SyntaxError) && !['invalid-release-cache', 'invalid-manifest', 'invalid-signature'].includes(error.code)) throw error;
    console.error('[agy-market:updates] Invalid release cache, requesting a fresh manifest', file, error.message);
    return { cacheIssue: { code: 'invalid-release-cache' } };
  }
}

function guardVersion(result, cached) {
  const previous = cached?.latestVersion || cached?.lastKnownVersion;
  if (!previous) return result;
  if (!result.latestVersion) return { ...result, lastKnownVersion: previous };
  if (compareVersions(result.latestVersion, previous) >= 0) return result;
  const regression = { code: 'release-regression', observedVersion: result.latestVersion,
    source: result.source || 'GitHub API' };
  console.error('[agy-market:updates] Older release ignored', regression, 'last known', previous);
  return { lastKnownVersion: previous, issues: [regression, ...(result.issues || [])],
    ...(result.apiIssue ? { apiIssue: result.apiIssue } : {}) };
}

async function refreshSnapshot(state, token, options, request) {
  const { cached, cacheIssue } = await readSnapshot(state);
  const now = Date.now();
  if (options.automatic && cached && now >= cached.checkedAt && now < cached.nextCheckAt) return cached;
  request.network = true;
  if (cached?.apiIssue?.retryAt) state.rateLimit = cached.apiIssue;
  const fresh = await lookupVersion(state, token, options.signal, options.fetchImpl);
  const result = guardVersion(fresh, cached);
  const checkedAt = Date.now();
  const retry = earliestRetry(result);
  const nextCheckAt = result.latestVersion ? checkedAt + 30 * minute
    : Math.min(checkedAt + 5 * minute, retry ? Math.max(checkedAt, retry) + 1000 : Infinity);
  const snapshot = { ...result, checkedAt, nextCheckAt, ...(cacheIssue ? { cacheIssue } : {}) };
  await atomicWriteJson(path.join(state.root, 'market-release.json'), { key: state.key, result: snapshot });
  console.error('[agy-market:updates] Market release check', options.automatic ? 'automatic' : 'manual',
    result.latestVersion || 'unavailable', 'next', new Date(nextCheckAt).toISOString());
  return snapshot;
}

async function queryRelease(state, token, options) {
  const { signal, fetchImpl, automatic, requireAvailable } = options;
  if (requireAvailable || automatic === undefined) {
    const fresh = await lookupVersion(state, token, signal, fetchImpl);
    const { cached } = await readSnapshot(state);
    return guardVersion(fresh, cached);
  }
  const pending = state.pending;
  if (pending) {
    const result = await pending.promise;
    signal?.throwIfAborted();
    if (automatic || pending.network) return result;
    return queryRelease(state, token, options);
  }
  const request = { network: false };
  request.promise = withStateLease('market-release', () => refreshSnapshot(state, token, options, request),
    { root: state.root }).finally(() => { state.pending = undefined; });
  state.pending = request;
  return request.promise;
}

export async function checkOfficialMarketRelease(options = {}) {
  const { manifestPath = new URL('../plugin.json', import.meta.url), signal, requireAvailable } = options;
  const { version: installedVersion } = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  if (typeof installedVersion !== 'string' || !installedVersion.trim()) throw new Error('Installed AGY Market manifest has no version');
  const { githubToken } = await loadSettings();
  signal?.throwIfAborted();
  const result = await queryRelease(releaseSession(githubToken, installedVersion), githubToken, options);
  const { latestVersion, apiIssue, assetIssue } = result;
  if (!latestVersion) {
    const retry = earliestRetry(result);
    const retryAt = retry ? new Date(retry).toISOString() : undefined;
    if (requireAvailable) {
      const reason = [...(result.issues || []).map(i => i.source + ' ' + i.code), apiIssue?.code, assetIssue?.code, retryAt].filter(Boolean).join(' · ');
      throw Object.assign(new Error('AGY Market release check failed: ' + reason), { retryAt });
    }
    const known = result.lastKnownVersion;
    const lastKnownUpdate = known && compareVersions(known, installedVersion) > 0 ? known : null;
    return { status: 'unavailable', installedVersion, latestVersion: '', releaseUrl: releases, ...result,
      ...(lastKnownUpdate ? { lastKnownUpdate } : {}) };
  }
  const order = compareVersions(installedVersion, latestVersion);
  const status = order < 0 ? 'update-available' : order > 0 ? 'ahead' : 'up-to-date';
  return { status, installedVersion, ...result, releaseUrl: releases + '/tag/v' + latestVersion };
}
