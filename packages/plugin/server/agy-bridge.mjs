import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { getMarketPaths, loadInstalledState } from './state.mjs';

const execFileAsync = promisify(execFile);

/**
 * Strictly read-only bridge to Antigravity host.
 * NEVER reads-and-rewrites ~/.gemini/config/config.json.
 */
export async function probeAgyCli() {
  try {
    const { stdout } = await execFileAsync('agy', ['--version'], { timeout: 3000 });
    return { available: true, version: stdout.trim() };
  } catch {
    return { available: false, version: '' };
  }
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

async function scanReadOnlyDir(dirPath, type) {
  const items = [];
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(dirPath, entry.name);
      let displayName = entry.name;
      let version = '';
      try {
        const manifest = JSON.parse(await fs.readFile(path.join(fullPath, 'plugin.json'), 'utf8'));
        displayName = manifest.displayName || manifest.name || entry.name;
        version = manifest.version || '';
      } catch {
        // non-plugin or missing plugin.json
      }
      items.push({
        installDirName: entry.name,
        targetPath: fullPath,
        type,
        displayName,
        version
      });
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return items;
}

export async function listInstalledExtensions() {
  const p = getMarketPaths();
  const state = await loadInstalledState();
  const managedByPath = new Map();
  for (const record of Object.values(state.records || {})) {
    managedByPath.set(path.resolve(record.targetPath), record);
  }

  const [plugins, skills, sidecars, patches] = await Promise.all([
    scanReadOnlyDir(p.geminiPluginsDir, 'plugin'),
    scanReadOnlyDir(p.geminiSkillsDir, 'skill'),
    scanReadOnlyDir(p.geminiSidecarsDir, 'sidecar'),
    scanReadOnlyDir(p.patchesDir, 'patch')
  ]);

  const diskItems = [...plugins, ...skills, ...sidecars, ...patches];
  const merged = [];
  const seenPaths = new Set();

  for (const diskItem of diskItems) {
    const resolved = path.resolve(diskItem.targetPath);
    seenPaths.add(resolved);
    const managed = managedByPath.get(resolved);
    if (managed) {
      merged.push({
        ...managed,
        managed: true,
        existsOnDisk: true,
        displayName: diskItem.displayName
      });
    } else {
      merged.push({
        id: `external__${diskItem.type}__${diskItem.installDirName}`,
        installDirName: diskItem.installDirName,
        targetPath: diskItem.targetPath,
        type: diskItem.type,
        displayName: diskItem.displayName,
        version: diskItem.version,
        managed: false,
        existsOnDisk: true
      });
    }
  }

  for (const [resolved, record] of managedByPath.entries()) {
    if (!seenPaths.has(resolved)) {
      merged.push({
        ...record,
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
      message: '独立 Skill 已安装完成，下一轮对话即可自动生效。',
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
      mode: 'cli-validated',
      validated: validation.valid,
      validationOutput: validation.output,
      customizationUri,
      message: validation.valid
        ? `已通过 agy plugin validate 校验。可打开 ${customizationUri} 启用，或重启 Antigravity 生效。`
        : `插件已落盘，但 agy plugin validate 返回提示：${validation.output}`
    };
  }

  return {
    mode: 'customization-uri',
    customizationUri,
    message: `插件已落盘至 ${targetPath}。请在 Antigravity 中打开 ${customizationUri} 启用，或重启客户端生效。`
  };
}
