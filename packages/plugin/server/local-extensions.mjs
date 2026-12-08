import crypto from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { listInstalledExtensions } from './agy-bridge.mjs';
import { discoverExternalExtensions, parsePortableSkillHeader } from './local-extension-sources.mjs';
import { ANTIGRAVITY_PLUGIN_MANIFESTS } from './plugin-manifest.mjs';
import { scanDirectory } from './scanner.mjs';
import { atomicWriteJson, getHomeDir } from './state.mjs';
import { isMarketExtension } from './update-policy.mjs';

const HOST_FILES = { skill: 'skills.json', plugin: 'plugins.json', mcp: 'mcp_config.json' };
const MAX_CONFIG_BYTES = 4 * 1024 * 1024;
const MAX_REFERENCE_PACKAGES = 4000;
const MAX_MANIFEST_DEPTH = 8;
let connectionQueue = Promise.resolve();
const nameKey = (value) => String(value || '').trim().toLowerCase();
const pathKey = (value) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

async function lstatIfPresent(file) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function hostConfigRoot(home, create = false) {
  const realHome = await fs.realpath(home);
  let root = realHome;
  for (const segment of ['.gemini', 'config']) {
    root = path.join(root, segment);
    let stat = await lstatIfPresent(root);
    if (!stat && create) {
      try {
        await fs.mkdir(root);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      stat = await lstatIfPresent(root);
    }
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
      throw new Error('Antigravity 全局配置目录必须是普通本地目录');
    }
  }
  return root;
}

async function readConfig(file, type) {
  const stat = await lstatIfPresent(file);
  if (!stat) return { raw: null, data: {} };
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_CONFIG_BYTES) {
    throw new Error(`${path.basename(file)} 不是可安全读取的配置文件`);
  }
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  let raw;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) {
      throw new Error(`${path.basename(file)} 在读取时发生变化`);
    }
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== stat.size) throw new Error(`${path.basename(file)} 在读取时发生变化`);
    raw = buffer.subarray(0, length).toString('utf8');
  } finally {
    await handle.close();
  }
  let data;
  try {
    data = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error(`${path.basename(file)} 不是有效的 JSON`);
  }
  const valid = type === 'mcp' ? data?.mcpServers === undefined || isObject(data.mcpServers)
    : type === 'metadata' || ['entries', 'inherits', 'exclude'].every((key) => data?.[key] === undefined || Array.isArray(data[key]));
  if (!isObject(data) || !valid) throw new Error(`${path.basename(file)} 的配置结构无效`);
  return { raw, data };
}

function passesSelection(entry, itemName, relativeName = itemName) {
  const keys = new Set([nameKey(itemName), nameKey(relativeName).replaceAll('\\', '/')]);
  const matches = (values) => Array.isArray(values) && values.some((value) => keys.has(nameKey(value).replaceAll('\\', '/')));
  return (!Array.isArray(entry.include_only) || matches(entry.include_only)) && !matches(entry.exclude);
}

function configuredLocalPath(base, value) {
  if (/^[\\/]{2}|[\u0000-\u001f\u007f]/.test(value) ||
      (process.platform === 'win32' && /^[a-z]:(?![\\/])/i.test(value))) {
    throw new Error('全局清单包含不支持的网络地址或相对驱动器路径');
  }
  const resolved = path.resolve(base, value);
  const root = path.parse(resolved).root;
  if (process.platform === 'win32' ? !/^[a-z]:\\$/i.test(root) : root !== '/') {
    throw new Error('全局清单需使用本地文件路径');
  }
  return resolved;
}

async function localReferenceStat(target, budget) {
  const homeRelative = path.relative(budget.home, target);
  const insideHome = !path.isAbsolute(homeRelative) && homeRelative !== '..' && !homeRelative.startsWith('..' + path.sep);
  const root = insideHome ? budget.home : path.parse(target).root;
  let current = root;
  let stat;
  for (const segment of path.relative(root, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    if (!budget.paths.has(current)) budget.paths.set(current, await lstatIfPresent(current));
    stat = budget.paths.get(current);
    if (!stat) return null;
    if (stat.isSymbolicLink()) throw new Error('全局清单的引用路径包含符号链接或联接点');
  }
  return stat || null;
}

const markersFor = (type) => type === 'skill' ? ['SKILL.md']
  : [...ANTIGRAVITY_PLUGIN_MANIFESTS, '.gemini-plugin/plugin.json'];

async function referencedPackage(root, type, budget) {
  const stat = await localReferenceStat(root, budget);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return null;
  for (const marker of markersFor(type)) {
    const file = path.join(root, marker);
    const manifest = await localReferenceStat(file, budget);
    if (!manifest?.isFile() || manifest.isSymbolicLink() || manifest.size > MAX_CONFIG_BYTES) continue;
    if (type === 'skill') {
      const handle = await fs.open(file, 'r');
      let firstLines;
      try {
        const text = Buffer.alloc(8192);
        const { bytesRead } = await handle.read(text, 0, text.length, 0);
        firstLines = text.subarray(0, bytesRead).toString('utf8');
      } finally {
        await handle.close();
      }
      const header = parsePortableSkillHeader(firstLines, path.basename(root));
      return header ? { path: root, name: header.name } : null;
    }
    const { data } = await readConfig(file, 'metadata');
    return {
      path: root,
      name: typeof data.name === 'string' ? data.name : path.basename(root),
      detectedRepoUrl: typeof data.repository === 'string' ? data.repository : data.repository?.url
    };
  }
  return null;
}

async function resolveReferences(type, file, data, budget, ancestors = new Set()) {
  const key = pathKey(file);
  if (ancestors.has(key) || ancestors.size >= MAX_MANIFEST_DEPTH) throw new Error('全局引用清单存在循环或嵌套层级过深');
  const stack = new Set([...ancestors, key]);
  const folder = path.dirname(file);
  const base = path.basename(folder) === '.agents' ? path.dirname(folder) : folder;
  const results = [];
  for (const entry of data.entries || []) {
    if (++budget.checked > MAX_REFERENCE_PACKAGES) throw new Error('全局引用目录超出扫描上限');
    if (!isObject(entry) || typeof entry.path !== 'string' || !entry.path.trim()) continue;
    const target = configuredLocalPath(base, entry.path);
    const marker = type === 'skill' && path.basename(target) === 'SKILL.md';
    const direct = await referencedPackage(marker ? path.dirname(target) : target, type, budget);
    if (direct) {
      if (passesSelection(entry, path.basename(direct.path), direct.name)) results.push(direct);
    } else {
      const stat = await localReferenceStat(target, budget);
      if (!stat?.isDirectory() || stat.isSymbolicLink()) continue;
      for (const nested of await fs.readdir(target, { withFileTypes: true })) {
        if (!nested.isDirectory() || !passesSelection(entry, nested.name)) continue;
        if (++budget.checked > MAX_REFERENCE_PACKAGES) throw new Error('全局引用目录超出扫描上限');
        const child = await referencedPackage(path.join(target, nested.name), type, budget);
        if (child) results.push(child);
      }
      for (const included of Array.isArray(entry.include_only) ? entry.include_only : []) {
        if (typeof included !== 'string' || !/[\\/]/.test(included) || path.isAbsolute(included)) continue;
        if (++budget.checked > MAX_REFERENCE_PACKAGES) throw new Error('全局引用目录超出扫描上限');
        const nested = configuredLocalPath(target, included);
        const relative = path.relative(target, nested);
        if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) continue;
        const child = await referencedPackage(nested, type, budget);
        if (child && passesSelection(entry, child.name, included)) results.push(child);
      }
    }
  }
  for (const entry of data.inherits || []) {
    if (++budget.checked > MAX_REFERENCE_PACKAGES) throw new Error('全局引用目录超出扫描上限');
    if (!isObject(entry) || typeof entry.path !== 'string' || !entry.path.trim()) continue;
    const inherited = configuredLocalPath(base, entry.path);
    if (!await localReferenceStat(inherited, budget)) continue;
    const { data: child } = await readConfig(inherited, type);
    const matches = await resolveReferences(type, inherited, child, budget, stack);
    results.push(...matches.filter((item) => passesSelection(entry, path.basename(item.path), item.name)));
  }
  return results.filter((item) => passesSelection({ exclude: data.exclude }, path.basename(item.path), item.name));
}

async function getHostConfigs(home) {
  const root = await hostConfigRoot(home);
  const realHome = path.dirname(path.dirname(root));
  const warnings = [];
  const targets = {};
  for (const [type, name] of Object.entries(HOST_FILES)) {
    const file = path.join(root, name);
    try {
      const state = await readConfig(file, type);
      const packages = type === 'mcp' ? [] : await resolveReferences(type, file, state.data, { checked: 0, paths: new Map(), home: realHome });
      targets[type] = { file, ...state, packages };
    } catch (error) {
      warnings.push(`${name}：${error.message}`);
      targets[type] = { file, error: true, packages: [], data: {} };
    }
  }
  return { root, targets, warnings };
}

function nativeOnly(items) {
  const shared = path.join(getHomeDir(), '.agents', 'skills');
  return items.filter((item) => item.sourceLocation !== '.agents/skills' &&
    !(item.targetPath && pathKey(path.dirname(item.targetPath)) === pathKey(shared)));
}

function publicState(candidate, host, native) {
  const { config, ...publicItem } = candidate;
  const kind = candidate.type;
  const target = host.targets[kind];
  if (target.error) return { ...publicItem, status: 'manual', reason: 'Antigravity 全局配置需要修复' };
  if (kind === 'mcp') {
    const servers = target.data.mcpServers || {};
    const existingName = Object.keys(servers).find((name) => nameKey(name) === nameKey(candidate.name));
    if (!existingName) return config?.command
      ? { ...publicItem, warning: '接入后，Antigravity 可以按此声明启动本机进程。请先核对来源。' } : publicItem;
    const existing = servers[existingName];
    let comparable = existing?.serverUrl && !existing.url
      ? Object.fromEntries(Object.entries(existing).map(([key, value]) => [key === 'serverUrl' ? 'url' : key, value]))
      : existing;
    if (comparable?.command && !Object.hasOwn(comparable, 'args')) comparable = { ...comparable, args: [] };
    return config && isDeepStrictEqual(comparable, config) ? { ...publicItem, status: 'connected' }
      : { ...publicItem, status: 'conflict', reason: 'Antigravity 已存在同名 MCP 配置' };
  }
  const relevant = native.filter((item) => (item.installedType || item.type) === kind);
  const source = pathKey(candidate.sourcePath);
  if (target.packages.some((entry) => pathKey(entry.path) === source) ||
      relevant.some((item) => item.existsOnDisk && pathKey(item.targetPath) === source)) {
    return { ...publicItem, status: 'connected' };
  }
  if (!passesSelection({ exclude: target.data.exclude }, candidate.name, path.basename(candidate.sourcePath))) {
    return { ...publicItem, status: 'manual', reason: '当前 Antigravity 清单排除了这个扩展' };
  }
  if (target.packages.some((item) => nameKey(item.name) === nameKey(candidate.name)) ||
      relevant.some((item) => nameKey(item.installDirName) === nameKey(candidate.name))) {
    return { ...publicItem, status: 'conflict', reason: 'Antigravity 已存在同名扩展' };
  }
  return kind === 'plugin' && publicItem.status === 'available'
    ? { ...publicItem, warning: '插件可能声明启动命令或钩子。请先核对来源。' }
    : publicItem;
}

async function discovery(home = getHomeDir()) {
  const [source, host, installed] = await Promise.all([
    discoverExternalExtensions(home), getHostConfigs(home), listInstalledExtensions({ includeSharedSkills: false })
  ]);
  const native = nativeOnly(installed);
  const candidates = source.items.map((item) => item.config
    ? { ...item, id: 'local-config-' + hash(JSON.stringify([item.id, item.config])) }
    : item);
  return { home, host, native, candidates, warnings: [...source.warnings, ...host.warnings] };
}

export async function scanLocalExtensions() {
  const { host, native, candidates, warnings } = await discovery();
  return { items: candidates.map((candidate) => publicState(candidate, host, native)), warnings };
}

export function connectLocalExtensions({ ids, confirmed } = {}) {
  if (confirmed !== true) throw new Error('请确认将所选扩展接入 Antigravity 全局');
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_REFERENCE_PACKAGES ||
      ids.some((id) => typeof id !== 'string' || !id || id.length > 200)) {
    throw new Error('请选择有效的本机扩展');
  }
  const home = getHomeDir();
  const operation = connectionQueue.then(() => withGlobalImportLock(home, () => connectSelected(new Set(ids), home)));
  connectionQueue = operation.then(() => {}, () => {});
  return operation;
}

async function withGlobalImportLock(home, operation) {
  const root = await hostConfigRoot(home, true);
  const lockPath = path.join(root, '.agy-market-local-import.lock');
  try {
    await fs.writeFile(lockPath, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('Antigravity 全局接入正在进行，或上次接入未正常结束', { cause: error });
    throw error;
  }
  try {
    return await operation();
  } finally {
    if (pathKey(await hostConfigRoot(home)) !== pathKey(root)) throw new Error('全局配置目录在接入时发生变化');
    await fs.unlink(lockPath);
  }
}

async function checkReferenceTree(root, budget = { entries: 0 }, depth = 0) {
  if (depth > 32) throw new Error('目录层级超出静态体检上限');
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (++budget.entries > 8000) throw new Error('文件数量超出静态体检上限');
    if (entry.isSymbolicLink()) throw new Error('文件包含链接，需要单独审查');
    if (entry.name === '.git') continue;
    if (entry.isDirectory()) {
      if (entry.name.toLowerCase() === 'node_modules') throw new Error('随包依赖未逐个扫描，需要单独审查');
      await checkReferenceTree(path.join(root, entry.name), budget, depth + 1);
    } else if (!entry.isFile()) {
      throw new Error('目录包含无法安全审查的文件类型');
    }
  }
}

async function connectSelected(ids, home) {
  const { host, native, candidates } = await discovery(home);
  const byId = new Map(candidates.map((item) => [item.id, item]));
  const results = [];
  const proposed = {};
  const resultsByType = {};
  for (const id of ids) {
    const item = byId.get(id);
    if (!item) {
      results.push({ id, name: id, status: 'skipped', reason: '来源已变更，需重新扫描' });
      continue;
    }
    const current = publicState(item, host, native);
    const result = { id, name: item.name, status: 'skipped' };
    results.push(result);
    if (current.status !== 'available') {
      result.reason = current.reason || '已在 Antigravity 中接入';
      continue;
    }
    const target = host.targets[item.type];
    try {
      if (item.mode === 'reference') {
        await checkReferenceTree(item.sourcePath);
        const report = await scanDirectory(item.sourcePath);
        if (report.riskLevel === 'high' || report.requiresCoverageReview) {
          result.reason = '静态体检需要进一步核对，请单独审查后再接入';
          continue;
        }
      }
      proposed[item.type] ||= structuredClone(target.data);
      const next = proposed[item.type];
      if (item.type === 'mcp' && item.mode === 'configuration' && isObject(item.config)) {
        next.mcpServers = { ...next.mcpServers, [item.name]: item.config };
        target.data = next;
      } else if (item.mode === 'reference' && item.type !== 'mcp') {
        next.entries = [...(next.entries || []), { path: item.sourcePath }];
        target.packages.push({ path: item.sourcePath, name: item.name });
      } else {
        result.reason = '当前来源格式需要手动适配';
        continue;
      }
      (resultsByType[item.type] ||= []).push(result);
    } catch (error) {
      result.status = 'error';
      result.reason = error.code ? `读取扩展失败（${error.code}）` : error.message;
    }
  }
  for (const [type, changes] of Object.entries(resultsByType)) {
    const target = host.targets[type];
    try {
      if (Buffer.byteLength(JSON.stringify(proposed[type], null, 2) + '\n') > MAX_CONFIG_BYTES) {
        throw new Error('接入后的全局配置超过大小限制');
      }
      const root = await hostConfigRoot(home, true);
      if (pathKey(root) !== pathKey(host.root)) throw new Error('全局配置目录已变更');
      await atomicWriteJson(target.file, proposed[type], { beforeReplace: async () => {
        if (pathKey(await hostConfigRoot(home)) !== pathKey(root) || (await readConfig(target.file, type)).raw !== target.raw) {
          throw new Error('Antigravity 全局配置已由其他操作修改，请重新扫描');
        }
      } });
      for (const result of changes) result.status = 'connected';
      console.error('[agy-market:local-import] connected global extensions', type, changes.length);
    } catch (error) {
      for (const result of changes) {
        result.status = 'error';
        result.reason = error.message;
      }
    }
  }
  return { connectedCount: results.filter((item) => item.status === 'connected').length, items: results };
}

function referenceListItem(type, name, targetPath) {
  return {
    id: 'host-reference-' + hash(JSON.stringify([type, name, pathKey(targetPath)])),
    installDirName: name, displayName: name, type, installedType: type,
    managed: false, linked: true, existsOnDisk: true, sourceLocation: targetPath, targetPath
  };
}

export async function listAntigravityExtensions() {
  const [installed, host] = await Promise.all([listInstalledExtensions({ includeSharedSkills: false }), getHostConfigs(getHomeDir())]);
  const native = nativeOnly(installed);
  const paths = new Set(native.filter((item) => item.existsOnDisk).map((item) => pathKey(item.targetPath)));
  const items = native.filter((item) => !item.isSelfHost);
  for (const type of ['skill', 'plugin']) {
    for (const entry of host.targets[type].packages) {
      const key = pathKey(entry.path);
      if (paths.has(key) || (type === 'plugin' && isMarketExtension(entry))) continue;
      paths.add(key);
      items.push({ ...referenceListItem(type, entry.name, entry.path), detectedRepoUrl: entry.detectedRepoUrl });
    }
  }
  const mcp = host.targets.mcp;
  for (const [name, config] of Object.entries(mcp.data.mcpServers || {})) {
    // Bind annotations to the declared endpoint/launcher without exposing MCP
    // arguments or credentials in the installed list. Environment/header changes
    // do not replace the service identity.
    const referenceSourceFingerprint = hash(JSON.stringify([
      config?.url || config?.serverUrl || '', config?.command || '', config?.args || [], config?.cwd || ''
    ]));
    items.push({ ...referenceListItem('mcp', name, mcp.file), referenceSourceFingerprint });
  }
  return { items, warnings: host.warnings };
}
