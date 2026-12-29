import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isRepositorySubdir } from '../../shared/src/index.mjs';
import { fetchWithFallback } from './network.mjs';
import { ANTIGRAVITY_PLUGIN_MANIFESTS, extractGitHubSlugFromUrl, readAntigravityPluginManifest, readExtensionVersion } from './plugin-manifest.mjs';
import { parseRelease } from './update-policy.mjs';

const maxBytes = 256 * 1024;
const cache = new Map();

function evidence(manifest, file, slug) {
  const repo = manifest?.repository?.url ?? manifest?.repository;
  if (repo && extractGitHubSlugFromUrl(repo) !== slug) return { reason: 'source-mismatch' };
  const version = typeof manifest?.version === 'string' ? manifest.version.trim() : '';
  return { file, name: manifest?.name, declared: Boolean(repo), version: parseRelease(version) ? version : '' };
}

async function readLocalFile(directory, file) {
  const target = path.join(directory, file);
  for (const dir of new Set([path.dirname(directory), directory, path.dirname(target)])) {
    if ((await fs.lstat(dir)).isSymbolicLink()) throw Object.assign(new Error('Unsafe plugin directory'), { code:'AGY_UNSAFE_PATH' });
  }
  const stat = await fs.lstat(target);
  if (stat.isSymbolicLink()) throw Object.assign(new Error('Unsafe plugin manifest'), { code:'AGY_UNSAFE_PATH' });
  if (!stat.isFile() || stat.size > maxBytes) throw new Error('Invalid local plugin manifest size or type');
  return fs.readFile(target, 'utf8');
}

export async function localManifest(record, paths) {
  if (record?.type !== 'plugin' || !record.targetPath || !paths.geminiPluginsDir ||
      path.relative(paths.geminiPluginsDir, path.dirname(record.targetPath)) !== '') return null;
  try {
    const native = await readAntigravityPluginManifest(record.targetPath, readLocalFile);
    if (!native) return null;
    const { manifest, relativePath } = native;
    const repo = manifest.repository?.url ?? manifest.repository;
    const version = await readExtensionVersion(record.targetPath, native, readLocalFile);
    const repositories = [repo, version.repository].filter(Boolean).map(extractGitHubSlugFromUrl);
    const manifestFingerprint = createHash('sha256').update(JSON.stringify([
      relativePath, manifest.name, repositories, version.file, version.version
    ])).digest('hex');
    return { file:relativePath, name:manifest.name, repositories, version:version.version, manifestFingerprint };
  } catch (error) {
    if (error.code === 'AGY_UNSAFE_PATH') return { reason:'unsafe-path', manifestFingerprint:'unsafe-path' };
    throw error;
  }
}

export function localSourceProblem(local, repoUrl) {
  if (local?.reason) return local.reason;
  const slug = extractGitHubSlugFromUrl(repoUrl);
  if (local?.repositories.some(repo => !repo || repo !== slug)) return 'source-mismatch';
}

export function matchesManifest(item, local, record) {
  if (item.manifestFingerprint || !local) return item.manifestFingerprint === local?.manifestFingerprint;
  // Older receipts predate manifest fingerprints. Only reuse an explicit matching version and source.
  return Boolean(item.currentVersion && item.currentVersion === local.version && local.repositories.length &&
    !localSourceProblem(local, record.source?.repoUrl));
}

export function installedCommit(record, diskVersion) {
  const recorded = record.source?.installedVersion;
  if (diskVersion && parseRelease(recorded) && diskVersion !== recorded) return '';
  return record.source?.installedCommitSha || '';
}

async function downloadManifest(base, slug, deadline, fetchImpl) {
  for (const file of ANTIGRAVITY_PLUGIN_MANIFESTS) {
    const timeoutMs = Math.min(6000, deadline - Date.now());
    if (timeoutMs <= 0) throw new Error('GitHub manifest lookup timed out');
    try {
      const { data } = await fetchWithFallback(base + file, { expect: 'json', directOnly: true, maxBytes, timeoutMs, fetchImpl });
      const result = evidence(data, file, slug);
      if (result.reason) return result;
      return result.version ? result : { reason: 'remote-version' };
    } catch (error) {
      if (error.httpStatus !== 404) throw error;
    }
  }
  return { reason: 'remote-manifest' };
}

export function remoteManifest({ slug, branch, subdir, deadline, fetchImpl, requests }) {
  if (!slug || !isRepositorySubdir(slug) || !branch || !isRepositorySubdir(branch) || !isRepositorySubdir(subdir)) {
    throw new Error('Invalid GitHub manifest path');
  }
  const ref = [branch, subdir].filter(Boolean).join('/').split('/').map(encodeURIComponent).join('/');
  const base = 'https://raw.githubusercontent.com/' + slug + '/refs/heads/' + ref + '/';
  const key = JSON.stringify([slug, branch, subdir]);
  const cached = cache.get(key);
  if (fetchImpl === undefined && cached?.expiresAt > Date.now()) return cached.value;
  if (!requests.has(key)) {
    requests.set(key, downloadManifest(base, slug, deadline, fetchImpl).then(value => {
      if (fetchImpl === undefined && value.version) {
        if (cache.size >= 256) cache.delete(cache.keys().next().value);
        cache.set(key, { value, expiresAt: Date.now() + 5 * 60_000 });
      }
      return value;
    }));
  }
  return requests.get(key);
}
