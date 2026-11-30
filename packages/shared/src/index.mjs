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
