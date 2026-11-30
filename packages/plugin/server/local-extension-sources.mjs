import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isPortablePathSegment } from '../../shared/src/index.mjs';
import { parse as parseToml } from './vendor/toml-parser.mjs';

const DIRECTORY_SOURCES = [
  ['Agents', '.agents/skills'],
  ['Codex', '.codex/skills'],
  ['Claude Code', '.claude/skills'],
  ['Gemini CLI', '.gemini/skills'],
  ['Gemini CLI', '.gemini/extensions'],
  ['Cursor', '.cursor/skills'],
  ['Cursor', '.cursor/plugins/local']
];
const MCP_SOURCES = [
  ['Claude Code', '.claude.json'],
  ['Gemini CLI', '.gemini/settings.json'],
  ['Cursor', '.cursor/mcp.json']
];
const FOREIGN_MANIFESTS = [
  '.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.cursor-plugin/plugin.json', 'gemini-extension.json'
];
const ALTERNATE_NATIVE_MANIFESTS = ['.antigravity-plugin/plugin.json', '.gemini-plugin/plugin.json'];
const MAX_DIRECTORY_ENTRIES = 1024;
const MAX_SOURCE_ENTRIES = 256;
const MAX_DECLARATION_BYTES = 2 * 1024 * 1024;
const MAX_SKILL_HEADER_BYTES = 8192;
const CONTROL_CHARACTERS = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/;
const VARIABLE_REFERENCE = /\$[a-z_{(]|%[a-z_][\w]*%/i;
const CREDENTIAL_WORD = /(?:^|[\/_.:=-])(?:(?:api|access|private|secret)[-_]?key|(?:access|api|auth|refresh|session)[-_]?token|auth(?:orization)?|bearer|client[-_]?secret|creds?|credentials?|pass(?:word|wd)?|secret|token)(?:$|[\/_.:=\s-])/i;
const CREDENTIAL_VALUE = /(?:\b(?:sk-(?:proj-)?|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{12,}|\beyJ[\w-]{8,}\.[\w-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;
const UNSUPPORTED_LAUNCHERS = /^(?:bash|cmd|csh|dash|fish|ksh|pwsh|powershell|sh|tcsh|wsl|zsh)(?:\.exe)?$/i;
const RESERVED_SERVER_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

class DiscoveryError extends Error {}

function isRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isChildOf(root, target) {
  const relative = path.relative(root, target);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function isLocalAbsolute(value) {
  return typeof value === 'string' && value.length <= 4096 && !CONTROL_CHARACTERS.test(value) &&
    (process.platform === 'win32' ? /^[a-z]:[/\\][^:]*$/i.test(value) : value.startsWith('/') && !value.startsWith('//'));
}

function warn(warnings, provider, sourcePath, error) {
  const reason = error instanceof DiscoveryError ? error.message : `读取失败（${error.code || '未知错误'}）`;
  warnings.push(`${provider} · ${sourcePath}：${reason}`);
}

async function inspectSource(home, target, expectDirectory) {
  if (!isChildOf(home, target)) throw new DiscoveryError('路径超出允许的用户目录');
  const parts = path.relative(home, target).split(path.sep);
  let current = home;
  let stat;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    if (stat.isSymbolicLink()) throw new DiscoveryError('路径包含符号链接或联接点');
    const needsDirectory = expectDirectory || index < parts.length - 1;
    if (needsDirectory ? !stat.isDirectory() : !stat.isFile()) throw new DiscoveryError('路径类型与声明不符');
  }
  const realPath = await fs.realpath(target);
  if (path.relative(target, realPath)) throw new DiscoveryError('路径已重定向');
  return { realPath, stat };
}

async function readDeclaration(home, target, label, maxPrefixBytes = 0) {
  const source = await inspectSource(home, target, false);
  if (!source) return null;
  if (source.stat.size > MAX_DECLARATION_BYTES) throw new DiscoveryError(`${label} 超过读取上限`);

  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await fs.open(source.realPath, flags);
  try {
    const opened = await file.stat();
    const current = await inspectSource(home, target, false);
    if (!opened.isFile() || !current || opened.dev !== current.stat.dev || opened.ino !== current.stat.ino) {
      throw new DiscoveryError('读取时声明文件已变更');
    }
    if (opened.size > MAX_DECLARATION_BYTES) throw new DiscoveryError(`${label} 超过读取上限`);
    const expectedLength = maxPrefixBytes ? Math.min(opened.size, maxPrefixBytes) : opened.size;
    const buffer = Buffer.alloc(expectedLength + (maxPrefixBytes ? 0 : 1));
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== expectedLength) throw new DiscoveryError('读取时声明文件已变更');
    try {
      const content = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length), {
        stream: length < opened.size
      });
      return { content, sourcePath: source.realPath };
    } catch (error) {
      if (error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw error;
      throw new DiscoveryError(`${label} 不是有效的 UTF-8`);
    }
  } finally {
    await file.close();
  }
}

async function readSourceJson(home, target) {
  const source = await readDeclaration(home, target, 'JSON 声明');
  if (!source) return null;
  let data;
  try {
    data = JSON.parse(source.content);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new DiscoveryError('JSON 格式无效');
  }
  if (!isRecord(data)) throw new DiscoveryError('JSON 声明须为对象');
  return { data, sourcePath: source.sourcePath };
}

function makeItem(provider, sourcePath, name, type, mode, { identity = name, ...details } = {}) {
  const identityPath = process.platform === 'win32' ? sourcePath.toLowerCase() : sourcePath;
  const id = createHash('sha256').update(JSON.stringify([provider, identityPath, identity])).digest('hex');
  return { id, name, type, provider, sourcePath, mode, status: mode === 'manual' ? 'manual' : 'available', ...details };
}

function declaredName(data, fallback) {
  const name = typeof data?.name === 'string' ? data.name.trim() : '';
  return name.length > 0 && name.length <= 128 && !CONTROL_CHARACTERS.test(name) ? name : fallback;
}

function stripYamlComment(value) {
  return value.replace(/(?:^|[ \t]+)#.*$/, '').trim();
}

function readSkillScalar(value) {
  if (value.startsWith("'")) {
    const quoted = /^'((?:[^']|'')*)'[ \t]*(?:#.*)?$/.exec(value);
    return quoted ? quoted[1].replaceAll("''", "'") : '';
  }
  if (value.startsWith('"')) {
    const quoted = /^("(?:[^"\\]|\\.)*")[ \t]*(?:#.*)?$/.exec(value);
    if (!quoted) return '';
    try {
      return JSON.parse(quoted[1]);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return '';
    }
  }
  const plain = stripYamlComment(value);
  const nonString = /^(?:~|null|true|false|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|[+-]?\.(?:inf|nan)|0[xo][\da-f]+)$/i;
  if (/^[&*!{\[>|%@`]/.test(plain) || /:\s|:$|^[-?:](?:\s|$)/.test(plain) || nonString.test(plain)) return '';
  return plain;
}

function readSkillDescription(lines, index, value) {
  const marker = stripYamlComment(value);
  if (!/^[>|](?:[+-][1-9]?|[1-9][+-]?)?$/.test(marker)) return readSkillScalar(value);
  let indent = Number(/[1-9]/.exec(marker)?.[0]) || 0;
  const body = [];
  for (const line of lines.slice(index + 1)) {
    if (!line.trim()) {
      body.push('');
      continue;
    }
    if (!line.startsWith(' ') && !line.startsWith('\t')) break;
    const spaces = /^ */.exec(line)[0].length;
    indent ||= spaces;
    if (!indent || spaces < indent) return '';
    body.push(line.slice(indent));
  }
  return body.join('\n');
}

export function parsePortableSkillHeader(text, folderName = '') {
  if (typeof text !== 'string') return null;
  const frontmatter = /^\ufeff?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text.slice(0, MAX_SKILL_HEADER_BYTES));
  if (!frontmatter) return null;
  const lines = frontmatter[1].split(/\r?\n/);
  const fields = new Map();
  for (const [index, line] of lines.entries()) {
    if (!line || /^[ \t#]/.test(line)) continue;
    const entry = /^([\w.-]+)[ \t]*:(?:[ \t]+(.*))?$/.exec(line);
    if (!entry || fields.has(entry[1])) return null;
    fields.set(entry[1], { index, value: entry[2] || '' });
  }
  const name = fields.has('name') ? readSkillScalar(fields.get('name').value) : folderName;
  if (name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) return null;
  const descriptionField = fields.get('description');
  if (!descriptionField) return null;
  const description = readSkillDescription(lines, descriptionField.index, descriptionField.value).trim();
  if (!description || [...description].length > 1024 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(description)) return null;
  return { name };
}

async function inspectPackage(home, provider, target, fallback, registered = false) {
  const directory = await inspectSource(home, target, true);
  if (!directory) return null;
  const { realPath } = directory;
  for (const relative of FOREIGN_MANIFESTS) {
    const foreign = await readSourceJson(home, path.join(realPath, relative));
    if (foreign) {
      return makeItem(provider, realPath, declaredName(foreign.data, fallback), 'plugin', 'manual', {
        reason: '包含其他 Agent 的插件清单，需要手动确认 Antigravity 兼容性。'
      });
    }
  }

  const native = await readSourceJson(home, path.join(realPath, 'plugin.json'));
  if (native) {
    const name = declaredName(native.data, '');
    if (!name) {
      return makeItem(provider, realPath, fallback, 'plugin', 'manual', {
        reason: '插件清单缺少有效名称，需要手动处理。'
      });
    }
    const foreignMcp = await inspectSource(home, path.join(realPath, 'mcp.json'), false)
      || await inspectSource(home, path.join(realPath, '.mcp.json'), false);
    const portableSchema = typeof native.data.$schema === 'string' && /^https:\/\/agent-plugins\.org\//i.test(native.data.$schema);
    if (foreignMcp || portableSchema || Object.hasOwn(native.data, 'extensions')) {
      return makeItem(provider, realPath, name, 'plugin', 'manual', {
        reason: '使用其他 Agent 的插件配置，需要手动确认 Antigravity 兼容性。'
      });
    }
    return makeItem(provider, realPath, name, 'plugin', 'reference');
  }

  for (const relative of ALTERNATE_NATIVE_MANIFESTS) {
    const alternate = await readSourceJson(home, path.join(realPath, relative));
    if (alternate) {
      return makeItem(provider, realPath, declaredName(alternate.data, fallback), 'plugin', 'manual', {
        reason: '当前静态体检不支持这个清单位置，需要手动核对。'
      });
    }
  }

  if (registered) {
    return makeItem(provider, realPath, fallback, 'plugin', 'manual', {
      reason: '未发现 Antigravity 兼容的插件清单，需要手动处理。'
    });
  }
  const skill = await readDeclaration(home, path.join(realPath, 'SKILL.md'), 'SKILL.md', MAX_SKILL_HEADER_BYTES);
  if (!skill) return null;
  const header = parsePortableSkillHeader(skill.content, fallback);
  return header ? makeItem(provider, realPath, header.name, 'skill', 'reference')
    : makeItem(provider, realPath, fallback, 'skill', 'manual', {
      reason: 'SKILL.md 缺少有效的 name 或 description 声明，需要手动核对。'
    });
}

async function scanDirectorySource(home, provider, relative, items, warnings) {
  const target = path.join(home, relative);
  try {
    const source = await inspectSource(home, target, true);
    if (!source) return;
    const directory = await fs.opendir(source.realPath);
    let entries = 0;
    for await (const entry of directory) {
      if (++entries > MAX_DIRECTORY_ENTRIES) throw new DiscoveryError(`目录条目超过 ${MAX_DIRECTORY_ENTRIES} 项扫描上限`);
      if (entry.name.startsWith('.') || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
      if (!isPortablePathSegment(entry.name) || CONTROL_CHARACTERS.test(entry.name)) {
        warn(warnings, provider, target, new DiscoveryError('跳过含不兼容名称的目录'));
        continue;
      }
      const extensionPath = path.join(source.realPath, entry.name);
      try {
        const item = await inspectPackage(home, provider, extensionPath, entry.name);
        if (item) items.push(item);
      } catch (error) {
        warn(warnings, provider, extensionPath, error);
      }
    }
  } catch (error) {
    warn(warnings, provider, target, error);
  }
}

async function scanClaudePlugins(home, originalHome, items, warnings) {
  const provider = 'Claude Code';
  const cacheRelative = '.claude/plugins/cache';
  const registryPath = path.join(home, '.claude/plugins/installed_plugins.json');
  const cache = path.join(home, cacheRelative);
  const originalCache = path.join(originalHome, cacheRelative);
  try {
    const registry = await readSourceJson(home, registryPath);
    if (!registry) return;
    if (registry.data.version !== 2 || !isRecord(registry.data.plugins)) {
      throw new DiscoveryError('插件安装索引版本或结构不受支持');
    }
    let plugins = 0;
    let records = 0;
    for (const [name, installations] of Object.entries(registry.data.plugins)) {
      if (++plugins > MAX_SOURCE_ENTRIES) throw new DiscoveryError(`安装索引超过 ${MAX_SOURCE_ENTRIES} 项扫描上限`);
      if (!Array.isArray(installations)) {
        warn(warnings, provider, registryPath, new DiscoveryError('跳过格式无效的安装索引条目'));
        continue;
      }
      for (const installation of installations) {
        if (++records > MAX_SOURCE_ENTRIES) throw new DiscoveryError(`安装记录超过 ${MAX_SOURCE_ENTRIES} 项扫描上限`);
        if (!isRecord(installation) || typeof installation.scope !== 'string') {
          warn(warnings, provider, registryPath, new DiscoveryError('跳过缺少安装范围的索引记录'));
          continue;
        }
        if (installation.scope !== 'user') continue;
        try {
          const { installPath } = installation;
          if (!isLocalAbsolute(installPath)) throw new DiscoveryError('跳过包含非绝对安装路径的插件索引条目');
          const target = isChildOf(originalCache, installPath)
            ? path.resolve(cache, path.relative(originalCache, installPath)) : path.resolve(installPath);
          if (!isChildOf(cache, target)) throw new DiscoveryError('跳过用户插件缓存目录之外的安装索引条目');
          const fallback = declaredName({ name: name.split('@')[0] }, path.basename(target));
          const item = await inspectPackage(home, provider, target, fallback, true);
          if (!item) throw new DiscoveryError('用户插件索引指向的安装目录缺失');
          items.push(item);
        } catch (error) {
          warn(warnings, provider, registryPath, error);
        }
      }
    }
  } catch (error) {
    warn(warnings, provider, registryPath, error);
  }
}

async function findCodexPlugin(home, { cache, configPath, key, name, settings }) {
  const manual = (sourcePath, reason) => makeItem('Codex', sourcePath, name, 'plugin', 'manual', { reason, identity: key });
  if (!isRecord(settings) || Object.keys(settings).some((key) => key !== 'enabled') ||
      (Object.hasOwn(settings, 'enabled') && typeof settings.enabled !== 'boolean')) {
    return manual(configPath, '包含 Codex 专用插件配置，需要手动核对。');
  }
  if (settings.enabled === false) return manual(configPath, '插件已在 Codex 中停用。');

  const source = await inspectSource(home, cache, true);
  if (!source) return manual(configPath, '用户插件索引指向的缓存目录缺失。');
  const directory = await fs.opendir(source.realPath);
  let entries = 0;
  let versionPath;
  for await (const entry of directory) {
    if (++entries > MAX_DIRECTORY_ENTRIES) throw new DiscoveryError('插件版本目录超过扫描上限');
    if (entry.name.startsWith('.') || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
    if (!isPortablePathSegment(entry.name) || CONTROL_CHARACTERS.test(entry.name)) {
      return manual(source.realPath, '缓存含不兼容的版本目录名称，需要手动核对。');
    }
    if (versionPath) return manual(source.realPath, '缓存含多个插件版本，需要手动确认使用的版本。');
    versionPath = path.join(source.realPath, entry.name);
  }
  if (!versionPath) return manual(source.realPath, '缓存中缺少插件版本目录。');
  return (await inspectPackage(home, 'Codex', versionPath, name, true))
    ?? manual(source.realPath, '插件版本目录已变更，需要重新扫描。');
}

async function scanCodexPlugins(home, configPath, plugins, items, warnings) {
  const provider = 'Codex';
  if (!isRecord(plugins)) {
    warn(warnings, provider, configPath, new DiscoveryError('plugins 须为表'));
    return;
  }
  let entries = 0;
  for (const [key, settings] of Object.entries(plugins)) {
    if (++entries > MAX_SOURCE_ENTRIES) {
      warn(warnings, provider, configPath, new DiscoveryError(`插件配置超过 ${MAX_SOURCE_ENTRIES} 项扫描上限`));
      return;
    }
    const parts = /^([a-z0-9][a-z0-9._-]{0,127})@([a-z0-9][a-z0-9._-]{0,127})$/i.exec(key);
    if (!parts || !isPortablePathSegment(parts[1]) || !isPortablePathSegment(parts[2]) || CREDENTIAL_VALUE.test(key)) {
      warn(warnings, provider, configPath, new DiscoveryError('跳过不受支持的插件名称或市场名称'));
      continue;
    }
    const [, name, marketplace] = parts;
    const cache = path.join(home, '.codex', 'plugins', 'cache', marketplace, name);
    try {
      items.push(await findCodexPlugin(home, { cache, configPath, key, name, settings }));
    } catch (error) {
      warn(warnings, provider, configPath, error);
      items.push(makeItem(provider, configPath, name, 'plugin', 'manual', {
        reason: '无法安全核对缓存版本，需要手动处理。', identity: key
      }));
    }
  }
}

function hasCredential(value) {
  return CREDENTIAL_WORD.test(value) || CREDENTIAL_VALUE.test(value);
}

function safeRemoteUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || !/^https:\/\/[^/@]+(?:\/|$)/i.test(value) ||
      /[\s\\?#]/.test(value) || CONTROL_CHARACTERS.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    return false;
  }
  return !url.username && !url.password && !CONTROL_CHARACTERS.test(decodedPath) && !VARIABLE_REFERENCE.test(decodedPath) &&
    !hasCredential(decodedPath) && !/[?&#=]|%[a-f0-9]{2}/i.test(decodedPath) &&
    !decodedPath.split('/').some((segment) => /^[a-z0-9_-]{24,}$/i.test(segment) && /[0-9]/.test(segment));
}

async function verifyLocalAbsolute(value, expectDirectory) {
  if (!isLocalAbsolute(value) || VARIABLE_REFERENCE.test(value)) return null;
  const target = path.resolve(value);
  try {
    const stat = await fs.lstat(target);
    if (expectDirectory ? !stat.isDirectory() : !stat.isFile()) return null;
    const realPath = await fs.realpath(target);
    return path.relative(target, realPath) ? null : realPath;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return null;
    throw error;
  }
}

function portableArgument(arg, cwd) {
  if (typeof arg !== 'string' || arg.length > 4096 || CONTROL_CHARACTERS.test(arg) || VARIABLE_REFERENCE.test(arg) ||
      hasCredential(arg) || /^(?:-c|-e|-p|-H|--eval|--print|--call|--key|--headers?)(?:$|=)/.test(arg)) return false;
  const value = arg.startsWith('-') && arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : arg;
  if (/^\s*[\[{]/.test(value)) return false;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(value)) return safeRemoteUrl(value);
  if (/^@[-\w.]+\/[-\w.]+(?:@[-\w.^~]+)?$/.test(value)) return true;
  if (/^(?:~[/\\]|[/\\]{2}|[a-z]:[^/\\])/i.test(value)) return false;
  const pathLike = /[/\\]|\.(?:[cm]?[jt]s|py|sh|ps1|cmd|bat|exe|json|toml|ya?ml)$/i.test(value);
  return !pathLike || Boolean(cwd) || isLocalAbsolute(value);
}

async function normalizeMcp(definition, provider) {
  if (!isRecord(definition)) throw new DiscoveryError('MCP 声明须为对象。');
  if (provider === 'Codex' && Object.hasOwn(definition, 'enabled')) {
    if (definition.enabled === false) throw new DiscoveryError('MCP 已在 Codex 中停用。');
    if (definition.enabled !== true) throw new DiscoveryError('MCP 启用状态无效，需要手动配置。');
    const { enabled, ...transport } = definition;
    definition = transport;
  }
  const fields = Object.keys(definition);
  if (fields.some((field) => /^(?:env|env_?vars|headers|(?:env_)?http_?headers|auth|oauth|authProviderType)$/i.test(field) || hasCredential(field))) {
    throw new DiscoveryError('含环境变量、请求头或认证设置，需要手动配置。');
  }
  if (Object.hasOwn(definition, 'command')) {
    if (fields.some((field) => !['type', 'command', 'args', 'cwd'].includes(field)) ||
        (Object.hasOwn(definition, 'type') && definition.type !== 'stdio')) {
      throw new DiscoveryError('包含不受支持的启动方式或配置字段。');
    }
    const { command, args = [], cwd } = definition;
    const executable = typeof command === 'string' && !VARIABLE_REFERENCE.test(command) && !hasCredential(command) &&
      !UNSUPPORTED_LAUNCHERS.test(path.basename(command)) &&
      (/^[\w][\w.-]{0,254}$/.test(command) ? command : await verifyLocalAbsolute(command, false));
    const workingDirectory = Object.hasOwn(definition, 'cwd') ? await verifyLocalAbsolute(cwd, true) : undefined;
    if (!executable || workingDirectory === null || !Array.isArray(args) || args.length > 128 ||
        !args.every((arg) => portableArgument(arg, workingDirectory))) {
      throw new DiscoveryError('启动命令、参数或工作目录需要手动核对，可能含凭据或依赖原运行环境。');
    }
    return { command: executable, args, ...(workingDirectory ? { cwd: workingDirectory } : {}) };
  }

  const urlField = provider === 'Gemini CLI' ? 'httpUrl' : 'url';
  if (fields.some((field) => field !== 'type' && field !== urlField) ||
      (Object.hasOwn(definition, 'type') && !['http', 'streamable-http', 'streamableHttp'].includes(definition.type))) {
    throw new DiscoveryError('包含不受支持的传输方式或配置字段。');
  }
  if (!safeRemoteUrl(definition[urlField])) {
    throw new DiscoveryError('远程 MCP 需要无内嵌凭据、查询参数或片段的 HTTPS 地址。');
  }
  return { url: definition[urlField] };
}

async function scanMcpDefinitions(provider, sourcePath, definitions, items, warnings) {
  if (!isRecord(definitions)) {
    warn(warnings, provider, sourcePath, new DiscoveryError('MCP 服务声明须为对象（mcpServers 或 mcp_servers）'));
    return;
  }
  let entries = 0;
  for (const [name, definition] of Object.entries(definitions)) {
    if (++entries > MAX_SOURCE_ENTRIES) {
      warn(warnings, provider, sourcePath, new DiscoveryError(`MCP 配置超过 ${MAX_SOURCE_ENTRIES} 项扫描上限`));
      return;
    }
    if (!/^[a-z\d._-]{1,128}$/i.test(name) || RESERVED_SERVER_NAMES.has(name.toLowerCase()) ||
        CREDENTIAL_VALUE.test(name) || !isPortablePathSegment(name)) {
      warn(warnings, provider, sourcePath, new DiscoveryError('跳过名称格式不受支持的 MCP 条目'));
      continue;
    }
    try {
      const config = await normalizeMcp(definition, provider);
      items.push(makeItem(provider, sourcePath, name, 'mcp', 'configuration', { config }));
    } catch (error) {
      if (!(error instanceof DiscoveryError)) warn(warnings, provider, sourcePath, error);
      const reason = error instanceof DiscoveryError ? error.message : '无法核对本机 MCP 配置，需要手动处理。';
      items.push(makeItem(provider, sourcePath, name, 'mcp', 'manual', { reason }));
    }
  }
}

async function scanMcpSource(home, provider, relative, items, warnings) {
  const target = path.join(home, relative);
  try {
    const source = await readSourceJson(home, target);
    if (!source || !Object.hasOwn(source.data, 'mcpServers')) return;
    await scanMcpDefinitions(provider, source.sourcePath, source.data.mcpServers, items, warnings);
  } catch (error) {
    warn(warnings, provider, target, error);
  }
}

async function scanCodexConfig(home, items, warnings) {
  const target = path.join(home, '.codex', 'config.toml');
  let source;
  let data;
  try {
    source = await readDeclaration(home, target, 'Codex TOML 配置');
    if (!source) return;
    try {
      data = parseToml(source.content);
    } catch {
      // TOML parser diagnostics may quote parts of a credential-bearing line.
      throw new DiscoveryError('TOML 格式无效');
    }
  } catch (error) {
    warn(warnings, 'Codex', target, error);
    return;
  }
  if (Object.hasOwn(data, 'plugins')) await scanCodexPlugins(home, source.sourcePath, data.plugins, items, warnings);
  if (Object.hasOwn(data, 'mcp_servers')) await scanMcpDefinitions('Codex', source.sourcePath, data.mcp_servers, items, warnings);
}

export async function discoverExternalExtensions(home) {
  const originalHome = path.resolve(home);
  const realHome = await fs.realpath(originalHome);
  const items = [];
  const warnings = [];
  for (const [provider, relative] of DIRECTORY_SOURCES) {
    await scanDirectorySource(realHome, provider, relative, items, warnings);
  }
  await scanClaudePlugins(realHome, originalHome, items, warnings);
  await scanCodexConfig(realHome, items, warnings);
  for (const [provider, relative] of MCP_SOURCES) await scanMcpSource(realHome, provider, relative, items, warnings);
  const uniqueItems = [...new Map(items.map((item) => [item.id, item])).values()];
  uniqueItems.sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { items: uniqueItems, warnings };
}
