import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { disposeResponse, fetchPublicResponse, parsePublicUrl, readResponseBuffer, unsafeOutboundUrl } from './outbound.mjs';
import { ANTIGRAVITY_PLUGIN_MANIFESTS } from './plugin-manifest.mjs';
import { ensureMarketDirs, loadSettings } from './state.mjs';

const FAILURE_THRESHOLD = 3;
const COOLDOWN_MS = 10 * 60 * 1000;
const ASSET_CACHE_MAX_BYTES = 50 * 1024 * 1024; // 50 MiB
const MIB = 1024 * 1024;
const RESPONSE_MAX_BYTES = { json: 64 * MIB, archive: 100 * MIB, text: 4 * MIB, binary: 8 * MIB };
const VALID_ICON_EXT = /\.(svg|png|jpe?g|webp|ico|gif|avif)(?:[?#].*)?$/i;
const IGNORE_ICON_PATTERN = /(shields\.io|badgen\.net|\/badge|star-history|komarev|actions\/workflows|glama\.ai|hol\.org|goreportcard|coveralls|codecov|travis-ci|sponsor|donate|wechat|alipay|paypal|buymeacoffee|ko-fi|qr[-_]?code|screenshot|preview|demo|before[-_]?after|infographic|\bhero\b)/i;
const iconMemoryCache = new Map();
const circuitState = new Map();

export function resetCircuitBreakers() {
  circuitState.clear();
  iconMemoryCache.clear();
}

function isSourceInCooldown(key) {
  const entry = circuitState.get(key);
  if (!entry) return false;
  if (entry.cooldownUntil && Date.now() < entry.cooldownUntil) {
    return true;
  }
  if (entry.cooldownUntil && Date.now() >= entry.cooldownUntil) {
    circuitState.delete(key);
  }
  return false;
}

function recordFailure(key) {
  const entry = circuitState.get(key) || { failures: 0, cooldownUntil: 0 };
  entry.failures += 1;
  if (entry.failures >= FAILURE_THRESHOLD) {
    entry.cooldownUntil = Date.now() + COOLDOWN_MS;
  }
  circuitState.set(key, entry);
}

function recordSuccess(key) {
  circuitState.delete(key);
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

  return candidates;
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

export async function fetchWithFallback(
  targetUrl,
  {
    expect = 'text', // 'json' | 'archive' | 'text' | 'binary'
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
  const requestHeaders = { 'User-Agent': 'agy-market/0.1.13', ...suppliedHeaders };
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
  const candidates = requireDirect
    ? [{ key: 'direct', url: target.href }]
    : buildCandidateUrls(target.href, customSettings || (await loadSettings()));
  const errors = [];

  for (const candidate of candidates) {
    signal?.throwIfAborted();
    const breakerKey = candidate.key === 'direct' ? `direct@${target.host}` : candidate.key;
    const useCircuitBreaker = !requireDirect && !skipCircuitBreaker;
    const route = candidate.key.split(':', 1)[0];
    if (useCircuitBreaker && isSourceInCooldown(breakerKey)) {
      errors.push(`${route}: skipped (cooldown)`);
      continue;
    }

    const controller = new AbortController();
    const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const timer = setTimeout(() => controller.abort(new Error('Request timed out')), timeoutMs);
    let res;
    try {
      res = await fetchPublicResponse(candidate.url, {
        headers: requestHeaders,
        signal: requestSignal,
        fetchImpl,
        redirectOrigins: allowedRedirects
      });
      if (!res.ok) {
        const httpErr = new Error(`HTTP ${res.status}`);
        httpErr.httpStatus = res.status;
        if (res.status === 404 || res.status === 400 || res.status === 410) {
          httpErr.noCircuitBreak = true;
        }
        throw httpErr;
      }
      const contentType = res.headers?.get?.('content-type') || '';
      const buf = await readResponseBuffer(res, maxBytes, onProgress);
      requestSignal.throwIfAborted();

      if (expect === 'json') {
        if (looksLikeHtmlErrorPage(buf, contentType)) {
          throw new Error('Rejected HTML response disguised as HTTP 200 JSON');
        }
        let parsed;
        try {
          parsed = JSON.parse(buf.toString('utf8'));
        } catch {
          throw new Error('Invalid JSON response');
        }
        recordSuccess(breakerKey);
        return { data: parsed, buffer: buf, sourceKey: candidate.key, contentType };
      }

      if (expect === 'archive') {
        if (looksLikeHtmlErrorPage(buf, contentType) || !isValidArchiveMagic(buf)) {
          throw new Error('Invalid archive magic bytes (possible proxy hijack HTML page)');
        }
        recordSuccess(breakerKey);
        return { data: buf, buffer: buf, sourceKey: candidate.key, contentType };
      }

      if (expect === 'text') {
        recordSuccess(breakerKey);
        return { data: buf.toString('utf8'), buffer: buf, sourceKey: candidate.key, contentType };
      }

      recordSuccess(breakerKey);
      return { data: buf, buffer: buf, sourceKey: candidate.key, contentType };
    } catch (error) {
      signal?.throwIfAborted();
      const err = controller.signal.aborted ? controller.signal.reason : error;
      if (err.code === 'UNSAFE_OUTBOUND_URL') {
        console.warn(`[agy-market:network] ${route}: ${err.message}`);
        if (requireDirect || candidate.key === 'direct') throw err;
      } else if (!err.noCircuitBreak && useCircuitBreaker) {
        recordFailure(breakerKey);
      }
      if (requireDirect) throw err;
      errors.push(`${route}: ${err.message}`);
    } finally {
      disposeResponse(res);
      clearTimeout(timer);
    }
  }

  throw new Error(`All network sources failed for ${target.host}:\n${errors.join('\n')}`);
}

export async function proxyAssetAsDataUri(url, opts = {}) {
  parsePublicUrl(url);
  const p = await ensureMarketDirs();
  const hash = crypto.createHash('sha256').update(`verified-asset:${url}`).digest('hex');
  const cachePath = path.join(p.assetsCacheDir, `${hash}.json`);

  try {
    const cached = JSON.parse(await fs.readFile(cachePath, 'utf8'));
    // Touch mtime for LRU
    const now = new Date();
    await fs.utimes(cachePath, now, now).catch(() => {});
    return cached;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  const { buffer, contentType } = await fetchWithFallback(url, {
    expect: 'binary',
    timeoutMs: 10000,
    maxBytes: 5 * MIB,
    ...opts
  });

  if (looksLikeHtmlErrorPage(buffer, contentType)) {
    throw new Error('Rejected HTML page disguised as image asset');
  }
  const mimeType = imageMimeType(buffer);
  if (!mimeType) throw new Error('Unsupported image format');
  const payload = {
    dataUri: `data:${mimeType};base64,${buffer.toString('base64')}`,
    mimeType,
    bytes: buffer.length
  };
  await fs.writeFile(cachePath, JSON.stringify(payload), 'utf8');
  await enforceAssetCacheLimit(p.assetsCacheDir);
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
  } catch {
    // ignore readme miss
  }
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
  const p = await ensureMarketDirs();
  const localResult = await readLocalIconDataUri(localIconPath, p);
  if (localResult) return localResult;

  const cacheKey = JSON.stringify([id, iconUrl, repoOwner, repoName, branch, subdir, readmeUrl]);
  if (iconMemoryCache.has(cacheKey)) {
    return iconMemoryCache.get(cacheKey);
  }

  const metaHash = crypto.createHash('sha256').update(`item-icon-v4:${cacheKey}`).digest('hex');
  const iconCachePath = path.join(p.assetsCacheDir, `icon_${metaHash}.json`);

  try {
    const cached = JSON.parse(await fs.readFile(iconCachePath, 'utf8'));
    if (cached?.dataUri) {
      if (iconMemoryCache.size > 600) iconMemoryCache.clear();
      iconMemoryCache.set(cacheKey, cached);
      return cached;
    }
  } catch {
    // cache miss
  }

  const saveAndReturn = async (payload) => {
    await fs.writeFile(iconCachePath, JSON.stringify(payload), 'utf8').catch(() => {});
    if (iconMemoryCache.size > 600) iconMemoryCache.clear();
    iconMemoryCache.set(cacheKey, payload);
    return payload;
  };

  const isGenericAvatar = /avatars\.githubusercontent\.com/i.test(iconUrl || '');
  const candidates = [];
  if (iconUrl && !isGenericAvatar) candidates.push(iconUrl);

  if (candidates.length === 0 && repoOwner && repoName && repoOwner !== 'Local' && repoOwner !== 'AGY Market') {
    const probed = await probeRepoLogoUrl(
      { owner: repoOwner, name: repoName, branch: branch || 'main', subdir, readmeUrl },
      opts
    ).catch(() => '');
    if (probed) candidates.push(probed);
  }

  if (iconUrl && !candidates.includes(iconUrl)) candidates.push(iconUrl);
  if (repoOwner && !/^(local|agy market|community)$/i.test(repoOwner)) {
    const ghAvatar = `https://github.com/${encodeURIComponent(repoOwner)}.png?size=96`;
    if (!candidates.includes(ghAvatar)) candidates.push(ghAvatar);
  }

  for (const url of candidates) {
    try {
      const res = await proxyAssetAsDataUri(url, { timeoutMs: 5000, skipCircuitBreaker: true, ...opts });
      if (res?.dataUri) {
        return saveAndReturn({ ...res, sourceUrl: url });
      }
    } catch {
      // try next fallback icon candidate
    }
  }

  return { dataUri: '', mimeType: '', sourceUrl: '' };
}

async function enforceAssetCacheLimit(dir) {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const stats = [];
    let total = 0;
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const full = path.join(dir, entry.name);
      const st = await fs.stat(full);
      total += st.size;
      stats.push({ full, size: st.size, mtimeMs: st.mtimeMs });
    }
    if (total <= ASSET_CACHE_MAX_BYTES) return;
    stats.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of stats) {
      if (total <= ASSET_CACHE_MAX_BYTES) break;
      await fs.rm(item.full, { force: true });
      total -= item.size;
    }
  } catch {
    // non-fatal
  }
}

export async function getNetworkDiagnostics() {
  const p = await ensureMarketDirs();
  const now = Date.now();
  const cooldowns = [];
  for (const [key, entry] of circuitState.entries()) {
    if (entry.cooldownUntil && now < entry.cooldownUntil) {
      const source = /^(?:proxy|mirror):/.test(key)
        ? `${key.slice(0, key.indexOf(':'))}@${new URL(key.slice(key.indexOf(':') + 1)).hostname}`
        : key;
      cooldowns.push({
        source,
        failures: entry.failures,
        remainingSec: Math.ceil((entry.cooldownUntil - now) / 1000)
      });
    }
  }

  let assetFiles = 0;
  let assetBytes = 0;
  try {
    const entries = await fs.readdir(p.assetsCacheDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const st = await fs.stat(path.join(p.assetsCacheDir, entry.name)).catch(() => null);
      if (st) {
        assetFiles += 1;
        assetBytes += st.size;
      }
    }
  } catch {
    // ignore missing dir
  }

  const catStat = await fs.stat(p.catalogCacheFile).catch(() => null);
  return {
    network: {
      cooldowns,
      memoryIconCount: iconMemoryCache.size
    },
    cache: {
      assetFiles,
      assetBytes,
      maxAssetBytes: ASSET_CACHE_MAX_BYTES,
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
    try {
      const entries = await fs.readdir(p.assetsCacheDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile()) {
          await fs.rm(path.join(p.assetsCacheDir, entry.name), { force: true });
        }
      }
      clearedAssets = true;
    } catch {
      clearedAssets = true;
    }
  }

  if (catalog) {
    await fs.rm(p.catalogCacheFile, { force: true }).catch(() => {});
    await fs.rm(p.catalogMetaFile, { force: true }).catch(() => {});
    clearedCatalog = true;
  }

  return { resetCircuit: true, clearedAssets, clearedCatalog };
}
