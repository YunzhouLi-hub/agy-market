import fs from 'node:fs/promises';
import path from 'node:path';

// Antigravity gives the provider-specific manifest priority in multi-host repositories.
export const ANTIGRAVITY_PLUGIN_MANIFESTS = ['.antigravity-plugin/plugin.json', 'plugin.json'];
export const INVALID_PLUGIN_MANIFEST = 'AGY_INVALID_PLUGIN_MANIFEST';

export function extractGitHubSlugFromUrl(rawUrl) {
  const m = String(rawUrl || '').trim().match(/^(?:git\+)?(?:https?:\/\/(?:www\.)?github\.com\/|git@github\.com:)([a-z0-9_.-]+)\/([a-z0-9_.-]+)\/?$/i);
  if (!m) return '';
  return `${m[1]}/${m[2].replace(/\.git$/i, '')}`.toLowerCase();
}

export async function readAntigravityPluginManifest(directory) {
  for (const relativePath of ANTIGRAVITY_PLUGIN_MANIFESTS) {
    let text;
    try {
      text = await fs.readFile(path.join(directory, relativePath), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    let manifest;
    try {
      manifest = JSON.parse(text);
    } catch {
      throw Object.assign(new Error(`Invalid plugin manifest ${relativePath}: expected valid JSON`), {
        code: INVALID_PLUGIN_MANIFEST
      });
    }
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      throw Object.assign(new Error(`Invalid plugin manifest ${relativePath}: expected a JSON object`), {
        code: INVALID_PLUGIN_MANIFEST
      });
    }
    return { manifest, relativePath };
  }
  return null;
}
