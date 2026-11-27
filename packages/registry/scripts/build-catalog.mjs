#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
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

function mapHeadingCategory(headingText, fallback = 'workflow') {
  const h = String(headingText || '').toLowerCase();
  if (/monitor|hud|quota|context|telemetry|statusline|监控|面板|遥测|用量|状态栏/.test(h)) {
    return 'monitor';
  }
  if (/theme|patch|localization|i18n|rtl|汉化|主题|补丁|美化/.test(h)) {
    return 'theme-patch';
  }
  if (/account|env|multi-account|nix|账号|环境/.test(h)) {
    return 'account-env';
  }
  if (/skill|mcp|acp|bridge|database|github|跨端|桥接/.test(h)) {
    return 'skills-mcp';
  }
  return fallback;
}

function inferTypeAndRisk(category, textHint = '') {
  const hint = String(textHint || '').toLowerCase();
  if (category === 'theme-patch' || /\bpatch\b|\bcdf\b|\bcdp\b|\basar\b|汉化|补丁|主题/.test(hint)) {
    return { type: 'patch', sourceFormat: 'patch-script', riskHint: 'high' };
  }
  if (/sidecar|hud|aux\s*pane/.test(hint)) {
    return { type: 'sidecar', sourceFormat: 'antigravity', riskHint: 'medium' };
  }
  if (/\bskill\.md\b|\bskill\b/.test(hint) && !/\bmcp\b|\bsidecar\b|\bhooks\b/.test(hint)) {
    return { type: 'skill', sourceFormat: 'skill-md', riskHint: 'low' };
  }
  if (/\bmcp\b/.test(hint) && !/\bsidecar\b/.test(hint)) {
    return { type: 'mcp', sourceFormat: 'antigravity', riskHint: 'medium' };
  }
  return { type: 'plugin', sourceFormat: 'antigravity', riskHint: 'medium' };
}

function isRepoUrl(url) {
  if (!url.startsWith('https://github.com/')) return false;
  if (/\/(topics|issues|pulls|sponsors|releases|actions)\b/i.test(url)) return false;
  return true;
}

/**
 * Parses awesome-style Markdown lists (supporting bold links, plain links, and tables):
 * - **[Name](https://github.com/owner/repo)** — Description text
 * - [Name](https://github.com/owner/repo) - Description text
 */
export function parseAwesomeMarkdown(markdown, defaultCategory = 'workflow') {
  const items = [];
  const lines = String(markdown || '').split(/\r?\n/);
  let currentCategory = defaultCategory;

  for (const line of lines) {
    const heading = line.match(/^#{2,3}\s+(.+)$/);
    if (heading) {
      currentCategory = mapHeadingCategory(heading[1], defaultCategory);
      continue;
    }

    const bulletMatch = line.match(
      /^\s*[-*]\s+\*{0,2}\[([^\]]+)\]\((https:\/\/github\.com\/[^\s)]+)\)\*{0,2}(?:\s*（[^）]*）|\s*\([^)]*\))?\s*(?:[-–—:]\s*(.+))?$/
    );
    if (!bulletMatch) continue;
    const [, rawTitle, url, rawDesc = ''] = bulletMatch;
    if (!isRepoUrl(url)) continue;

    // Strip trailing backtick tag badges like `Sidecar + Skill`
    const desc = rawDesc.replace(/\s*`[^`]+`(\s*`[^`]+`)*\s*$/, '').trim();
    const title = rawTitle.replace(/\s*\([^)]*\)\s*$/, '').trim();

    try {
      const parsed = parseGitHubUrl(url);
      if (parsed.owner.toLowerCase() === 'topics') continue;
      const id = `${parsed.owner.toLowerCase()}__${sanitizeDirName(parsed.name)}`;
      const inferred = inferTypeAndRisk(currentCategory, `${title} ${rawDesc}`);

      items.push({
        id,
        name: parsed.name,
        displayName: { 'zh-CN': title, en: title },
        summary: {
          'zh-CN': desc || `${title} 社区扩展`,
          en: desc || `${title} community extension`
        },
        category: currentCategory,
        type: inferred.type,
        sourceFormat: inferred.sourceFormat,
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
        tags: [currentCategory, inferred.type],
        iconUrl: '',
        readmeUrl: `https://raw.githubusercontent.com/${parsed.owner}/${parsed.name}/${parsed.branch}/README.md`,
        stats: { stars: 0, forks: 0 },
        riskHint: inferred.riskHint,
        capabilities: [],
        status: 'active',
        featuredWeight: 35
      });
    } catch {
      // skip non-repo links
    }
  }
  return items;
}

/**
 * Parses wycocoyu/antigravity-plugin-market data/plugins.json format.
 */
export function parsePluginMarketJson(jsonData) {
  const plugins = Array.isArray(jsonData?.plugins) ? jsonData.plugins : [];
  const catMap = {
    context: 'monitor',
    theme: 'theme-patch',
    i18n: 'theme-patch',
    acp: 'skills-mcp',
    workflow: 'workflow'
  };
  const items = [];
  for (const p of plugins) {
    const url = p.url || (p.repo ? `https://github.com/${p.repo}` : '');
    if (!url || !isRepoUrl(url)) continue;
    try {
      const parsed = parseGitHubUrl(url);
      const category = catMap[p.category] || 'workflow';
      const inferred = inferTypeAndRisk(category, `${p.name || ''} ${p.mechanism || ''} ${(p.tags || []).join(' ')}`);
      const id = `${parsed.owner.toLowerCase()}__${sanitizeDirName(parsed.name)}`;
      items.push({
        id,
        name: parsed.name,
        displayName: {
          'zh-CN': p.name || parsed.name,
          en: p.name || parsed.name
        },
        summary: {
          'zh-CN': p.summary || p.summaryEn || `${p.name} 社区插件`,
          en: p.summaryEn || p.summary || `${p.name} community plugin`
        },
        category,
        type: inferred.type,
        sourceFormat: inferred.sourceFormat,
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
          publishedAt: jsonData.updatedAt ? new Date(jsonData.updatedAt).toISOString() : new Date().toISOString()
        },
        platforms: ['windows', 'macos', 'linux'],
        tags: Array.isArray(p.tags) ? p.tags.map((t) => String(t).toLowerCase()) : [category],
        iconUrl: '',
        readmeUrl: `https://raw.githubusercontent.com/${parsed.owner}/${parsed.name}/${parsed.branch}/README.md`,
        stats: { stars: typeof p.stars === 'number' ? p.stars : 0, forks: 0 },
        riskHint: inferred.riskHint,
        capabilities: [],
        status: 'active',
        featuredWeight: p.featured ? 65 : 40
      });
    } catch {
      // skip invalid url
    }
  }
  return items;
}

async function fetchRawFromRepo(repo, filePath) {
  for (const branch of ['main', 'master']) {
    const url = `https://raw.githubusercontent.com/${repo}/${branch}/${filePath}`;
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'agy-market-registry-builder/0.1' },
        signal: AbortSignal.timeout(10000)
      });
      if (res.ok) return await res.text();
    } catch {
      // try next branch
    }
  }
  return null;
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
  const res = await fetch(apiUrl, { headers, signal: AbortSignal.timeout(8000) });
  if (res.status === 403 || res.status === 429) {
    const rateErr = new Error('GitHub API rate limit reached');
    rateErr.rateLimited = true;
    throw rateErr;
  }
  if (res.status === 404) {
    return { ...item, status: 'archived' };
  }
  if (!res.ok) return item;
  const meta = await res.json();
  const branch = meta.default_branch || item.repo.defaultBranch || 'main';
  return {
    ...item,
    status: meta.archived ? 'archived' : item.status,
    stats: {
      stars: typeof meta.stargazers_count === 'number' ? meta.stargazers_count : item.stats.stars,
      forks: typeof meta.forks_count === 'number' ? meta.forks_count : item.stats.forks
    },
    latest: {
      ...item.latest,
      publishedAt: meta.pushed_at || item.latest.publishedAt
    },
    repo: {
      ...item.repo,
      defaultBranch: branch
    },
    readmeUrl: `https://raw.githubusercontent.com/${item.repo.owner}/${item.repo.name}/${branch}/README.md`
  };
}

async function enrichConcurrently(items, token, concurrency = 6) {
  const results = [...items];
  let idx = 0;
  let rateLimited = false;

  async function worker() {
    while (idx < results.length && !rateLimited) {
      const current = idx++;
      try {
        results[current] = await fetchRepoMetadataOnline(results[current], token);
      } catch (err) {
        if (err.rateLimited) {
          rateLimited = true;
          break;
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, results.length) }, () => worker()));
  return results;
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

  // Merge priority: curated > json-index > awesome markdown lists, then overrides applied last
  const deduped = new Map();

  if (!offline) {
    for (const src of sources.communityLists || []) {
      if (!src.enabled || !src.repo) continue;
      const rawText = await fetchRawFromRepo(src.repo, src.file || 'README.md');
      if (!rawText) continue;

      if (src.type === 'markdown-list') {
        for (const parsedItem of parseAwesomeMarkdown(rawText)) {
          if (!deduped.has(parsedItem.id)) deduped.set(parsedItem.id, parsedItem);
        }
      } else if (src.type === 'json-index') {
        try {
          const json = JSON.parse(rawText);
          for (const parsedItem of parsePluginMarketJson(json)) {
            const existing = deduped.get(parsedItem.id);
            deduped.set(parsedItem.id, existing ? deepMergeOverride(existing, parsedItem) : parsedItem);
          }
        } catch {
          // ignore malformed remote json
        }
      }
    }
  }

  for (const md of extraMarkdownSources) {
    for (const parsedItem of parseAwesomeMarkdown(md)) {
      if (!deduped.has(parsedItem.id)) {
        deduped.set(parsedItem.id, parsedItem);
      }
    }
  }

  for (const rawItem of sources.curated || []) {
    const existing = deduped.get(rawItem.id);
    deduped.set(rawItem.id, existing ? deepMergeOverride(existing, rawItem) : { ...rawItem });
  }

  let items = Array.from(deduped.values());
  if (!offline) {
    items = await enrichConcurrently(items, githubToken, 6);
  }

  items = items.map((item) => (overrides.has(item.id) ? deepMergeOverride(item, overrides.get(item.id)) : item));

  items.sort((a, b) => {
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
