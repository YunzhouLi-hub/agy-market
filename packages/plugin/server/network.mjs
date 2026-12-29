import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { disposeResponse, fetchPublicResponse, parsePublicUrl, readResponseBuffer, unsafeOutboundUrl } from './outbound.mjs';
import { ANTIGRAVITY_PLUGIN_MANIFESTS } from './plugin-manifest.mjs';
import { atomicWriteJson, ensureMarketDirs, getMarketPaths, loadSettings } from './state.mjs';

const FAILURE_THRESHOLD = 3;
const COOLDOWN_MS = 10 * 60 * 1000;
const RECOVERY_PROBE_INTERVAL_MS = 15000;
const RESPONSE_START_TIMEOUT_MS = 6000;
const RESPONSE_IDLE_TIMEOUT_MS = 6000;
const DIRECT_RETRY_DELAY_MS = 200;
const RETRYABLE_HTTP_STATUS = new Set([408, 500, 502, 503, 504]);
const RETRYABLE_TRANSPORT_CODES = new Set([
  'AGY_RESPONSE_START_TIMEOUT', 'AGY_RESPONSE_IDLE_TIMEOUT', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'EAI_AGAIN',
  'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'
]);
async function assetBudget() {
  const { assetCacheMiB } = await loadSettings();
  if (!Number.isInteger(assetCacheMiB) || assetCacheMiB < 50 || assetCacheMiB > 2048) {
    throw new Error('Invalid assetCacheMiB setting');
  }
  return assetCacheMiB * MIB;
}
const MIB = 1024 * 1024;
const RESPONSE_MAX_BYTES = { json: 64 * MIB, archive: 100 * MIB, text: 4 * MIB, binary: 8 * MIB, image: 8 * MIB };
const VALID_ICON_EXT = /\.(svg|png|jpe?g|webp|ico|gif|avif)(?:[?#].*)?$/i;
const IGNORE_ICON_PATTERN = /(shields\.io|badgen\.net|\/badge|star-history|komarev|actions\/workflows|glama\.ai|hol\.org|goreportcard|coveralls|codecov|travis-ci|sponsor|donate|wechat|alipay|paypal|buymeacoffee|ko-fi|qr[-_]?code|screenshot|preview|demo|before[-_]?after|infographic|\bhero\b)/i;
const iconMemoryCache = new Map();
const ICON_RETRY_MS = 30_000;
const NO_LOGO_TTL_MS = 24 * 60 * 60 * 1000;
const preferredRoutes = new Map();
const MAX_ROUTE_GROUPS = 64;

export function resetNetworkRoutes() {
  preferredRoutes.clear();
}

export function resetCircuitBreakers() {
  resetNetworkRoutes();
  iconMemoryCache.clear();
}

function getRouteGroup(target, expect, candidates) {
  const key = `${target.host}/${expect}`;
  const config = candidates.map((candidate) => candidate.key).join('\n');
  const previous = preferredRoutes.get(key);
  if (previous?.config === config) return previous;
  const group = { key, config, preferred: null, nextProbeAt: 0, circuits: new Map() };
  if (previous) preferredRoutes.delete(key);
  else if (preferredRoutes.size >= MAX_ROUTE_GROUPS) preferredRoutes.delete(preferredRoutes.keys().next().value);
  preferredRoutes.set(key, group);
  return group;
}

function recordFailure(group, candidate, source) {
  const previous = group.circuits.get(candidate.key);
  const now = Date.now();
  const failures = (previous?.cooldownUntil && previous.cooldownUntil <= now ? 0 : previous?.failures || 0) + 1;
  group.circuits.set(candidate.key, {
    source, failures, cooldownUntil: failures >= FAILURE_THRESHOLD ? now + COOLDOWN_MS : 0
  });
}

function routeSource(candidate) {
  const kind = candidate.key.split(':', 1)[0];
  try {
    return `${kind}@${new URL(candidate.url).host}`;
  } catch {
    return `${kind}@invalid`;
  }
}

function orderRoutes(candidates, group, skipCircuitBreaker) {
  const preferred = candidates.find((candidate) => candidate.key === group.preferred?.key);
  const ordered = preferred ? [preferred, ...candidates.filter((candidate) => candidate !== preferred)] : candidates;
  if (skipCircuitBreaker) return { ready: ordered, cooling: [] };
  const now = Date.now();
  const ready = [];
  const cooling = [];
  for (const candidate of ordered) {
    const cooled = (group.circuits.get(candidate.key)?.cooldownUntil || 0) > now;
    (cooled ? cooling : ready).push(candidate);
  }
  if (ready.length === 0 && cooling.length > 0 && now >= group.nextProbeAt) {
    group.nextProbeAt = now + RECOVERY_PROBE_INTERVAL_MS;
    cooling.sort((a, b) => group.circuits.get(a.key).cooldownUntil - group.circuits.get(b.key).cooldownUntil);
    ready.push(cooling.shift());
  }
  return { ready, cooling };
}

function toMirrorFriendlyUrl(targetUrl) {
  const codeloadMatch = String(targetUrl || '').match(
    /^https:\/\/codeload\.github\.com\/([^/]+)\/([^/]+)\/tar\.gz\/(.+)$/
  );
  if (codeloadMatch) {
    const [, owner, repo, ref] = codeloadMatch;
    return `https://github.com/${owner}/${repo}/archive/${ref}.tar.gz`;
  }
  return targetUrl;
}

export function buildCandidateUrls(targetUrl, settings) {
  const candidates = [];
  const order = Array.isArray(settings.routeOrder) && settings.routeOrder.length > 0
    ? settings.routeOrder
    : ['proxy', 'direct', 'mirror'];
  const prefix = (settings.proxyPrefix || '').trim();
  const mirrorTarget = toMirrorFriendlyUrl(targetUrl);

  for (const step of order) {
    if (step === 'proxy' && prefix) {
      const normalized = prefix.endsWith('/') ? prefix : `${prefix}/`;
      candidates.push({ key: `proxy:${normalized}`, url: `${normalized}${mirrorTarget}` });
    } else if (step === 'direct') {
      candidates.push({ key: 'direct', url: targetUrl });
    } else if (step === 'mirror') {
      for (const mirror of settings.mirrors || []) {
        const normalized = mirror.endsWith('/') ? mirror : `${mirror}/`;
        candidates.push({ key: `mirror:${normalized}`, url: `${normalized}${mirrorTarget}` });
      }
    }
  }

  if (candidates.length === 0) {
    candidates.push({ key: 'direct', url: targetUrl });
  }

  // jsDelivr fallback for raw.githubusercontent.com static files
  const rawMatch = targetUrl.match(
    /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/
  );
  if (rawMatch) {
    const [, owner, repo, branch, filePath] = rawMatch;
    candidates.push({
      key: 'jsdelivr',
      url: `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${branch}/${filePath}`
    });
  }

  const seen = new Set();
  return candidates.filter((candidate) => {
    if (seen.has(candidate.url)) return false;
    seen.add(candidate.url);
    return true;
  });
}

export function isValidArchiveMagic(buf) {
  if (!buf || buf.length < 4) return false;
  const isGzip = buf[0] === 0x1f && buf[1] === 0x8b;
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
  return isGzip || isZip;
}

export function looksLikeHtmlErrorPage(buf, contentType = '') {
  if (/text\/html/i.test(contentType)) return true;
  const head = buf.subarray(0, 256).toString('utf8').trimStart().toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html');
}

function imageMimeType(bytes) {
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (bytes.subarray(0, 4).toString('hex') === '00000100') return 'image/x-icon';
  if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.toString('ascii', 4, 8) === 'ftyp' && /^(avif|avis)$/.test(bytes.toString('ascii', 8, 12))) return 'image/avif';
  const start = bytes.subarray(0, 4096).toString('utf8')
    .replace(/^\s*(?:<\?xml\s[^?]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*/i, '');
  return /^<svg[\s/>]/i.test(start) ? 'image/svg+xml' : '';
}

export function isTransientNetworkError(error) {
  return RETRYABLE_HTTP_STATUS.has(error.httpStatus) ||
    RETRYABLE_TRANSPORT_CODES.has(error.code || error.cause?.code);
}

export function githubQuota(headers) {
  const values = ['limit', 'remaining', 'reset'].map(key => headers?.get?.('x-ratelimit-' + key));
  if (!values.every(value => /^\d+$/.test(value))) return undefined;
  const [limit, remaining, reset] = values.map(Number);
  if (!Number.isSafeInteger(limit) || limit <= 0 || remaining > limit || reset <= 0 || reset > 8.64e12) return undefined;
  return { limit, remaining, resetAt: new Date(reset * 1000).toISOString() };
}

async function readRoute(candidate, { expect, deadline, headers, signal, fetchImpl, allowedRedirects, maxBytes, onProgress }) {
  const controller = new AbortController();
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const abortAfter = (ms, code) => setTimeout(() => {
    controller.abort(Object.assign(new Error('Request timed out'), { code }));
  }, Math.max(1, ms));
  let timer = abortAfter(Math.min(RESPONSE_START_TIMEOUT_MS, deadline - Date.now()), 'AGY_RESPONSE_START_TIMEOUT');
  let response;
  try {
    response = await fetchPublicResponse(candidate.url, {
      headers, signal: requestSignal, fetchImpl, redirectOrigins: allowedRedirects
    });
    requestSignal.throwIfAborted();
    const quota = new URL(candidate.url).origin === 'https://api.github.com' ? githubQuota(response.headers) : undefined;
    if (!response.ok) {
      const error = Object.assign(new Error(`HTTP ${response.status}`), { httpStatus: response.status });
      if (quota) error.githubQuota = quota;
      const after = response.headers?.get?.('retry-after');
      const remaining = response.headers?.get?.('x-ratelimit-remaining');
      if (response.status === 429 || response.status === 403 && (after || remaining === '0')) {
        const now = Date.now();
        const delay = /^\d+$/.test(after) ? now + Number(after) * 1000 : Date.parse(after);
        const reset = remaining === '0' ? Number(response.headers.get('x-ratelimit-reset')) * 1000 : 0;
        const retry = Math.max(...[delay, reset].filter(ms => Number.isFinite(ms) && ms < 8.64e15));
        error.retryAt = new Date(retry > now ? retry : now + 60000).toISOString();
      }
      throw error;
    }
    const contentType = response.headers?.get?.('content-type') || '';
    const buffer = await readResponseBuffer(response, maxBytes, async (progress) => {
      clearTimeout(timer);
      const remaining = deadline - Date.now();
      timer = remaining > RESPONSE_IDLE_TIMEOUT_MS
        ? abortAfter(RESPONSE_IDLE_TIMEOUT_MS, 'AGY_RESPONSE_IDLE_TIMEOUT')
        : abortAfter(remaining, 'AGY_RESPONSE_TIMEOUT');
      await onProgress?.(progress);
    });
    requestSignal.throwIfAborted();

    if (expect === 'archive' && (looksLikeHtmlErrorPage(buffer, contentType) || !isValidArchiveMagic(buffer))) {
      throw new Error('Invalid archive magic bytes (possible proxy hijack HTML page)');
    }
    if (['json', 'text', 'image'].includes(expect) && looksLikeHtmlErrorPage(buffer, contentType)) {
      throw new Error(`Rejected HTML response instead of ${expect}`);
    }
    if (expect === 'image' && !imageMimeType(buffer)) throw new Error('Unsupported image format');
    let data = buffer;
    if (expect === 'text') data = buffer.toString('utf8');
    if (expect === 'json') {
      try {
        data = JSON.parse(buffer.toString('utf8'));
      } catch (error) {
        throw new Error('Invalid JSON response', { cause: error });
      }
    }
    return { data, buffer, sourceKey: candidate.key, contentType, ...(quota && { githubQuota: quota }) };
  } catch (error) {
    requestSignal.throwIfAborted();
    throw error;
  } finally {
    disposeResponse(response);
    clearTimeout(timer);
  }
}

export async function fetchWithFallback(
  targetUrl,
  {
    expect = 'text',
    timeoutMs = 20000,
    headers = {},
    settings: customSettings,
    skipCircuitBreaker = false,
    directOnly = false,
    redirectOrigins = [],
    maxBytes = RESPONSE_MAX_BYTES[expect],
    fetchImpl = globalThis.fetch,
    onProgress,
    signal
  } = {}
) {
  let target;
  const suppliedHeaders = headers instanceof Headers ? Object.fromEntries(headers) : headers;
  const requestHeaders = { 'User-Agent': 'agy-market/0.1.22', ...suppliedHeaders };
  const headerNames = new Set(Object.keys(requestHeaders).map((key) => key.toLowerCase()));
  const authenticated = headerNames.has('authorization');
  const requireDirect = directOnly || authenticated;
  try {
    target = parsePublicUrl(targetUrl);
    if (headerNames.has('cookie') || headerNames.has('proxy-authorization')) {
      throw unsafeOutboundUrl('unsupported credential header');
    }
    if (authenticated && target.origin !== 'https://api.github.com') {
      throw unsafeOutboundUrl('GitHub credentials require the official HTTPS API origin');
    }
    if (requireDirect && target.protocol !== 'https:') {
      throw unsafeOutboundUrl('direct requests require HTTPS');
    }
  } catch (error) {
    console.warn(`[agy-market:network] ${error.message}`);
    throw error;
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('Invalid response size limit');
  const allowedRedirects = requireDirect ? new Set(authenticated ? [] : redirectOrigins) : undefined;
  const configured = requireDirect
    ? [{ key: 'direct', url: target.href }]
    : buildCandidateUrls(target.href, customSettings || (await loadSettings()));
  const group = requireDirect ? null : getRouteGroup(target, expect, configured);
  const { ready, cooling } = group
    ? orderRoutes(configured, group, skipCircuitBreaker)
    : { ready: configured, cooling: [] };
  const errors = cooling.map((candidate) => `${routeSource(candidate)}: skipped (cooldown)`);
  let originMissing = false;
  let allMissing = ready.length > 0 && cooling.length === 0;
  for (const candidate of ready) {
    signal?.throwIfAborted();
    const source = routeSource(candidate);
    const options = { expect, deadline: Date.now() + timeoutMs, headers: requestHeaders, signal,
      fetchImpl, allowedRedirects, maxBytes, onProgress };
    try {
      let result;
      try {
        result = await readRoute(candidate, options);
      } catch (error) {
        signal?.throwIfAborted();
        if (!requireDirect || !isTransientNetworkError(error) || options.deadline - Date.now() <= DIRECT_RETRY_DELAY_MS) throw error;
        console.warn('[agy-market:network] Retrying direct request', target.host, expect, error.code || error.httpStatus);
        await delay(DIRECT_RETRY_DELAY_MS, undefined, { signal });
        result = await readRoute(candidate, options);
      }
      if (group) {
        group.circuits.delete(candidate.key);
        if (group.preferred?.key !== candidate.key) {
          group.preferred = { key: candidate.key, source };
          console.error('[agy-market:network] Verified route', group.key, source);
        }
      }
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      const resourceMissing = [400, 404, 410].includes(error.httpStatus);
      if (![404, 410].includes(error.httpStatus)) allMissing = false;
      else if (candidate.key === 'direct') originMissing = true;
      if (!resourceMissing) {
        console.warn('[agy-market:network] Route failed', target.host, expect, source, error.code || error.httpStatus || error.message);
      }
      if (requireDirect || (error.code === 'UNSAFE_OUTBOUND_URL' && candidate.key === 'direct')) throw error;
      if (error.code !== 'UNSAFE_OUTBOUND_URL' && !resourceMissing) {
        if (!skipCircuitBreaker) recordFailure(group, candidate, source);
        if (group.preferred?.key === candidate.key) group.preferred = null;
      }
      errors.push(`${source}: ${error.message}`);
    }
  }

  const failure = new Error(`All network sources failed for ${target.host}:\n${errors.join('\n')}`);
  if (originMissing || allMissing) failure.resourceMissing = true;
  throw failure;
}

const mediaRequests = new Map();
const mediaWrites = new Map();

export function withMediaCacheRequest(target, opts, load) {
  const active = mediaRequests.get(target);
  if (active && !opts.forceRefresh && !opts.signal && !active.signal && active.fetchImpl === opts.fetchImpl) {
    return active.promise;
  }

  const request = { signal: opts.signal, fetchImpl: opts.fetchImpl };
  const current = () => mediaRequests.get(target) === request;
  async function save(payload) {
    // A previous atomic rename may already be in progress. Only serialize writes, never downloads.
    while (current() && mediaWrites.has(target)) await mediaWrites.get(target);
    if (!current()) {
      console.error('[agy-market:assets] Skipped superseded write', path.basename(target));
      return;
    }
    let release;
    mediaWrites.set(target, new Promise(resolve => { release = resolve; }));
    try {
      await atomicWriteJson(target, payload);
    } finally {
      mediaWrites.delete(target);
      release();
    }
    await enforceAssetCacheLimit();
  }

  mediaRequests.set(target, request);
  request.promise = load({ current, save }).finally(() => {
    if (current()) mediaRequests.delete(target);
  });
  return request.promise;
}

async function readCachedImage(cachePath) {
  try {
    const cached = JSON.parse(await fs.readFile(cachePath, 'utf8'));
    const now = new Date();
    await fs.utimes(cachePath, now, now);
    return cached;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

export async function proxyAssetAsDataUri(url, opts = {}) {
  parsePublicUrl(url);
  const hash = crypto.createHash('sha256').update(`verified-asset:${url}`).digest('hex');
  const cachePath = path.join(getMarketPaths().assetsCacheDir, `${hash}.json`);
  return withMediaCacheRequest(cachePath, opts, ({ save }) => loadAsset(url, opts, cachePath, save));
}

async function loadAsset(url, opts, cachePath, save) {
  const cached = opts.forceRefresh ? null : await readCachedImage(cachePath);
  if (cached?.dataUri) return cached;

  const { buffer } = await fetchWithFallback(url, {
    timeoutMs: 10000,
    maxBytes: 5 * MIB,
    ...opts,
    expect: 'image'
  });

  const mimeType = imageMimeType(buffer);
  const payload = {
    dataUri: `data:${mimeType};base64,${buffer.toString('base64')}`,
    mimeType,
    bytes: buffer.length
  };
  await save(payload);
  return payload;
}

export function extractIconUrlFromReadme(markdown, rawBaseUrl) {
  const head = String(markdown || '').slice(0, 5000);
  const base = rawBaseUrl.endsWith('/') ? rawBaseUrl : `${rawBaseUrl}/`;
  const matches = [...head.matchAll(/<img\b([^>]*)>|!\[([^\]]*)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/gi)];
  for (const m of matches) {
    let rawSrc = '';
    let alt = '';
    let width = 0;
    if (m[1]) {
      rawSrc = m[1].match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1] || '';
      alt = m[1].match(/\balt\s*=\s*["']([^"']*)["']/i)?.[1] || '';
      width = Number(m[1].match(/\bwidth\s*=\s*["']?(\d{1,4})/i)?.[1] || 0);
    } else {
      alt = m[2] || '';
      rawSrc = m[3] || '';
    }
    rawSrc = rawSrc.trim();
    if (!rawSrc || rawSrc.startsWith('data:')) continue;
    if (IGNORE_ICON_PATTERN.test(`${rawSrc} ${alt}`)) continue;
    if (width > 240 && !/logo|icon|symbol|brand/i.test(`${rawSrc} ${alt}`)) continue;
    if (!/(logo|icon|avatar|brand|mascot|emblem|symbol)/i.test(`${rawSrc} ${alt}`) && !/\.(svg|ico)(?:[?#].*)?$/i.test(rawSrc)) {
      continue;
    }
    try {
      if (/^https?:\/\//i.test(rawSrc)) return rawSrc;
      return new URL(rawSrc.replace(/^\.?\//, ''), base).toString();
    } catch {
      // ignore invalid URL
    }
  }
  return '';
}

async function readLocalIconDataUri(localIconPath, p) {
  if (!localIconPath) return null;
  const mimeMap = {
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.gif': 'image/gif',
    '.avif': 'image/avif'
  };
  const isInside = (root, target) => {
    const rel = path.relative(root, target);
    return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  const resolved = path.resolve(localIconPath);
  const root = [p.geminiPluginsDir, p.geminiSkillsDir, p.agentsSkillsDir, p.geminiSidecarsDir, p.patchesDir]
    .find((candidate) => isInside(candidate, resolved));
  const mimeType = mimeMap[path.extname(resolved).toLowerCase()];
  if (!path.isAbsolute(localIconPath) || !root || !mimeType) {
    throw new Error('Local icon path is outside the allowed extension directories or file types');
  }

  const home = path.dirname(p.root);
  try {
    const [actual, realHome] = await Promise.all([fs.realpath(resolved), fs.realpath(home)]);
    const realRoot = path.join(realHome, path.relative(home, root));
    if (!isInside(realRoot, actual) || mimeMap[path.extname(actual).toLowerCase()] !== mimeType) {
      throw new Error('Local icon resolves outside the allowed extension directory or file type');
    }
    const stat = await fs.stat(actual);
    if (!stat.isFile() || stat.size === 0 || stat.size > 512 * 1024) return null;
    const buf = await fs.readFile(actual);
    if (imageMimeType(buf) !== mimeType) throw new Error('Local icon contents do not match the file type');
    return {
      dataUri: `data:${mimeType};base64,${buf.toString('base64')}`,
      mimeType,
      sourceUrl: 'local'
    };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function missingIconSource(error) {
  return error.resourceMissing || [404, 410].includes(error.httpStatus);
}

async function probeRepoLogoUrl({ owner, name, branch = 'main', subdir = '', readmeUrl = '' }, opts = {}) {
  if (!owner || !name) return '';
  const sub = subdir ? `${String(subdir).replace(/^\/+|\/+$/g, '')}/` : '';
  const baseRaw = `https://raw.githubusercontent.com/${owner}/${name}/${branch}/${sub}`;
  const manifests = [...ANTIGRAVITY_PLUGIN_MANIFESTS, '.claude-plugin/plugin.json', '.cursor-plugin/plugin.json', 'gemini-extension.json', 'package.json'];

  const results = await Promise.allSettled(
    manifests.map(async (mf) => {
      const { data } = await fetchWithFallback(`${baseRaw}${mf}`, {
        expect: 'json',
        timeoutMs: 3000,
        skipCircuitBreaker: true,
        ...opts
      });
      const raw = data?.logo || data?.icon;
      if (typeof raw === 'string' && raw.trim() && VALID_ICON_EXT.test(raw.trim())) {
        return /^https?:\/\//i.test(raw.trim()) ? raw.trim() : `${baseRaw}${raw.trim().replace(/^\.?\//, '')}`;
      }
      return '';
    })
  );
  for (const r of results) {
    if (r.status === 'fulfilled' && r.value) return r.value;
  }

  const readmeTarget = readmeUrl || `${baseRaw}README.md`;
  try {
    const { data: md } = await fetchWithFallback(readmeTarget, {
      expect: 'text',
      timeoutMs: 3500,
      skipCircuitBreaker: true,
      ...opts
    });
    const iconFromMd = extractIconUrlFromReadme(md, baseRaw);
    if (iconFromMd) return iconFromMd;
  } catch (error) {
    if (!missingIconSource(error)) throw error;
  }
  const failure = results.find(r => r.status === 'rejected' && !missingIconSource(r.reason));
  if (failure) throw failure.reason;
  return '';
}

/**
 * Resolves a plugin's real icon (local disk -> curated/external iconUrl -> repo manifest/README logo -> GitHub owner avatar)
 * into a CSP-safe base64 data URI, backed by in-memory & disk LRU cache.
 */
export async function resolveItemIconDataUri(
  {
    id = '',
    iconUrl = '',
    repoOwner = '',
    repoName = '',
    branch = 'main',
    subdir = '',
    readmeUrl = '',
    localIconPath = ''
  } = {},
  opts = {}
) {
  const p = getMarketPaths();
  if (localIconPath) {
    const localResult = await readLocalIconDataUri(localIconPath, p);
    if (localResult) return localResult;
  }

  const cacheKey = JSON.stringify([id, iconUrl, repoOwner, repoName, branch, subdir, readmeUrl]);
  const metaHash = crypto.createHash('sha256').update(`item-icon-v4:${cacheKey}`).digest('hex');
  const iconCachePath = path.join(p.assetsCacheDir, `icon_${metaHash}.json`);
  return withMediaCacheRequest(iconCachePath, opts, request => loadRemoteIcon(
    { iconUrl, repoOwner, repoName, branch, subdir, readmeUrl }, opts, iconCachePath, request
  ));
}

function isOwnerAvatar(url) {
  return /^https:\/\/(?:avatars\.githubusercontent\.com\/|github\.com\/[^/?#]+\.png(?:[?#]|$))/i.test(url);
}

async function loadRemoteIcon({ iconUrl, repoOwner, repoName, branch, subdir, readmeUrl }, opts, iconCachePath, { current, save }) {
  function rememberIcon(payload) {
    if (!current()) return;
    if (iconMemoryCache.size > 600) iconMemoryCache.clear();
    iconMemoryCache.set(iconCachePath, payload);
  }
  let cached = iconMemoryCache.get(iconCachePath);
  if (!cached) {
    try {
      cached = await readCachedImage(iconCachePath);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      console.warn('[agy-market:assets] Invalid cached icon JSON', path.basename(iconCachePath), error.message);
    }
  }
  const cachedAvatar = isOwnerAvatar(cached?.sourceUrl);
  const temporary = cachedAvatar || cached?.retryAt !== undefined;
  const retryPending = Number.isSafeInteger(cached?.retryAt) && cached.retryAt > Date.now();
  if (!opts.forceRefresh && typeof cached?.dataUri === 'string' && (temporary ? retryPending : cached.dataUri)) {
    rememberIcon(cached);
    return cached;
  }

  let noLogoUntil = !opts.forceRefresh && Number.isSafeInteger(cached?.noLogoUntil) && cached.noLogoUntil > Date.now()
    ? cached.noLogoUntil : 0;
  async function publish(payload, retryAt) {
    opts.signal?.throwIfAborted();
    const result = { ...payload };
    delete result.noLogoUntil;
    if (retryAt) {
      if (noLogoUntil) result.noLogoUntil = noLogoUntil;
      result.retryAt = retryAt;
    }
    await save(result);
    rememberIcon(result);
    return result;
  }

  const isGenericAvatar = isOwnerAvatar(iconUrl);
  const candidates = [];
  if (iconUrl && !isGenericAvatar) candidates.push(iconUrl);

  if (!noLogoUntil && candidates.length === 0 && repoOwner && repoName && repoOwner !== 'Local' && repoOwner !== 'AGY Market') {
    try {
      const probed = await probeRepoLogoUrl(
        { owner: repoOwner, name: repoName, branch: branch || 'main', subdir, readmeUrl }, opts
      );
      if (probed) candidates.push(probed);
      if (!probed || isOwnerAvatar(probed)) noLogoUntil = Date.now() + NO_LOGO_TTL_MS;
    } catch (error) {
      opts.signal?.throwIfAborted();
      console.warn('[agy-market:assets] Icon discovery failed', path.basename(iconCachePath), error.message);
    }
  }

  if (iconUrl && !candidates.includes(iconUrl)) candidates.push(iconUrl);
  if (repoOwner && !/^(local|agy market|community)$/i.test(repoOwner)) {
    const ghAvatar = `https://github.com/${encodeURIComponent(repoOwner)}.png?size=96`;
    if (!candidates.includes(ghAvatar)) candidates.push(ghAvatar);
  }

  for (const url of candidates) {
    if (!current()) break;
    const avatar = isOwnerAvatar(url);
    if (avatar && cached?.dataUri && !cachedAvatar) return publish(cached, noLogoUntil || Date.now() + ICON_RETRY_MS);
    let res;
    try {
      res = await proxyAssetAsDataUri(url, {
        timeoutMs: 5000, skipCircuitBreaker: true, ...opts,
        forceRefresh: opts.forceRefresh === true || (temporary && !avatar)
      });
    } catch (error) {
      opts.signal?.throwIfAborted();
      console.warn('[agy-market:assets] Icon candidate failed', path.basename(iconCachePath), error.message);
      continue;
    }
    if (res?.dataUri) {
      return publish({ ...res, sourceUrl: url }, avatar ? noLogoUntil || Date.now() + ICON_RETRY_MS : 0);
    }
  }

  const fallback = cached?.dataUri ? cached : { dataUri: '', mimeType: '', sourceUrl: '' };
  return publish(fallback, Date.now() + ICON_RETRY_MS);
}

const pendingEvictions = new Map();

export async function enforceAssetCacheLimit() {
  const { assetsCacheDir: dir } = await ensureMarketDirs();
  const active = pendingEvictions.get(dir);
  if (active) {
    active.repeat = true;
    return active.done;
  }
  const job = {};
  job.done = (async () => {
    try {
      do {
        job.repeat = false;
        await evictOldAssets(dir, await assetBudget());
      } while (job.repeat);
    } finally {
      pendingEvictions.delete(dir);
    }
  })();
  pendingEvictions.set(dir, job);
  return job.done;
}

async function assetStats(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const stats = [];
  let total = 0;
  const worker = async () => {
    while (entries.length) {
      const entry = entries.pop();
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const full = path.join(dir, entry.name);
      try {
        const { size, mtimeMs } = await fs.stat(full);
        total += size;
        stats.push({ full, size, mtimeMs, preview: entry.name.startsWith('preview_') });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(16, entries.length) }, worker));
  return { stats, total };
}

async function evictOldAssets(dir, budget) {
  const { stats, total } = await assetStats(dir);
  let previews = stats.filter(item => item.preview).length;
  if (total <= budget && previews <= 512) return;
  let remaining = total;
  stats.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const item of stats) {
    if (remaining <= budget && previews <= 512) break;
    if (remaining <= budget && !item.preview) continue;
    await fs.rm(item.full, { force: true });
    remaining -= item.size;
    if (item.preview) previews--;
  }
  console.error('[agy-market:assets] Cache trimmed', { total, remaining, budget });
}

export async function getNetworkDiagnostics() {
  const p = await ensureMarketDirs();
  const now = Date.now();
  const cooldowns = [];
  const workingRoutes = [];
  for (const group of preferredRoutes.values()) {
    if (group.preferred) workingRoutes.push({ scope: group.key, source: group.preferred.source });
    for (const entry of group.circuits.values()) {
      if (entry.cooldownUntil <= now) continue;
      cooldowns.push({
        scope: group.key, source: entry.source, failures: entry.failures,
        remainingSec: Math.ceil((entry.cooldownUntil - now) / 1000)
      });
    }
  }

  const { stats, total: assetBytes } = await assetStats(p.assetsCacheDir);
  const assetFiles = stats.length;

  const catStat = await fs.stat(p.catalogCacheFile).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  return {
    network: {
      cooldowns,
      workingRoutes,
      memoryIconCount: iconMemoryCache.size
    },
    cache: {
      assetFiles,
      assetBytes,
      maxAssetBytes: await assetBudget(),
      hasCatalogCache: Boolean(catStat?.isFile()),
      catalogCacheBytes: catStat ? catStat.size : 0
    }
  };
}

export async function clearMarketCaches({ assets = true, catalog = false } = {}) {
  const p = await ensureMarketDirs();
  resetCircuitBreakers();
  let clearedAssets = false;
  let clearedCatalog = false;

  if (assets) {
    for (const target of mediaRequests.keys()) {
      if (path.dirname(target) === p.assetsCacheDir) mediaRequests.delete(target);
    }
    await Promise.all([...mediaWrites].filter(([target]) => path.dirname(target) === p.assetsCacheDir).map(([, done]) => done));
    const entries = await fs.readdir(p.assetsCacheDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.json')) {
        await fs.rm(path.join(p.assetsCacheDir, entry.name), { force: true });
      }
    }
    clearedAssets = true;
  }

  if (catalog) {
    await fs.rm(p.catalogCacheFile, { force: true });
    await fs.rm(p.catalogMetaFile, { force: true });
    clearedCatalog = true;
  }

  return { resetCircuit: true, clearedAssets, clearedCatalog };
}
