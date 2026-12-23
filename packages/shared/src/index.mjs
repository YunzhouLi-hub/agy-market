export const CATEGORIES = [
  'monitor',
  'workflow',
  'skills-mcp',
  'theme-patch',
  'account-env'
];

export const EXTENSION_TYPES = ['plugin', 'sidecar', 'skill', 'mcp', 'patch'];

export const SOURCE_FORMATS = [
  'antigravity',
  'claude-plugin',
  'gemini-extension',
  'skill-md',
  'patch-script'
];

export const RISK_LEVELS = ['low', 'medium', 'high'];
export const PLATFORMS = ['windows', 'macos', 'linux'];
export const ITEM_STATUSES = ['active', 'deprecated', 'archived'];

export const PLUGIN_DOMAINS = [
  { id: 'all', zh: '全部插件', en: 'All Plugins' },
  { id: 'ui', zh: '界面与侧栏', en: 'UI & Sidecar' },
  { id: 'usage', zh: '用量与性能', en: 'Usage & Performance' },
  { id: 'account', zh: '模型与账号', en: 'Models & Accounts' },
  { id: 'conversation', zh: '会话与消息', en: 'Sessions & Messages' },
  { id: 'memory', zh: '记忆与知识库', en: 'Memory & Knowledge' },
  { id: 'development', zh: '开发与代码', en: 'Development & Code' },
  { id: 'web', zh: '浏览器与搜索', en: 'Browser & Search' },
  { id: 'media', zh: '设计与多媒体', en: 'Design & Multimedia' },
  { id: 'documents', zh: '文档与生产力', en: 'Documents & Productivity' },
  { id: 'integration', zh: '通知与集成', en: 'Notifications & Integrations' },
  { id: 'remote', zh: '远程与移动端', en: 'Remote & Mobile' },
  { id: 'security', zh: '安全与权限', en: 'Security & Permissions' },
  { id: 'workflow', zh: '工作流与自动化', en: 'Workflow & Automation' }
];

export function catalogScreenshotUrls(item) {
  if (!Array.isArray(item.screenshots)) return [];
  const repoPath = `/${item.repo?.owner}/${item.repo?.name}/`.toLowerCase();
  const urls = new Set();
  for (const value of item.screenshots) {
    if (typeof value !== 'string' || value.length > 1024 || !value.startsWith('https://')) continue;
    let url;
    try { url = new URL(value); } catch { continue; }
    // Existing catalog screenshots use a bounded version cache key. It does not
    // change the allowed host/path; arbitrary query parameters remain rejected.
    if (url.username || url.password || url.port || (url.search && !/^\?v=[a-z0-9._-]{1,80}$/i.test(url.search)) || url.hash) continue;
    const rawImage = url.hostname === 'raw.githubusercontent.com' && url.pathname.toLowerCase().startsWith(repoPath)
      && /\.(?:png|jpe?g|webp|gif|avif)$/i.test(url.pathname);
    const attachment = url.hostname === 'github.com' && /^\/user-attachments\/assets\/[\da-f-]{36}$/i.test(url.pathname);
    const legacyAttachment = url.hostname === 'user-images.githubusercontent.com'
      && /^\/\d+\/[\da-f-]+\.(?:png|jpe?g|webp|gif|avif)$/i.test(url.pathname);
    if (rawImage || attachment || legacyAttachment) urls.add(url.href);
    if (urls.size === 3) break;
  }
  return [...urls];
}

// Author-provided catalog fields are validated before publication, never silently repaired.
export function normalizeCatalogAuthorMetadata(metadata, repo) {
  const result = {};
  for (const field of ['functionDescription', 'compatibilityRequirement']) {
    if (metadata[field] === undefined) continue;
    const value = metadata[field];
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        ['zh-CN', 'en'].some((locale) => typeof value[locale] !== 'string' || !value[locale].trim() || value[locale].length > 2000)) {
      throw new Error(`Invalid author ${field}: provide zh-CN and en text (1–2000 characters)`);
    }
    result[field] = { 'zh-CN': value['zh-CN'].trim(), en: value.en.trim() };
  }
  if (metadata.screenshots !== undefined) {
    const screenshots = metadata.screenshots;
    if (!Array.isArray(screenshots) || screenshots.length > 3 || screenshots.some((value) =>
      catalogScreenshotUrls({ repo, screenshots: [value] }).length !== 1)) {
      throw new Error('Invalid author screenshots: at most 3 public HTTPS GitHub raster images are allowed');
    }
    result.screenshots = catalogScreenshotUrls({ repo, screenshots });
  }
  return result;
}

export function extractCatalogReadmePreview(markdown, repo) {
  if (typeof markdown !== 'string') throw new Error('README preview requires text');
  // No HTML is rendered. Strip executable blocks before extracting either text or images.
  const source = markdown.slice(0, 128 * 1024)
    .replace(/<(script|style|iframe|object|svg)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/```[\s\S]*?(?:```|$)/g, '');
  const screenshots = [];
  const base = `https://raw.githubusercontent.com/${repo.owner}/${repo.name}/${encodeURIComponent(repo.defaultBranch || 'main')}/${repo.subdir ? repo.subdir + '/' : ''}`;
  const add = (input) => {
    if (screenshots.length >= 3 || !input || /^(?:data|javascript|file|http):/i.test(input) || input.startsWith('//')) return;
    let value;
    try { value = new URL(input, base).href; } catch { return; }
    const safe = catalogScreenshotUrls({ repo, screenshots: [value] })[0];
    if (safe && !screenshots.includes(safe)) screenshots.push(safe);
  };
  for (const match of source.matchAll(/!\[[^\]\n]*\]\(\s*<?([^\s)>]+)>?(?:\s+"[^"]*")?\s*\)|<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) add(match[1] || match[2]);
  const text = source.replace(/<[^>]*>/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]*[#>*-]+\s*/gm, '').replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ').trim().slice(0, 1200);
  return { text, screenshots };
}

const previewDecoration = /(?:^|[\s/._-])(?:badges?|logos?|icons?|avatars?|sponsors?|qr[ _-]?codes?|donate)(?=$|[\s/._-])/i;

export function extractCatalogScreenshots(markdown, item, baseUrl) {
  const content = String(markdown || '').slice(0, 150_000)
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*\r?$|$(?![\s\S]))/gm, '')
    .replace(/(`+)[^`\n]+?\1/g, '');
  const references = new Map();
  const refKey = (value) => value.trim().replace(/\s+/g, ' ').toLowerCase();
  for (const [, label, bracketed, plain] of content.matchAll(/^ {0,3}\[([^\]\n]+)\]:[ \t]*(?:<([^>\n]+)>|(\S+))/gm)) {
    const key = refKey(label);
    if (!references.has(key)) references.set(key, bracketed || plain);
  }

  const repoPath = '/' + item.repo?.owner + '/' + item.repo?.name + '/';
  const screenshots = [];
  for (const [, alt, bracketed, plain, reference, attrs] of content.matchAll(
    /!\[([^\]\n]*)\](?:\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:\s+["'][^"'\n]*["'])?\s*\)|\[([^\]\n]*)\])?|<img\b([^>]+)>/gi
  )) {
    const attributes = new Map();
    for (const [, name, doubleQuoted, singleQuoted, unquoted] of (attrs || '').matchAll(
      /(?:^|\s)(src|alt|width|height)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi
    )) {
      attributes.set(name.toLowerCase(), doubleQuoted ?? singleQuoted ?? unquoted);
    }
    const src = attrs ? attributes.get('src') : bracketed || plain || references.get(refKey(reference || alt));
    const dimensions = [attributes.get('width'), attributes.get('height')];
    if (!src || src.length > 1024 || dimensions.some((size) => Number(size) > 0 && Number(size) <= 40)) continue;
    let url;
    try {
      const raw = src.trim().replace(/&amp;/g, '&').replace(/\\ /g, ' ');
      const rootAsset = raw.startsWith('/') && !raw.startsWith('//');
      const branch = encodeURIComponent(item.repo?.defaultBranch || 'main');
      url = rootAsset
        ? new URL('https://raw.githubusercontent.com' + repoPath + branch + raw)
        : new URL(raw, baseUrl);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.port) continue;
    if (url.hostname === 'github.com' && url.pathname.toLowerCase().startsWith(repoPath.toLowerCase())) {
      const path = url.pathname.slice(repoPath.length);
      if (/^(?:blob|raw)\//.test(path)) {
        url = new URL('https://raw.githubusercontent.com' + repoPath + path.replace(/^(?:blob|raw)\//, ''));
      }
    }
    const assetPath = url.pathname.toLowerCase().startsWith(repoPath.toLowerCase())
      ? url.pathname.slice(repoPath.length).split('/').slice(1).join('/') : url.pathname;
    if (previewDecoration.test(assetPath + ' ' + (alt || attributes.get('alt') || ''))) continue;
    url.hash = '';
    screenshots.push(url.href);
  }
  return catalogScreenshotUrls({ ...item, screenshots });
}

const LEGACY_SKILL_REPO = 'sickn33/antigravity-awesome-skills';
const CURRENT_SKILL_REPO = 'sickn33/agentic-awesome-skills';
const skillRepo = (item) => `${item.repo?.owner}/${item.repo?.name}`.toLowerCase();
const skillPath = (item) => JSON.stringify([item.repo?.defaultBranch || 'main', item.repo?.subdir]);

export const CATALOG_SCHEMA_VERSION = '1.0.1';

// Version 1.0.0 imports copied the same rank into both title locales.
export function migrateRankedCatalogTitles(catalog) {
  if (catalog.schemaVersion !== '1.0.0') return { catalog, repaired: 0 };

  let repaired = 0;
  const items = catalog.items.map((item) => {
    const rank = item.displayName?.en;
    if (item.sourceFormat !== 'claude-plugin' || item.type !== 'plugin' || !item.tags?.includes('claude-port') ||
        item.repo?.subdir || !item.name || item.name !== item.repo?.name || item.name === rank ||
        !/^[1-9]\d*$/.test(rank) || item.displayName['zh-CN'] !== rank) return item;

    repaired += 1;
    return { ...item, displayName: { ...item.displayName, 'zh-CN': item.name, en: item.name } };
  });
  return { catalog: { ...catalog, schemaVersion: CATALOG_SCHEMA_VERSION, items }, repaired };
}

export function removeCatalogAliases(items) {
  const currentPaths = new Set(items
    .filter((item) => item.type === 'skill' && item.repo?.subdir && skillRepo(item) === CURRENT_SKILL_REPO)
    .map(skillPath));
  const unique = new Map();
  for (const item of items) {
    if (item.type === 'skill' && skillRepo(item) === LEGACY_SKILL_REPO && currentPaths.has(skillPath(item))) continue;
    const repoUrl = item.repo?.url?.replace(/\/$/, '').replace(/\.git$/i, '').toLowerCase();
    const identity = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(repoUrl || '')
      ? JSON.stringify([repoUrl, item.repo.defaultBranch || 'main', item.repo.subdir || '', item.type, item.sourceFormat])
      : item.id;
    const existing = unique.get(identity);
    if (!existing) {
      unique.set(identity, item);
      continue;
    }
    const [keep, duplicate] = (item.featuredWeight || 0) > (existing.featuredWeight || 0) ? [item, existing] : [existing, item];
    unique.set(identity, {
      ...keep,
      catalogAliases: [...new Set([...catalogAliasIds(keep), duplicate.id, ...catalogAliasIds(duplicate)])]
        .filter((id) => id !== keep.id)
    });
  }
  return [...unique.values()];
}

export function classifyCatalogSection(item) {
  if (item?.type === 'skill' || item?.type === 'mcp') return 'skills-mcp';
  if (item?.type === 'patch' || item?.category === 'theme-patch') return 'themes';
  return item?.category === 'skills-mcp' ? 'skills-mcp' : 'plugins';
}

export function catalogAliasIds(item) {
  const aliases = Array.isArray(item.catalogAliases)
    ? item.catalogAliases.filter((id) => typeof id === 'string' && /^[\w.-]{1,250}$/.test(id)).slice(0, 20)
    : [];
  const prefix = 'sickn33__agentic-awesome-skills__';
  if (item.type === 'skill' && skillRepo(item) === CURRENT_SKILL_REPO && item.id.startsWith(prefix)) {
    aliases.push('sickn33__antigravity-awesome-skills__' + item.id.slice(prefix.length));
  }
  return [...new Set(aliases)].filter((id) => id !== item.id);
}

export function sanitizeDirName(input) {
  const cleaned = String(input || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`Invalid directory name derived from "${input}"`);
  }
  return cleaned.slice(0, 64);
}

export function isPortablePathSegment(segment) {
  return typeof segment === 'string' && segment.length > 0 &&
    !/[\\/:<>"|?*\u0000-\u001f]/.test(segment) &&
    !/[. ]$/.test(segment) &&
    !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?:\.|$)/i.test(segment);
}

export function isRepositorySubdir(value) {
  return value === '' || (typeof value === 'string' && value.split('/').every(isPortablePathSegment));
}

/**
 * Parse GitHub URLs in forms:
 * - https://github.com/owner/repo
 * - https://github.com/owner/repo.git
 * - https://github.com/owner/repo/tree/branch/sub/dir
 * - owner/repo
 */
export function parseGitHubUrl(raw) {
  const input = String(raw || '').trim();
  if (!input) {
    throw new Error('GitHub URL 不能为空');
  }

  // Short form: owner/repo
  const shortMatch = input.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (shortMatch) {
    const owner = shortMatch[1];
    const name = shortMatch[2].replace(/\.git$/i, '');
    return {
      owner,
      name,
      branch: 'main',
      subdir: '',
      url: `https://github.com/${owner}/${name}`
    };
  }

  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error(`无效的 GitHub URL: ${input}`);
  }

  if (parsed.hostname !== 'github.com' && parsed.hostname !== 'www.github.com') {
    throw new Error(`仅支持 github.com 仓库地址，收到: ${parsed.hostname}`);
  }

  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts.length < 2) {
    throw new Error(`GitHub 仓库路径不完整: ${input}`);
  }

  const owner = parts[0];
  const name = parts[1].replace(/\.git$/i, '');
  let branch = 'main';
  let subdir = '';

  if ((parts[2] === 'tree' || parts[2] === 'blob') && parts.length >= 4) {
    branch = decodeURIComponent(parts[3]);
    const subdirParts = parts.slice(4).map(decodeURIComponent);
    if (!subdirParts.every(isPortablePathSegment)) {
      throw new Error('GitHub URL 包含不安全的子目录路径');
    }
    subdir = subdirParts.join('/');
  }

  return {
    owner,
    name,
    branch,
    subdir,
    url: `https://github.com/${owner}/${name}`
  };
}

export function verifiedCatalogCommit(item) {
  return typeof item?.verifiedInstall?.commitSha === 'string' &&
    /^[a-f0-9]{40}$/.test(item.verifiedInstall.commitSha) &&
    item.latest?.commitSha === item.verifiedInstall.commitSha &&
    Number.isFinite(Date.parse(item.verifiedInstall.checkedAt)) ? item.verifiedInstall.commitSha : '';
}

export function validateCatalogItem(item) {
  const errors = [];
  if (!item || typeof item !== 'object') return ['item must be an object'];
  if (!item.id || typeof item.id !== 'string') errors.push('missing id');
  if (!item.name || typeof item.name !== 'string') errors.push('missing name');
  if (!CATEGORIES.includes(item.category)) errors.push(`invalid category: ${item.category}`);
  if (!EXTENSION_TYPES.includes(item.type)) errors.push(`invalid type: ${item.type}`);
  if (!SOURCE_FORMATS.includes(item.sourceFormat)) {
    errors.push(`invalid sourceFormat: ${item.sourceFormat}`);
  }
  if (!RISK_LEVELS.includes(item.riskHint)) errors.push(`invalid riskHint: ${item.riskHint}`);
  if (!ITEM_STATUSES.includes(item.status)) errors.push(`invalid status: ${item.status}`);
  if (!item.repo || !item.repo.owner || !item.repo.name || !item.repo.url) {
    errors.push('invalid repo metadata');
  }
  if (item.repo?.subdir !== undefined && !isRepositorySubdir(item.repo.subdir)) {
    errors.push('invalid repo subdir');
  }
  if (!item.displayName || !item.displayName['zh-CN'] || !item.displayName.en) {
    errors.push('missing localized displayName');
  }
  if (!item.summary || !item.summary['zh-CN'] || !item.summary.en) {
    errors.push('missing localized summary');
  }
  if (!Array.isArray(item.platforms) || item.platforms.length === 0) {
    errors.push('platforms must be a non-empty array');
  }
  if (item.verifiedInstall !== undefined && !verifiedCatalogCommit(item)) errors.push('invalid verified install record');
  try { normalizeCatalogAuthorMetadata(item, item.repo); } catch (error) { errors.push(error.message); }
  if (item.readmePreview !== undefined && (!item.readmePreview ||
      typeof item.readmePreview.text !== 'string' || item.readmePreview.text.length > 1200 ||
      !Array.isArray(item.readmePreview.screenshots) || item.readmePreview.screenshots.length > 3 ||
      item.readmePreview.screenshots.some((url) => catalogScreenshotUrls({ repo: item.repo, screenshots: [url] }).length !== 1))) {
    errors.push('invalid README preview');
  }
  return errors;
}

export function validateCatalog(doc) {
  const errors = [];
  if (!doc || typeof doc !== 'object') return { valid: false, errors: ['catalog must be an object'] };
  if (!doc.schemaVersion) errors.push('missing schemaVersion');
  if (!doc.generatedAt) errors.push('missing generatedAt');
  if (!Array.isArray(doc.items)) {
    errors.push('items must be an array');
    return { valid: false, errors };
  }
  if (doc.itemCount !== doc.items.length) {
    errors.push(`itemCount (${doc.itemCount}) !== items.length (${doc.items.length})`);
  }
  const seen = new Set();
  for (const item of doc.items) {
    if (seen.has(item.id)) {
      errors.push(`duplicate item id: ${item.id}`);
    }
    seen.add(item.id);
    const itemErrors = validateCatalogItem(item);
    for (const err of itemErrors) {
      errors.push(`[${item.id || 'unknown'}] ${err}`);
    }
  }
  return { valid: errors.length === 0, errors };
}

export function compareRiskLevel(a, b) {
  const order = { low: 0, medium: 1, high: 2 };
  return (order[a] ?? 0) - (order[b] ?? 0);
}
