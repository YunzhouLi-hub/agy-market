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

async function readText(directory, file) {
  return fs.readFile(path.join(directory, file), 'utf8');
}

export async function readAntigravityPluginManifest(directory, read = readText) {
  for (const relativePath of ANTIGRAVITY_PLUGIN_MANIFESTS) {
    let text;
    try {
      text = await read(directory, relativePath);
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

export async function readExtensionVersion(directory, native, read = readText) {
  const version = typeof native?.manifest.version === 'string' ? native.manifest.version.trim() : '';
  if (native && (version || native.relativePath !== 'plugin.json')) return { version, file: native.relativePath };
  for (const file of ['.claude-plugin/plugin.json', '.cursor-plugin/plugin.json', 'gemini-extension.json', 'package.json', 'SKILL.md']) {
    let text;
    try {
      text = await read(directory, file);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (file === 'SKILL.md') {
      const match = text.match(/^---\r?\n[\s\S]*?\bversion:\s*["']?([^\r\n"']+)["']?[\s\S]*?\r?\n---/i);
      if (match?.[1]) return { version: match[1].trim(), file };
      continue;
    }
    const data = JSON.parse(text);
    if (typeof data?.version === 'string' && data.version.trim()) {
      return { version: data.version.trim(), file, repository: data.repository?.url ?? data.repository };
    }
  }
  return { version: '', file: '' };
}
