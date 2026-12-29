import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteJson, getMarketPaths, loadInstalledState, readJsonSafe } from './state.mjs';
import { MARKET_UPDATE_DIR } from './market-update-worker.mjs';

export const OFFICIAL_MARKET_REPOSITORY = 'YunzhouLi-hub/agy-market';
const OFFICIAL_REPO_URL = ('https://github.com/' + OFFICIAL_MARKET_REPOSITORY).toLowerCase();

export function isSharedSkill(item, paths) {
  return item.sourceLocation === '.agents/skills' || Boolean(item.targetPath && paths.agentsSkillsDir &&
    path.relative(paths.agentsSkillsDir, path.dirname(item.targetPath)) === '');
}

export function isUpdateRecord(item, paths) {
  if (!item || isMarketExtension(item) || isSharedSkill(item, paths)) return false;
  return !item.targetPath || !paths.geminiPluginsDir ||
    path.relative(path.join(paths.geminiPluginsDir, MARKET_UPDATE_DIR), item.targetPath) !== '';
}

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

export function parseRelease(value) {
  if (typeof value !== 'string' || value.length > 256) return null;
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/i.exec(value);
  if (!match) return null;
  const prerelease = match[4]?.split('.') || [];
  if (prerelease.some(id => !id || /^0\d+$/.test(id)) || match[5]?.split('.').includes('')) return null;
  return { core: match.slice(1, 4), prerelease };
}

function compareIdentifiers(left, right) {
  if (left === right) return 0;
  const numericLeft = /^\d+$/.test(left);
  const numericRight = /^\d+$/.test(right);
  if (numericLeft !== numericRight) return numericLeft ? -1 : 1;
  if (numericLeft && left.length !== right.length) return left.length - right.length;
  return left < right ? -1 : 1;
}

function compareReleases(target, local) {
  for (let i = 0; i < 3; i++) {
    const order = compareIdentifiers(target.core[i], local.core[i]);
    if (order) return order;
  }
  const a = target.prerelease;
  const b = local.prerelease;
  if (!a.length || !b.length) return b.length - a.length;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const order = compareIdentifiers(a[i], b[i]);
    if (order) return order;
  }
  return a.length - b.length;
}

export function updateDirection(currentVersion, targetVersion, currentSha, targetSha, history) {
  const local = parseRelease(currentVersion);
  const target = parseRelease(targetVersion);
  const comparable = /^[a-f0-9]{40}$/.test(currentSha) && /^[a-f0-9]{40}$/.test(targetSha);
  if (comparable && currentSha === targetSha) return 'current';
  if (history === 'behind') return 'downgrade';
  if (history === 'diverged') return 'diverged';
  if (local && target) {
    const order = compareReleases(target, local);
    if (order < 0) return 'downgrade';
    if (!order) return comparable ? 'revision' : 'current';
    if (!local.prerelease.length && target.prerelease.length) return 'prerelease';
    if (!comparable || history === 'ahead') return 'upgrade';
  }
  if (comparable && history === 'ahead' && !currentVersion && !targetVersion) return 'upgrade';
  return 'unknown';
}

export function needsDirectionReview(direction) {
  return !['current', 'upgrade'].includes(direction);
}
