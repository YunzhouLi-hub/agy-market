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
  if (/monitor|hud|quota|context|telemetry|statusline|observability|监控|面板|遥测|用量|状态栏|可观测/.test(h)) {
    return 'monitor';
  }
  if (/theme|patch|localization|i18n|rtl|汉化|主题|补丁|美化/.test(h)) {
    return 'theme-patch';
  }
  if (/account|env|multi-account|nix|账号|环境/.test(h)) {
    return 'account-env';
  }
  if (/skill|mcp|acp|bridge|database|github|cloud|security|design|跨端|桥接|数据库|云平台|科研/.test(h)) {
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

function normalizeSkillCategory(rawCat = '') {
  const c = String(rawCat || '').toLowerCase();
  if (/monitor|telemetry|observability|perf|analytics/.test(c)) return 'monitor';
  if (/security|auth|account|env|infra|devops|kubernetes|docker/.test(c)) return 'account-env';
  if (/design|ui|ux|theme|css|frontend/.test(c)) return 'workflow';
  return 'skills-mcp';
}

/**
 * Parses awesome-style Markdown lists AND tables:
 * - **[Name](https://github.com/owner/repo)** — Description text
 * - [Name](https://github.com/owner/repo) - Description text
 * | **Name** | `catalog-id`（[源码](https://github.com/owner/repo)） | Description |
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

    // Table row with GitHub repo link
    if (line.trim().startsWith('|')) {
      const cols = line.split('|').map((c) => c.trim()).filter(Boolean);
      if (cols.length >= 3 && !/^:?-+:?$/.test(cols[0])) {
        const ghMatch = line.match(/https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/);
        if (ghMatch && isRepoUrl(ghMatch[0])) {
          const title = cols[0].replace(/\*\*/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').trim();
          const desc = cols[2].replace(/\*\*/g, '').trim();
          try {
            const parsed = parseGitHubUrl(ghMatch[0]);
            const id = `${parsed.owner.toLowerCase()}__${sanitizeDirName(parsed.name)}`;
            const inferred = inferTypeAndRisk(currentCategory, `${title} ${desc}`);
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
              latest: { version: 'main', tag: '', commitSha: '', publishedAt: new Date().toISOString() },
              platforms: ['windows', 'macos', 'linux'],
              tags: [currentCategory, inferred.type],
              iconUrl: '',
              readmeUrl: `https://raw.githubusercontent.com/${parsed.owner}/${parsed.name}/${parsed.branch}/README.md`,
              stats: { stars: 0, forks: 0 },
              riskHint: inferred.riskHint,
              capabilities: [],
              status: 'active',
              featuredWeight: 45
            });
          } catch {
            // ignore invalid link
          }
        }
      }
      continue;
    }

    const bulletMatch = line.match(
      /^\s*[-*]\s+\*{0,2}\[([^\]]+)\]\((https:\/\/github\.com\/[^\s)]+)\)\*{0,2}(?:\s*（[^）]*）|\s*\([^)]*\))?\s*(?:[-–—:]\s*(.+))?$/
    );
    if (!bulletMatch) continue;
    const [, rawTitle, url, rawDesc = ''] = bulletMatch;
    if (!isRepoUrl(url)) continue;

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
        featuredWeight: 40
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
        featuredWeight: p.featured ? 70 : 45
      });
    } catch {
      // skip invalid url
    }
  }
  return items;
}

/**
 * Parses arthurcavallari/antigravity-hangar registry.json packages.
 */
export function parseHangarRegistryJson(jsonData) {
  const packages = Array.isArray(jsonData?.packages) ? jsonData.packages : [];
  const items = [];
  for (const pkg of packages) {
    const repoUrl = pkg.release?.gitRepo || '';
    if (!repoUrl || !isRepoUrl(repoUrl)) continue;
    try {
      const parsed = parseGitHubUrl(repoUrl);
      const subdir = String(pkg.release?.path || '').replace(/^\/+|\/+$/g, '');
      const id = subdir
        ? `${parsed.owner.toLowerCase()}__${sanitizeDirName(parsed.name)}__${sanitizeDirName(pkg.id || subdir)}`
        : `${parsed.owner.toLowerCase()}__${sanitizeDirName(parsed.name)}`;
      const isPlugin = pkg.kind === 'plugin';
      const sourceFormat = pkg.port?.from === 'claude'
        ? 'claude-plugin'
        : pkg.port?.from === 'gemini'
          ? 'gemini-extension'
          : 'antigravity';
      const cats = Array.isArray(pkg.categories) ? pkg.categories.join(' ') : '';
      const category = /telemetry|monitor/i.test(cats) ? 'monitor' : isPlugin ? 'skills-mcp' : 'workflow';
      items.push({
        id,
        name: pkg.id || parsed.name,
        displayName: { 'zh-CN': pkg.name || pkg.id, en: pkg.name || pkg.id },
        summary: {
          'zh-CN': pkg.tagline || `${pkg.name} (Hangar 精选)`,
          en: pkg.tagline || `${pkg.name} (Hangar Registry)`
        },
        category,
        type: isPlugin ? 'plugin' : 'sidecar',
        sourceFormat,
        repo: {
          owner: parsed.owner,
          name: parsed.name,
          defaultBranch: parsed.branch,
          subdir,
          url: parsed.url
        },
        latest: {
          version: pkg.latestVersion || 'main',
          tag: '',
          commitSha: pkg.release?.ref || '',
          publishedAt: jsonData.generatedAt || new Date().toISOString()
        },
        platforms: ['windows', 'macos', 'linux'],
        tags: [...(pkg.categories || []), 'hangar'],
        iconUrl: '',
        readmeUrl: subdir
          ? `https://raw.githubusercontent.com/${parsed.owner}/${parsed.name}/${parsed.branch}/${subdir}/README.md`
          : `https://raw.githubusercontent.com/${parsed.owner}/${parsed.name}/${parsed.branch}/README.md`,
        stats: { stars: 0, forks: 0 },
        riskHint: 'medium',
        capabilities: [isPlugin ? 'plugin' : 'sidecar'],
        status: 'active',
        featuredWeight: 60
      });
    } catch {
      // skip invalid
    }
  }
  return items;
}

/**
 * Parses Claude Code marketplace.json (e.g., wshobson/agents).
 */
export function parseClaudeMarketplaceJson(jsonData, repoFullName) {
  const [owner, repoName] = repoFullName.split('/');
  const plugins = Array.isArray(jsonData?.plugins) ? jsonData.plugins : [];
  const items = [];
  for (const p of plugins) {
    const rawSource = String(p.source || '').replace(/^\.?\//, '').replace(/\/+$/g, '');
    if (!rawSource) continue;
    const safeName = sanitizeDirName(p.name || rawSource);
    items.push({
      id: `${owner.toLowerCase()}__${sanitizeDirName(repoName)}__${safeName}`,
      name: safeName,
      displayName: { 'zh-CN': p.name || safeName, en: p.name || safeName },
      summary: {
        'zh-CN': p.description || `${p.name} (Claude 生态自动转换插件)`,
        en: p.description || `${p.name} (Auto-converted Claude plugin)`
      },
      category: normalizeSkillCategory(p.category || ''),
      type: 'plugin',
      sourceFormat: 'claude-plugin',
      repo: {
        owner,
        name: repoName,
        defaultBranch: 'main',
        subdir: rawSource,
        url: `https://github.com/${repoFullName}`
      },
      latest: {
        version: p.version || '1.0.0',
        tag: '',
        commitSha: '',
        publishedAt: new Date().toISOString()
      },
      platforms: ['windows', 'macos', 'linux'],
      tags: ['claude-port', String(p.category || 'plugin').toLowerCase()],
      iconUrl: '',
      readmeUrl: `https://raw.githubusercontent.com/${repoFullName}/main/${rawSource}/README.md`,
      stats: { stars: 0, forks: 0 },
      riskHint: 'medium',
      capabilities: ['claude-plugin'],
      status: 'active',
      featuredWeight: 32
    });
  }
  return items;
}

/**
 * Parses rmyndharis/antigravity-skills catalog.json.
 */
export function parseRmyndharisCatalogJson(jsonData, repoFullName) {
  const [owner, repoName] = repoFullName.split('/');
  const skills = Array.isArray(jsonData?.skills) ? jsonData.skills : [];
  const items = [];
  for (const s of skills) {
    const rawPath = String(s.path || '').replace(/\/SKILL\.md$/i, '').replace(/^\/+|\/+$/g, '');
    if (!rawPath) continue;
    const safeName = sanitizeDirName(s.id || s.name || rawPath);
    items.push({
      id: `${owner.toLowerCase()}__${sanitizeDirName(repoName)}__${safeName}`,
      name: safeName,
      displayName: { 'zh-CN': s.name || safeName, en: s.name || safeName },
      summary: {
        'zh-CN': s.description || `${s.name} Antigravity Skill`,
        en: s.description || `${s.name} Antigravity Skill`
      },
      category: normalizeSkillCategory(s.category || ''),
      type: 'skill',
      sourceFormat: 'skill-md',
      repo: {
        owner,
        name: repoName,
        defaultBranch: 'main',
        subdir: rawPath,
        url: `https://github.com/${repoFullName}`
      },
      latest: { version: 'main', tag: '', commitSha: '', publishedAt: new Date().toISOString() },
      platforms: ['windows', 'macos', 'linux'],
      tags: Array.isArray(s.tags) && s.tags.length > 0 ? s.tags.slice(0, 5).map(String) : ['skill'],
      iconUrl: '',
      readmeUrl: `https://raw.githubusercontent.com/${repoFullName}/main/${rawPath}/SKILL.md`,
      stats: { stars: 0, forks: 0 },
      riskHint: 'low',
      capabilities: ['skill'],
      status: 'active',
      featuredWeight: 26
    });
  }
  return items;
}

/**
 * Parses sickn33/agentic-awesome-skills skills_index.json.
 */
export function parseSickn33SkillsIndex(jsonArray, repoFullName) {
  const [owner, repoName] = repoFullName.split('/');
  const list = Array.isArray(jsonArray) ? jsonArray : [];
  const items = [];
  for (const s of list) {
    const rawPath = String(s.path || '').replace(/^\/+|\/+$/g, '');
    if (!rawPath) continue;
    const safeName = sanitizeDirName(s.id || s.name || rawPath);
    const riskHint = s.risk === 'safe' || s.risk === 'low' ? 'low' : 'medium';
    items.push({
      id: `${owner.toLowerCase()}__${sanitizeDirName(repoName)}__${safeName}`,
      name: safeName,
      displayName: { 'zh-CN': s.name || safeName, en: s.name || safeName },
      summary: {
        'zh-CN': s.description || `${s.name} AI Agent Skill`,
        en: s.description || `${s.name} AI Agent Skill`
      },
      category: normalizeSkillCategory(s.category || ''),
      type: 'skill',
      sourceFormat: 'skill-md',
      repo: {
        owner,
        name: repoName,
        defaultBranch: 'main',
        subdir: rawPath,
        url: `https://github.com/${repoFullName}`
      },
      latest: {
        version: 'main',
        tag: '',
        commitSha: '',
        publishedAt: s.date_added ? new Date(s.date_added).toISOString() : new Date().toISOString()
      },
      platforms: ['windows', 'macos', 'linux'],
      tags: ['skill', String(s.category || 'general').toLowerCase()],
      iconUrl: '',
      readmeUrl: `https://raw.githubusercontent.com/${repoFullName}/main/${rawPath}/SKILL.md`,
      stats: { stars: 0, forks: 0 },
      riskHint,
      capabilities: ['skill'],
      status: 'active',
      featuredWeight: 22
    });
  }
  return items;
}

async function fetchRawFromRepo(repo, filePath) {
  for (const branch of ['main', 'master']) {
    const url = `https://raw.githubusercontent.com/${repo}/${branch}/${filePath}`;
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'agy-market-registry-builder/0.1' },
        signal: AbortSignal.timeout(15000)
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

async function fetchRepoMetadataOnce(owner, name, token) {
  const headers = {
    'User-Agent': 'agy-market-registry-builder/0.1',
    Accept: 'application/vnd.github+json'
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const apiUrl = `https://api.github.com/repos/${owner}/${name}`;
  const res = await fetch(apiUrl, { headers, signal: AbortSignal.timeout(8000) });
  if (res.status === 403 || res.status === 429) {
    const rateErr = new Error('GitHub API rate limit reached');
    rateErr.rateLimited = true;
    throw rateErr;
  }
  if (res.status === 404) {
    return { archived: true };
  }
  if (!res.ok) return null;
  return res.json();
}

/**
 * Deduplicates repo API lookups so a 3,151-skill monorepo only consumes 1 GitHub API call.
 */
async function enrichUniqueRepos(items, token, concurrency = 6) {
  const repoKeys = Array.from(new Set(items.map((i) => `${i.repo.owner}/${i.repo.name}`)));
  const repoMetaCache = new Map();
  let idx = 0;
  let rateLimited = false;

  async function worker() {
    while (idx < repoKeys.length && !rateLimited) {
      const key = repoKeys[idx++];
      const [owner, name] = key.split('/');
      try {
        const meta = await fetchRepoMetadataOnce(owner, name, token);
        if (meta) repoMetaCache.set(key, meta);
      } catch (err) {
        if (err.rateLimited) {
          rateLimited = true;
          break;
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, repoKeys.length || 1) }, () => worker()));

  return items.map((item) => {
    const key = `${item.repo.owner}/${item.repo.name}`;
    const meta = repoMetaCache.get(key);
    if (!meta) return item;
    const branch = meta.default_branch || item.repo.defaultBranch || 'main';
    const nextReadme = item.repo.subdir
      ? item.readmeUrl
      : `https://raw.githubusercontent.com/${item.repo.owner}/${item.repo.name}/${branch}/README.md`;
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
      repo: { ...item.repo, defaultBranch: branch },
      readmeUrl: nextReadme
    };
  });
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

  const deduped = new Map();
  const addItems = (list, preferNew = false) => {
    for (const item of list) {
      const existing = deduped.get(item.id);
      if (!existing) deduped.set(item.id, item);
      else if (preferNew) deduped.set(item.id, deepMergeOverride(existing, item));
    }
  };

  if (!offline) {
    for (const src of sources.communityLists || []) {
      if (!src.enabled || !src.repo) continue;
      const rawText = await fetchRawFromRepo(src.repo, src.file || 'README.md');
      if (!rawText) continue;

      if (src.type === 'markdown-list') {
        addItems(parseAwesomeMarkdown(rawText));
      } else {
        try {
          const json = JSON.parse(rawText);
          if (src.type === 'json-index') addItems(parsePluginMarketJson(json), true);
          else if (src.type === 'hangar-registry') addItems(parseHangarRegistryJson(json), true);
          else if (src.type === 'claude-marketplace') addItems(parseClaudeMarketplaceJson(json, src.repo));
          else if (src.type === 'rmyndharis-catalog') addItems(parseRmyndharisCatalogJson(json, src.repo));
          else if (src.type === 'sickn33-skills') addItems(parseSickn33SkillsIndex(json, src.repo));
        } catch {
          // ignore malformed remote json
        }
      }
    }
  }

  for (const md of extraMarkdownSources) {
    addItems(parseAwesomeMarkdown(md));
  }

  for (const rawItem of sources.curated || []) {
    const existing = deduped.get(rawItem.id);
    deduped.set(rawItem.id, existing ? deepMergeOverride(existing, rawItem) : { ...rawItem });
  }

  let items = Array.from(deduped.values());
  if (!offline) {
    items = await enrichUniqueRepos(items, githubToken, 6);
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
  const fullJson = (items.length > 200 ? JSON.stringify(fullCatalog) : JSON.stringify(fullCatalog, null, 2)) + '\n';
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
