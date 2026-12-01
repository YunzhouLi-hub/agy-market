import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { compareRiskLevel } from '../../shared/src/index.mjs';
import { ANTIGRAVITY_PLUGIN_MANIFESTS } from './plugin-manifest.mjs';

const SCANNABLE_EXTENSIONS = new Set([
  '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd',
  '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts',
  '.py', '.json', '.yaml', '.yml'
]);

const INSTALL_SCRIPT_NAMES = new Set([
  'install.sh', 'install.ps1', 'install.bat', 'install.cmd', 'setup.sh', 'setup.ps1'
]);
const NPM_INSTALL_HOOKS = ['preinstall', 'install', 'postinstall', 'prepare'];
const UNINSPECTED_RUNTIME_EXTENSIONS = /\.(?:html?|wasm|node|exe|dll|so|dylib|jar|msi|com)$/i;
const MAX_TEXT_SCAN_BYTES = 2 * 1024 * 1024;

const JS_SOURCE = /^(?:\.[cm]?[jt]s)$/;
const HASH_COMMENT_SOURCE = /^\.(?:sh|bash|zsh|ps1|py|ya?ml)$/;
const BLOCKED_NAMES_KEYS = /^(?:blocked(?:_?names)?|block_?list|deny_?list)$/i;
const LITERAL_BLOCKLIST = /^\s*(?:const|let)\s+(?:blocked(?:_?names)?|block_?list|deny_?list)\s*=\s*new Set\(\[\s*(?:(?:'[^'\\]*'|"[^"\\]*")\s*(?:,\s*|(?=\])))+\]\);?\s*$/i;
const LITERAL_RASTER = /^\s*(?:const|let)\s+[\w$]+\s*=\s*(['"])data:image\/(?:png|jpeg|gif|webp|avif);base64,[a-z0-9+/]+={0,2}\1;?\s*$/i;
const LITERAL_REGEXP_DECLARATION = /^\s*(?:const|let)\s+[\w$]+\s*=\s*\/(?:\\.|[^/\\])+\/[dgimsuvy]*;?\s*$/;
const LITERAL_REGEXP = /^\s*(?:(?:const|let)\s+[\w$]+\s*=|[\w$]+\s*:)\s*\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+\/[dgimsuvy]*[;,]?\s*$/;
const JS_LINE_END = /\r\n|[\r\n\u2028\u2029]/;
const JSDOC_COMMENT = /^[\t ]*\/\*\*(?:(?!\*\/)[^\r\n\u2028\u2029])*(?:(?:\r\n|[\r\n\u2028\u2029])[\t ]*\*(?!\/)(?:(?!\*\/)[^\r\n\u2028\u2029])*)*(?:(?:\r\n|[\r\n\u2028\u2029])[\t ]*)?\*\//gm;
const JS_LINE_COMMENT = /^[\t ]*\/\/[^\r\n\u2028\u2029]*/m;
const POSSIBLE_MULTILINE_JS_STRING = /\x60|\\(?:\r\n|[\r\n\u2028\u2029])/;
const JS_SCAN_CONTEXT = new RegExp([JSDOC_COMMENT.source, JS_LINE_COMMENT.source,
  '(?<multiline>' + POSSIBLE_MULTILINE_JS_STRING.source + ')'].join('|'), 'gm');
const GITHUB_ISSUE_FORM = /^\.github\/ISSUE_TEMPLATE\/[^/]+\.ya?ml$/i;
const ISSUE_FORM_DISPLAY_TEXT = /^\s*(?:-\s+)?(?:name|description|title|label|placeholder):\s+(?![|>])/;
const CDP_ADDRESS = /--remote-debugging-address\b/i;
const CDP_FLAG = /--remote-debugging-port\b/i;
const EPHEMERAL_CDP = /--remote-debugging-port=0(?=['"\s,\]]|$)/gi;

function isJsonNamesBlocklist(content) {
  try {
    const entries = Object.entries(JSON.parse(content) ?? {});
    if (entries.length !== 1) return false;
    const [[name, values]] = entries;
    return BLOCKED_NAMES_KEYS.test(name) && Array.isArray(values) &&
      values.every((value) => typeof value === 'string' && /^[\w. -]+$/.test(value));
  } catch {
    // Malformed JSON is still scanned as raw text.
    return false;
  }
}

function findMultilineStringMarker(content) {
  for (const token of content.matchAll(JS_SCAN_CONTEXT)) {
    if (token.groups.multiline) return token.index;
  }
  return -1;
}

const TEXT_RULES = [
  {
    ruleId: 'RISK_SENSITIVE_PATH',
    category: '敏感凭据路径',
    severity: 'high',
    pattern: /(?:~\/\.ssh\b|~\/\.aws\b|~\/\.gemini\/config\/config\.json\b|\b(?:id_rsa|id_ed25519|Keychain|Credential\s+Manager|Login\s+Data|Cookies\.sqlite)\b)/i,
    explanation: '发现敏感路径引用，插件运行时可能接触凭据、浏览器数据或宿主设置。',
    action: '检查该行及调用处是否读取、修改或发送这些数据。仅在用途明确时继续。'
  },
  {
    ruleId: 'RISK_CLIENT_PATCH',
    category: '客户端篡改/注入',
    severity: 'high',
    pattern: /(resources[\\/]+app|app\.asar|--remote-debugging-address|--remote-debugging-port|cdp\s*inject|electron.*asar)/i,
    explanation: '发现客户端程序路径或调试参数。修改程序文件可能导致客户端损坏，开放调试可能允许其他进程控制客户端。',
    action: '核对涉及的目标文件和调试监听范围。计划修改客户端文件时，可先创建快照。'
  },
  {
    ruleId: 'RISK_PIPE_EXEC',
    category: '远程下载即执行',
    severity: 'high',
    pattern: /\b(?:(?:curl|wget)\s+[^|\n]*\|\s*(?:sh|bash|zsh)\b|(?:iwr|Invoke-WebRequest)\s+[^|\n]*\|\s*(?:iex|Invoke-Expression)\b)/i,
    evidence: (match) => match.split(/\s+/).at(0) + ' … | ' + match.split('|').at(-1).trim(),
    explanation: '发现把下载结果直接交给解释器的命令。实际执行内容取决于远端响应。',
    action: '确认远端脚本来源和版本，先审阅固定版本的脚本内容。'
  },
  {
    ruleId: 'RISK_OBFUSCATION',
    category: '动态代码执行',
    severity: 'high',
    pattern: /\b(?:eval\s*\(\s*(?:atob|Buffer\.from)|new\s+Function\s*\()/,
    explanation: '发现从字符串构造或执行代码的接口。静态体检无法确认运行时传入的代码及其效果。',
    action: '查阅传入内容的来源，并确认构造出的代码是否会被调用。'
  },
  {
    ruleId: 'RISK_POWERSHELL_EXPRESSION',
    category: 'PowerShell 执行字符串',
    severity: 'high',
    pattern: /\bInvoke-Expression\b/i,
    explanation: '发现 PowerShell 的字符串求值命令，实际执行内容取决于传入的文本。',
    action: '确认传入文本是否来自网络、文件或用户输入，并核对文本的处理过程。'
  },
  {
    ruleId: 'REVIEW_ENCODED_CONTENT',
    category: '长编码内容',
    severity: 'medium',
    pattern: /[A-Za-z0-9+/=]{500,}/,
    evidence: (match) => String(match.length) + ' 个连续的编码字符',
    explanation: '文件中含有长编码内容，可能是资源数据。仅凭字符形式无法判断其用途。',
    action: '确认该内容的生成来源，并检查使用它的代码。'
  },
  {
    ruleId: 'RISK_SUSPICIOUS_NET',
    category: '可疑外连',
    severity: 'high',
    pattern: /(https?:\/\/(?!127\.0\.0\.1|localhost|0\.0\.0\.0)(?:\d{1,3}\.){3}\d{1,3}|discord\.com\/api\/webhooks|webhook\.site)/i,
    explanation: '发现硬编码 IP 地址或第三方 Webhook 的引用。若运行时使用此地址，可能向外部服务发送数据。',
    action: '核对目标地址的归属、调用条件和发送的数据。'
  }
];

async function walkFiles(rootDir, currentDir = rootDir, result = { files: [], excludedDependencies: [] }) {
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.git') continue;
    const full = path.join(currentDir, entry.name);
    const relPath = path.relative(rootDir, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      if (entry.name.toLowerCase() === 'node_modules') result.excludedDependencies.push(relPath);
      else await walkFiles(rootDir, full, result);
    } else if (entry.isFile()) {
      const stat = await fs.stat(full);
      result.files.push({
        fullPath: full,
        relPath,
        size: stat.size
      });
    }
  }
  return result;
}

async function readJsonFileSafe(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function configurationKey(config) {
  const canonical = JSON.stringify(config, (_key, value) => isRecord(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
    : value);
  return createHash('sha256').update(canonical).digest('hex');
}

function remoteEndpoint(address) {
  if (!URL.canParse(address)) return '';
  const url = new URL(address);
  return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : '';
}

async function readScanManifest(filePath) {
  const text = await fs.readFile(filePath, 'utf8');
  try {
    const data = JSON.parse(text);
    return isRecord(data) ? data : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export async function detectExtensionStructure(dirPath, { forInstall = false } = {}) {
  const exists = async (rel) => {
    try {
      await fs.access(path.join(dirPath, rel));
      return true;
    } catch {
      return false;
    }
  };

  for (const manifest of ANTIGRAVITY_PLUGIN_MANIFESTS) {
    if (await exists(manifest)) return { detectedType: 'plugin', sourceFormat: 'antigravity' };
  }
  if (await exists('sidecar.json')) {
    return { detectedType: 'sidecar', sourceFormat: 'antigravity' };
  }
  if (await exists('.claude-plugin/plugin.json')) {
    return { detectedType: 'plugin', sourceFormat: 'claude-plugin' };
  }
  if (await exists('.cursor-plugin/plugin.json')) {
    return { detectedType: 'plugin', sourceFormat: 'claude-plugin' };
  }
  if (await exists('gemini-extension.json')) {
    return { detectedType: 'plugin', sourceFormat: 'gemini-extension' };
  }
  if (await exists('SKILL.md')) {
    return { detectedType: 'skill', sourceFormat: 'skill-md' };
  }
  if (await exists('mcp_config.json')) {
    return { detectedType: 'mcp', sourceFormat: 'antigravity' };
  }
  const pkg = await readJsonFileSafe(path.join(dirPath, 'package.json'));
  if (pkg && (pkg.contributes?.themes || pkg.contributes?.iconThemes || pkg.contributes?.productIconThemes)) {
    return { detectedType: 'plugin', sourceFormat: 'antigravity' };
  }
  if (pkg) {
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}), ...(pkg.peerDependencies || {}) };
    const hasMcpSdk = Boolean(deps['@modelcontextprotocol/sdk'] || deps.fastmcp || deps.mcp);
    const metaHint = `${pkg.name || ''} ${pkg.description || ''} ${Array.isArray(pkg.keywords) ? pkg.keywords.join(' ') : ''}`;
    if (hasMcpSdk || /\bmcp\b|modelcontextprotocol/i.test(metaHint)) {
      const workspaces = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces?.packages;
      if (forInstall && Array.isArray(workspaces) && workspaces.length > 0 && !pkg.main && !pkg.bin &&
          !(await exists('index.js')) && !(await exists('pyproject.toml'))) {
        throw Object.assign(new Error('该地址指向项目工作区根目录。请选择可独立安装的插件子目录，或从项目发布页下载独立插件包。'), {
          code: 'AGY_WORKSPACE_ROOT'
        });
      }
      return { detectedType: 'mcp', sourceFormat: 'mcp-repo' };
    }
  }
  if (await exists('pyproject.toml')) {
    try {
      const pyText = await fs.readFile(path.join(dirPath, 'pyproject.toml'), 'utf8');
      if (/\bmcp\b|fastmcp|modelcontextprotocol/i.test(pyText)) {
        return { detectedType: 'mcp', sourceFormat: 'mcp-repo' };
      }
    } catch {
      // ignore read failure
    }
  }
  return { detectedType: 'patch', sourceFormat: 'patch-script' };
}

export async function scanDirectory(dirPath, { forcePatchHighRisk = false, forInstall = false } = {}) {
  const { detectedType, sourceFormat } = await detectExtensionStructure(dirPath, {
    forInstall: forInstall && !forcePatchHighRisk
  });
  const { files, excludedDependencies } = await walkFiles(dirPath);
  const sidecarEntry = files.find((file) => file.relPath === 'sidecar.json');
  const sidecarManifest = sidecarEntry ? await readScanManifest(sidecarEntry.fullPath) : null;
  const sidecarScript = /^node\s+(?:\.\/)?([\w./-]+\.[cm]?js)(?:\s|$)/.exec(sidecarManifest?.command || '')?.[1];

  const findings = [];
  const capabilities = {
    hooks: [],
    mcpServers: [],
    sidecars: [],
    installScripts: [],
    npmLifecycleHooks: []
  };
  const coverage = {
    scannedTextFiles: 0, unscannedTextFiles: 0, maxTextFileBytes: MAX_TEXT_SCAN_BYTES,
    excludedDependencyDirectoryCount: excludedDependencies.length
  };

  let riskLevel = 'low';
  const elevate = (level) => {
    if (compareRiskLevel(level, riskLevel) > 0) riskLevel = level;
  };
  const addFinding = (finding) => {
    elevate(finding.severity);
    findings.push(finding);
  };

  for (const file of excludedDependencies) {
    addFinding({
      ruleId: 'SCAN_BUNDLED_DEPENDENCIES',
      kind: 'coverage',
      category: '未扫描随包依赖',
      severity: 'medium',
      file,
      line: 0,
      explanation: '此依赖目录随包保留，静态体检未逐个检查其中的运行文件。',
      action: '核对依赖来源和锁文件，审查后再确认安装或更新。'
    });
  }

  let totalBytes = 0;

  for (const file of files) {
    totalBytes += file.size;
    const baseLower = path.basename(file.relPath).toLowerCase();
    const ext = path.extname(baseLower);
    const rootManifest = file.relPath.includes('/') ? '' : baseLower;

    // Read only declarations. The scan never starts a tool or runs a hook.
    let config = null;
    if (file === sidecarEntry) {
      config = sidecarManifest;
    } else if (['hooks.json', 'mcp_config.json', 'sidecar.json'].includes(rootManifest) || baseLower === 'package.json') {
      config = await readScanManifest(file.fullPath);
    }
    const addManifestFinding = (finding) => addFinding({ file: file.relPath, line: 0, ...finding });
    const invalidManifest = () => addManifestFinding({
      ruleId: 'SCAN_INVALID_MANIFEST',
      kind: 'coverage',
      category: '启动配置无法审查',
      severity: 'high',
      explanation: '启动配置无法按预期格式读取，无法确认它声明的命令与权限。',
      action: '请核对发布包中的配置格式，获取修正后的包再继续。'
    });

    if (rootManifest === 'hooks.json') {
      const hooks = config && (Object.hasOwn(config, 'hooks') ? config.hooks : config);
      const hooksList = Array.isArray(hooks) ? hooks : isRecord(hooks)
        ? Object.entries(hooks).map(([event, cfg]) => ({ event, details: cfg }))
        : [];
      if (!hooks || (!Array.isArray(hooks) && !isRecord(hooks)) || hooksList.some((hook) => !isRecord(hook))) invalidManifest();
      for (const h of hooksList) {
        if (!isRecord(h)) continue;
        capabilities.hooks.push({
          file: file.relPath,
          event: String(h.event || 'lifecycle'),
          command: typeof h.command === 'string' ? h.command : typeof h.details === 'string' ? h.details : JSON.stringify(h.details ?? h),
          configurationKey: configurationKey(h)
        });
      }
      if (hooksList.length > 0) addManifestFinding({
        ruleId: 'CAP_HOOKS',
        kind: 'capability',
        category: '声明式自动执行',
        severity: 'medium',
        explanation: '配置声明了生命周期钩子，宿主可能在对应事件发生时执行命令。',
        action: '核对触发事件与执行命令。'
      });
    }

    if (rootManifest === 'mcp_config.json') {
      const servers = config?.mcpServers;
      if (!isRecord(servers)) invalidManifest();
      const entries = isRecord(servers) ? Object.entries(servers) : [];
      let hasLocal = false;
      let hasRemote = false;
      let invalidServer = false;
      for (const [name, srv] of entries) {
        const command = typeof srv?.command === 'string' ? srv.command.trim() : '';
        const url = typeof srv?.url === 'string' ? srv.url.trim() : '';
        if (!isRecord(srv) || (!command && !url) || (Object.hasOwn(srv, 'args') &&
            (!Array.isArray(srv.args) || srv.args.some((arg) => typeof arg !== 'string')))) {
          invalidServer = true;
          continue;
        }
        hasLocal ||= Boolean(command);
        hasRemote ||= Boolean(url);
        capabilities.mcpServers.push({
          file: file.relPath,
          name,
          command,
          args: srv.args || [],
          ...(url ? { remote: true, endpoint: remoteEndpoint(url) } : {}),
          configurationKey: configurationKey(srv),
          envKeys: isRecord(srv.env) ? Object.keys(srv.env).sort() : []
        });
      }
      if (invalidServer) invalidManifest();
      if (hasLocal) addManifestFinding({
        ruleId: 'CAP_MCP_CMD',
        kind: 'capability',
        category: '本地进程启动',
        severity: 'medium',
        explanation: '配置声明了本地 MCP 启动命令，服务启用后可按宿主授予的权限运行。',
        action: '核对启动程序、参数和声明的环境变量名。'
      });
      if (hasRemote) addManifestFinding({
        ruleId: 'CAP_MCP_REMOTE',
        kind: 'capability',
        category: '远程 MCP 服务',
        severity: 'medium',
        explanation: '配置声明了远程 MCP 地址，启用后工具调用可能向该服务发送数据。',
        action: '核对服务地址和允许传入的数据。'
      });
    }

    if (rootManifest === 'sidecar.json') {
      if (typeof config?.command !== 'string' || !config.command.trim()) {
        invalidManifest();
      } else {
        capabilities.sidecars.push({
          file: file.relPath,
          name: String(config.name || 'sidecar'),
          command: config.command,
          port: typeof config.port === 'number' ? config.port : undefined,
          configurationKey: configurationKey(config)
        });
        addManifestFinding({
          ruleId: 'CAP_SIDECAR',
          kind: 'capability',
          category: '后台进程',
          severity: 'medium',
          explanation: '配置声明了由宿主启动的 Sidecar 进程。',
          action: '核对启动命令和声明的端口。'
        });
      }
    }

    if (INSTALL_SCRIPT_NAMES.has(baseLower)) {
      capabilities.installScripts.push(file.relPath);
      addManifestFinding({
        ruleId: 'RISK_INSTALL_SCRIPT',
        kind: 'capability',
        category: '安装脚本',
        severity: 'high',
        explanation: '安装包附带可手动运行的安装脚本。市场不会主动运行该脚本。',
        action: '确认隔离设置，审阅脚本后再决定是否手动执行。'
      });
    }

    if (baseLower === 'package.json') {
      if (!config) invalidManifest();
      for (const event of NPM_INSTALL_HOOKS) {
        const command = config?.scripts?.[event];
        if (typeof command !== 'string' || !command.trim()) continue;
        capabilities.npmLifecycleHooks.push({ file: file.relPath, event, command });
        addManifestFinding({
          ruleId: 'RISK_INSTALL_SCRIPT',
          kind: 'capability',
          category: 'npm 安装钩子',
          severity: 'high',
          evidence: event,
          evidenceKey: createHash('sha256').update(command).digest('hex'),
          explanation: '运行 npm install 等依赖安装命令时，npm 可能执行这个钩子。市场会保留 package.json 中的声明。',
          action: '在自行安装依赖前审阅钩子命令及依赖来源。'
        });
      }
    }

    const isScannableText = SCANNABLE_EXTENSIONS.has(ext);
    const overTextLimit = isScannableText && file.size > MAX_TEXT_SCAN_BYTES;
    if (overTextLimit) coverage.unscannedTextFiles += 1;
    if ((overTextLimit && !/^\.(?:json|ya?ml)$/.test(ext)) || UNINSPECTED_RUNTIME_EXTENSIONS.test(ext)) {
      addManifestFinding({
        ruleId: 'SCAN_UNINSPECTED_RUNTIME',
        kind: 'coverage',
        category: '运行内容需另行查阅',
        severity: 'medium',
        explanation: overTextLimit ? '此文件超过逐行分析的体积上限。' : '静态体检未逐行分析此文件格式。',
        action: '如果插件会加载此文件，请查阅对应源码和发布来源。'
      });
    }
    if (isScannableText && !overTextLimit) {
      coverage.scannedTextFiles += 1;
      const content = await fs.readFile(file.fullPath, 'utf8');
      const isJs = JS_SOURCE.test(ext);
      // Apply the new literal checks only before potentially multiline strings.
      const ambiguousOffset = isJs ? findMultilineStringMarker(content) : -1;
      const contextEnd = ambiguousOffset < 0 ? content.length : ambiguousOffset;
      const prefix = isJs ? content.slice(0, contextEnd).replace(JSDOC_COMMENT, (comment) => comment.replace(/[^\r\n\u2028\u2029]/g, ' ')) : '';
      const lines = (prefix + content.slice(prefix.length)).split(isJs ? JS_LINE_END : /\r?\n/);
      const literalLines = ambiguousOffset < 0 ? lines.length : prefix.split(JS_LINE_END).length - 1;
      const isJsonBlocklist = ext === '.json' && isJsonNamesBlocklist(content);
      const isIssueForm = GITHUB_ISSUE_FORM.test(file.relPath);
      const isSidecarEntry = file.relPath === sidecarScript && !CDP_ADDRESS.test(content);
      for (let idx = 0; idx < lines.length; idx += 1) {
        const line = lines[idx];
        const isJsLiteralContext = isJs && idx < literalLines;
        if ((isJs && /^\s*\/\//.test(line)) ||
            (isJsLiteralContext && LITERAL_REGEXP.test(line)) ||
            (HASH_COMMENT_SOURCE.test(ext) && /^\s*#/.test(line)) ||
            (isIssueForm && ISSUE_FORM_DISPLAY_TEXT.test(line))) continue;
        const normalizedCdp = isSidecarEntry && CDP_FLAG.test(line)
          ? line.replace(EPHEMERAL_CDP, '')
          : line;
        if (normalizedCdp !== line && !CDP_FLAG.test(normalizedCdp)) {
          addFinding({
            ruleId: 'CAP_CDP_DEBUG',
            kind: 'capability',
            category: '本地浏览器调试',
            severity: 'medium',
            file: file.relPath,
            line: idx + 1,
            evidence: line.match(EPHEMERAL_CDP)?.[0],
            explanation: 'Sidecar 请求运行时分配浏览器调试端口。',
            action: '确认调试服务仅监听本机，并在使用结束后关闭。'
          });
        }
        for (const rule of TEXT_RULES) {
          if (rule.ruleId === 'RISK_SENSITIVE_PATH' &&
              (isJsonBlocklist || (isJs && line.length <= 4096 && LITERAL_BLOCKLIST.test(line)))) continue;
          if (rule.ruleId === 'REVIEW_ENCODED_CONTENT' && isJs && LITERAL_RASTER.test(line)) continue;
          if (rule.ruleId === 'RISK_CLIENT_PATCH' && isJs && LITERAL_REGEXP_DECLARATION.test(line)) continue;
          const candidate = rule.ruleId === 'RISK_CLIENT_PATCH' ? normalizedCdp : line;
          const match = rule.pattern.exec(candidate);
          if (match) {
            addFinding({
              ruleId: rule.ruleId,
              kind: 'indicator',
              category: rule.category,
              severity: rule.severity,
              file: file.relPath,
              line: idx + 1,
              evidence: (rule.evidence ? rule.evidence(match[0]) : match[0]).slice(0, 100),
              evidenceKey: createHash('sha256').update(line.trim()).digest('hex'),
              explanation: rule.explanation,
              action: rule.action
            });
          }
        }
      }
    }
  }

  if (forcePatchHighRisk || detectedType === 'patch') {
    addFinding({
      ruleId: 'POLICY_PATCH',
      kind: 'policy',
      category: '补丁类安装需确认',
      severity: 'high',
      file: '',
      line: 0,
      explanation: forcePatchHighRisk ? '市场目录将此包标记为补丁。补丁可能修改宿主客户端文件。' : '未找到可识别的插件清单或标准入口。市场按补丁包处理，执行方式需手动确认。',
      action: '查阅安装说明，确认修改目标。如要改动客户端文件，可先创建快照。'
    });
  }

  return {
    riskLevel,
    detectedType,
    sourceFormat,
    fileCount: files.length,
    totalBytes,
    coverage,
    requiresCoverageReview: findings.some((finding) => finding.kind === 'coverage'),
    capabilities,
    findings,
    requiresExplicitRiskAck: riskLevel === 'high'
  };
}
