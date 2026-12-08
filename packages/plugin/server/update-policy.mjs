import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteJson, getMarketPaths, loadInstalledState, readJsonSafe } from './state.mjs';

export const OFFICIAL_MARKET_REPOSITORY = 'YunzhouLi-hub/agy-market';
const OFFICIAL_REPO_URL = ('https://github.com/' + OFFICIAL_MARKET_REPOSITORY).toLowerCase();

export function isMarketExtension(item) {
  const name = item.installDirName || item.name || '';
  return item.isSelfHost === true || /^agy-market(?:-(?:e2e|qa|dev)(?:-\d{8})?)?$/i.test(name) ||
    [item.source?.repoUrl, item.detectedRepoUrl].some((url) =>
      String(url || '').toLowerCase().replace(/\/$/, '').replace(/\.git$/, '') === OFFICIAL_REPO_URL
    );
}

export function updateTargetKey({ repoUrl, branch, subdir }, commitSha, version) {
  const revision = /^[a-f0-9]{40}$/.test(commitSha || '') ? ['commit', commitSha] : ['version', version];
  if (!revision[1]) return '';
  return crypto.createHash('sha256').update(JSON.stringify([
    String(repoUrl || '').toLowerCase().replace(/\/$/, '').replace(/\.git$/, ''),
    branch || 'main', subdir || '', ...revision
  ])).digest('hex');
}

function skipFile(id, targetKey, { root = getMarketPaths().root } = {}) {
  const key = crypto.createHash('sha256').update(JSON.stringify([id, targetKey])).digest('hex');
  return path.join(root, 'update-skips', key + '.json');
}

export async function isUpdateSkipped(id, targetKey, options) {
  return Boolean(targetKey) && (await readJsonSafe(skipFile(id, targetKey, options), null))?.targetKey === targetKey;
}

export async function setUpdateSkipped({ id, targetKey, skip }) {
  if (typeof id !== 'string' || !id || id.length > 200 ||
      typeof targetKey !== 'string' || !/^[a-f0-9]{64}$/.test(targetKey) || typeof skip !== 'boolean') {
    throw new Error('更新目标无效，请重新检查更新');
  }
  const { records } = await loadInstalledState();
  if (!Object.hasOwn(records || {}, id) || isMarketExtension(records[id])) {
    throw new Error('扩展未纳管或使用独立版本检查');
  }
  const file = skipFile(id, targetKey);
  if (skip) {
    await atomicWriteJson(file, { targetKey });
  } else {
    await fs.rm(file, { force: true });
  }
  return { id, targetKey, skipped: await isUpdateSkipped(id, targetKey) };
}
