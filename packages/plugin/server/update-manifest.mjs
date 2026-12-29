import fs from 'node:fs/promises';
import path from 'node:path';
import { isRepositorySubdir } from '../../shared/src/index.mjs';
import { fetchWithFallback } from './network.mjs';
import { ANTIGRAVITY_PLUGIN_MANIFESTS, extractGitHubSlugFromUrl } from './plugin-manifest.mjs';
import { parseRelease } from './update-policy.mjs';

const maxBytes = 256 * 1024;
const cache = new Map();

function evidence(manifest, file, slug) {
  const repo = manifest?.repository?.url ?? manifest?.repository;
  if (repo && extractGitHubSlugFromUrl(repo) !== slug) return { reason: 'source-mismatch' };
  const version = typeof manifest?.version === 'string' ? manifest.version.trim() : '';
  return { file, name: manifest?.name, declared: Boolean(repo), version: parseRelease(version) ? version : '' };
}

export async function localManifest(record, paths, slug) {
  if (record.type !== 'plugin' || !record.targetPath ||
      path.relative(paths.geminiPluginsDir, path.dirname(record.targetPath)) !== '') return null;
  for (const file of ANTIGRAVITY_PLUGIN_MANIFESTS) {
    const target = path.join(record.targetPath, file);
    try {
      for (const dir of new Set([paths.geminiPluginsDir, record.targetPath, path.dirname(target)])) {
        if ((await fs.lstat(dir)).isSymbolicLink()) return { reason: 'unsafe-path' };
      }
      const stat = await fs.lstat(target);
      if (stat.isSymbolicLink()) return { reason: 'unsafe-path' };
      if (!stat.isFile() || stat.size > maxBytes) throw new Error('Invalid local plugin manifest size or type');
      return evidence(JSON.parse(await fs.readFile(target, 'utf8')), file, slug);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return null;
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
