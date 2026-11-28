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
  if (/\/(topics|issues|pulls|sponsors|releases|actions|orgs|settings|marketplace|explore)\b/i.test(url)) return false;
  const parts = url.replace(/^https:\/\/github\.com\//, '').split('/').filter(Boolean);
  return parts.length >= 2;
}

function normalizeSkillCategory(rawCat = '', fallback = 'skills-mcp') {
  const c = String(rawCat || '').toLowerCase();
  if (/monitor|telemetry|observability|perf|analytics/.test(c)) return 'monitor';
  if (/security|auth|account|env|infra|devops|kubernetes|docker/.test(c)) return 'account-env';
  if (/theme|style|css|appearance|i18n|local/.test(c)) return 'theme-patch';
  if (/design|ui|ux|frontend|workflow|dev|prod|test|git|database|code|automation/.test(c)) return 'workflow';
  return fallback;
}

function stripMarkdownNoise(s) {
  return String(s || '')
    .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parses awesome-style Markdown lists AND tables:
 * - **[Name](https://github.com/owner/repo)** — Description text
 * - [Name](https://github.com/owner/repo) [![badge](...)](...) - Description text
 * - [Name](https://github.com/owner/repo) by [Author](...) - Description text
 * | **Name** | `catalog-id`（[源码](https://github.com/owner/repo)） | Description |
 */
export function parseAwesomeMarkdown(markdown, defaultCategory = 'workflow', options = {}) {
  const items = [];
  const lines = String(markdown || '').split(/\r?\n/);
  const lockCategory = options.lockCategory === true;
  let currentCategory = defaultCategory;

  for (const line of lines) {
    const heading = line.match(/^#{2,3}\s+(.+)$/);
    if (heading) {
      currentCategory = lockCategory ? defaultCategory : mapHeadingCategory(heading[1], defaultCategory);
      continue;
    }

    // Table row with GitHub repo link
    if (line.trim().startsWith('|')) {
      const cols = line.split('|').map((c) => c.trim()).filter(Boolean);
      if (cols.length >= 3 && !/^:?-+:?$/.test(cols[0])) {
        const ghMatch = line.match(/https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/);
        if (ghMatch && isRepoUrl(ghMatch[0])) {
          const title = stripMarkdownNoise(cols[0]);
          const desc = stripMarkdownNoise(cols[2]);
          try {
            const parsed = parseGitHubUrl(ghMatch[0]);
            const id = parsed.subdir
              ? `${parsed.owner.toLowerCase()}__${sanitizeDirName(parsed.name)}__${sanitizeDirName(parsed.subdir)}`
              : `${parsed.owner.toLowerCase()}__${sanitizeDirName(parsed.name)}`;
            const inferred = inferTypeAndRisk(currentCategory, `${title} ${desc}`);
            const itemType = inferred.type === 'patch' ? 'patch' : (options.defaultType || inferred.type);
            const itemFormat = inferred.type === 'patch' ? 'patch-script' : (options.defaultSourceFormat || inferred.sourceFormat);
            const itemRisk = itemType === 'patch' ? 'high' : (options.defaultType === 'mcp' ? 'medium' : inferred.riskHint);
            const finalTitle = title || parsed.name;
            items.push({
              id,
              name: parsed.subdir ? path.posix.basename(parsed.subdir) || parsed.name : parsed.name,
              displayName: { 'zh-CN': finalTitle, en: finalTitle },
              summary: {
                'zh-CN': desc || `${finalTitle} 社区扩展`,
                en: desc || `${finalTitle} community extension`
              },
              category: currentCategory,
              type: itemType,
              sourceFormat: itemFormat,
              repo: {
                owner: parsed.owner,
                name: parsed.name,
                defaultBranch: parsed.branch,
                subdir: parsed.subdir,
                url: parsed.url
              },
              latest: { version: 'main', tag: '', commitSha: '', publishedAt: new Date().toISOString() },
              platforms: ['windows', 'macos', 'linux'],
              tags: [currentCategory, itemType],
              iconUrl: '',
              readmeUrl: `https://raw.githubusercontent.com/${parsed.owner}/${parsed.name}/${parsed.branch}/README.md`,
              stats: { stars: 0, forks: 0 },
              riskHint: itemRisk,
              capabilities: itemType === 'mcp' ? ['mcp'] : [],
              status: 'active',
              featuredWeight: options.featuredWeight ?? 45
            });
          } catch {
            // ignore invalid link
          }
        }
      }
      continue;
    }

    const bulletMatch = line.match(
      /^\s*[-*]\s+\*{0,2}\[([^\]]+)\]\((https:\/\/github\.com\/[^\s)]+)\)\*{0,2}(.*)$/
    );
    if (!bulletMatch) continue;
    const [, rawTitle, url, trailing = ''] = bulletMatch;
    if (!isRepoUrl(url)) continue;

    // Strip badges, "by Author", optional parentheses tags, then extract separator + description
    const cleanedTrail = trailing
      .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/^\s*(?:by\s+\[[^\]]+\]\([^)]+\)|（[^）]*）|\([^)]*\))*\s*/i, '')
      .trim();
    const descMatch = cleanedTrail.match(/^(?:[-–—:]\s*)?(.+)$/);
    const rawDesc = descMatch ? descMatch[1] : '';
    const desc = stripMarkdownNoise(rawDesc.replace(/\s*`[^`]+`(\s*`[^`]+`)*\s*$/, ''));
    const title = stripMarkdownNoise(rawTitle.replace(/\s*\([^)]*\)\s*$/, ''));

    try {
      const parsed = parseGitHubUrl(url);
      if (parsed.owner.toLowerCase() === 'topics') continue;
      const id = parsed.subdir
        ? `${parsed.owner.toLowerCase()}__${sanitizeDirName(parsed.name)}__${sanitizeDirName(parsed.subdir)}`
        : `${parsed.owner.toLowerCase()}__${sanitizeDirName(parsed.name)}`;
      const inferred = inferTypeAndRisk(currentCategory, `${title} ${rawDesc}`);
      const itemType = inferred.type === 'patch' ? 'patch' : (options.defaultType || inferred.type);
      const itemFormat = inferred.type === 'patch' ? 'patch-script' : (options.defaultSourceFormat || inferred.sourceFormat);
      const itemRisk = itemType === 'patch' ? 'high' : (options.defaultType === 'mcp' ? 'medium' : inferred.riskHint);
      const finalTitle = title || parsed.name;

      items.push({
        id,
        name: parsed.subdir ? path.posix.basename(parsed.subdir) || parsed.name : parsed.name,
        displayName: { 'zh-CN': finalTitle, en: finalTitle },
        summary: {
          'zh-CN': desc || `${finalTitle} 社区扩展`,
          en: desc || `${finalTitle} community extension`
        },
        category: currentCategory,
        type: itemType,
        sourceFormat: itemFormat,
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
        tags: [currentCategory, itemType],
        iconUrl: '',
        readmeUrl: parsed.subdir
          ? `https://raw.githubusercontent.com/${parsed.owner}/${parsed.name}/${parsed.branch}/${parsed.subdir}/README.md`
          : `https://raw.githubusercontent.com/${parsed.owner}/${parsed.name}/${parsed.branch}/README.md`,
        stats: { stars: 0, forks: 0 },
        riskHint: itemRisk,
        capabilities: itemType === 'mcp' ? ['mcp'] : [],
        status: 'active',
        featuredWeight: options.featuredWeight ?? 40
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
  const [defaultOwner, defaultRepoName] = repoFullName.split('/');
  const plugins = Array.isArray(jsonData?.plugins) ? jsonData.plugins : [];
  const items = [];
  for (const p of plugins) {
    let owner = defaultOwner;
    let repoName = defaultRepoName;
    let branch = 'main';
    let subdir = '';
    let commitSha = '';

    if (typeof p.source === 'string') {
      subdir = String(p.source).replace(/^\.?\//, '').replace(/\/+$/g, '');
      if (!subdir) continue;
    } else if (p.source && typeof p.source === 'object') {
      const srcUrl = p.source.url || (p.source.repo ? `https://github.com/${p.source.repo}` : '');
      if (!srcUrl || !isRepoUrl(srcUrl.replace(/\.git$/i, ''))) continue;
      try {
        const parsed = parseGitHubUrl(srcUrl);
        owner = parsed.owner;
        repoName = parsed.name;
        branch = p.source.ref || parsed.branch || 'main';
        subdir = String(p.source.path || parsed.subdir || '').replace(/^\.?\//, '').replace(/\/+$/g, '');
        commitSha = String(p.source.sha || '');
      } catch {
        continue;
      }
    } else {
      continue;
    }

    try {
      const safeName = sanitizeDirName(p.name || path.posix.basename(subdir) || repoName);
      const itemId = subdir
        ? `${owner.toLowerCase()}__${sanitizeDirName(repoName)}__${safeName}`
        : `${owner.toLowerCase()}__${sanitizeDirName(repoName)}`;
      const title = String(p.name || safeName).trim();
      const desc = stripMarkdownNoise(p.description || '');
      const defaultCatFallback = repoFullName.startsWith('anthropics/') ? 'workflow' : 'skills-mcp';
      const category = normalizeSkillCategory(p.category || '', defaultCatFallback);
      const isOfficial = repoFullName.startsWith('anthropics/');
      items.push({
        id: itemId,
        name: safeName,
        displayName: { 'zh-CN': title, en: title },
        summary: {
          'zh-CN': desc || `${title} (Claude 生态自动转换插件)`,
          en: desc || `${title} (Auto-converted Claude plugin)`
        },
        category,
        type: 'plugin',
        sourceFormat: 'claude-plugin',
        repo: {
          owner,
          name: repoName,
          defaultBranch: branch,
          subdir,
          url: `https://github.com/${owner}/${repoName}`
        },
        latest: {
          version: p.version || branch || '1.0.0',
          tag: '',
          commitSha,
          publishedAt: new Date().toISOString()
        },
        platforms: ['windows', 'macos', 'linux'],
        tags: ['claude-port', String(p.category || 'plugin').toLowerCase()],
        iconUrl: '',
        readmeUrl: subdir
          ? `https://raw.githubusercontent.com/${owner}/${repoName}/${branch}/${subdir}/README.md`
          : `https://raw.githubusercontent.com/${owner}/${repoName}/${branch}/README.md`,
        stats: { stars: 0, forks: 0 },
        riskHint: 'medium',
        capabilities: ['claude-plugin'],
        status: 'active',
        featuredWeight: isOfficial ? 52 : 32
      });
    } catch {
      // skip malformed plugin entry
    }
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

export function parseTopicRepoItem(repo, topicOverride = {}) {
  if (!repo || !repo.full_name || !repo.html_url || !isRepoUrl(repo.html_url)) return null;
  const [owner, name] = String(repo.full_name).split('/');
  if (!owner || !name) return null;
  const desc = String(repo.description || '').trim();
  const topics = Array.isArray(repo.topics) ? repo.topics : [];
  const hint = `${name} ${desc} ${topics.join(' ')}`;
  const category = topicOverride.category || mapHeadingCategory(hint, 'workflow');
  const inferred = inferTypeAndRisk(category, hint);
  const branch = repo.default_branch || 'main';
  const itemType = topicOverride.type || inferred.type;
  const sourceFormat = topicOverride.sourceFormat || inferred.sourceFormat;
  return {
    id: `${owner.toLowerCase()}__${sanitizeDirName(name)}`,
    name,
    displayName: { 'zh-CN': name, en: name },
    summary: {
      'zh-CN': desc || `${name} 社区自动发现扩展`,
      en: desc || `${name} community extension`
    },
    category,
    type: itemType,
    sourceFormat,
    repo: {
      owner,
      name,
      defaultBranch: branch,
      subdir: '',
      url: repo.html_url
    },
    latest: {
      version: branch,
      tag: '',
      commitSha: '',
      publishedAt: repo.pushed_at ? new Date(repo.pushed_at).toISOString() : new Date().toISOString()
    },
    platforms: ['windows', 'macos', 'linux'],
    tags: [...new Set([category, itemType, ...topics.slice(0, 6)])],
    iconUrl: repo.owner?.avatar_url || '',
    readmeUrl: `https://raw.githubusercontent.com/${owner}/${name}/${branch}/README.md`,
    stats: {
      stars: Number(repo.stargazers_count || 0),
      forks: Number(repo.forks_count || 0)
    },
    riskHint: inferred.riskHint,
    capabilities: itemType === 'mcp' ? ['mcp'] : [],
    status: repo.archived ? 'archived' : 'active',
    featuredWeight: 38
  };
}

export async function fetchTopicsDiscovery(topicsConfig, token = '', fetchImpl = fetch) {
  const topics = Array.isArray(topicsConfig?.topics) ? topicsConfig.topics : [];
  if (topics.length === 0) return [];
  const defaultMinStars = Number(topicsConfig?.minStars ?? 5);
  const perPage = Math.min(Number(topicsConfig?.perTopic || 50), 100);
  const delayMs = Number(topicsConfig?.delayMs ?? (token ? 200 : 1200));
  const headers = {
    'User-Agent': 'agy-market-registry-builder/0.1',
    Accept: 'application/vnd.github+json'
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const collected = [];
  for (let i = 0; i < topics.length; i += 1) {
    const entry = topics[i];
    const topicName = typeof entry === 'string' ? entry : entry.topic;
    if (!topicName) continue;
    const minStars = Number(entry?.minStars ?? defaultMinStars);
    const q = `topic:${topicName} stars:>=${minStars}`;
    const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=${perPage}`;
    try {
      const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(10000) });
      if (res.ok) {
        const data = await res.json();
        for (const repo of data?.items || []) {
          const parsed = parseTopicRepoItem(repo, typeof entry === 'object' ? entry : {});
          if (parsed) collected.push(parsed);
        }
      }
    } catch {
      // skip topic query errors gracefully
    }
    if (i + 1 < topics.length && delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  return collected;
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
  const weightByKey = new Map();
  for (const item of items) {
    const key = `${item.repo.owner}/${item.repo.name}`;
    const cur = weightByKey.get(key) ?? -1;
    if ((item.featuredWeight || 0) > cur) weightByKey.set(key, item.featuredWeight || 0);
  }
  let repoKeys = Array.from(weightByKey.keys()).sort((a, b) => (weightByKey.get(b) || 0) - (weightByKey.get(a) || 0));
  if (!token) {
    repoKeys = repoKeys.slice(0, 40);
  }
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
  includeTopics = false,
  sourcesPath = SOURCES_PATH,
  overridesDir = OVERRIDES_DIR,
  outDir = DATA_DIR,
  extraMarkdownSources = [],
  extraTopicRepos = [],
  githubToken = process.env.GITHUB_TOKEN || '',
  fetchImpl = fetch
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
        addItems(parseAwesomeMarkdown(rawText, src.defaultCategory || 'workflow', {
          defaultType: src.defaultType,
          defaultSourceFormat: src.defaultSourceFormat,
          featuredWeight: src.featuredWeight,
          lockCategory: Boolean(src.lockCategory)
        }));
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

    if (includeTopics || sources.topicsDiscovery?.enabled) {
      const topicItems = await fetchTopicsDiscovery(sources.topicsDiscovery, githubToken, fetchImpl);
      addItems(topicItems, false);
    }
  }

  for (const rawRepo of extraTopicRepos) {
    const topicItem = parseTopicRepoItem(rawRepo);
    if (topicItem) addItems([topicItem], false);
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

export async function applyOverridesToExistingCatalog({
  sourcesPath = SOURCES_PATH,
  overridesDir = OVERRIDES_DIR,
  outDir = DATA_DIR
} = {}) {
  const catalogPath = path.join(outDir, 'catalog.json');
  const existing = JSON.parse(await fs.readFile(catalogPath, 'utf8'));
  const sources = JSON.parse(await fs.readFile(sourcesPath, 'utf8'));
  const overrides = await loadOverrides(overridesDir);

  const byId = new Map((existing.items || []).map((it) => [it.id, it]));
  for (const rawItem of sources.curated || []) {
    const cur = byId.get(rawItem.id);
    byId.set(rawItem.id, cur ? deepMergeOverride(cur, rawItem) : { ...rawItem });
  }

  let items = Array.from(byId.values()).map((item) =>
    overrides.has(item.id) ? deepMergeOverride(item, overrides.get(item.id)) : item
  );
  items.sort((a, b) => {
    const weightDiff = (b.featuredWeight || 0) - (a.featuredWeight || 0);
    if (weightDiff !== 0) return weightDiff;
    return (b.stats?.stars || 0) - (a.stats?.stars || 0);
  });

  const fullCatalog = {
    schemaVersion: '1.0.0',
    generatedAt: existing.generatedAt || new Date().toISOString(),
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
  const fullJson = (items.length > 200 ? JSON.stringify(fullCatalog) : JSON.stringify(fullCatalog, null, 2)) + '\n';
  const minJson = JSON.stringify(minCatalog) + '\n';
  await fs.writeFile(path.join(outDir, 'catalog.json'), fullJson, 'utf8');
  await fs.writeFile(path.join(outDir, 'catalog.min.json'), minJson, 'utf8');
  const checksums = [`${sha256(fullJson)}  catalog.json`, `${sha256(minJson)}  catalog.min.json`].join('\n') + '\n';
  await fs.writeFile(path.join(outDir, 'sha256sums.txt'), checksums, 'utf8');
  return { fullCatalog, minCatalog, checksums };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const applyOverrides = process.argv.includes('--apply-overrides');
  const offline = process.argv.includes('--offline');
  const includeTopics = process.argv.includes('--topics');
  const task = applyOverrides
    ? applyOverridesToExistingCatalog()
    : buildCatalog({ offline, includeTopics });
  task
    .then(({ fullCatalog }) => {
      console.log(
        `[registry] Built catalog.json (${fullCatalog.itemCount} items, ${applyOverrides ? 'apply-overrides' : `offline=${offline}`})`
      );
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
