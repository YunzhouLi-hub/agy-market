import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { sanitizeDirName } from '../../shared/src/index.mjs';
import { getCatalog } from './catalog.mjs';
import { MARKET_UPDATE_DIR } from './market-update-worker.mjs';
import { extractGitHubSlugFromUrl, INVALID_PLUGIN_MANIFEST, readAntigravityPluginManifest } from './plugin-manifest.mjs';
import { isMarketExtension } from './update-policy.mjs';
import { installationFingerprint } from './update-results.mjs';
import { localManifest } from './update-manifest.mjs';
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
  } catch (error) {
    cachedCliProbe = { available: false, version: '',
      reason: error.code === 'ENOENT' ? 'cli-not-found' : 'cli-probe-failed',
      output: String(error.stderr || error.message || '') };
  }
  return cachedCliProbe;
}

export async function validateWithAgyCli(targetDir) {
  const cli = await probeAgyCli();
  if (!cli.available) {
    return { ran: false, valid: null, output: cli.output, reason: cli.reason };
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
    const dirEntries = entries.filter((e) => e.isDirectory() && e.name !== EXTENSION_UPDATE_STORAGE_DIR && e.name !== MARKET_UPDATE_DIR &&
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
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const map = new Map();
    for (const plugin of data.plugins || []) {
      if (typeof plugin.path !== 'string' || !path.isAbsolute(plugin.path)) continue;
      map.set(normalizePathKey(plugin.path), {
        hostEnabled: typeof plugin.disabled === 'boolean' ? !plugin.disabled : null,
        isGlobal: Boolean(plugin.isGlobal),
        isBuiltin: String(plugin.path || '').includes('builtin')
      });
    }
    return map;
  } catch (error) {
    console.warn('[agy-market:installed] GetAllPlugins failed; host enablement unknown', error.message);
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
  const selfUpdatePath = normalizePathKey(path.join(p.geminiPluginsDir, MARKET_UPDATE_DIR));
  for (const record of Object.values(state.records || {})) {
    const target = normalizePathKey(record.targetPath);
    if (target !== selfUpdatePath) managedByPath.set(target, record);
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
    const hostInfo = diskItem.type === 'plugin' ? hostPlugins.get(resolved) : null;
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
      let local;
      if (!needsSourceConfirmation && managed.type === 'plugin' && !isSelfHost) {
        try {
          local = await localManifest(managed, p);
        } catch (error) {
          console.error('[agy-market:updates] Cannot read installed version', { id:managed.id, error:error.message });
        }
      }
      merged.push({
        ...installedInfo,
        installationFingerprint: installationFingerprint(managed),
        manifestFingerprint: local?.manifestFingerprint,
        installedType: installedRecordType(managed, diskItem.installedType),
        sourceLocation: diskItem.sourceLocation,
        managed: true,
        existsOnDisk: true,
        isSelfHost,
        displayName: diskItem.displayName || managed.installDirName,
        version: local?.version || diskItem.version || managed.source?.installedVersion || '',
        summary: diskItem.summary || matchedCatalog?.summary?.['zh-CN'] || '',
        matchedCatalogId: matchedCatalog?.id || '',
        matchedRepoUrl: needsSourceConfirmation ? '' : managed.source?.repoUrl || '',
        suggestedSource: suggestedSource && { ...suggestedSource, installationFingerprint: installationFingerprint(managed) },
        sourceEvidence: suggestedSource ? (declaredSlug ? 'declared' : 'name') : '',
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

async function activationFile(targetPath, relativePath, issues, { required = false, json = false } = {}) {
  let text;
  try {
    text = await fs.readFile(path.join(targetPath, relativePath), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (required) issues.push({ code: 'MISSING_ENTRY', file: relativePath, message: `缺少入口文件：${relativePath}` });
    return null;
  }
  if (!json) return text;
  try {
    const data = JSON.parse(text);
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  issues.push({ code: 'INVALID_CONFIG', file: relativePath, message: `配置格式错误：${relativePath}` });
  return null;
}

async function inspectDeclaredCommand(targetPath, config, file, issues) {
  // Only inspect an explicit package-root executable or a direct interpreter entry.
  // Other arguments can be optional data/output paths; PATH commands and npx/uv
  // packages are resolved by the host, so their absence here is not a load failure.
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      (Object.hasOwn(config, 'command') && typeof config.command !== 'string') ||
      (Object.hasOwn(config, 'args') && (!Array.isArray(config.args) || config.args.some((arg) => typeof arg !== 'string')))) {
    issues.push({ code: 'INVALID_CONFIG', file, message: `${file} 中的启动配置格式错误` });
    return;
  }
  const command = config.command || '';
  const entries = [command];
  if (/^(?:node(?:\.exe)?|nodejs|python(?:3)?(?:\.exe)?)$/i.test(path.basename(command))) entries.push(config.args?.[0]);
  for (const directEntry of new Set(entries)) {
    if (typeof directEntry !== 'string' || !/^\$\{PLUGIN_ROOT\}[\\/]/.test(directEntry)) continue;
    const entry = directEntry.slice('${PLUGIN_ROOT}/'.length);
    if (/[${}]/.test(entry)) continue;
    const resolved = path.resolve(targetPath, entry);
    const relative = path.relative(path.resolve(targetPath), resolved);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      issues.push({ code: 'INVALID_ENTRY', file, message: `${file} 的入口不在扩展目录内` });
      continue;
    }
    try {
      const stat = await fs.stat(resolved);
      if (stat.isFile()) continue;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
    issues.push({ code: 'MISSING_ENTRY', file, entry, message: `${file} 声明的入口文件不存在：${entry}` });
  }
}

export async function inspectActivationFiles(type, targetPath) {
  const issues = [];
  let installedOnDisk = false;
  try {
    installedOnDisk = (await fs.stat(targetPath)).isDirectory();
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
  if (!installedOnDisk) {
    issues.push({ code: 'MISSING_INSTALLATION', file: targetPath, message: '安装目录不存在或不是目录' });
    return { installedOnDisk, issues };
  }
  if (type === 'patch') return { installedOnDisk, issues };
  if (type === 'skill') {
    await activationFile(targetPath, 'SKILL.md', issues, { required: true });
    return { installedOnDisk, issues };
  }
  try {
    const manifest = await readAntigravityPluginManifest(targetPath);
    if (!manifest && type === 'plugin') {
      issues.push({ code: 'MISSING_ENTRY', message: '缺少插件清单：.antigravity-plugin/plugin.json 或 plugin.json' });
    }
  } catch (error) {
    if (error.code !== INVALID_PLUGIN_MANIFEST) throw error;
    issues.push({ code: 'INVALID_MANIFEST', message: error.message });
  }
  const mcp = await activationFile(targetPath, 'mcp_config.json', issues, { json: true, required: type === 'mcp' });
  if (mcp) {
    if (!mcp.mcpServers || typeof mcp.mcpServers !== 'object' || Array.isArray(mcp.mcpServers)) {
      issues.push({ code: 'INVALID_CONFIG', file: 'mcp_config.json', message: 'mcp_config.json 缺少有效的 mcpServers 对象' });
    } else {
      for (const config of Object.values(mcp.mcpServers)) {
        await inspectDeclaredCommand(targetPath, config, 'mcp_config.json', issues);
      }
    }
  }
  const sidecar = await activationFile(targetPath, 'sidecar.json', issues, { json: true, required: type === 'sidecar' });
  if (sidecar) await inspectDeclaredCommand(targetPath, sidecar, 'sidecar.json', issues);
  return { installedOnDisk, issues };
}

export async function buildActivationGuide(type, installDirName, targetPath, options = {}) {
  const { installedOnDisk, issues } = await inspectActivationFiles(type, targetPath);
  const validation = installedOnDisk && type !== 'skill' && type !== 'patch'
    ? await (options.validateWithAgyCli || validateWithAgyCli)(targetPath)
    : { ran: false, valid: null, output: '' };
  if (validation.ran && !validation.valid) {
    issues.push({ code: 'CLI_VALIDATION_FAILED', message: `agy plugin validate 校验失败：${validation.output}` });
  }
  const invalid = issues.length > 0;
  const guide = {
    mode: invalid ? 'validation-failed' : type === 'patch' ? 'manual-patch' : 'waiting-host',
    status: invalid ? 'package-invalid' : type === 'patch' ? 'installed-on-disk' : 'unconfirmed',
    installedOnDisk,
    // GetAllPlugins reports enabled state, not a running-process receipt. The CLI
    // validates files only. Neither source can establish loaded or startup-failed.
    hostLoad: { status: 'unconfirmed', reason: 'no-host-receipt' },
    packageValidation: { status: invalid ? 'failed' : validation.ran ? 'passed' : 'unavailable', issues, cli: validation },
    validated: validation.ran ? validation.valid : null,
    validationOutput: validation.output,
    checkedAt: new Date().toISOString(),
    customizationUri: type === 'skill' || type === 'patch' ? '' : `customization://${installDirName}`,
    message: ''
  };
  if (invalid) {
    guide.message = `${installedOnDisk ? '文件已落盘' : '未找到安装目录'}，包校验发现问题：${issues.map((issue) => issue.message).join('；')}。宿主加载状态未确认；包校验结果不代表 MCP 启动结果。`;
  } else if (type === 'patch') {
    guide.message = `补丁源码已保存至 ${targetPath}，市场不会自动执行安装脚本，请审阅后再手动决定。`;
  } else if (type === 'skill') {
    guide.message = '独立 Skill 文件已落盘，宿主加载状态未确认。可在下一轮对话中检查 Skill 是否可用。';
  } else {
    const cliMessage = validation.ran ? '已通过 agy plugin validate 静态校验。'
      : validation.reason === 'cli-probe-failed' ? `agy CLI 探测失败：${validation.output}。`
        : '未运行 agy plugin validate。';
    guide.message = `已安装至 ${targetPath}。${cliMessage}宿主加载状态未确认，请在「自定义扩展」或 MCP Servers 中核对；若宿主报告启动错误，请查看对应服务日志。`;
  }
  console.error('[agy-market:activation]', JSON.stringify({ type, installDirName, targetPath,
    status: guide.status, installedOnDisk, validationRan: validation.ran, issues, checkedAt: guide.checkedAt }));
  return guide;
}
