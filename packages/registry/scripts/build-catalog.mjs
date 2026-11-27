#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseGitHubUrl, sanitizeDirName, validateCatalog } from '../../shared/src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REGISTRY_DIR = path.resolve(__dirname, '..');
const SOURCES_PATH = path.join(REGISTRY_DIR, 'sources.json');
const OVERRIDES_DIR = path.join(REGISTRY_DIR, 'overrides');
const DATA_DIR = path.join(REGISTRY_DIR, 'data');

function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function deepMergeOverride(item, override) {
  return {
    ...item,
    ...override,
    displayName: { ...(item.displayName || {}), ...(override.displayName || {}) },
    summary: { ...(item.summary || {}), ...(override.summary || {}) },
    repo: { ...(item.repo || {}), ...(override.repo || {}) },
    latest: { ...(item.latest || {}), ...(override.latest || {}) },
    stats: { ...(item.stats || {}), ...(override.stats || {}) }
  };
}

/**
 * Parses awesome-style Markdown lists:
 * - [Name](https://github.com/owner/repo) - Description text
 */
export function parseAwesomeMarkdown(markdown, defaultCategory = 'workflow') {
  const items = [];
  const lines = String(markdown || '').split(/\r?\n/);
  let currentCategory = defaultCategory;

  for (const line of lines) {
    const heading = line.match(/^#{2,3}\s+(.+)$/);
    if (heading) {
      const h = heading[1].toLowerCase();
      if (/monitor|hud|quota|context|监控|面板/.test(h)) currentCategory = 'monitor';
      else if (/skill|mcp|database|github/.test(h)) currentCategory = 'skills-mcp';
      else if (/theme|patch|汉化|主题|补丁/.test(h)) currentCategory = 'theme-patch';
      else if (/account|env|cli|账号|环境/.test(h)) currentCategory = 'account-env';
      else currentCategory = 'workflow';
      continue;
    }

    const match = line.match(/^\s*[-*]\s+\[([^\]]+)\]\((https:\/\/github\.com\/[^\s)]+)\)\s*(?:[-–—:]\s*(.+))?$/);
    if (!match) continue;
    const [, title, url, desc = ''] = match;
    try {
      const parsed = parseGitHubUrl(url);
      const id = `${parsed.owner.toLowerCase()}__${sanitizeDirName(parsed.name)}`;
      const isPatch = currentCategory === 'theme-patch';
      items.push({
        id,
        name: parsed.name,
        displayName: { 'zh-CN': title.trim(), en: title.trim() },
        summary: {
          'zh-CN': desc.trim() || `${title.trim()} 社区扩展`,
          en: desc.trim() || `${title.trim()} community extension`
        },
        category: currentCategory,
        type: isPatch ? 'patch' : 'plugin',
        sourceFormat: isPatch ? 'patch-script' : 'antigravity',
        repo: {
          owner: parsed.owner,
          name: parsed.name,
          defaultBranch: parsed.branch,
          subdir: parsed.subdir,
          url: parsed.url
        },
        latest: {
          version: 'main',
          tag: '',
          commitSha: '',
          publishedAt: new Date().toISOString()
        },
        platforms: ['windows', 'macos', 'linux'],
        tags: [currentCategory],
        iconUrl: '',
        readmeUrl: `https://raw.githubusercontent.com/${parsed.owner}/${parsed.name}/${parsed.branch}/README.md`,
        stats: { stars: 0, forks: 0 },
        riskHint: isPatch ? 'high' : 'medium',
        capabilities: [],
        status: 'active',
        featuredWeight: 20
      });
    } catch {
      // skip non-repo GitHub links
    }
  }
  return items;
}

async function loadOverrides(dir = OVERRIDES_DIR) {
  const map = new Map();
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const raw = await fs.readFile(path.join(dir, entry.name), 'utf8');
      const data = JSON.parse(raw);
      if (data.id) map.set(data.id, data);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return map;
}

async function fetchRepoMetadataOnline(item, token) {
  const headers = {
    'User-Agent': 'agy-market-registry-builder/0.1',
    Accept: 'application/vnd.github+json'
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const apiUrl = `https://api.github.com/repos/${item.repo.owner}/${item.repo.name}`;
  const res = await fetch(apiUrl, { headers });
  if (!res.ok) return item;
  const meta = await res.json();
  return {
    ...item,
    status: meta.archived ? 'archived' : item.status,
    stats: {
      stars: typeof meta.stargazers_count === 'number' ? meta.stargazers_count : item.stats.stars,
      forks: typeof meta.forks_count === 'number' ? meta.forks_count : item.stats.forks
    },
    repo: {
      ...item.repo,
      defaultBranch: meta.default_branch || item.repo.defaultBranch
    }
  };
}

export async function buildCatalog({
  offline = false,
  sourcesPath = SOURCES_PATH,
  overridesDir = OVERRIDES_DIR,
  outDir = DATA_DIR,
  extraMarkdownSources = [],
  githubToken = process.env.GITHUB_TOKEN || ''
} = {}) {
  const sources = JSON.parse(await fs.readFile(sourcesPath, 'utf8'));
  const overrides = await loadOverrides(overridesDir);

  // Merge priority: curated > community lists, then overrides applied last
  const deduped = new Map();

  for (const md of extraMarkdownSources) {
    for (const parsedItem of parseAwesomeMarkdown(md)) {
      if (!deduped.has(parsedItem.id)) {
        deduped.set(parsedItem.id, parsedItem);
      }
    }
  }

  for (const rawItem of sources.curated || []) {
    let item = { ...rawItem };
    if (!offline) {
      try {
        item = await fetchRepoMetadataOnline(item, githubToken);
      } catch {
        // Keep seed metadata when upstream fetch fails
      }
    }
    deduped.set(item.id, item);
  }

  for (const [id, item] of deduped.entries()) {
    if (overrides.has(id)) {
      deduped.set(id, deepMergeOverride(item, overrides.get(id)));
    }
  }

  const items = Array.from(deduped.values()).sort((a, b) => {
    const weightDiff = (b.featuredWeight || 0) - (a.featuredWeight || 0);
    if (weightDiff !== 0) return weightDiff;
    return (b.stats?.stars || 0) - (a.stats?.stars || 0);
  });

  const generatedAt = new Date().toISOString();
  const fullCatalog = {
    schemaVersion: '1.0.0',
    generatedAt,
    itemCount: items.length,
    items
  };

  const validation = validateCatalog(fullCatalog);
  if (!validation.valid) {
    throw new Error(`Catalog validation failed:\n${validation.errors.join('\n')}`);
  }

  const minCatalog = {
    schemaVersion: fullCatalog.schemaVersion,
    generatedAt: fullCatalog.generatedAt,
    itemCount: fullCatalog.itemCount,
    items: items.map((item) => ({
      id: item.id,
      name: item.name,
      displayName: item.displayName,
      summary: item.summary,
      category: item.category,
      type: item.type,
      platforms: item.platforms,
      tags: item.tags,
      riskHint: item.riskHint,
      status: item.status,
      stars: item.stats?.stars || 0,
      repoUrl: item.repo.url
    }))
  };

  await fs.mkdir(outDir, { recursive: true });
  const fullJson = JSON.stringify(fullCatalog, null, 2) + '\n';
  const minJson = JSON.stringify(minCatalog) + '\n';

  await fs.writeFile(path.join(outDir, 'catalog.json'), fullJson, 'utf8');
  await fs.writeFile(path.join(outDir, 'catalog.min.json'), minJson, 'utf8');

  const checksums = [
    `${sha256(fullJson)}  catalog.json`,
    `${sha256(minJson)}  catalog.min.json`
  ].join('\n') + '\n';
  await fs.writeFile(path.join(outDir, 'sha256sums.txt'), checksums, 'utf8');

  return { fullCatalog, minCatalog, checksums };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const offline = process.argv.includes('--offline');
  buildCatalog({ offline })
    .then(({ fullCatalog }) => {
      console.log(
        `[registry] Built catalog.json (${fullCatalog.itemCount} items, offline=${offline})`
      );
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
