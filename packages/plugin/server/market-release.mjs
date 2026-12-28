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
const tagSource = 'GitHub (tag)';
const checksumSources = new Set(['GitHub', 'GitHub Raw', 'release-checksum', tagSource]);
const compareVersions = new Intl.Collator('en', { numeric: true }).compare;
const minute = 60_000;
let session;

function releaseSession(token, installedVersion) {
  const root = getMarketPaths().root;
  const key = createHash('sha256').update(JSON.stringify([root, token, installedVersion, releaseConfig])).digest('hex');
  if (session?.key !== key) session = { key, root, installedVersion };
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

function parseReleaseChecksum(text) {
  const match = /^([a-fA-F\d]{64})[ \t]+\*?agy-market-v(\d+\.\d+\.\d+)\.zip$/.exec(text.trim());
  if (!match) throw Object.assign(new Error('Invalid latest release checksum file'), { code: 'invalid-checksum' });
  return { sha256: match[1].toLowerCase(), version: match[2] };
}

async function releaseChecksum(options) {
  const { data } = await fetchWithFallback(releases + '/latest/download/sha256sums.txt', {
    ...options, expect: 'text', maxBytes: 64 * 1024, headers: { 'Cache-Control': 'no-cache' },
    redirectOrigins: ['https://github.com', 'https://release-assets.githubusercontent.com']
  });
  return parseReleaseChecksum(data);
}

function coolingDown(failure) {
  return failure?.code === 'rate-limit' && Date.parse(failure.retryAt) > Date.now();
}

function resolvesConflict(prior, version, sources) {
  if (!prior) return true;
  if (!version) return false;
  return compareVersions(version, prior.observedVersion) > 0 ||
    (version === prior.observedVersion && prior.sources.every(source => sources?.includes(source)));
}

async function lookupVersion(installedVersion, token, { signal, fetchImpl }, cached) {
  const options = { directOnly: true, timeoutMs: 8000, signal, fetchImpl };
  const cooldowns = new Map(cached?.issues?.filter(coolingDown).map(i => [i.source, i]));
  const { divergent, ...feed } = await lookupManifest(releaseConfig, { signal, fetchImpl, timeoutMs: 5000 }, cooldowns);
  const diagnostics = {};
  if (coolingDown(cached?.apiIssue)) diagnostics.apiIssue = cached.apiIssue;
  if (coolingDown(cached?.assetIssue)) diagnostics.assetIssue = cached.assetIssue;

  const previousConflict = cached?.issues?.find(i => i.code === 'conflicting-manifests');
  const known = cached?.latestVersion || cached?.lastKnownVersion;
  const regressed = feed.latestVersion && known && compareVersions(feed.latestVersion, known) < 0;
  const resolved = resolvesConflict(previousConflict, feed.latestVersion, feed.sources);
  if (releaseConfig.publicKey || (!feed.conflict && !feed.issues.length && !divergent && !regressed && resolved)) {
    return { ...feed, ...diagnostics };
  }
  if (feed.latestVersion || feed.issues.some(i => i.code !== 'HTTP 404')) diagnostics.issues = feed.issues;

  async function probe(field, query) {
    if (diagnostics[field]) return;
    try {
      return await query();
    } catch (error) {
      signal?.throwIfAborted();
      diagnostics[field] = issue(error);
      console.warn('[agy-market:updates] Official release query failed', field, diagnostics[field]);
    }
  }

  console.error('[agy-market:updates] Cross-checking official sources', {
    manifest: feed.latestVersion, conflict: feed.conflict?.version, priorConflict: previousConflict?.observedVersion, known, divergent
  });
  const [apiResult, asset] = await Promise.all([
    probe('apiIssue', () => apiVersion(token, options)),
    probe('assetIssue', () => releaseChecksum(options))
  ]);
  const useAsset = asset && (!apiResult || compareVersions(asset.version, apiResult) > 0);
  const latestVersion = useAsset ? asset.version : apiResult;
  if (feed.conflict) {
    if (!latestVersion || compareVersions(latestVersion, feed.conflict.version) <= 0) return { ...feed, ...diagnostics };
    console.warn('[agy-market:updates] Newer official release supersedes manifest conflict', feed.conflict, latestVersion);
  }
  if (feed.latestVersion && (!latestVersion || compareVersions(feed.latestVersion, latestVersion) >= 0)) {
    if (!latestVersion && !regressed && compareVersions(feed.latestVersion, installedVersion) <= 0) return diagnostics;
    if (asset?.version === feed.latestVersion) {
      const sources = [...feed.sources, 'release-checksum'];
      if (asset.sha256 !== feed.manifest.sha256) return { ...diagnostics, conflict: { version: asset.version, sources } };
      return { ...feed, ...diagnostics, sources };
    }
    return { ...feed, ...diagnostics };
  }
  if (!latestVersion) return diagnostics;
  return { ...diagnostics, latestVersion, ...(useAsset ? { source: 'release-checksum' } : {}),
    ...(asset?.version === latestVersion ? { sha256: asset.sha256, sources: ['release-checksum'] } : {}) };
}

async function taggedChecksum(version, { signal, fetchImpl }) {
  const filename = 'agy-market-v' + version + '.zip';
  const { data } = await fetchWithFallback(releases + '/download/v' + version + '/sha256sums.txt', {
    directOnly: true, signal, fetchImpl, expect: 'text', timeoutMs: 8000, maxBytes: 64 * 1024,
    headers: { 'Cache-Control': 'no-cache' }, redirectOrigins: ['https://release-assets.githubusercontent.com']
  });
  const matches = data.split(/\r?\n/).flatMap(line => {
    const match = /^([a-f\d]{64})\s+\*?(\S+)\s*$/i.exec(line);
    return match?.[2] === filename ? [match[1].toLowerCase()] : [];
  });
  if (matches.length !== 1) throw Object.assign(new Error('No unique SHA-256 checksum for ' + filename), { code: 'invalid-checksum' });
  return matches[0];
}

function releaseDigest(result) {
  const sha256 = result?.manifest?.sha256 || result?.sha256 || result?.taggedSha256;
  if (!result?.latestVersion || !sha256) return;
  const source = result.manifest ? result.source : result.sha256 ? result.checksumSource || 'release-checksum' : tagSource;
  return { version: result.latestVersion, sha256, source };
}

async function verifyInstallChecksum(fresh, cached, confirmed, options) {
  const version = fresh.latestVersion;
  if (!version || releaseConfig.publicKey) return fresh;
  if (!fresh.manifest && !fresh.sha256 && confirmed?.version === version) {
    // A historical digest constrains the download but cannot stand in for a live source during conflict recovery.
    fresh = { ...fresh, sha256: confirmed.sha256, checksumSource: confirmed.source };
  }
  const prior = cached?.issues?.find(i => i.code === 'conflicting-manifests');
  const previousFailure = cached?.issues?.find(i => i.source === tagSource && i.observedVersion === version);
  const recheck = previousFailure || (prior?.observedVersion === version && prior.sources.includes(tagSource));
  if (!recheck && !(options.requireAvailable && options.expectedVersion === version)) return fresh;

  const { issues = [], apiIssue, assetIssue } = fresh;
  const diagnostics = { issues, apiIssue, assetIssue };
  if (coolingDown(previousFailure)) return { ...diagnostics, issues: [...issues, previousFailure] };
  let sha256;
  try {
    sha256 = await taggedChecksum(version, options);
  } catch (error) {
    options.signal?.throwIfAborted();
    const failure = { source: tagSource, observedVersion: version, ...issue(error) };
    console.error('[agy-market:updates] Tagged checksum unavailable', version, failure, error.message);
    return { ...diagnostics, issues: [...issues, failure] };
  }
  const sources = [...(fresh.sources || []), tagSource];
  const expected = fresh.manifest?.sha256 || fresh.sha256;
  if (expected && expected !== sha256) {
    if (fresh.checksumSource && fresh.checksumSource !== tagSource) sources.unshift(fresh.checksumSource);
    return { ...diagnostics, conflict: { version, sources } };
  }
  return { ...fresh, taggedSha256: sha256, sources };
}

function checkAgreement(fresh, cached) {
  const { sources, conflict, ...result } = fresh;
  const prior = cached?.issues?.find(i => i.code === 'conflicting-manifests');
  if (!conflict && resolvesConflict(prior, result.latestVersion, sources)) return result;
  const keepPrior = prior && (!conflict || compareVersions(prior.observedVersion, conflict.version) > 0);
  const observedVersion = keepPrior ? prior.observedVersion : conflict.version;
  const required = new Set(keepPrior ? prior.sources : conflict.sources);
  if (prior?.observedVersion === observedVersion) prior.sources.forEach(source => required.add(source));
  const failure = { code: 'conflicting-manifests', observedVersion, sources: [...required], source: [...required].join(' / ') };
  console.error('[agy-market:updates] Release digest disagreement', failure);
  const blocked = { issues: [failure, ...(result.issues || [])] };
  if (result.apiIssue) blocked.apiIssue = result.apiIssue;
  if (result.assetIssue) blocked.assetIssue = result.assetIssue;
  return blocked;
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
    (issue.code !== 'conflicting-manifests' || (validVersion(issue.observedVersion) && Array.isArray(issue.sources) &&
      (issue.sources.length >= 2 || issue.sources[0] === tagSource) && issue.sources.every(source => typeof source === 'string'))) &&
    (issue.code !== 'release-regression' || (validVersion(issue.observedVersion) && validVersion(result.lastKnownVersion))) &&
    (issue.code !== 'rate-limit' || Number.isFinite(Date.parse(issue.retryAt)));
  if (!Number.isSafeInteger(result?.checkedAt) || !Number.isSafeInteger(result.nextCheckAt)
      || result.nextCheckAt <= result.checkedAt || result.nextCheckAt - result.checkedAt > 30 * minute
      || (result.latestVersion !== undefined && !validVersion(result.latestVersion))
      || (result.sha256 !== undefined && (!result.latestVersion || typeof result.sha256 !== 'string' ||
          !/^[a-f0-9]{64}$/.test(result.sha256) || (result.manifest && result.manifest.sha256 !== result.sha256)))
      || (result.checksumSource !== undefined && !checksumSources.has(result.checksumSource))
      || (result.taggedSha256 !== undefined && (!result.latestVersion || typeof result.taggedSha256 !== 'string' ||
          !/^[a-f0-9]{64}$/.test(result.taggedSha256) ||
          (result.manifest && result.manifest.sha256 !== result.taggedSha256) ||
          (result.sha256 && result.sha256 !== result.taggedSha256)))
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
    const cached = validateSnapshot(saved.result);
    const { confirmed } = saved;
    if (confirmed !== undefined && (cached.latestVersion || !cached.lastKnownVersion ||
        confirmed?.version !== cached.lastKnownVersion || !checksumSources.has(confirmed.source) ||
        typeof confirmed.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(confirmed.sha256))) {
      invalidSnapshot('Invalid confirmed market release digest');
    }
    return { cached, confirmed: releaseDigest(cached) || confirmed };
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
    ...(result.apiIssue ? { apiIssue: result.apiIssue } : {}),
    ...(result.assetIssue ? { assetIssue: result.assetIssue } : {}) };
}

async function refreshSnapshot(state, token, options, request) {
  const { cached, cacheIssue, confirmed } = await readSnapshot(state);
  const now = Date.now();
  if (!options.requireAvailable && options.automatic && cached && now >= cached.checkedAt && now < cached.nextCheckAt) return cached;
  request.network = true;
  const fresh = await lookupVersion(state.installedVersion, token, options, cached);
  const verified = await verifyInstallChecksum(fresh, cached, confirmed, options);
  const result = guardVersion(checkAgreement(verified, cached), cached);
  const limitedTag = cached?.issues?.find(i => i.source === tagSource && coolingDown(i));
  if (limitedTag && !result.latestVersion && !result.issues?.some(i => i.source === tagSource)) {
    result.issues = [...(result.issues || []), limitedTag];
    console.info('[agy-market:updates] Retaining tagged checksum cooldown', limitedTag.observedVersion, limitedTag.retryAt);
  }
  const kind = options.requireAvailable ? 'installation' : options.automatic ? 'automatic' : 'manual';
  return saveSnapshot(state, result, cacheIssue, kind, confirmed);
}

async function saveSnapshot(state, result, cacheIssue, kind, previous) {
  const checkedAt = Date.now();
  const retry = earliestRetry(result);
  const interval = result.latestVersion ? 30 * minute : 5 * minute;
  const nextCheckAt = Math.min(checkedAt + interval, retry ? Math.max(checkedAt, retry) + 1000 : Infinity);
  const snapshot = { ...result, checkedAt, nextCheckAt, ...(cacheIssue ? { cacheIssue } : {}) };
  const confirmed = !releaseConfig.publicKey && !result.latestVersion && previous?.version === result.lastKnownVersion
    ? previous : undefined;
  await atomicWriteJson(path.join(state.root, 'market-release.json'), { key: state.key, result: snapshot, confirmed });
  console.error('[agy-market:updates] Market release check', kind,
    result.latestVersion || 'unavailable', result.source || (result.latestVersion ? 'GitHub API' : ''),
    'next', new Date(nextCheckAt).toISOString());
  return snapshot;
}

async function withLatestSnapshot(release, signal, operation) {
  const { githubToken } = await loadSettings();
  const state = releaseSession(githubToken, release.installedVersion);
  const pending = state.pending;
  if (pending) {
    try {
      await waitForCheck(pending.promise, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (!pending.signal?.aborted || error !== pending.signal.reason) throw error;
      console.info('[agy-market:updates] Concurrent check cancelled before ZIP verification completed');
    }
  }
  signal?.throwIfAborted();
  return withStateLease('market-release', async () => {
    const snapshot = await readSnapshot(state);
    signal?.throwIfAborted();
    return operation(state, snapshot);
  }, { root: state.root });
}

export async function withVerifiedMarketRelease(release, zipSize, signal, queue) {
  return withLatestSnapshot(release, signal, (_, { cached, cacheIssue }) => {
    const selected = releaseDigest(release);
    const current = releaseDigest(cached);
    if (!selected || !current || selected.version !== current.version || selected.sha256 !== current.sha256 ||
        (cached.manifest && cached.manifest.size !== zipSize)) {
      const conflict = cached?.issues?.find(i => i.code === 'conflicting-manifests');
      const code = conflict?.code || 'release-changed';
      console.error('[agy-market:updates] Blocking stale download before queue', {
        code, selected, current, cacheIssue, checkedAt: cached?.checkedAt, zipSize, manifestSize: cached?.manifest?.size
      });
      throw Object.assign(new Error(conflict ? 'AGY Market release check failed: ' + code :
        'AGY Market release changed during download'), { code });
    }
    return queue();
  });
}

export async function recordMarketPackageFailure(release) {
  await withLatestSnapshot(release, undefined, async (state, { cached, confirmed }) => {
    if (cached?.latestVersion !== release.latestVersion || cached.checkedAt !== release.checkedAt) {
      console.warn('[agy-market:updates] Keeping superseding release check after failed download', release.latestVersion);
      return;
    }
    const failure = { code: 'invalid-zip-sha256', source: 'AGY Market ZIP' };
    const { apiIssue, assetIssue, issues = [] } = cached;
    await saveSnapshot(state, { lastKnownVersion: release.latestVersion, issues: [failure, ...issues], apiIssue, assetIssue },
      cached.cacheIssue, 'verification failed', confirmed);
  });
}

async function waitForCheck(pending, signal) {
  signal?.throwIfAborted();
  if (!signal) return pending;
  let cancel;
  const aborted = new Promise((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

async function queryRelease(state, token, options) {
  const { signal, automatic, requireAvailable } = options;
  const pending = state.pending;
  if (pending) {
    try {
      const result = await waitForCheck(pending.promise, signal);
      signal?.throwIfAborted();
      if (!requireAvailable && (automatic || pending.network)) return result;
    } catch (error) {
      signal?.throwIfAborted();
      if (!pending.signal?.aborted || error !== pending.signal.reason) throw error;
      console.error('[agy-market:updates] Previous caller cancelled, resuming independent release check');
    }
    return queryRelease(state, token, options);
  }
  const request = { network: false, signal };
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
      const blocker = result.issues?.find(i => ['conflicting-manifests', 'release-regression'].includes(i.code));
      throw Object.assign(new Error('AGY Market release check failed: ' + reason), {
        ...(blocker && { code: blocker.code }), retryAt, nextCheckAt: result.nextCheckAt
      });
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
