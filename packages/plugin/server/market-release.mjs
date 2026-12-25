import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { fetchWithFallback } from './network.mjs';
import { getMarketPaths, loadSettings } from './state.mjs';
import { OFFICIAL_MARKET_REPOSITORY } from './update-policy.mjs';

const releases = 'https://github.com/' + OFFICIAL_MARKET_REPOSITORY + '/releases';
const compareVersions = new Intl.Collator('en', { numeric: true }).compare;
const minute = 60_000;
let session;

function releaseSession(token) {
  const key = getMarketPaths().root + ':' + createHash('sha256').update(token).digest('hex');
  if (session?.key !== key) session = { key };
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
  let apiIssue = state.rateLimit;
  if (!(Date.parse(apiIssue?.retryAt) > Date.now())) {
    state.rateLimit = undefined;
    try {
      return { latestVersion: await apiVersion(token, options) };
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
    return { latestVersion, source: 'release-checksum', apiIssue };
  } catch (error) {
    signal?.throwIfAborted();
    const assetIssue = issue(error);
    console.warn('[agy-market:updates] Latest release checksum unavailable', assetIssue);
    return { apiIssue, assetIssue };
  }
}

async function queryRelease(state, token, options) {
  const { signal, fetchImpl, automatic, requireAvailable } = options;
  // Only UI checks share results. Installation always revalidates the current target.
  if (requireAvailable) state.cached = undefined;
  if (requireAvailable || signal || fetchImpl || automatic === undefined) {
    return lookupVersion(state, token, signal, fetchImpl);
  }
  if (state.pending) return state.pending;
  const cached = state.cached;
  if (automatic && cached && Date.now() < cached.nextCheckAt) return cached;
  state.pending = lookupVersion(state, token).then(result => {
    const now = Date.now();
    const retry = Date.parse(result.apiIssue?.retryAt);
    // The public checksum can recover while the API is still rate limited.
    const nextCheckAt = result.latestVersion ? now + 30 * minute
      : Math.min(now + 5 * minute, retry > now ? retry + 1000 : Infinity);
    state.cached = { ...result, nextCheckAt };
    console.error('[agy-market:updates] Market release check', automatic ? 'automatic' : 'manual',
      result.latestVersion || 'unavailable', 'next', new Date(nextCheckAt).toISOString());
    return state.cached;
  }).finally(() => { state.pending = undefined; });
  return state.pending;
}

export async function checkOfficialMarketRelease(options = {}) {
  const { manifestPath = new URL('../plugin.json', import.meta.url), signal, requireAvailable } = options;
  const { version: installedVersion } = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  if (typeof installedVersion !== 'string' || !installedVersion.trim()) throw new Error('Installed AGY Market manifest has no version');
  const { githubToken } = await loadSettings();
  signal?.throwIfAborted();
  const result = await queryRelease(releaseSession(githubToken), githubToken, options);
  const { latestVersion, apiIssue, assetIssue } = result;
  if (!latestVersion) {
    const retryAt = apiIssue.retryAt || assetIssue?.retryAt;
    if (requireAvailable) {
      const reason = [apiIssue.code, assetIssue?.code, retryAt].filter(Boolean).join(' · ');
      throw Object.assign(new Error('AGY Market release check failed: ' + reason), { retryAt });
    }
    return { status: 'unavailable', installedVersion, latestVersion: '', releaseUrl: releases, ...result };
  }
  const order = compareVersions(installedVersion, latestVersion);
  const status = order < 0 ? 'update-available' : order > 0 ? 'ahead' : 'up-to-date';
  return { status, installedVersion, ...result, releaseUrl: releases + '/tag/v' + latestVersion };
}
