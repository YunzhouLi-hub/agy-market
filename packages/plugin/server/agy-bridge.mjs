import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { sanitizeDirName } from '../../shared/src/index.mjs';
import { getCatalog } from './catalog.mjs';
import { readAntigravityPluginManifest } from './plugin-manifest.mjs';
import { isMarketExtension } from './update-policy.mjs';
import { installationFingerprint } from './update-results.mjs';
import { detectExtensionStructure } from './scanner.mjs';
import { EXTENSION_UPDATE_STORAGE_DIR, getMarketPaths, hasConfirmedAdoptedSource, isAdoptedRecord, loadInstalledState, UNINSTALL_STAGING_PREFIX } from './state.mjs';

const execFileAsync = promisify(execFile);

/**
 * Strictly read-only bridge to Antigravity host.
 * NEVER reads-and-rewrites ~/.gemini/config/config.json.
 */
let cachedCliProbe = null;

export async function probeAgyCli() {
  if (cachedCliProbe) return cachedCliProbe;
  try {
    const { stdout } = await execFileAsync('agy', ['--version'], { timeout: 3000 });
    cachedCliProbe = { available: true, version: stdout.trim() };
  } catch {
    cachedCliProbe = { available: false, version: '' };
  }
  return cachedCliProbe;
}

export async function validateWithAgyCli(targetDir) {
  const cli = await probeAgyCli();
  if (!cli.available) {
    return { ran: false, valid: null, output: '' };
  }
  try {
    const { stdout, stderr } = await execFileAsync('agy', ['plugin', 'validate', targetDir], {
      timeout: 8000
    });
    return { ran: true, valid: true, output: (stdout || stderr || '').trim() };
  } catch (err) {
    return {
      ran: true,
      valid: false,
      output: (err.stdout || err.stderr || err.message || '').trim()
    };
  }
}

function extractGitHubSlugFromUrl(rawUrl) {
  const m = String(rawUrl || '').trim().match(/^(?:git\+)?(?:https?:\/\/(?:www\.)?github\.com\/|git@github\.com:)([a-z0-9_.-]+)\/([a-z0-9_.-]+)\/?$/i);
  if (!m) return '';
  return `${m[1]}/${m[2].replace(/\.git$/i, '')}`.toLowerCase();
}

function catalogSource(item) {
  if (!item) return null;
  const repo = item.repo;
  const slug = extractGitHubSlugFromUrl(repo?.url);
  if (!slug || slug !== `${repo.owner}/${repo.name}`.toLowerCase()) return null;
  return { catalogId: item.id, repoUrl: `https://github.com/${slug}`, branch: repo.defaultBranch || 'main', subdir: repo.subdir || '' };
}

function parseSkillFrontmatterSummary(raw) {
  const match = String(raw || '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return { name: '', description: '' };
  let name = '';
  let description = '';
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.+)$/);
    if (!kv) continue;
    const val = kv[2].trim().replace(/^["']|["']$/g, '');
    if (kv[1].toLowerCase() === 'name' && !name) name = val;
    if (kv[1].toLowerCase() === 'description' && !description) description = val;
  }
  return { name, description };
}

async function readJsonQuiet(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function readTextQuiet(filePath) {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return '';
  }
}

async function scanReadOnlyDir(dirPath, type, sourceLocation) {
  const items = [];
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    const dirEntries = entries.filter((e) => e.isDirectory() && e.name !== EXTENSION_UPDATE_STORAGE_DIR &&
      !e.name.startsWith(UNINSTALL_STAGING_PREFIX));
    const parsedList = await Promise.all(
      dirEntries.map(async (entry) => {
        const fullPath = path.join(dirPath, entry.name);
        let displayName = entry.name;
        let version = '';
        let summary = '';
        let detectedRepoUrl = '';
        let localIconPath = '';

        const [native, claudeManifest, cursorManifest, geminiManifest, pkgManifest, skillText, gitConfig] = await Promise.all([
          readAntigravityPluginManifest(fullPath).catch((error) => {
            console.error('[agy-market] cannot read installed plugin manifest', fullPath, error.message);
            return { invalid: true };
          }),
          readJsonQuiet(path.join(fullPath, '.claude-plugin', 'plugin.json')),
          readJsonQuiet(path.join(fullPath, '.cursor-plugin', 'plugin.json')),
          readJsonQuiet(path.join(fullPath, 'gemini-extension.json')),
          readJsonQuiet(path.join(fullPath, 'package.json')),
          readTextQuiet(path.join(fullPath, 'SKILL.md')),
          readTextQuiet(path.join(fullPath, '.git', 'config'))
        ]);

        const manifest = native?.manifest;
        const meta = native?.invalid ? null : manifest || claudeManifest || cursorManifest || geminiManifest || pkgManifest;
        let installedType = type;
        if (type === 'plugin' && manifest?.convertedFrom === 'mcp-repo') {
          installedType = 'mcp';
        } else if (type === 'plugin' && !manifest && !claudeManifest && !cursorManifest && !geminiManifest) {
          const { detectedType } = await detectExtensionStructure(fullPath);
          if (detectedType === 'mcp' || detectedType === 'skill') installedType = detectedType;
        }
        if (meta) {
          displayName = meta.displayName || meta.name || displayName;
          version = meta.version || '';
          summary = meta.description || '';
          const repoField = typeof meta.repository === 'string' ? meta.repository : meta.repository?.url;
          const slug = extractGitHubSlugFromUrl(repoField);
          if (slug) detectedRepoUrl = `https://github.com/${slug}`;
          const iconRel = typeof meta.logo === 'string' ? meta.logo : typeof meta.icon === 'string' ? meta.icon : '';
          if (iconRel && !/^https?:\/\//i.test(iconRel)) {
            const candidate = path.resolve(fullPath, iconRel.replace(/^\.?\//, ''));
            const relToExt = path.relative(fullPath, candidate);
            if (relToExt && !relToExt.startsWith('..') && !path.isAbsolute(relToExt)) {
              localIconPath = candidate;
            }
          }
        }
        if (skillText) {
          const fm = parseSkillFrontmatterSummary(skillText);
          if (displayName === entry.name && fm.name) displayName = fm.name;
          if (!summary && fm.description) summary = fm.description;
        }
        if (!detectedRepoUrl && gitConfig) {
          const origin = /^\s*\[remote "origin"\]\s*$([\s\S]*?)(?=^\s*\[|$(?![\s\S]))/m.exec(gitConfig)?.[1];
          const slug = extractGitHubSlugFromUrl(/^\s*url\s*=\s*(.+)$/m.exec(origin || '')?.[1]);
          if (slug) detectedRepoUrl = `https://github.com/${slug}`;
        }

        return {
          installDirName: entry.name,
          targetPath: fullPath,
          type,
          installedType,
          sourceLocation,
          displayName,
          version,
          summary,
          detectedRepoUrl,
          localIconPath
        };
      })
    );
    items.push(...parsedList);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return items;
}

async function fetchHostPluginsReadOnly() {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !token) return new Map();

  try {
    const res = await fetch(`http://${addr}/exa.language_server_pb.LanguageServerService/GetAllPlugins`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': token
      },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(2500)
    });
    if (!res.ok) return new Map();
    const data = await res.json();
    const map = new Map();
    for (const plugin of data.plugins || []) {
      const dirName = plugin.path ? path.basename(plugin.path) : '';
      if (!dirName) continue;
      map.set(dirName, {
        hostEnabled: !plugin.disabled,
        isGlobal: Boolean(plugin.isGlobal),
        isBuiltin: String(plugin.path || '').includes('builtin')
      });
    }
    return map;
  } catch {
    return new Map();
  }
}

function normalizePathKey(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function buildExternalExtensionId(type, installDirName, targetPath) {
  const hash = crypto.createHash('sha1').update(normalizePathKey(targetPath)).digest('hex').slice(0, 8);
  return `external__${type}__${installDirName}__${hash}`;
}

function installedRecordType(record, diskType = record.type) {
  if (record.convertedFrom === 'mcp-repo') return 'mcp';
  return record.type === 'mcp' || record.type === 'skill' ? record.type : diskType;
}

export async function listInstalledExtensions({ includeSharedSkills = true } = {}) {
  const p = getMarketPaths();
  const state = await loadInstalledState();
  const managedByPath = new Map();
  for (const record of Object.values(state.records || {})) {
    managedByPath.set(normalizePathKey(record.targetPath), record);
  }

  const [plugins, skills, agentsSkills, sidecars, patches, hostPlugins, catalogRes] = await Promise.all([
    scanReadOnlyDir(p.geminiPluginsDir, 'plugin', '.gemini/config/plugins'),
    scanReadOnlyDir(p.geminiSkillsDir, 'skill', '.gemini/config/skills'),
    includeSharedSkills ? scanReadOnlyDir(p.agentsSkillsDir, 'skill', '.agents/skills') : [],
    scanReadOnlyDir(p.geminiSidecarsDir, 'sidecar', '.gemini/config/sidecars'),
    scanReadOnlyDir(p.patchesDir, 'patch', '.agy-market/patches'),
    fetchHostPluginsReadOnly(),
    getCatalog({ preferLocal: true }).catch(() => ({ catalog: { items: [] } }))
  ]);

  // Build fast catalog lookup index to auto-recognize pre-existing installed extensions
  const byRepoSlug = new Map();
  const byDirSlug = new Map();
  const byCatalogId = new Map();
  for (const cItem of catalogRes?.catalog?.items || []) {
    if (!catalogSource(cItem)) continue;
    byCatalogId.set(cItem.id, cItem);
    const slug = extractGitHubSlugFromUrl(cItem.repo?.url);
    if (slug && !cItem.repo?.subdir) {
      const existing = byRepoSlug.get(slug);
      if (!existing || (cItem.stats?.stars || 0) > (existing.stats?.stars || 0)) {
        byRepoSlug.set(slug, cItem);
      }
    }
    const candidates = new Set();
    try { candidates.add(sanitizeDirName(cItem.name)); } catch {}
    if (cItem.repo?.subdir) {
      try { candidates.add(sanitizeDirName(path.basename(cItem.repo.subdir))); } catch {}
    } else if (cItem.repo?.name) {
      try { candidates.add(sanitizeDirName(cItem.repo.name)); } catch {}
    }
    for (const key of candidates) {
      if (!byDirSlug.has(key)) byDirSlug.set(key, []);
      byDirSlug.get(key).push(cItem);
    }
  }

  const findNameSuggestion = (diskItem) => {
    let dirKey = '';
    try { dirKey = sanitizeDirName(diskItem.installDirName); } catch { dirKey = diskItem.installDirName.toLowerCase(); }
    const candidates = byDirSlug.get(dirKey);
    if (!candidates || candidates.length === 0) return null;
    const sameType = candidates.filter((c) => c.type === diskItem.type || (diskItem.type === 'plugin' && c.type === 'sidecar'));
    const pool = sameType.length > 0 ? sameType : candidates;
    return pool.slice().sort((a, b) => (b.stats?.stars || 0) - (a.stats?.stars || 0))[0] || null;
  };

  const diskItems = [...plugins, ...skills, ...agentsSkills, ...sidecars, ...patches];
  const merged = [];
  const seenPaths = new Set();

  for (const diskItem of diskItems) {
    const resolved = normalizePathKey(diskItem.targetPath);
    seenPaths.add(resolved);
    const managed = managedByPath.get(resolved);
    const hostInfo = diskItem.type === 'plugin' ? hostPlugins.get(diskItem.installDirName) : null;
    const declaredSlug = extractGitHubSlugFromUrl(diskItem.detectedRepoUrl);
    const declaredCatalog = byRepoSlug.get(declaredSlug);
    const needsSourceConfirmation = !managed || (isAdoptedRecord(managed) && !hasConfirmedAdoptedSource(managed));
    const suggestedSource = needsSourceConfirmation
      ? catalogSource(declaredSlug ? declaredCatalog : findNameSuggestion(diskItem)) ||
        (declaredSlug ? { catalogId: '', repoUrl: diskItem.detectedRepoUrl, branch: '', subdir: '' } : null)
      : null;
    const boundCatalog = byCatalogId.get(managed?.source?.catalogId || managed?.id);
    const boundCatalogSource = catalogSource(boundCatalog);
    const matchedCatalog = !managed ? declaredCatalog
      : !needsSourceConfirmation && boundCatalogSource &&
        boundCatalogSource.repoUrl === managed.source?.repoUrl?.toLowerCase() &&
        boundCatalogSource.subdir === (managed.source?.subdir || '') &&
        boundCatalogSource.branch === managed.source?.branch
        ? boundCatalog : null;
    const isSelfHost = isMarketExtension({ ...diskItem, source: managed?.source });

    if (managed) {
      const { packageInventory, ...installedInfo } = managed;
      merged.push({
        ...installedInfo,
        installationFingerprint: installationFingerprint(managed),
        installedType: installedRecordType(managed, diskItem.installedType),
        sourceLocation: diskItem.sourceLocation,
        managed: true,
        existsOnDisk: true,
        isSelfHost,
        displayName: diskItem.displayName || managed.installDirName,
        version: diskItem.version || managed.source?.installedVersion || '',
        summary: diskItem.summary || matchedCatalog?.summary?.['zh-CN'] || '',
        matchedCatalogId: matchedCatalog?.id || '',
        matchedRepoUrl: needsSourceConfirmation ? '' : managed.source?.repoUrl || '',
        suggestedSource,
        needsSourceConfirmation,
        matchedIconUrl: matchedCatalog?.iconUrl || '',
        localIconPath: diskItem.localIconPath || '',
        matchedVersion: matchedCatalog?.latest?.version || '',
        hostEnabled: hostInfo ? hostInfo.hostEnabled : null
      });
    } else {
      merged.push({
        id: buildExternalExtensionId(diskItem.type, diskItem.installDirName, diskItem.targetPath),
        installDirName: diskItem.installDirName,
        targetPath: diskItem.targetPath,
        sourceLocation: diskItem.sourceLocation,
        type: diskItem.type,
        installedType: diskItem.installedType,
        displayName: diskItem.displayName,
        version: diskItem.version,
        summary: diskItem.summary || matchedCatalog?.summary?.['zh-CN'] || '',
        detectedRepoUrl: diskItem.detectedRepoUrl || '',
        matchedCatalogId: matchedCatalog?.id || '',
        matchedRepoUrl: matchedCatalog?.repo?.url || diskItem.detectedRepoUrl || '',
        matchedIconUrl: matchedCatalog?.iconUrl || '',
        localIconPath: diskItem.localIconPath || '',
        matchedSubdir: matchedCatalog?.repo?.subdir || '',
        matchedBranch: matchedCatalog?.repo?.defaultBranch || 'main',
        matchedVersion: matchedCatalog?.latest?.version || '',
        suggestedSource,
        isSelfHost,
        managed: false,
        existsOnDisk: true,
        hostEnabled: hostInfo ? hostInfo.hostEnabled : null
      });
    }
  }

  for (const [resolved, record] of managedByPath.entries()) {
    if (!seenPaths.has(resolved)) {
      const { packageInventory, ...installedInfo } = record;
      merged.push({
        ...installedInfo,
        installationFingerprint: installationFingerprint(record),
        installedType: installedRecordType(record),
        isSelfHost: isMarketExtension(record),
        managed: true,
        existsOnDisk: false
      });
    }
  }

  return merged;
}

export async function buildActivationGuide(type, installDirName, targetPath) {
  if (type === 'skill') {
    return {
      mode: 'next-turn',
      message: '独立 Skill 已安装完成，Antigravity 下一轮对话即可自动加载使用。',
      customizationUri: ''
    };
  }
  if (type === 'patch') {
    return {
      mode: 'manual-patch',
      message: `补丁源码已保存至 ${targetPath}，市场不会自动执行安装脚本，请审阅后再手动决定。`,
      customizationUri: ''
    };
  }

  const validation = await validateWithAgyCli(targetPath);
  const customizationUri = `customization://${installDirName}`;
  if (validation.ran) {
    return {
      mode: validation.valid ? 'auto-loaded' : 'cli-validated',
      validated: validation.valid,
      validationOutput: validation.output,
      customizationUri: validation.valid ? '' : customizationUri,
      message: validation.valid
        ? `已安装并通过 agy plugin validate 校验，Antigravity 会自动加载生效。`
        : `插件已落盘，但 agy plugin validate 返回提示：${validation.output}`
    };
  }

  return {
    mode: 'auto-loaded',
    customizationUri: '',
    message: `已安装至 ${targetPath}，Antigravity 会自动识别并加载（若包含 MCP 服务或未立即显示，可刷新 MCP Servers 或检查「自定义扩展」）。`
  };
}
