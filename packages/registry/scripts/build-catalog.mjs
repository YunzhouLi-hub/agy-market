#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATALOG_SCHEMA_VERSION, catalogScreenshotUrls, CATEGORIES, isRepositorySubdir, migrateRankedCatalogTitles, parseGitHubUrl, removeCatalogAliases, sanitizeDirName, validateCatalog } from '../../shared/src/index.mjs';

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
    iconUrl: override.iconUrl || item.iconUrl || '',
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

function parseHumanCount(raw) {
  const m = String(raw || '').trim().match(/^([\d,]+(?:\.\d+)?)\s*(k|m)?\+?$/i);
  if (!m) return 0;
  const num = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(num)) return 0;
  const unit = (m[2] || '').toLowerCase();
  if (unit === 'm') return Math.round(num * 1000000);
  if (unit === 'k') return Math.round(num * 1000);
  return Math.round(num);
}

function buildParsedAwesomeItem({
  url,
  title,
  desc,
  rawHint = '',
  stars = 0,
  currentCategory,
  options = {}
}) {
  const parsed = parseGitHubUrl(url);
  if (parsed.owner.toLowerCase() === 'topics') return null;
  const id = parsed.subdir
    ? `${parsed.owner.toLowerCase()}__${sanitizeDirName(parsed.name)}__${sanitizeDirName(parsed.subdir)}`
    : `${parsed.owner.toLowerCase()}__${sanitizeDirName(parsed.name)}`;
  const inferred = inferTypeAndRisk(currentCategory, `${title} ${rawHint || desc}`);
  const isPureThemeCat = currentCategory === 'theme-patch' && options.defaultRiskHint === 'low';
  const itemType = options.defaultType || (isPureThemeCat ? 'plugin' : inferred.type);
  const itemFormat = isPureThemeCat
    ? (options.defaultSourceFormat || 'antigravity')
    : inferred.type === 'patch'
      ? 'patch-script'
      : (options.defaultSourceFormat || inferred.sourceFormat);
  const itemRisk = options.defaultRiskHint || (itemType === 'patch' ? 'high' : (options.defaultType === 'mcp' ? 'medium' : inferred.riskHint));
  const finalTitle = title || parsed.name;
  const tags = [...new Set([currentCategory, itemType, ...(options.extraTags || [])])];

  return {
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
    tags,
    iconUrl: '',
    readmeUrl: parsed.subdir
      ? `https://raw.githubusercontent.com/${parsed.owner}/${parsed.name}/${parsed.branch}/${parsed.subdir}/README.md`
      : `https://raw.githubusercontent.com/${parsed.owner}/${parsed.name}/${parsed.branch}/README.md`,
    stats: { stars: Number.isFinite(stars) ? stars : 0, forks: 0 },
    riskHint: itemRisk,
    capabilities: itemType === 'mcp' ? ['mcp'] : [],
    status: 'active',
    featuredWeight: options.featuredWeight ?? 42
  };
}

function markdownTableCells(line) {
  return line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((cell) => cell.trim());
}

function readAwesomeTableRow(cells, headers) {
  const repoPattern = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/tree\/[^\s|)]+)?/;
  const repoIndex = cells.findIndex((cell) => {
    const url = cell.match(repoPattern)?.[0];
    return url && isRepoUrl(url);
  });
  if (repoIndex === -1) return null;

  const url = cells[repoIndex].match(repoPattern)[0];
  const nameIndex = headers.findIndex((header) => /^(repo(?:sitory)?(?: name)?|name|project|plugin|名称)$/.test(header));
  const starsIndex = headers.findIndex((header) => /^(?:github )?stars?$|^stargazers$|^星标$/.test(header));
  const descriptionIndex = headers.findIndex((header) => /^(description|summary|简介|描述)$/.test(header));
  const nameCell = cells[nameIndex] || cells[repoIndex];
  const linkText = nameCell.match(/\[([^\]]+)\]\(https:\/\/github\.com\/[^)]+\)/)?.[1];
  const title = stripMarkdownNoise(linkText ?? (nameCell.includes(url) ? '' : nameCell));
  let stars = starsIndex < 0 ? 0 : parseHumanCount(stripMarkdownNoise(cells[starsIndex]));
  let desc = descriptionIndex < 0 ? '' : stripMarkdownNoise(cells[descriptionIndex]);

  // Unlabeled tables conventionally put Stars and the description after the repository.
  for (let i = repoIndex + 1; i < cells.length && (starsIndex < 0 || descriptionIndex < 0); i += 1) {
    if (i === nameIndex || i === starsIndex || i === descriptionIndex) continue;
    if (/^(#|rank|排名|watchers|forks|plugins)$/.test(headers[i] || '')) continue;
    const plain = stripMarkdownNoise(cells[i]);
    const count = parseHumanCount(plain);
    if (count > 0) {
      if (starsIndex < 0 && !stars) stars = count;
    } else if (descriptionIndex < 0 && !/^!\[/.test(cells[i]) && plain.length > desc.length) {
      desc = plain;
    }
  }
  return { url, title, desc, stars };
}

/**
 * Parses awesome-style Markdown lists, tables, AND HTML <details> blocks:
 * - **[Name](https://github.com/owner/repo)** — Description text
 * - | [Name](https://github.com/owner/repo) | 1,800+ | Description |
 * - <details><summary><b>Name</b> - <i>desc</i></summary>...<a href="https://github.com/owner/repo">
 */
export function parseAwesomeMarkdown(markdown, defaultCategory = 'workflow', options = {}) {
  const items = [];
  const rawText = String(markdown || '');
  const lines = rawText.split(/\r?\n/);
  const lockCategory = options.lockCategory === true;
  let currentCategory = defaultCategory;
  let tableHeaders = [];

  for (const [index, line] of lines.entries()) {
    if (!line.trimStart().startsWith('|')) tableHeaders = [];
    const heading = line.match(/^#{2,3}\s+(.+)$/)
      || line.match(/<div\s+id=["']([a-z0-9_-]+)["']\s*>/i)
      || line.match(/<(?:h[2-4]|strong)[^>]*>([^<]{2,60})<\/(?:h[2-4]|strong)>/i);
    if (heading && !/https:\/\/github\.com\//.test(line)) {
      currentCategory = lockCategory ? defaultCategory : mapHeadingCategory(heading[1], defaultCategory);
      continue;
    }

    // Table row with GitHub repo link
    if (line.trim().startsWith('|')) {
      const cells = markdownTableCells(line);
      if (cells.length < 2) continue;
      const separator = markdownTableCells(lines[index + 1] || '');
      if (separator.length === cells.length && separator.every((cell) => /^:?-+:?$/.test(cell))) {
        tableHeaders = cells.map((cell) => stripMarkdownNoise(cell).toLowerCase());
        continue;
      }
      const row = readAwesomeTableRow(cells, tableHeaders);
      if (!row) continue;
      try {
        const built = buildParsedAwesomeItem({ ...row, currentCategory, options });
        if (built) items.push(built);
      } catch (error) {
        console.warn('[catalog] Invalid Markdown table repository', row.url, error.message);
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
      const built = buildParsedAwesomeItem({ url, title, desc, rawHint: rawDesc, stars: 0, currentCategory, options });
      if (built) items.push(built);
    } catch {
      // skip non-repo links
    }
  }

  // Extract <details>...</details> blocks (e.g. awesome-opencode plugins/themes/agents)
  const detailsRegex = /<details>\s*<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/gi;
  let detMatch;
  while ((detMatch = detailsRegex.exec(rawText)) !== null) {
    const [, summaryHtml, bodyHtml] = detMatch;
    const linkMatch = (bodyHtml + ' ' + summaryHtml).match(/href=["'](https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)["']/i);
    if (!linkMatch || !isRepoUrl(linkMatch[1])) continue;

    const beforeDet = rawText.slice(0, detMatch.index);
    const lastSection = beforeDet.match(/<div\s+id=["']([a-z0-9_-]+)["'][^>]*>/gi)?.pop() || '';
    const secId = lastSection.match(/id=["']([a-z0-9_-]+)["']/i)?.[1] || '';
    const detCategory = lockCategory ? defaultCategory : mapHeadingCategory(secId, defaultCategory);

    const rawName = summaryHtml.match(/<b[^>]*>([^<]+)<\/b>/i)?.[1]
      || summaryHtml.replace(/<[^>]+>/g, ' ').split(/\s+-\s+/)[0]
      || '';
    const title = stripMarkdownNoise(rawName);
    const italicDesc = summaryHtml.match(/<i[^>]*>([^<]+)<\/i>/i)?.[1] || '';
    const bodyText = stripMarkdownNoise(
      bodyHtml
        .replace(/<a[^>]*>[\s\S]*?<\/a>/gi, '')
        .replace(/<[^>]+>/g, ' ')
    );
    const desc = bodyText.length > italicDesc.length ? bodyText.slice(0, 260) : stripMarkdownNoise(italicDesc);

    try {
      const built = buildParsedAwesomeItem({
        url: linkMatch[1],
        title,
        desc,
        stars: 0,
        currentCategory: detCategory,
        options
      });
      if (built) items.push(built);
    } catch {
      // skip invalid url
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
 * Parses Claude Code or Cursor marketplace.json (e.g., wshobson/agents, cursor/plugins, ananddtyagi/cc-marketplace).
 */
export function parseClaudeMarketplaceJson(jsonData, repoFullName, options = {}) {
  const [defaultOwner, defaultRepoName] = repoFullName.split('/');
  const plugins = Array.isArray(jsonData?.plugins) ? jsonData.plugins : [];
  const items = [];
  const extraTags = Array.isArray(options.extraTags) ? options.extraTags : [];
  const isCursor = extraTags.includes('cursor-port') || repoFullName === 'cursor/plugins';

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
      const title = String(p.displayName || p.name || safeName).trim();
      const desc = stripMarkdownNoise(p.description || '');
      const defaultCatFallback = repoFullName.startsWith('anthropics/') || isCursor ? 'workflow' : 'skills-mcp';
      const category = normalizeSkillCategory(p.category || '', defaultCatFallback);
      const isOfficial = repoFullName.startsWith('anthropics/') || repoFullName === 'cursor/plugins';
      items.push({
        id: itemId,
        name: safeName,
        displayName: { 'zh-CN': title, en: title },
        summary: {
          'zh-CN': desc || `${title} (${isCursor ? 'Cursor 官方插件生态适配' : 'Claude 生态自动转换插件'})`,
          en: desc || `${title} (${isCursor ? 'Official Cursor plugin' : 'Auto-converted Claude plugin'})`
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
        tags: [...new Set([isCursor ? 'cursor-port' : 'claude-port', String(p.category || 'plugin').toLowerCase(), ...extraTags])],
        iconUrl: '',
        readmeUrl: subdir
          ? `https://raw.githubusercontent.com/${owner}/${repoName}/${branch}/${subdir}/README.md`
          : `https://raw.githubusercontent.com/${owner}/${repoName}/${branch}/README.md`,
        stats: { stars: 0, forks: 0 },
        riskHint: 'medium',
        capabilities: ['claude-plugin'],
        status: 'active',
        featuredWeight: options.featuredWeight ?? (isOfficial ? 54 : 34)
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

export function parseSkillMarkdownFrontmatter(markdown = '') {
  const m = String(markdown || '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const yaml = m[1];
  const getField = (key) => {
    const match = yaml.match(new RegExp(`^${key}\\s*:\\s*["']?(.+?)["']?\\s*$`, 'm'));
    return match ? match[1].trim() : '';
  };
  return {
    name: getField('name'),
    description: getField('description'),
    category: getField('category')
  };
}

export async function fetchReviewedDshEntries(reviewed, fetchImpl = fetch) {
  if (!reviewed?.length) return [];
  const options = { signal: AbortSignal.timeout(25000) };
  const response = await fetchImpl('https://awesome-dsh-plugin.com/plugins.json', options);
  if (!response.ok) throw new Error(`DSH catalog read failed (HTTP ${response.status})`);
  const { plugins } = await response.json();
  if (!Array.isArray(plugins)) throw new Error('DSH catalog did not return a plugin list');
  const byRepo = new Map(plugins.map((item) => [String(item.url).replace(/\/$/, '').toLowerCase(), item]));
  const results = [];
  for (const entry of reviewed) {
    const { repo, branch, subdir = '', manifest } = entry;
    if (!/^[\da-z][\da-z-]*\/[\da-z][\da-z_.-]*$/i.test(repo) || !/^[\da-z][\da-z_.-]*$/i.test(branch) || !isRepositorySubdir(subdir)) {
      throw new Error(`Invalid reviewed DSH repository path: ${repo}`);
    }
    const kind = {
      'SKILL.md': { type: 'skill', sourceFormat: 'skill-md', compatibility: 'standalone-skill' },
      '.claude-plugin/plugin.json': { type: 'plugin', sourceFormat: 'claude-plugin', compatibility: 'convertible-manifest' },
      '.antigravity-plugin/plugin.json': { type: 'plugin', sourceFormat: 'antigravity', compatibility: 'native-manifest' },
      'plugin.json': { type: 'plugin', sourceFormat: 'antigravity', compatibility: 'native-manifest' }
    }[manifest];
    if (!kind || !Object.hasOwn(kind, 'type')) throw new Error(`Unsupported reviewed DSH manifest: ${manifest}`);
    const repoUrl = `https://github.com/${repo}`;
    const source = byRepo.get(repoUrl.toLowerCase());
    if (!source) throw new Error(`Reviewed DSH repository is no longer listed: ${repo}`);
    const rawRoot = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${subdir ? subdir.split('/').map(encodeURIComponent).join('/') + '/' : ''}`;
    const proof = await fetchImpl(rawRoot + manifest, { signal: AbortSignal.timeout(8000) });
    if (!proof.ok) throw new Error(`DSH compatibility check failed for ${repo} (${manifest}, HTTP ${proof.status})`);
    const text = await proof.text();
    const skill = kind.type === 'skill';
    const declared = skill ? parseSkillMarkdownFrontmatter(text) : JSON.parse(text);
    if (typeof declared?.name !== 'string' || !declared.name.trim() || (skill && !declared.description)) {
      throw new Error(`DSH compatibility marker is invalid for ${repo}/${manifest}`);
    }
    if (manifest === 'plugin.json') {
      const readme = await fetchImpl(rawRoot + 'README.md', { signal: AbortSignal.timeout(8000) });
      if (!readme.ok || !/\.gemini\/config\/plugins|\.antigravity-plugin|agy plugin (?:install|enable)/i.test(await readme.text())) {
        throw new Error(`Root manifest does not document Antigravity installation for ${repo}`);
      }
    }
    const [owner, repoName] = repo.split('/');
    const name = sanitizeDirName(declared.name);
    const version = skill
      ? text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1]?.match(/^version:\s*["']?([\da-z.+-]+)["']?\s*$/im)?.[1]
      : declared.version;
    const item = {
      id: `${owner.toLowerCase()}__${sanitizeDirName(repoName)}${subdir ? '__' + sanitizeDirName(subdir.split('/').at(-1)) : ''}`,
      name,
      ...kind,
      displayName: entry.displayName,
      summary: entry.summary,
      compatibilityRequirement: entry.compatibilityRequirement,
      category: skill ? 'skills-mcp' : 'workflow',
      discoveryDomain: entry.domain,
      repo: { owner, name: repoName, url: repoUrl, defaultBranch: branch, ...(subdir ? { subdir } : {}) },
      latest: { version: typeof version === 'string' && version.trim() ? version.trim() : branch, tag: '', commitSha: '' },
      platforms: entry.platforms || ['windows', 'macos', 'linux'],
      tags: ['dsh-market', ...(entry.tags || [])],
      screenshots: entry.includeScreenshots ? source.screenshots : [],
      readmeUrl: rawRoot + (skill ? 'SKILL.md' : 'README.md'),
      stats: { stars: Number.isSafeInteger(source.stars) ? source.stars : 0, forks: 0 },
      riskHint: entry.riskHint || 'medium', status: 'active', featuredWeight: 57
    };
    item.screenshots = catalogScreenshotUrls(item);
    results.push(item);
  }
  console.log(`[registry] DSH compatibility markers verified: ${results.length}`);
  return results;
}

/**
 * Parses recursive GitHub tree response for official skill monorepos (e.g. anthropics/skills, openai/skills).
 */
export function parseGitHubSkillTree(treeData, repoFullName, skillMetaByPath = new Map(), options = {}) {
  const [owner, repoName] = repoFullName.split('/');
  const branch = options.branch || 'main';
  const entries = Array.isArray(treeData?.tree) ? treeData.tree : [];
  const items = [];
  const seenDirs = new Set();

  for (const node of entries) {
    if (node.type !== 'blob' || !/(^|\/)SKILL\.md$/i.test(node.path || '')) continue;
    const skillDir = path.posix.dirname(node.path);
    if (!skillDir || skillDir === '.' || seenDirs.has(skillDir)) continue;
    seenDirs.add(skillDir);

    const baseName = path.posix.basename(skillDir);
    if (!baseName || baseName.startsWith('.')) continue;
    const safeName = sanitizeDirName(baseName);
    const meta = skillMetaByPath.get(node.path) || {};
    const title = String(meta.name || baseName).trim();
    const desc = stripMarkdownNoise(meta.description || '');
    const category = normalizeSkillCategory(meta.category || options.defaultCategory || '');

    items.push({
      id: `${owner.toLowerCase()}__${sanitizeDirName(repoName)}__${safeName}`,
      name: safeName,
      displayName: { 'zh-CN': title, en: title },
      summary: {
        'zh-CN': desc || `${title} (${owner} 官方 Skill)`,
        en: desc || `${title} (${owner} official skill)`
      },
      category,
      type: 'skill',
      sourceFormat: 'skill-md',
      repo: {
        owner,
        name: repoName,
        defaultBranch: branch,
        subdir: skillDir,
        url: `https://github.com/${repoFullName}`
      },
      latest: { version: branch, tag: '', commitSha: '', publishedAt: new Date().toISOString() },
      platforms: ['windows', 'macos', 'linux'],
      tags: ['skill', 'official-skill', ...(options.extraTags || [])],
      iconUrl: '',
      readmeUrl: `https://raw.githubusercontent.com/${repoFullName}/${branch}/${node.path}`,
      stats: { stars: 0, forks: 0 },
      riskHint: 'low',
      capabilities: ['skill'],
      status: 'active',
      featuredWeight: options.featuredWeight ?? 52
    });
  }
  return items;
}

/**
 * Parses an entry from the Official MCP Registry (registry.modelcontextprotocol.io/v0.1/servers).
 */
export function parseMcpRegistryServer(entry) {
  const srv = entry?.server;
  const meta = entry?._meta?.['io.modelcontextprotocol.registry/official'];
  if (!srv || !meta || meta.status !== 'active' || meta.isLatest === false) return null;
  const repoUrl = String(srv.repository?.url || '').replace(/\.git$/i, '').trim();
  if (!repoUrl || !isRepoUrl(repoUrl)) return null;

  try {
    const parsed = parseGitHubUrl(repoUrl);
    if (parsed.owner.toLowerCase() === 'topics') return null;
    const id = parsed.subdir
      ? `${parsed.owner.toLowerCase()}__${sanitizeDirName(parsed.name)}__${sanitizeDirName(parsed.subdir)}`
      : `${parsed.owner.toLowerCase()}__${sanitizeDirName(parsed.name)}`;
    const title = stripMarkdownNoise(srv.title || srv.name?.split('/').pop() || parsed.name);
    const desc = stripMarkdownNoise(srv.description || '');
    return {
      id,
      name: parsed.subdir ? path.posix.basename(parsed.subdir) || parsed.name : parsed.name,
      displayName: { 'zh-CN': title, en: title },
      summary: {
        'zh-CN': desc || `${title} (官方 MCP Registry 收录)`,
        en: desc || `${title} (Official MCP Registry server)`
      },
      category: 'skills-mcp',
      type: 'mcp',
      sourceFormat: 'antigravity',
      repo: {
        owner: parsed.owner,
        name: parsed.name,
        defaultBranch: parsed.branch,
        subdir: parsed.subdir,
        url: parsed.url
      },
      latest: {
        version: srv.version || parsed.branch || '1.0.0',
        tag: '',
        commitSha: '',
        publishedAt: meta.updatedAt || meta.publishedAt || new Date().toISOString()
      },
      platforms: ['windows', 'macos', 'linux'],
      tags: ['skills-mcp', 'mcp', 'mcp-registry'],
      iconUrl: '',
      readmeUrl: parsed.subdir
        ? `https://raw.githubusercontent.com/${parsed.owner}/${parsed.name}/${parsed.branch}/${parsed.subdir}/README.md`
        : `https://raw.githubusercontent.com/${parsed.owner}/${parsed.name}/${parsed.branch}/README.md`,
      stats: { stars: 0, forks: 0 },
      riskHint: 'medium',
      capabilities: ['mcp'],
      status: 'active',
      featuredWeight: 44
    };
  } catch {
    return null;
  }
}

/**
 * Parses an Open VSX extension detail object into a normalized theme or plugin catalog item.
 */
export function parseOpenVsxExtension(det, options = {}) {
  if (!det || det.deprecated) return null;
  const repoUrl = String(det.repository || '').replace(/\.git$/i, '').trim();
  if (!repoUrl || !isRepoUrl(repoUrl)) return null;

  try {
    const parsed = parseGitHubUrl(repoUrl);
    const rawCat = options.defaultCategory || options.category || 'theme-patch';
    let category = CATEGORIES.includes(rawCat)
      ? rawCat
      : (/theme/i.test(rawCat) ? 'theme-patch' : 'workflow');
    const itemType = options.type || 'plugin';
    const title = stripMarkdownNoise(det.displayName || det.name || parsed.name);
    const desc = stripMarkdownNoise(det.description || '');
    const ovsxCats = Array.isArray(det.categories) ? det.categories : [];
    const hasLangCat = ovsxCats.some((c) => /Programming Languages|Debuggers|Linters/i.test(c));
    const looksLikePureTheme = /theme|icon|color|dracula|catppuccin|tokyo|nord|gruvbox|vibrancy|glass|dark|light/i.test(`${title} ${parsed.name}`);
    if (category === 'theme-patch' && hasLangCat && !looksLikePureTheme) {
      category = 'workflow';
    }
    const downloads = Number(det.downloadCount || 0);
    const tierWeight = downloads >= 500000 ? 74 : downloads >= 100000 ? 68 : downloads >= 20000 ? 62 : 54;
    const id = parsed.subdir
      ? `${parsed.owner.toLowerCase()}__${sanitizeDirName(parsed.name)}__${sanitizeDirName(parsed.subdir)}`
      : `${parsed.owner.toLowerCase()}__${sanitizeDirName(parsed.name)}`;

    return {
      id,
      name: parsed.name,
      displayName: { 'zh-CN': title, en: title },
      summary: {
        'zh-CN': desc || `${title} (Open VSX 开源扩展)`,
        en: desc || `${title} (Open VSX extension)`
      },
      category,
      type: itemType,
      sourceFormat: 'antigravity',
      repo: {
        owner: parsed.owner,
        name: parsed.name,
        defaultBranch: parsed.branch,
        subdir: parsed.subdir,
        url: parsed.url
      },
      latest: {
        version: det.version || 'main',
        tag: '',
        commitSha: '',
        publishedAt: det.timestamp ? new Date(det.timestamp).toISOString() : new Date().toISOString()
      },
      platforms: ['windows', 'macos', 'linux'],
      tags: [...new Set([category, category === 'theme-patch' ? 'theme' : itemType, 'openvsx', ...(options.extraTags || [])])],
      iconUrl: typeof det.files?.icon === 'string' ? det.files.icon : '',
      readmeUrl: `https://raw.githubusercontent.com/${parsed.owner}/${parsed.name}/${parsed.branch}/README.md`,
      stats: { stars: 0, forks: 0 },
      riskHint: options.riskHint || 'low',
      capabilities: [],
      status: 'active',
      featuredWeight: options.featuredWeight ?? tierWeight
    };
  } catch {
    return null;
  }
}

export function parseTopicRepoItem(repo, topicOverride = {}) {
  if (!repo || !repo.full_name || !repo.html_url || !isRepoUrl(repo.html_url)) return null;
  const [owner, name] = String(repo.full_name).split('/');
  if (!owner || !name) return null;
  const desc = String(repo.description || '').trim();
  const topics = Array.isArray(repo.topics) ? repo.topics : [];
  const hint = `${name} ${desc} ${topics.join(' ')}`;
  const isAwesomeList = /^awesome[-_]/i.test(name);
  const category = (topicOverride.category === 'theme-patch' && isAwesomeList)
    ? 'workflow'
    : (topicOverride.category || mapHeadingCategory(hint, 'workflow'));
  const inferred = inferTypeAndRisk(category, hint);
  const branch = repo.default_branch || 'main';
  const itemType = (topicOverride.category === 'theme-patch' && isAwesomeList)
    ? 'plugin'
    : (topicOverride.type || inferred.type);
  const sourceFormat = topicOverride.sourceFormat || inferred.sourceFormat;
  const riskHint = (topicOverride.category === 'theme-patch' && isAwesomeList)
    ? 'low'
    : (topicOverride.riskHint || inferred.riskHint);
  const extraTags = Array.isArray(topicOverride.extraTags) ? topicOverride.extraTags : [];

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
    tags: [...new Set([category, itemType, ...extraTags, ...topics.slice(0, 6)])],
    iconUrl: repo.owner?.avatar_url || '',
    readmeUrl: `https://raw.githubusercontent.com/${owner}/${name}/${branch}/README.md`,
    stats: {
      stars: Number(repo.stargazers_count || 0),
      forks: Number(repo.forks_count || 0)
    },
    riskHint,
    capabilities: itemType === 'mcp' ? ['mcp'] : [],
    status: repo.archived ? 'archived' : 'active',
    featuredWeight: topicOverride.featuredWeight ?? (Number(repo.stargazers_count || 0) >= 500 ? 48 : 38)
  };
}

export async function fetchTopicsDiscovery(topicsConfig, token = '', fetchImpl = fetch) {
  const topics = Array.isArray(topicsConfig?.topics) ? topicsConfig.topics : [];
  if (topics.length === 0) return [];
  const defaultMinStars = Number(topicsConfig?.minStars ?? 5);
  const perPage = Math.min(Number(topicsConfig?.perTopic || 100), 100);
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
    const maxPages = token
      ? Math.min(Math.max(Number(entry?.pages ?? topicsConfig?.pages ?? 1), 1), 8)
      : 1;
    const q = `topic:${topicName} stars:>=${minStars}`;

    for (let page = 1; page <= maxPages; page += 1) {
      const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=${perPage}&page=${page}`;
      try {
        let res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(10000) });
        if ((res.status === 403 || res.status === 429) && token) {
          const retryAfter = Math.min(Math.max(Number(res.headers?.get?.('retry-after') || 20), 10), 45);
          await new Promise((r) => setTimeout(r, retryAfter * 1000));
          res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(10000) });
        }
        if (!res.ok) break;
        const data = await res.json();
        const pageItems = data?.items || [];
        for (const repo of pageItems) {
          const parsed = parseTopicRepoItem(repo, typeof entry === 'object' ? entry : {});
          if (parsed) collected.push(parsed);
        }
        if (pageItems.length < perPage) break;
      } catch {
        break;
      }
      if (delayMs > 0 && page < maxPages) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }

    if (i + 1 < topics.length && delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  return collected;
}

/**
 * Parses a Cline Official Marketplace registry/<type>/<id>/entry.json record.
 */
export function parseClineEntryJson(entry, entryRelPath = '') {
  const repoUrl = String(entry?.repo || '').trim();
  if (!entry || !repoUrl || !isRepoUrl(repoUrl)) return null;
  try {
    const parsed = parseGitHubUrl(repoUrl);
    const rawType = String(entry.type || '').toLowerCase();
    const isMcp = rawType === 'mcp' || /registry\/mcps\//i.test(entryRelPath);
    const isSkill = rawType === 'skill' || /registry\/skills\//i.test(entryRelPath);
    const itemType = isMcp ? 'mcp' : isSkill ? 'skill' : 'plugin';
    const category = isMcp || isSkill ? 'skills-mcp' : normalizeSkillCategory((entry.tags || []).join(' '), 'workflow');
    const sourceFormat = isSkill ? 'skill-md' : 'antigravity';
    const title = stripMarkdownNoise(entry.name || entry.id || parsed.name);
    const desc = stripMarkdownNoise(entry.description || entry.tagline || '');
    const id = parsed.subdir
      ? `${parsed.owner.toLowerCase()}__${sanitizeDirName(parsed.name)}__${sanitizeDirName(parsed.subdir)}`
      : `${parsed.owner.toLowerCase()}__${sanitizeDirName(parsed.name)}`;
    const iconRel = String(entry.icon || '').replace(/^\.\//, '');
    const entryDir = entryRelPath ? path.posix.dirname(entryRelPath) : '';
    const iconUrl = iconRel && entryDir && !/^https?:\/\//i.test(iconRel)
      ? `https://raw.githubusercontent.com/cline/marketplace/main/${entryDir}/${iconRel}`
      : (/^https?:\/\//i.test(iconRel) ? iconRel : '');

    return {
      id,
      name: parsed.subdir ? path.posix.basename(parsed.subdir) || parsed.name : parsed.name,
      displayName: { 'zh-CN': title, en: title },
      summary: {
        'zh-CN': desc || `${title} (Cline 官方市场收录)`,
        en: desc || `${title} (Cline Official Marketplace)`
      },
      category,
      type: itemType,
      sourceFormat,
      repo: {
        owner: parsed.owner,
        name: parsed.name,
        defaultBranch: parsed.branch,
        subdir: parsed.subdir,
        url: parsed.url
      },
      latest: { version: parsed.branch || 'main', tag: '', commitSha: '', publishedAt: new Date().toISOString() },
      platforms: ['windows', 'macos', 'linux'],
      tags: [...new Set([category, itemType, 'cline-marketplace', ...(Array.isArray(entry.tags) ? entry.tags.slice(0, 5).map((t) => String(t).toLowerCase()) : [])])],
      iconUrl,
      readmeUrl: parsed.subdir
        ? `https://raw.githubusercontent.com/${parsed.owner}/${parsed.name}/${parsed.branch}/${parsed.subdir}/README.md`
        : `https://raw.githubusercontent.com/${parsed.owner}/${parsed.name}/${parsed.branch}/README.md`,
      stats: { stars: 0, forks: 0 },
      riskHint: isSkill ? 'low' : 'medium',
      capabilities: isMcp ? ['mcp'] : isSkill ? ['skill'] : ['plugin'],
      status: 'active',
      featuredWeight: entry.featured ? 56 : entry.verified ? 50 : 42
    };
  } catch {
    return null;
  }
}

export async function fetchClineMarketplace(cfg = {}, token = '', fetchImpl = fetch) {
  if (!cfg?.enabled) return [];
  const repo = cfg.repo || 'cline/marketplace';
  const branch = cfg.branch || 'main';
  const headers = {
    'User-Agent': 'agy-market-registry-builder/0.1',
    Accept: 'application/vnd.github+json'
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    const treeRes = await fetchImpl(
      `https://api.github.com/repos/${repo}/git/trees/${branch}?recursive=1`,
      { headers, signal: AbortSignal.timeout(12000) }
    );
    if (!treeRes.ok) return [];
    const treeData = await treeRes.json();
    const entryPaths = (treeData?.tree || [])
      .filter((f) => f.type === 'blob' && /^registry\/(plugins|mcps|skills)\/[^/]+\/entry\.json$/i.test(f.path || ''))
      .map((f) => f.path);

    const collected = [];
    for (let i = 0; i < entryPaths.length; i += 25) {
      const slice = entryPaths.slice(i, i + 25);
      const batch = await Promise.all(
        slice.map(async (relPath) => {
          try {
            const r = await fetchImpl(`https://raw.githubusercontent.com/${repo}/${branch}/${relPath}`, {
              headers: { 'User-Agent': 'agy-market-registry-builder/0.1' },
              signal: AbortSignal.timeout(8000)
            });
            if (!r.ok) return null;
            const json = await r.json();
            return parseClineEntryJson(json, relPath);
          } catch {
            return null;
          }
        })
      );
      for (const item of batch) {
        if (item) collected.push(item);
      }
    }
    return collected;
  } catch {
    return [];
  }
}

/**
 * Parses davila7/claude-code-templates docs/components.json skills folders (each maps to a real SKILL.md directory).
 */
export function parseClaudeCodeTemplatesJson(jsonData, options = {}) {
  const repoFullName = options.repo || 'davila7/claude-code-templates';
  const [owner, repoName] = repoFullName.split('/');
  const branch = options.branch || 'main';
  const skills = Array.isArray(jsonData?.skills) ? jsonData.skills : [];
  const items = [];
  const seen = new Set();

  for (const s of skills) {
    const relPath = String(s?.path || '').replace(/^\/+|\/+$/g, '');
    if (!relPath || relPath.endsWith('.md') || relPath.endsWith('.json')) continue;
    const subdir = `cli-tool/components/skills/${relPath}`;
    const safeName = sanitizeDirName(path.posix.basename(relPath) || s.name);
    const id = `${owner.toLowerCase()}__${sanitizeDirName(repoName)}__${sanitizeDirName(relPath)}`;
    if (seen.has(id)) continue;
    seen.add(id);

    const title = stripMarkdownNoise(s.name || safeName);
    const desc = stripMarkdownNoise(s.description || '');
    const category = normalizeSkillCategory(s.category || '', 'skills-mcp');
    items.push({
      id,
      name: safeName,
      displayName: { 'zh-CN': title, en: title },
      summary: {
        'zh-CN': desc || `${title} (Claude Code Templates 收录技能)`,
        en: desc || `${title} (Claude Code Templates skill)`
      },
      category,
      type: 'skill',
      sourceFormat: 'skill-md',
      repo: {
        owner,
        name: repoName,
        defaultBranch: branch,
        subdir,
        url: `https://github.com/${repoFullName}`
      },
      latest: { version: branch, tag: '', commitSha: '', publishedAt: new Date().toISOString() },
      platforms: ['windows', 'macos', 'linux'],
      tags: ['skill', 'claude-code-templates', String(s.category || 'general').toLowerCase()],
      iconUrl: '',
      readmeUrl: `https://raw.githubusercontent.com/${repoFullName}/${branch}/${subdir}/SKILL.md`,
      stats: { stars: 0, forks: 0 },
      riskHint: 'low',
      capabilities: ['skill'],
      status: 'active',
      featuredWeight: options.featuredWeight ?? 32
    });
  }
  return items;
}

export async function fetchClaudeCodeTemplates(cfg = {}, fetchImpl = fetch) {
  if (!cfg?.enabled) return [];
  const repo = cfg.repo || 'davila7/claude-code-templates';
  const branch = cfg.branch || 'main';
  const filePath = cfg.file || 'docs/components.json';
  try {
    const res = await fetchImpl(`https://raw.githubusercontent.com/${repo}/${branch}/${filePath}`, {
      headers: { 'User-Agent': 'agy-market-registry-builder/0.1' },
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) return [];
    const json = await res.json();
    return parseClaudeCodeTemplatesJson(json, cfg);
  } catch {
    return [];
  }
}

export async function fetchGitHubOrgRepos(orgConfigs = [], token = '', fetchImpl = fetch) {
  if (!Array.isArray(orgConfigs) || orgConfigs.length === 0) return [];
  const headers = {
    'User-Agent': 'agy-market-registry-builder/0.1',
    Accept: 'application/vnd.github+json'
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const collected = [];
  for (const cfg of orgConfigs) {
    if (!cfg.enabled || !cfg.org) continue;
    try {
      const res = await fetchImpl(
        `https://api.github.com/orgs/${cfg.org}/repos?type=public&sort=updated&per_page=100`,
        { headers, signal: AbortSignal.timeout(12000) }
      );
      if (!res.ok) continue;
      const repos = await res.json();
      for (const r of Array.isArray(repos) ? repos : []) {
        if (r.fork && !cfg.includeForks) continue;
        if (Number(r.stargazers_count || 0) < Number(cfg.minStars ?? 0)) continue;
        const parsed = parseTopicRepoItem(r, cfg);
        if (parsed) collected.push(parsed);
      }
    } catch {
      // ignore org lookup errors
    }
  }
  return collected;
}

export async function fetchGitHubSkillTrees(skillTreeConfigs = [], token = '', fetchImpl = fetch) {
  if (!Array.isArray(skillTreeConfigs) || skillTreeConfigs.length === 0) return [];
  const headers = {
    'User-Agent': 'agy-market-registry-builder/0.1',
    Accept: 'application/vnd.github+json'
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const collected = [];
  for (const cfg of skillTreeConfigs) {
    if (!cfg.enabled || !cfg.repo) continue;
    const branch = cfg.branch || 'main';
    try {
      const treeRes = await fetchImpl(
        `https://api.github.com/repos/${cfg.repo}/git/trees/${branch}?recursive=1`,
        { headers, signal: AbortSignal.timeout(12000) }
      );
      if (!treeRes.ok) continue;
      const treeData = await treeRes.json();
      const skillPaths = (treeData?.tree || [])
        .filter((f) => f.type === 'blob' && /(^|\/)SKILL\.md$/i.test(f.path || ''))
        .map((f) => f.path)
        .slice(0, 120);

      const skillMetaByPath = new Map();
      // Fetch SKILL.md frontmatter via raw.githubusercontent in small parallel batches
      for (let i = 0; i < skillPaths.length; i += 15) {
        const slice = skillPaths.slice(i, i + 15);
        await Promise.all(
          slice.map(async (relPath) => {
            try {
              const r = await fetchImpl(`https://raw.githubusercontent.com/${cfg.repo}/${branch}/${relPath}`, {
                headers: { 'User-Agent': 'agy-market-registry-builder/0.1' },
                signal: AbortSignal.timeout(8000)
              });
              if (r.ok) {
                const text = await r.text();
                skillMetaByPath.set(relPath, parseSkillMarkdownFrontmatter(text));
              }
            } catch {
              // ignore individual SKILL.md fetch errors
            }
          })
        );
      }

      collected.push(...parseGitHubSkillTree(treeData, cfg.repo, skillMetaByPath, cfg));
    } catch {
      // ignore repo tree failure
    }
  }
  return collected;
}

export async function fetchMcpRegistry(config = {}, fetchImpl = fetch) {
  if (!config?.enabled) return [];
  const baseUrl = config.url || 'https://registry.modelcontextprotocol.io/v0.1/servers';
  const maxPages = Math.min(Number(config.maxPages || 50), 100);
  const items = [];
  let cursor = '';

  for (let p = 0; p < maxPages; p += 1) {
    const url = `${baseUrl}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    try {
      const res = await fetchImpl(url, {
        headers: { 'User-Agent': 'agy-market-registry-builder/0.1' },
        signal: AbortSignal.timeout(12000)
      });
      if (!res.ok) break;
      const data = await res.json();
      for (const entry of data?.servers || []) {
        const item = parseMcpRegistryServer(entry);
        if (item) items.push(item);
      }
      cursor = data?.metadata?.nextCursor || '';
      if (!cursor) break;
    } catch {
      break;
    }
  }
  return items;
}

export async function fetchOpenVsxRegistry(config = {}, fetchImpl = fetch) {
  if (!config?.enabled) return [];
  const searches = Array.isArray(config.searches) ? config.searches : [];
  const collected = [];

  for (const s of searches) {
    const size = Math.min(Number(s.limit || 200), 500);
    const params = new URLSearchParams({
      size: String(Math.min(size, 100)),
      sortBy: 'downloadCount',
      sortOrder: 'desc'
    });
    if (s.category) params.set('category', s.category);
    if (s.query) params.set('query', s.query);

    const extUrls = [];
    for (let offset = 0; offset < size; offset += 100) {
      params.set('offset', String(offset));
      try {
        const res = await fetchImpl(`https://open-vsx.org/api/-/search?${params.toString()}`, {
          headers: { 'User-Agent': 'agy-market-registry-builder/0.1' },
          signal: AbortSignal.timeout(12000)
        });
        if (!res.ok) break;
        const data = await res.json();
        const batch = data?.extensions || [];
        for (const ext of batch) {
          if (ext?.url) extUrls.push(ext.url);
        }
        if (batch.length < 100) break;
      } catch {
        break;
      }
    }

    for (let i = 0; i < extUrls.length; i += 25) {
      const slice = extUrls.slice(i, i + 25);
      const dets = await Promise.all(
        slice.map((u) =>
          fetchImpl(u, {
            headers: { 'User-Agent': 'agy-market-registry-builder/0.1' },
            signal: AbortSignal.timeout(8000)
          })
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null)
        )
      );
      for (const det of dets) {
        const item = parseOpenVsxExtension(det, s);
        if (item) collected.push(item);
      }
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
  const remainingRaw = res.headers?.get?.('x-ratelimit-remaining');
  if (remainingRaw !== null && remainingRaw !== undefined && Number(remainingRaw) < 200) {
    const rateErr = new Error('GitHub API rate limit reserve reached');
    rateErr.rateLimited = true;
    throw rateErr;
  }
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

const ZH_TOPIC_RULES = [
  [/postgres|mysql|sqlite|mongo|redis|sql\b|database|prisma|supabase|clickhouse/i, '数据库与存储'],
  [/playwright|puppeteer|browser|selenium|crawl|scrape|fetch|firecrawl|exa/i, '浏览器与网页抓取'],
  [/github|gitlab|bitbucket|jira|linear|git\b|commit|pr\b|pull request/i, '代码托管与协作'],
  [/docker|kubernetes|k8s|terraform|aws|cloudflare|vercel|netlify|deploy|cloud/i, '云平台与容器运维'],
  [/pdf|docx|xlsx|pptx|excel|word|markdown|notion|obsidian|doc/i, '文档与知识库'],
  [/react|next\.?js|vue|nuxt|tailwind|css|html|ui\b|ux\b|figma|frontend|canvas/i, '前端与界面设计'],
  [/theme|color|pastel|dark|light|icon|font|statusline|powerline|wallpaper/i, '主题与视觉外观'],
  [/security|audit|auth|oauth|hipaa|secret|scan|vuln|guard/i, '安全审计与鉴权'],
  [/monitor|quota|usage|token|telemetry|metric|grafana|observability|cost/i, '用量监控与可观测'],
  [/test|jest|vitest|pytest|xunit|e2e|lint|format|review|debug/i, '测试调试与代码质量'],
  [/slack|discord|email|gmail|calendar|telegram|dingtalk|feishu|message/i, '消息通知与办公协作'],
  [/api|rest|graphql|webhook|grpc|openapi|swagger/i, 'API 集成与接口'],
  [/memory|rag|vector|context|prompt|agent|subagent|workflow|orchestrat/i, 'Agent 编排与工作流']
];

const ZH_TYPE_LABELS = {
  mcp: 'MCP 工具',
  skill: 'Agent 技能',
  sidecar: '侧边栏扩展',
  patch: '主题/定制补丁',
  plugin: '社区插件'
};

export function synthesizeZhSummary(item) {
  const summary = item?.summary || {};
  const curZh = String(summary['zh-CN'] || '').trim();
  const enText = String(summary.en || '').trim();
  if (curZh && /[\u4e00-\u9fa5]/.test(curZh)) {
    return { ...summary, 'zh-CN': curZh };
  }
  const sourceText = `${enText} ${(item?.tags || []).join(' ')} ${item?.name || ''}`;
  const matchedTopics = [];
  for (const [re, label] of ZH_TOPIC_RULES) {
    if (re.test(sourceText)) {
      matchedTopics.push(label);
      if (matchedTopics.length >= 2) break;
    }
  }
  const prefix = ZH_TYPE_LABELS[item?.type] || '社区扩展';
  const topicSuffix = matchedTopics.length > 0 ? ` · ${matchedTopics.join('/')}` : '';
  const body = enText || String(item?.displayName?.en || item?.name || '');
  return {
    ...summary,
    'zh-CN': body ? `【${prefix}${topicSuffix}】${body}` : `【${prefix}${topicSuffix}】`
  };
}

export async function enrichReposViaGraphQL(repoKeys, token, fetchImpl = fetch) {
  const resultMap = new Map();
  if (!token || !Array.isArray(repoKeys) || repoKeys.length === 0) return resultMap;

  const safeKeys = repoKeys.filter((k) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(k));
  const batchSize = 40;

  for (let i = 0; i < safeKeys.length; i += batchSize) {
    const batch = safeKeys.slice(i, i + batchSize);
    const fields = batch
      .map((key, idx) => {
        const [owner, name] = key.split('/');
        return `r${idx}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
          defaultBranchRef { name target { oid } }
          latestRelease { tagName publishedAt }
          stargazerCount
          forkCount
          isArchived
          pushedAt
          usesCustomOpenGraphImage
          openGraphImageUrl
        }`;
      })
      .join('\n');

    const query = `query { rateLimit { remaining } ${fields} }`;
    try {
      const res = await fetchImpl('https://api.github.com/graphql', {
        method: 'POST',
        headers: {
          'User-Agent': 'agy-market-registry-builder/0.1',
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(15000)
      });
      if (res.status === 403 || res.status === 429) break;
      if (!res.ok) continue;
      const json = await res.json();
      const data = json?.data || {};
      batch.forEach((key, idx) => {
        const repoNode = data[`r${idx}`];
        if (!repoNode) return;
        resultMap.set(key, {
          defaultBranch: repoNode.defaultBranchRef?.name || '',
          commitSha: repoNode.defaultBranchRef?.target?.oid || '',
          tag: repoNode.latestRelease?.tagName || '',
          publishedAt: repoNode.latestRelease?.publishedAt || repoNode.pushedAt || '',
          stars: typeof repoNode.stargazerCount === 'number' ? repoNode.stargazerCount : undefined,
          forks: typeof repoNode.forkCount === 'number' ? repoNode.forkCount : undefined,
          archived: Boolean(repoNode.isArchived),
          customOgImage: repoNode.usesCustomOpenGraphImage ? (repoNode.openGraphImageUrl || '') : ''
        });
      });
      const remaining = data.rateLimit?.remaining;
      if (typeof remaining === 'number' && remaining < 200) break;
    } catch {
      // Stop GraphQL pass gracefully on transient network failure and rely on partial/REST data
      break;
    }
  }

  return resultMap;
}

/**
 * Deduplicates repo API lookups so a 3,151-skill monorepo only consumes 1 GitHub API call.
 * Uses batched GitHub GraphQL (40 repos/call) when GITHUB_TOKEN is available so thousands of items get commitSha.
 */
async function enrichUniqueRepos(items, token, concurrency = 10, fetchImpl = fetch) {
  const weightByKey = new Map();
  const hasStarsByKey = new Set();
  for (const item of items) {
    const key = `${item.repo.owner}/${item.repo.name}`;
    if ((item.stats?.stars || 0) > 0 && item.featuredWeight < 80) {
      hasStarsByKey.add(key);
    }
    const cur = weightByKey.get(key) ?? -1;
    if ((item.featuredWeight || 0) > cur) weightByKey.set(key, item.featuredWeight || 0);
  }

  const allSortedKeys = Array.from(weightByKey.keys())
    .sort((a, b) => (weightByKey.get(b) || 0) - (weightByKey.get(a) || 0));

  const repoMetaCache = new Map();
  if (token) {
    const graphqlKeys = allSortedKeys.slice(0, 1600);
    const gqlMap = await enrichReposViaGraphQL(graphqlKeys, token, fetchImpl);
    for (const [k, v] of gqlMap.entries()) {
      repoMetaCache.set(k, v);
    }
  }

  const restCandidates = allSortedKeys
    .filter((k) => !repoMetaCache.has(k) && (!hasStarsByKey.has(k) || (weightByKey.get(k) || 0) >= 80))
    .slice(0, token ? 80 : 40);

  let idx = 0;
  let rateLimited = false;

  async function worker() {
    while (idx < restCandidates.length && !rateLimited) {
      const key = restCandidates[idx++];
      const [owner, name] = key.split('/');
      try {
        const meta = await fetchRepoMetadataOnce(owner, name, token);
        if (meta) {
          repoMetaCache.set(key, {
            defaultBranch: meta.default_branch || '',
            commitSha: '',
            tag: '',
            publishedAt: meta.pushed_at || '',
            stars: typeof meta.stargazers_count === 'number' ? meta.stargazers_count : undefined,
            forks: typeof meta.forks_count === 'number' ? meta.forks_count : undefined,
            archived: Boolean(meta.archived),
            customOgImage: ''
          });
        }
      } catch (err) {
        if (err.rateLimited) {
          rateLimited = true;
          break;
        }
      }
    }
  }

  if (restCandidates.length > 0) {
    await Promise.all(Array.from({ length: Math.min(concurrency, restCandidates.length) }, () => worker()));
  }

  return items.map((item) => {
    const key = `${item.repo.owner}/${item.repo.name}`;
    const meta = repoMetaCache.get(key);
    if (!meta) return item;
    const reviewed = item.tags?.includes('dsh-market') && item.compatibility;
    const branch = (reviewed ? item.repo.defaultBranch : meta.defaultBranch) || item.repo.defaultBranch || 'main';
    const matchingBranch = !meta.defaultBranch || branch === meta.defaultBranch;
    const nextReadme = item.repo.subdir
      ? item.readmeUrl
      : `https://raw.githubusercontent.com/${item.repo.owner}/${item.repo.name}/${branch}/README.md`;
    const releaseTag = item.repo.subdir || reviewed ? '' : meta.tag;
    const nextTag = releaseTag || item.latest.tag || '';
    const nextVersion = /^v?\d+\.\d+\.\d+(?:[-+][\da-z.+-]+)?$/i.test(releaseTag || '')
      ? releaseTag.replace(/^v/i, '')
      : item.latest.version;
    return {
      ...item,
      status: meta.archived ? 'archived' : item.status,
      iconUrl: item.iconUrl || meta.customOgImage || '',
      stats: {
        stars: typeof meta.stars === 'number' ? meta.stars : item.stats.stars,
        forks: typeof meta.forks === 'number' ? meta.forks : item.stats.forks
      },
      latest: {
        ...item.latest,
        version: nextVersion,
        tag: nextTag,
        commitSha: (matchingBranch ? meta.commitSha : '') || item.latest.commitSha || '',
        publishedAt: meta.publishedAt || item.latest.publishedAt
      },
      repo: { ...item.repo, defaultBranch: branch },
      readmeUrl: nextReadme
    };
  });
}

const VALID_ICON_EXT_RE = /\.(svg|png|jpe?g|webp|ico)(?:[?#].*)?$/i;
const IGNORE_ICON_RE = /(shields\.io|badgen\.net|\/badge|star-history|komarev|actions\/workflows|glama\.ai|hol\.org|goreportcard|coveralls|codecov|travis-ci|sponsor|donate|wechat|alipay|paypal|buymeacoffee|ko-fi|qr[-_]?code|screenshot|preview|demo|before[-_]?after|infographic|\bhero\b)/i;

async function probeSingleRepoIcon(item, fetchImpl = fetch) {
  const owner = item.repo?.owner;
  const name = item.repo?.name;
  const branch = item.repo?.defaultBranch || 'main';
  const sub = item.repo?.subdir ? `${String(item.repo.subdir).replace(/^\/+|\/+$/g, '')}/` : '';
  if (!owner || !name) return '';
  const baseRaw = `https://raw.githubusercontent.com/${owner}/${name}/${branch}/${sub}`;

  for (const mf of ['plugin.json', '.claude-plugin/plugin.json', '.cursor-plugin/plugin.json', 'gemini-extension.json', 'package.json']) {
    try {
      const r = await fetchImpl(`${baseRaw}${mf}`, {
        headers: { 'User-Agent': 'agy-market-registry-builder/0.1' },
        signal: AbortSignal.timeout(3000)
      });
      if (!r.ok) continue;
      const data = await r.json();
      const raw = data?.logo || data?.icon;
      if (typeof raw === 'string' && raw.trim() && VALID_ICON_EXT_RE.test(raw.trim())) {
        return /^https?:\/\//i.test(raw.trim()) ? raw.trim() : `${baseRaw}${raw.trim().replace(/^\.?\//, '')}`;
      }
    } catch {
      // ignore invalid manifest
    }
  }

  try {
    const r = await fetchImpl(item.readmeUrl || `${baseRaw}README.md`, {
      headers: { 'User-Agent': 'agy-market-registry-builder/0.1' },
      signal: AbortSignal.timeout(3500)
    });
    if (r.ok) {
      const head = (await r.text()).slice(0, 5000);
      const matches = [...head.matchAll(/<img\b([^>]*)>|!\[([^\]]*)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/gi)];
      for (const m of matches) {
        const rawSrc = (m[1] ? m[1].match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1] : m[3]) || '';
        const alt = (m[1] ? m[1].match(/\balt\s*=\s*["']([^"']*)["']/i)?.[1] : m[2]) || '';
        const clean = rawSrc.trim();
        if (!clean || clean.startsWith('data:') || IGNORE_ICON_RE.test(`${clean} ${alt}`)) continue;
        if (!/(logo|icon|avatar|brand|mascot|emblem|symbol)/i.test(`${clean} ${alt}`) && !/\.(svg|ico)(?:[?#].*)?$/i.test(clean)) continue;
        return /^https?:\/\//i.test(clean) ? clean : `${baseRaw}${clean.replace(/^\.?\//, '')}`;
      }
    }
  } catch {
    // ignore readme miss
  }
  return '';
}

async function enrichRepoIconsFromRaw(items, limit = 120, fetchImpl = fetch) {
  const candidates = items
    .filter((i) => !i.iconUrl || /avatars\.githubusercontent\.com/i.test(i.iconUrl))
    .slice()
    .sort((a, b) => {
      const w = (b.featuredWeight || 0) - (a.featuredWeight || 0);
      return w !== 0 ? w : (b.stats?.stars || 0) - (a.stats?.stars || 0);
    })
    .slice(0, limit);

  const iconByRepoKey = new Map();
  let idx = 0;
  async function worker() {
    while (idx < candidates.length) {
      const item = candidates[idx++];
      const key = `${item.repo.owner}/${item.repo.name}/${item.repo.subdir || ''}`;
      if (iconByRepoKey.has(key)) continue;
      const found = await probeSingleRepoIcon(item, fetchImpl).catch(() => '');
      iconByRepoKey.set(key, found);
    }
  }
  await Promise.all(Array.from({ length: Math.min(12, candidates.length || 1) }, () => worker()));
  return items.map((item) => {
    if (item.iconUrl && !/avatars\.githubusercontent\.com/i.test(item.iconUrl)) return item;
    const key = `${item.repo.owner}/${item.repo.name}/${item.repo.subdir || ''}`;
    const found = iconByRepoKey.get(key);
    return found ? { ...item, iconUrl: found } : item;
  });
}

export function extractCatalogScreenshots(markdown, item, rawRoot) {
  const candidates = [];
  for (const match of markdown.slice(0, 150_000).matchAll(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)|<img\b([^>]*)>/gi)) {
    const src = match[2] || match[3]?.match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1];
    const alt = match[1] || match[3]?.match(/\balt\s*=\s*["']([^"']*)["']/i)?.[1] || '';
    if (!src || !/screenshot|preview|screen[ _-]?shot|demo|截图|预览|演示/i.test(`${src} ${alt}`)
        || /shields\.io|badge|logo|avatar|qrcode|sponsor/i.test(src)) continue;
    try {
      candidates.push(new URL(src, rawRoot).href);
    } catch {
      continue;
    }
  }
  return catalogScreenshotUrls({ ...item, screenshots: candidates });
}

async function enrichFeaturedPresentation(items, fetchImpl) {
  const candidates = items
    .filter((item) => item.featuredWeight >= 65 && (item.type === 'plugin' || item.type === 'sidecar'))
    .sort((a, b) => b.featuredWeight - a.featuredWeight || (b.stats?.stars || 0) - (a.stats?.stars || 0))
    .slice(0, 120);
  const presentation = new Map();
  for (let i = 0; i < candidates.length; i += 6) {
    await Promise.all(candidates.slice(i, i + 6).map(async (item) => {
      const { owner, name, defaultBranch = 'main', subdir = '' } = item.repo;
      if (!/^[\da-z_.-]+$/i.test(owner) || !/^[\da-z_.-]+$/i.test(name) || !isRepositorySubdir(subdir)) return;
      const rawRoot = `https://raw.githubusercontent.com/${owner}/${name}/${encodeURIComponent(defaultBranch)}/${subdir ? subdir.split('/').map(encodeURIComponent).join('/') + '/' : ''}`;
      const data = {};
      const read = async (name) => {
        const response = await fetchImpl(rawRoot + name, { signal: AbortSignal.timeout(8000) });
        if (response.status === 404) return '';
        if (!response.ok) throw new Error(`${name} HTTP ${response.status}`);
        return response.text();
      };
      try {
        if (item.compatibility === 'native-manifest') {
          const text = await read('.antigravity-plugin/plugin.json') || await read('plugin.json');
          if (text) {
            const { version } = JSON.parse(text);
            if (typeof version === 'string' && /^\d+(?:\.\d+){1,3}(?:[-+][\da-z.+-]+)?$/i.test(version)) {
              data.latest = { ...item.latest, version };
            }
          }
        }
        if (!catalogScreenshotUrls(item).length) data.screenshots = extractCatalogScreenshots(await read('README.md'), item, rawRoot);
      } catch (error) {
        console.warn(`[registry] Card metadata unavailable for ${item.id}: ${error.message}`);
      }
      presentation.set(item.id, data);
    }));
  }
  return items.map((item) => presentation.has(item.id) ? { ...item, ...presentation.get(item.id) } : item);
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
    const enabledLists = (sources.communityLists || []).filter((src) => src.enabled && src.repo);
    const fetchCommunityLists = async () => {
      const parsed = [];
      for (let i = 0; i < enabledLists.length; i += 8) {
        const slice = enabledLists.slice(i, i + 8);
        const batchResults = await Promise.all(
          slice.map(async (src) => {
            const rawText = await fetchRawFromRepo(src.repo, src.file || 'README.md');
            if (!rawText) return { items: [], preferNew: false };
            if (src.type === 'markdown-list') {
              return {
                preferNew: false,
                items: parseAwesomeMarkdown(rawText, src.defaultCategory || 'workflow', {
                  defaultType: src.defaultType,
                  defaultSourceFormat: src.defaultSourceFormat,
                  defaultRiskHint: src.defaultRiskHint,
                  extraTags: src.extraTags,
                  featuredWeight: src.featuredWeight,
                  lockCategory: Boolean(src.lockCategory)
                })
              };
            }
            try {
              const json = JSON.parse(rawText);
              if (src.type === 'json-index') return { preferNew: true, items: parsePluginMarketJson(json) };
              if (src.type === 'hangar-registry') return { preferNew: true, items: parseHangarRegistryJson(json) };
              if (src.type === 'claude-marketplace') return { preferNew: false, items: parseClaudeMarketplaceJson(json, src.repo, src) };
              if (src.type === 'rmyndharis-catalog') return { preferNew: false, items: parseRmyndharisCatalogJson(json, src.repo) };
              if (src.type === 'sickn33-skills') return { preferNew: false, items: parseSickn33SkillsIndex(json, src.repo) };
            } catch {
              // ignore malformed remote json
            }
            return { items: [], preferNew: false };
          })
        );
        parsed.push(...batchResults);
      }
      return parsed;
    };

    const [communityRes, treeItems, clineItems, templateItems, orgItems, regItems, ovsxItems, topicItems] = await Promise.all([
      fetchCommunityLists().then((r) => { console.log(`[registry] communityLists loaded (${r.length} sources)`); return r; }),
      Array.isArray(sources.skillTrees) && sources.skillTrees.length > 0
        ? fetchGitHubSkillTrees(sources.skillTrees, githubToken, fetchImpl).then((r) => { console.log(`[registry] skillTrees: ${r.length} items`); return r; })
        : Promise.resolve([]),
      sources.clineMarketplace?.enabled
        ? fetchClineMarketplace(sources.clineMarketplace, githubToken, fetchImpl).then((r) => { console.log(`[registry] clineMarketplace: ${r.length} items`); return r; })
        : Promise.resolve([]),
      sources.claudeCodeTemplates?.enabled
        ? fetchClaudeCodeTemplates(sources.claudeCodeTemplates, fetchImpl).then((r) => { console.log(`[registry] claudeCodeTemplates: ${r.length} items`); return r; })
        : Promise.resolve([]),
      Array.isArray(sources.githubOrgs) && sources.githubOrgs.length > 0
        ? fetchGitHubOrgRepos(sources.githubOrgs, githubToken, fetchImpl).then((r) => { console.log(`[registry] githubOrgs: ${r.length} items`); return r; })
        : Promise.resolve([]),
      sources.mcpRegistry?.enabled
        ? fetchMcpRegistry(sources.mcpRegistry, fetchImpl).then((r) => { console.log(`[registry] mcpRegistry: ${r.length} items`); return r; })
        : Promise.resolve([]),
      sources.openVsx?.enabled
        ? fetchOpenVsxRegistry(sources.openVsx, fetchImpl).then((r) => { console.log(`[registry] openVsx: ${r.length} items`); return r; })
        : Promise.resolve([]),
      includeTopics || sources.topicsDiscovery?.enabled
        ? fetchTopicsDiscovery(sources.topicsDiscovery, githubToken, fetchImpl).then((r) => { console.log(`[registry] topicsDiscovery: ${r.length} items`); return r; })
        : Promise.resolve([])
    ]);

    for (const batch of communityRes) {
      addItems(batch.items, batch.preferNew);
    }
    addItems(treeItems, false);
    addItems(clineItems, false);
    addItems(templateItems, false);
    addItems(orgItems, false);
    addItems(regItems, false);
    addItems(ovsxItems, false);
    addItems(topicItems, false);
    addItems(await fetchReviewedDshEntries(sources.dshCompatibility, fetchImpl), true);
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

  let items = removeCatalogAliases(Array.from(deduped.values()));
  if (!offline) {
    items = await enrichUniqueRepos(items, githubToken, 10, fetchImpl);
    items = await enrichRepoIconsFromRaw(items, 120, fetchImpl);
  }

  items = items.map((item) => {
    const merged = overrides.has(item.id) ? deepMergeOverride(item, overrides.get(item.id)) : item;
    return { ...merged, summary: synthesizeZhSummary(merged) };
  });
  if (!offline) items = await enrichFeaturedPresentation(items, fetchImpl);

  items.sort((a, b) => {
    const weightDiff = (b.featuredWeight || 0) - (a.featuredWeight || 0);
    if (weightDiff !== 0) return weightDiff;
    return (b.stats?.stars || 0) - (a.stats?.stars || 0);
  });

  const generatedAt = new Date().toISOString();
  const fullCatalog = {
    schemaVersion: CATALOG_SCHEMA_VERSION,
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
  outDir = DATA_DIR,
  refreshDsh = false,
  fetchImpl = fetch
} = {}) {
  const catalogPath = path.join(outDir, 'catalog.json');
  const { catalog: existing, repaired } = migrateRankedCatalogTitles(JSON.parse(await fs.readFile(catalogPath, 'utf8')));
  if (repaired) console.info('[catalog] Repaired legacy ranking titles', { repaired });
  const sources = JSON.parse(await fs.readFile(sourcesPath, 'utf8'));
  const overrides = await loadOverrides(overridesDir);

  const byId = new Map(existing.items.map((it) => [it.id, it]));
  if (refreshDsh) {
    const reviewedEntries = await fetchReviewedDshEntries(sources.dshCompatibility, fetchImpl);
    const reviewedIds = new Set(reviewedEntries.map((entry) => entry.id));
    for (const item of byId.values()) {
      if (item.tags?.includes('dsh-market') && item.compatibility && !reviewedIds.has(item.id)) byId.delete(item.id);
    }
    for (const entry of reviewedEntries) {
      const previous = byId.get(entry.id);
      byId.set(entry.id, previous ? deepMergeOverride(previous, entry) : entry);
    }
  }
  for (const rawItem of sources.curated || []) {
    const cur = byId.get(rawItem.id);
    byId.set(rawItem.id, cur ? deepMergeOverride(cur, rawItem) : { ...rawItem });
  }

  let items = removeCatalogAliases(Array.from(byId.values())).map((item) => {
    const merged = overrides.has(item.id) ? deepMergeOverride(item, overrides.get(item.id)) : item;
    return { ...merged, summary: synthesizeZhSummary(merged) };
  });
  if (refreshDsh) items = await enrichFeaturedPresentation(items, fetchImpl);
  items.sort((a, b) => {
    const weightDiff = (b.featuredWeight || 0) - (a.featuredWeight || 0);
    if (weightDiff !== 0) return weightDiff;
    return (b.stats?.stars || 0) - (a.stats?.stars || 0);
  });

  const fullCatalog = {
    schemaVersion: existing.schemaVersion,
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
    ? applyOverridesToExistingCatalog({ refreshDsh: process.argv.includes('--refresh-dsh') })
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
