import { createHash } from 'node:crypto';
import { atomicWriteJson, getMarketPaths, loadInstalledState, loadSettings, readJsonSafe } from './state.mjs';
import { withStateLease } from './state-lease.mjs';

const pendingChecks = new Map();

export function quotaScope(settings) {
  return settings.githubToken ? createHash('sha256').update(settings.githubToken).digest('hex') : 'anonymous';
}

export function installationFingerprint(record) {
  if (!record) return '';
  return createHash('sha256').update(JSON.stringify([
    record.id, record.type, record.targetPath, record.source, record.installedAt, record.updatedAt,
    record.adoptedAt, record.lastUpdateJobId, record.lastScanRisk, record.installedCapabilities
  ])).digest('hex');
}

// Serialize checks per profile so an older request cannot overwrite newer results.
export async function withUpdateResults(check) {
  const { updateResultsFile } = getMarketPaths();
  const previous = pendingChecks.get(updateResultsFile);
  let unlock;
  const turn = new Promise((resolve) => { unlock = resolve; });
  pendingChecks.set(updateResultsFile, turn);
  try {
    if (previous) await previous;
    return await withStateLease('update-check', async () => {
      const saved = await readJsonSafe(updateResultsFile, { version: 1, entries: {} });
      if (saved?.version !== 1 || !saved.entries || typeof saved.entries !== 'object' || Array.isArray(saved.entries)) {
        throw new Error('更新检查记录格式无效，请检查 update-check-results.json');
      }
      const entries = new Map(Object.entries(saved.entries));
      if (saved.retryAt !== undefined && !Number.isFinite(Date.parse(saved.retryAt))) {
        throw new Error('更新检查限流时间无效，请检查 update-check-results.json');
      }
      const settings = await loadSettings();
      const scope = quotaScope(settings);
      const sameScope = (saved.scope || 'anonymous') === scope;
      const limit = {
        retryAt: sameScope && Date.parse(saved.retryAt) > Date.now() ? saved.retryAt : undefined,
        quota: sameScope && Date.parse(saved.quota?.resetAt) > Date.now() ? saved.quota : undefined
      };
      const result = await check(entries, limit, settings);
      const current = (await loadInstalledState()).records || {};
      for (const [id, entry] of entries) {
        if (entry.fingerprint !== installationFingerprint(current[id])) entries.delete(id);
      }
      await atomicWriteJson(updateResultsFile, { version: 1, entries: Object.fromEntries(entries), scope, ...limit });
      return { result, scope };
    });
  } finally {
    unlock();
    if (pendingChecks.get(updateResultsFile) === turn) pendingChecks.delete(updateResultsFile);
  }
}
