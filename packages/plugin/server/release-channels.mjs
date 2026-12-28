import { createHash, createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fetchWithFallback } from './network.mjs';
import { safeExtractTarGz } from './tar.mjs';
import { OFFICIAL_MARKET_REPOSITORY } from './update-policy.mjs';

const github = 'https://github.com/' + OFFICIAL_MARKET_REPOSITORY + '/releases';
const maxZip = 64 * 1024 * 1024;
const compare = new Intl.Collator('en', { numeric: true }).compare;
const health = new Map();

function invalid(code) {
  throw Object.assign(new Error('AGY Market: ' + code), { code });
}

function verificationKey(publicKey) {
  const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519') invalid('invalid-release-key');
  return key;
}

export function releaseChannels({ publicKey, npmPackage, cdn, raw }) {
  if (publicKey) verificationKey(publicKey);
  if ((cdn || npmPackage) && !publicKey) invalid('missing-release-key');
  const channels = [];
  if (cdn) {
    if (new URL(cdn).origin !== cdn || !cdn.startsWith('https://')) invalid('invalid-cdn-origin');
    channels.push({ id: 'CDN', url: cdn + '/latest.json', file: m => cdn + '/' + m.filename });
  }
  const redirects = ['https://github.com', 'https://release-assets.githubusercontent.com'];
  if (raw) channels.push({ id: 'GitHub Raw', url: 'https://raw.githubusercontent.com/' + OFFICIAL_MARKET_REPOSITORY + '/release-channel/latest.json' });
  channels.push({ id: 'GitHub', url: github + '/latest/download/latest.json', redirects,
    file: m => github + '/download/v' + m.version + '/' + m.filename });
  if (npmPackage) {
    if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(npmPackage) || npmPackage.length > 214) invalid('invalid-npm-name');
    const basename = npmPackage.split('/').at(-1);
    for (const [id, host] of [['npm', 'registry.npmjs.org'], ['npmmirror', 'registry.npmmirror.com']]) {
      const origin = 'https://' + host;
      channels.push({ id, npmPackage, url: origin + '/' + npmPackage.replace('/', '%2f') + '/latest',
        redirects: [origin], file: m => origin + '/' + npmPackage + '/-/' + basename + '-' + m.version + '.tgz' });
    }
  }
  return channels;
}

export function signingBytes({ schema, version, filename, size, sha256, publishedAt, notes }) {
  return Buffer.from(JSON.stringify(['agy-market/stable', schema, version, filename, size, sha256, publishedAt, notes]));
}

export function readReleaseManifest(data, publicKey) {
  if (data?.schema !== 1 || typeof data.version !== 'string' || !/^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(data.version)
      || data.filename !== 'agy-market-v' + data.version + '.zip' || !Number.isSafeInteger(data.size)
      || data.size <= 0 || data.size > maxZip || typeof data.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(data.sha256)
      || typeof data.publishedAt !== 'string' || !Number.isFinite(Date.parse(data.publishedAt))
      || typeof data.notes !== 'string' || data.notes.length > 2048) invalid('invalid-manifest');
  if (publicKey && (typeof data.signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(data.signature)
      || !verify(null, signingBytes(data), verificationKey(publicKey), Buffer.from(data.signature, 'base64')))) invalid('invalid-signature');
  const { schema, version, filename, size, sha256, publishedAt, notes } = data;
  return { schema, version, filename, size, sha256, publishedAt, notes, ...(publicKey ? { signature: data.signature } : {}) };
}

export function selectRelease(results) {
  const valid = results.filter(r => r.manifest).sort((a, b) => compare(b.manifest.version, a.manifest.version));
  const issues = results.filter(r => r.code);
  if (!valid.length) return { issues };
  const { manifest, source } = valid[0];
  const same = valid.filter(r => r.manifest.version === manifest.version);
  if (same.some(r => r.manifest.sha256 !== manifest.sha256)) {
    throw Object.assign(new Error('AGY Market: conflicting-manifests'), {
      code: 'conflicting-manifests', version: manifest.version, sources: same.map(r => r.source)
    });
  }
  return { latestVersion: manifest.version, source, manifest, issues, sources: same.map(r => r.source) };
}

export async function lookupManifest(config, options, cooldowns) {
  const results = await Promise.all(releaseChannels(config).map(async route => {
    const source = route.id;
    const limited = cooldowns.get(source);
    if (limited) {
      console.error('[agy-market:updates] Manifest channel cooling down', source, limited.retryAt);
      return limited;
    }
    try {
      const { data } = await fetchWithFallback(route.url, { ...options, directOnly: true, expect: 'json',
        maxBytes: route.npmPackage ? 128 * 1024 : 16 * 1024, headers: { 'Cache-Control': 'no-cache' },
        redirectOrigins: route.redirects || [] });
      const value = route.npmPackage ? data?.agyMarketRelease : data;
      if (route.npmPackage && (data?.name !== route.npmPackage || data?.version !== value?.version)) invalid('invalid-npm-metadata');
      return { source, manifest: readReleaseManifest(value, config.publicKey) };
    } catch (error) {
      options.signal?.throwIfAborted();
      const code = error.retryAt ? 'rate-limit' : error.httpStatus ? 'HTTP ' + error.httpStatus
        : error.code || error.cause?.code || 'request-failed';
      console.warn('[agy-market:updates] Manifest request failed', source, code, error.message);
      return { source, code, ...(error.retryAt ? { retryAt: error.retryAt } : {}) };
    }
  }));
  try {
    const selected = selectRelease(results);
    const divergent = results.some(r => r.manifest && r.manifest.version !== selected.latestVersion);
    return { ...selected, divergent };
  } catch (error) {
    if (error.code !== 'conflicting-manifests') throw error;
    return { issues: results.filter(r => r.code), conflict: { version: error.version, sources: error.sources } };
  }
}

async function unpackNpm(data, dir, manifest) {
  const temp = await fs.mkdtemp(path.join(dir, 'npm-'));
  try {
    await safeExtractTarGz(data, temp, { stripComponents: 0, subdir: 'package', maxBytes: manifest.size + 128 * 1024, maxFiles: 4 });
    return await fs.readFile(path.join(temp, 'package', manifest.filename));
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

export function verifyReleaseZip(zip, manifest) {
  if (zip.length !== manifest.size || createHash('sha256').update(zip).digest('hex') !== manifest.sha256) invalid('invalid-zip-sha256');
  return zip;
}

export async function downloadSignedPackage(release, config, dir, options, report) {
  if (!config.publicKey) invalid('missing-release-key');
  const manifest = readReleaseManifest(release.manifest, config.publicKey);
  const failures = [];
  let integrityFailure = false;
  const unhealthy = new Set(release.issues?.map(issue => issue.source));
  const rank = route => health.get(route.id)?.retryAt > Date.now() ? 4 : unhealthy.has(route.id) ? 3
    : health.get(route.id)?.ok ? 0 : route.id === 'CDN' || route.id === release.source ? 1 : 2;
  const routes = releaseChannels(config).filter(r => r.file).sort((a, b) => rank(a) - rank(b));
  for (const route of routes) {
    const source = route.id;
    try {
      options.signal?.throwIfAborted();
      report({ phase: 'downloading', source, receivedBytes: 0 });
      const { data } = await fetchWithFallback(route.file(manifest), { ...options, directOnly: true,
        expect: 'archive', timeoutMs: 40000, maxBytes: manifest.size + (route.npmPackage ? 256 * 1024 : 0),
        redirectOrigins: route.redirects || [], onProgress: bytes => report({ phase: 'downloading', source, ...bytes }) });
      report({ phase: 'verifying', source });
      const zip = verifyReleaseZip(route.npmPackage ? await unpackNpm(data, dir, manifest) : data, manifest);
      health.set(source, { ok: true });
      console.error('[agy-market:updates] Verified signed release', source, manifest.version);
      return zip;
    } catch (error) {
      options.signal?.throwIfAborted();
      health.set(source, { retryAt: Date.now() + 300000 });
      console.error('[agy-market:updates] Download failed', source, error.message);
      if (error.code === 'invalid-zip-sha256') integrityFailure = true;
      failures.push(source + ' · ' + (error.code || error.httpStatus || 'download-failed'));
    }
  }
  const failure = new Error(failures.join(' / '));
  if (integrityFailure) failure.code = 'invalid-zip-sha256';
  throw failure;
}
