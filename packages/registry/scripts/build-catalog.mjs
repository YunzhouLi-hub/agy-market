#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { validateCatalog } from '../../shared/src/index.mjs';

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
    displayName: {
      ...(item.displayName || {}),
      ...(override.displayName || {})
    },
    summary: {
      ...(item.summary || {}),
      ...(override.summary || {})
    },
    repo: {
      ...(item.repo || {}),
      ...(override.repo || {})
    },
    latest: {
      ...(item.latest || {}),
      ...(override.latest || {})
    },
    stats: {
      ...(item.stats || {}),
      ...(override.stats || {})
    }
  };
}

async function loadOverrides(dir = OVERRIDES_DIR) {
  const map = new Map();
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const raw = await fs.readFile(path.join(dir, entry.name), 'utf8');
      const data = JSON.parse(raw);
      if (data.id) {
        map.set(data.id, data);
      }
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
  if (!res.ok) {
    return item;
  }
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
  githubToken = process.env.GITHUB_TOKEN || ''
} = {}) {
  const sources = JSON.parse(await fs.readFile(sourcesPath, 'utf8'));
  const overrides = await loadOverrides(overridesDir);

  const deduped = new Map();
  for (const rawItem of sources.curated || []) {
    let item = { ...rawItem };
    if (!offline) {
      try {
        item = await fetchRepoMetadataOnline(item, githubToken);
      } catch {
        // Keep seed metadata when upstream fetch fails
      }
    }
    if (overrides.has(item.id)) {
      item = deepMergeOverride(item, overrides.get(item.id));
    }
    deduped.set(item.id, item);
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
