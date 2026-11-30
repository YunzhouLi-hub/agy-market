import fs from 'node:fs/promises';
import path from 'node:path';
import { sanitizeDirName } from '../../shared/src/index.mjs';

async function fileExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Converts Claude Code (.claude-plugin/plugin.json) or Gemini Extension (gemini-extension.json)
 * packages in-place inside the temporary staging directory before committing to Antigravity.
 */
export async function convertIfNeeded(stagingDir, sourceFormat) {
  if (sourceFormat === 'antigravity' || sourceFormat === 'skill-md' || sourceFormat === 'patch-script') {
    return null;
  }

  const converted = [];
  const incompatible = [];

  if (sourceFormat === 'claude-plugin') {
    const claudeManifestPath = path.join(stagingDir, '.claude-plugin', 'plugin.json');
    const cursorManifestPath = path.join(stagingDir, '.cursor-plugin', 'plugin.json');
    const useCursor = !(await fileExists(claudeManifestPath)) && (await fileExists(cursorManifestPath));
    const manifestPath = useCursor ? cursorManifestPath : claudeManifestPath;
    const raw = JSON.parse(await fs.readFile(manifestPath, 'utf8'));

    const pluginJson = {
      name: sanitizeDirName(raw.name || (useCursor ? 'converted-cursor-plugin' : 'converted-claude-plugin')),
      displayName: raw.displayName || raw.name || (useCursor ? 'Converted Cursor Plugin' : 'Converted Claude Plugin'),
      version: raw.version || '0.1.0',
      description: raw.description || (useCursor ? 'Converted from Cursor plugin' : 'Converted from Claude Code plugin'),
      author: typeof raw.author === 'string' ? raw.author : raw.author?.name || 'community',
      convertedFrom: useCursor ? 'cursor-plugin' : 'claude-plugin'
    };
    await fs.writeFile(
      path.join(stagingDir, 'plugin.json'),
      JSON.stringify(pluginJson, null, 2) + '\n',
      'utf8'
    );
    converted.push(
      useCursor
        ? '已将 .cursor-plugin/plugin.json 映射生成标准 plugin.json'
        : '已将 .claude-plugin/plugin.json 映射生成标准 plugin.json'
    );

    // Move hooks/hooks.json -> hooks.json if present
    const nestedHooks = path.join(stagingDir, 'hooks', 'hooks.json');
    const rootHooks = path.join(stagingDir, 'hooks.json');
    if ((await fileExists(nestedHooks)) && !(await fileExists(rootHooks))) {
      const hooksData = await fs.readFile(nestedHooks, 'utf8');
      await fs.writeFile(rootHooks, hooksData, 'utf8');
      converted.push('已将 hooks/hooks.json 提升至插件根目录 hooks.json');
      incompatible.push('Claude 专属生命周期事件名（如 PreToolUse/PostToolUse 专有字段）需在 Antigravity 中核对兼容性');
    }

    // Map .mcp.json -> mcp_config.json if present
    const claudeMcp = path.join(stagingDir, '.mcp.json');
    const agyMcp = path.join(stagingDir, 'mcp_config.json');
    if ((await fileExists(claudeMcp)) && !(await fileExists(agyMcp))) {
      const mcpRaw = await fs.readFile(claudeMcp, 'utf8');
      const normalized = mcpRaw.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, '${PLUGIN_ROOT}');
      await fs.writeFile(agyMcp, normalized, 'utf8');
      converted.push('已将 .mcp.json 转换为 mcp_config.json 并将 ${CLAUDE_PLUGIN_ROOT} 替换为 ${PLUGIN_ROOT}');
    }

    return { sourceFormat, converted, incompatible };
  }

  if (sourceFormat === 'gemini-extension') {
    const extManifestPath = path.join(stagingDir, 'gemini-extension.json');
    const raw = JSON.parse(await fs.readFile(extManifestPath, 'utf8'));

    const pluginJson = {
      name: sanitizeDirName(raw.name || 'converted-gemini-ext'),
      displayName: raw.displayName || raw.name || 'Converted Gemini Extension',
      version: raw.version || '0.1.0',
      description: raw.description || 'Converted from Gemini Extension',
      convertedFrom: 'gemini-extension'
    };
    await fs.writeFile(
      path.join(stagingDir, 'plugin.json'),
      JSON.stringify(pluginJson, null, 2) + '\n',
      'utf8'
    );
    converted.push('已将 gemini-extension.json 映射生成标准 plugin.json');

    if (raw.mcpServers && typeof raw.mcpServers === 'object') {
      const mcpJson = JSON.stringify({ mcpServers: raw.mcpServers }, null, 2)
        .replace(/\$\{extensionPath\}/g, '${PLUGIN_ROOT}');
      await fs.writeFile(path.join(stagingDir, 'mcp_config.json'), mcpJson + '\n', 'utf8');
      converted.push('已提取 mcpServers 生成 mcp_config.json 并替换 ${extensionPath} 为 ${PLUGIN_ROOT}');
    }

    if (raw.contextFileName) {
      incompatible.push(`Gemini CLI 专属字段 contextFileName (${raw.contextFileName}) 未自动挂载，请在需要时手动引用`);
    }

    return { sourceFormat, converted, incompatible };
  }

  if (sourceFormat === 'mcp-repo') {
    const pkgPath = path.join(stagingDir, 'package.json');
    const pyprojectPath = path.join(stagingDir, 'pyproject.toml');

    if (await fileExists(pkgPath)) {
      const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
      const rawName = String(pkg.name || 'converted-mcp-server').replace(/^@[^/]+\//, '');
      const cleanName = sanitizeDirName(rawName);
      const binEntry = typeof pkg.bin === 'string'
        ? pkg.bin
        : pkg.bin && typeof pkg.bin === 'object'
          ? Object.values(pkg.bin)[0]
          : '';
      const entry = String(binEntry || pkg.main || 'index.js').replace(/^\.\//, '');

      await fs.writeFile(
        path.join(stagingDir, 'plugin.json'),
        JSON.stringify(
          {
            name: cleanName,
            displayName: pkg.displayName || pkg.name || cleanName,
            version: pkg.version || '0.1.0',
            description: pkg.description || 'Adapted Node.js MCP Server',
            convertedFrom: 'mcp-repo'
          },
          null,
          2
        ) + '\n',
        'utf8'
      );
      converted.push('已从 package.json 提取元数据生成标准 plugin.json');

      const mcpJson = {
        mcpServers: {
          [cleanName]: {
            command: 'node',
            args: [`\${PLUGIN_ROOT}/${entry}`]
          }
        }
      };
      await fs.writeFile(path.join(stagingDir, 'mcp_config.json'), JSON.stringify(mcpJson, null, 2) + '\n', 'utf8');
      converted.push(`已生成 mcp_config.json（启动入口：${entry}）`);
      incompatible.push('独立 Node.js MCP 仓库可能需要先在插件目录安装依赖（npm install / 构建），并按 README 补充 API Key 环境变量');
      return { sourceFormat, converted, incompatible };
    }

    if (await fileExists(pyprojectPath)) {
      const pyText = await fs.readFile(pyprojectPath, 'utf8');
      const pyName = pyText.match(/^\s*name\s*=\s*["']([^"']+)["']/m)?.[1] || 'converted-python-mcp';
      const pyVer = pyText.match(/^\s*version\s*=\s*["']([^"']+)["']/m)?.[1] || '0.1.0';
      const pyDesc = pyText.match(/^\s*description\s*=\s*["']([^"']+)["']/m)?.[1] || 'Adapted Python MCP Server';
      const scriptName = pyText.match(/\[project\.scripts\][\s\S]*?^\s*([A-Za-z0-9_.-]+)\s*=/m)?.[1] || pyName;
      const cleanName = sanitizeDirName(pyName);

      await fs.writeFile(
        path.join(stagingDir, 'plugin.json'),
        JSON.stringify(
          {
            name: cleanName,
            displayName: pyName,
            version: pyVer,
            description: pyDesc,
            convertedFrom: 'mcp-repo'
          },
          null,
          2
        ) + '\n',
        'utf8'
      );
      converted.push('已从 pyproject.toml 提取元数据生成标准 plugin.json');

      const mcpJson = {
        mcpServers: {
          [cleanName]: {
            command: 'uv',
            args: ['--directory', '${PLUGIN_ROOT}', 'run', scriptName]
          }
        }
      };
      await fs.writeFile(path.join(stagingDir, 'mcp_config.json'), JSON.stringify(mcpJson, null, 2) + '\n', 'utf8');
      converted.push(`已生成 mcp_config.json（uv 启动脚本：${scriptName}）`);
      incompatible.push('独立 Python MCP 仓库依赖本机 uv / Python 环境，使用前请按 README 核对环境变量');
      return { sourceFormat, converted, incompatible };
    }
  }

  return null;
}
