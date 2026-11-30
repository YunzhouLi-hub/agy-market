import fs from 'node:fs/promises';
import path from 'node:path';
import { compareRiskLevel } from '../../shared/src/index.mjs';

const SCANNABLE_EXTENSIONS = new Set([
  '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd',
  '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts',
  '.py', '.json', '.yaml', '.yml'
]);

const INSTALL_SCRIPT_NAMES = new Set([
  'install.sh', 'install.ps1', 'install.bat', 'install.cmd', 'setup.sh', 'setup.ps1'
]);

const JS_SOURCE = /^(?:\.[cm]?[jt]s)$/;
const HASH_COMMENT_SOURCE = /^\.(?:sh|bash|zsh|ps1|py|ya?ml)$/;
const BLOCKED_NAMES_KEYS = /^(?:blocked(?:_?names)?|block_?list|deny_?list)$/i;
const LITERAL_BLOCKLIST = /^\s*(?:const|let)\s+(?:blocked(?:_?names)?|block_?list|deny_?list)\s*=\s*new Set\(\[\s*(?:(?:'[^'\\]*'|"[^"\\]*")\s*(?:,\s*|(?=\])))+\]\);?\s*$/i;
const LITERAL_RASTER = /^\s*(?:const|let)\s+[\w$]+\s*=\s*(['"])data:image\/(?:png|jpeg|gif|webp|avif);base64,[a-z0-9+/]+={0,2}\1;?\s*$/i;
const LITERAL_REGEXP = /^\s*(?:const|let)\s+[\w$]+\s*=\s*\/(?:\\.|[^/\\])+\/[dgimsuvy]*;?\s*$/;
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

const TEXT_RULES = [
  {
    ruleId: 'RISK_SENSITIVE_PATH',
    category: '敏感凭据路径',
    severity: 'high',
    pattern: /(~\/\.ssh|~\/\.aws|~\/\.gemini\/config\/config\.json|id_rsa|id_ed25519|Keychain|Credential\s*Manager|Login\s*Data|Cookies\.sqlite)/i,
    explanation: '脚本中引用了本机敏感凭据、钥匙串或宿主核心配置文件（config.json）路径'
  },
  {
    ruleId: 'RISK_CLIENT_PATCH',
    category: '客户端篡改/注入',
    severity: 'high',
    pattern: /(resources[\\/]+app|app\.asar|--remote-debugging-address|--remote-debugging-port|cdp\s*inject|electron.*asar)/i,
    explanation: '试图修改 Antigravity 客户端程序文件或注入运行时代码'
  },
  {
    ruleId: 'RISK_PIPE_EXEC',
    category: '远程下载即执行',
    severity: 'high',
    pattern: /(curl\s+[^|\n]*\|\s*(sh|bash|zsh)|wget\s+[^|\n]*\|\s*(sh|bash)|iwr\s+[^|\n]*\|\s*iex|Invoke-Expression)/i,
    explanation: '存在从远程拉取脚本并直接执行的指令，无法在安装前审阅实际代码'
  },
  {
    ruleId: 'RISK_OBFUSCATION',
    category: '代码混淆特征',
    severity: 'high',
    pattern: /(eval\s*\(\s*(atob|Buffer\.from)|new\s+Function\s*\(|[A-Za-z0-9+/=]{500,})/,
    explanation: '存在混淆或动态解码执行代码，难以确认实际运行行为'
  },
  {
    ruleId: 'RISK_SUSPICIOUS_NET',
    category: '可疑外连',
    severity: 'high',
    pattern: /(https?:\/\/(?!127\.0\.0\.1|localhost|0\.0\.0\.0)(?:\d{1,3}\.){3}\d{1,3}|discord\.com\/api\/webhooks|webhook\.site)/i,
    explanation: '存在向硬编码裸 IP 或第三方 Webhook 外传数据的可疑逻辑'
  }
];

async function walkFiles(rootDir, currentDir = rootDir, acc = []) {
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(rootDir, full, acc);
    } else if (entry.isFile()) {
      const stat = await fs.stat(full);
      acc.push({
        fullPath: full,
        relPath: path.relative(rootDir, full).replace(/\\/g, '/'),
        size: stat.size
      });
    }
  }
  return acc;
}

async function readJsonFileSafe(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export async function detectExtensionStructure(dirPath) {
  const exists = async (rel) => {
    try {
      await fs.access(path.join(dirPath, rel));
      return true;
    } catch {
      return false;
    }
  };

  if (await exists('plugin.json')) {
    return { detectedType: 'plugin', sourceFormat: 'antigravity' };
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

export async function scanDirectory(dirPath, { forcePatchHighRisk = false } = {}) {
  const files = await walkFiles(dirPath);
  const { detectedType, sourceFormat } = await detectExtensionStructure(dirPath);
  const sidecarEntry = files.find((file) => file.relPath === 'sidecar.json');
  const sidecarManifest = sidecarEntry ? await readJsonFileSafe(sidecarEntry.fullPath) : null;
  const sidecarScript = /^node\s+(?:\.\/)?([\w./-]+\.[cm]?js)(?:\s|$)/.exec(sidecarManifest?.command || '')?.[1];

  const findings = [];
  const capabilities = {
    hooks: [],
    mcpServers: [],
    sidecars: [],
    installScripts: []
  };

  let riskLevel = 'low';
  const elevate = (level) => {
    if (compareRiskLevel(level, riskLevel) > 0) riskLevel = level;
  };

  let totalBytes = 0;

  for (const file of files) {
    totalBytes += file.size;
    const baseLower = path.basename(file.relPath).toLowerCase();
    const ext = path.extname(baseLower);

    // Declarative capability inspection
    if (baseLower === 'hooks.json') {
      elevate('medium');
      const data = await readJsonFileSafe(file.fullPath);
      const hooksList = Array.isArray(data?.hooks)
        ? data.hooks
        : Object.entries(data?.hooks || data || {}).map(([event, cfg]) => ({
            event,
            command: typeof cfg === 'string' ? cfg : JSON.stringify(cfg).slice(0, 140)
          }));
      for (const h of hooksList) {
        capabilities.hooks.push({
          event: String(h.event || 'lifecycle'),
          command: String(h.command || '')
        });
      }
      findings.push({
        ruleId: 'CAP_HOOKS',
        category: '声明式自动执行',
        severity: 'medium',
        file: file.relPath,
        line: 1,
        snippet: `hooks.json (${capabilities.hooks.length} 条钩子)`,
        explanation: '包含生命周期钩子，会在对话或工具调用前后自动运行本地脚本'
      });
    }

    if (baseLower === 'mcp_config.json') {
      elevate('medium');
      const data = await readJsonFileSafe(file.fullPath);
      const servers = data?.mcpServers || {};
      for (const [name, srv] of Object.entries(servers)) {
        capabilities.mcpServers.push({
          name,
          command: String(srv?.command || ''),
          args: Array.isArray(srv?.args) ? srv.args.map(String) : []
        });
      }
      findings.push({
        ruleId: 'CAP_MCP_CMD',
        category: '本地进程启动',
        severity: 'medium',
        file: file.relPath,
        line: 1,
        snippet: Object.keys(servers).join(', ') || 'mcp_config.json',
        explanation: '会启动本地 MCP 进程，请在下方核对完整启动命令与参数'
      });
    }

    if (baseLower === 'sidecar.json') {
      elevate('medium');
      const data = await readJsonFileSafe(file.fullPath);
      capabilities.sidecars.push({
        name: String(data?.name || 'sidecar'),
        command: String(data?.command || ''),
        port: typeof data?.port === 'number' ? data.port : undefined
      });
      findings.push({
        ruleId: 'CAP_SIDECAR',
        category: '常驻后台进程',
        severity: 'medium',
        file: file.relPath,
        line: 1,
        snippet: String(data?.command || 'sidecar.json'),
        explanation: '会运行后台 Sidecar 服务或自定义面板进程'
      });
    }

    if (INSTALL_SCRIPT_NAMES.has(baseLower)) {
      elevate('high');
      capabilities.installScripts.push(file.relPath);
      findings.push({
        ruleId: 'RISK_INSTALL_SCRIPT',
        category: '安装脚本',
        severity: 'high',
        file: file.relPath,
        line: 1,
        snippet: file.relPath,
        explanation: '包含独立安装脚本，市场不会自动执行，需您审阅后手动决定'
      });
    }

    if (baseLower === 'package.json') {
      const pkg = await readJsonFileSafe(file.fullPath);
      if (pkg?.scripts?.postinstall || pkg?.scripts?.preinstall) {
        elevate('high');
        capabilities.installScripts.push(`${file.relPath}#postinstall`);
        findings.push({
          ruleId: 'RISK_INSTALL_SCRIPT',
          category: '安装脚本',
          severity: 'high',
          file: file.relPath,
          line: 1,
          snippet: pkg.scripts.postinstall || pkg.scripts.preinstall,
          explanation: 'package.json 包含 preinstall/postinstall 自动执行钩子'
        });
      }
    }

    // Text line-by-line rule scanning (skip files > 2 MiB to stay fast)
    if (SCANNABLE_EXTENSIONS.has(ext) && file.size <= 2 * 1024 * 1024) {
      const content = await fs.readFile(file.fullPath, 'utf8');
      const lines = content.split(/\r?\n/);
      const isJsonBlocklist = ext === '.json' && isJsonNamesBlocklist(content);
      const isSidecarEntry = file.relPath === sidecarScript && !/--remote-debugging-address\b/i.test(content);
      for (let idx = 0; idx < lines.length; idx += 1) {
        const line = lines[idx];
        if ((JS_SOURCE.test(ext) && /^\s*\/\//.test(line)) ||
            (HASH_COMMENT_SOURCE.test(ext) && /^\s*#/.test(line))) continue;
        const normalizedCdp = isSidecarEntry && CDP_FLAG.test(line)
          ? line.replace(EPHEMERAL_CDP, '')
          : line;
        if (normalizedCdp !== line && !CDP_FLAG.test(normalizedCdp)) {
          elevate('medium');
          findings.push({
            ruleId: 'CAP_CDP_DEBUG',
            category: '本地浏览器调试',
            severity: 'medium',
            file: file.relPath,
            line: idx + 1,
            snippet: line.trim().slice(0, 140),
            explanation: 'Sidecar 请求动态调试端口，请确认调试服务仅监听本机'
          });
        }
        for (const rule of TEXT_RULES) {
          if (rule.ruleId === 'RISK_SENSITIVE_PATH' &&
              (isJsonBlocklist || (JS_SOURCE.test(ext) && line.length <= 4096 && LITERAL_BLOCKLIST.test(line)))) continue;
          if (rule.ruleId === 'RISK_OBFUSCATION' && JS_SOURCE.test(ext) && LITERAL_RASTER.test(line)) continue;
          if (rule.ruleId === 'RISK_CLIENT_PATCH' && JS_SOURCE.test(ext) && LITERAL_REGEXP.test(line)) continue;
          const candidate = rule.ruleId === 'RISK_CLIENT_PATCH' ? normalizedCdp : line;
          if (rule.pattern.test(candidate)) {
            elevate(rule.severity);
            findings.push({
              ruleId: rule.ruleId,
              category: rule.category,
              severity: rule.severity,
              file: file.relPath,
              line: idx + 1,
              snippet: line.trim().slice(0, 140),
              explanation: rule.explanation
            });
          }
        }
      }
    }
  }

  if (forcePatchHighRisk || detectedType === 'patch') {
    elevate('high');
  }

  return {
    riskLevel,
    detectedType,
    sourceFormat,
    fileCount: files.length,
    totalBytes,
    capabilities,
    findings,
    requiresExplicitRiskAck: riskLevel === 'high'
  };
}
