import { compareRiskLevel } from '../../shared/src/index.mjs';
import { getCatalog } from './catalog.mjs';
import { fetchWithFallback } from './network.mjs';
import { loadInstalledState, loadSettings } from './state.mjs';

export async function fetchWhatChanged(owner, repo, { branch = 'main', token = '', fetchImpl } = {}) {
  const headers = { Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    const { data } = await fetchWithFallback(
      `https://api.github.com/repos/${owner}/${repo}/releases/latest`,
      { expect: 'json', timeoutMs: 8000, headers, fetchImpl }
    );
    if (data?.body || data?.name) {
      return {
        source: 'release',
        title: data.name || data.tag_name || '',
        summary: String(data.body || '').slice(0, 1200)
      };
    }
  } catch {
    // fallback to recent commits
  }

  try {
    const { data } = await fetchWithFallback(
      `https://api.github.com/repos/${owner}/${repo}/commits?sha=${encodeURIComponent(branch)}&per_page=10`,
      { expect: 'json', timeoutMs: 8000, headers, fetchImpl }
    );
    if (Array.isArray(data)) {
      return {
        source: 'commits',
        title: `最近 ${data.length} 条提交`,
        summary: data
          .map((c) => `- ${String(c.sha || '').slice(0, 7)} ${String(c.commit?.message || '').split('\n')[0]}`)
          .join('\n')
      };
    }
  } catch {
    // offline fallback
  }

  return { source: 'none', title: '', summary: '' };
}

export async function checkUpdates({ ids = null, includeChangelog = false, fetchImpl } = {}) {
  const state = await loadInstalledState();
  const settings = await loadSettings();
  const { catalog } = await getCatalog({ forceRefresh: false, preferLocal: true, fetchImpl });
  const catalogMap = new Map(catalog.items.map((item) => [item.id, item]));

  const records = Object.values(state.records || {}).filter(
    (r) => !ids || ids.includes(r.id)
  );

  const updates = [];
  for (const rec of records) {
    const remote = catalogMap.get(rec.id);
    if (remote) {
      const latestSha = remote.latest?.commitSha || '';
      const latestVersion = remote.latest?.version || '';
      const currentSha = rec.source?.installedCommitSha || '';
      const currentVersion = rec.source?.installedVersion || '';
      const isAdoptedGeneric = ['local', 'main', 'master', ''].includes(currentVersion);
      const hasSemanticRemoteVer = Boolean(latestVersion && !['main', 'master', 'local'].includes(latestVersion));
      const hasUpdate = Boolean(
        (latestSha && currentSha && latestSha !== currentSha) ||
          (!isAdoptedGeneric && latestVersion && latestVersion !== currentVersion) ||
          (rec.adoptedAt && !currentSha && hasSemanticRemoteVer)
      );
      if (hasUpdate) {
        const whatChanged = includeChangelog
          ? await fetchWhatChanged(remote.repo.owner, remote.repo.name, {
              branch: remote.repo.defaultBranch || 'main',
              token: settings.githubToken,
              fetchImpl
            })
          : { source: 'deferred', title: '', summary: '' };

        const prevRisk = rec.lastScanRisk || 'low';
        const nextRisk = remote.riskHint || 'medium';
        const prevCaps = Array.isArray(rec.installedCapabilities) ? rec.installedCapabilities : null;
        const nextCaps = Array.isArray(remote.capabilities) ? remote.capabilities : [];
        const addedCapabilities = prevCaps ? nextCaps.filter((c) => !prevCaps.includes(c)) : [];
        const elevatedByCap = addedCapabilities.some((c) => ['hooks', 'mcp', 'sidecar', 'install-script', 'patch'].includes(c));
        updates.push({
          id: rec.id,
          name: remote.displayName?.['zh-CN'] || remote.name,
          currentVersion: rec.source?.installedVersion || currentSha.slice(0, 7),
          latestVersion: latestVersion || latestSha.slice(0, 7),
          riskEscalated: compareRiskLevel(nextRisk, prevRisk) > 0 || elevatedByCap,
          previousRisk: prevRisk,
          latestRiskHint: nextRisk,
          riskDelta: `${prevRisk} -> ${nextRisk}`,
          latestCapabilities: nextCaps,
          addedCapabilities,
          whatChanged,
          repoUrl: remote.repo.url,
          source: 'catalog'
        });
      }
      continue;
    }

    // Sideloaded repo: query GitHub commits API only if URL present
    const repoUrl = rec.source?.repoUrl || '';
    const m = repoUrl.match(/github\.com\/([^/]+)\/([^/]+)/);
    if (m && fetchImpl !== null) {
      const [, owner, repo] = m;
      const headers = {};
      if (settings.githubToken) headers.Authorization = `Bearer ${settings.githubToken}`;
      try {
        const { data } = await fetchWithFallback(
          `https://api.github.com/repos/${owner}/${repo}/commits/${rec.source.branch || 'main'}`,
          { expect: 'json', timeoutMs: 8000, headers, settings, fetchImpl }
        );
        if (data?.sha && rec.source?.installedCommitSha && data.sha !== rec.source.installedCommitSha) {
          updates.push({
            id: rec.id,
            name: rec.installDirName,
            currentVersion: rec.source.installedCommitSha.slice(0, 7),
            latestVersion: data.sha.slice(0, 7),
            whatChanged: {
              source: 'commits',
              title: '最新提交',
              summary: data.commit?.message || ''
            },
            riskEscalated: false,
            previousRisk: rec.lastScanRisk || 'low',
            latestRiskHint: rec.lastScanRisk || 'low',
            repoUrl,
            source: 'github-api'
          });
        }
      } catch {
        // Ignore offline/rate-limit failure per item
      }
    }
  }

  return {
    checkedAt: new Date().toISOString(),
    checkedCount: records.length,
    updateCount: updates.length,
    updates
  };
}

/**
 * Splits a list of updates into safe auto-queue vs paused-for-manual-review whenever risk escalates.
 */
export function planBatchUpdates(updates = []) {
  const safeQueue = [];
  const pausedForReview = [];
  for (const item of updates) {
    if (item.riskEscalated || item.latestRiskHint === 'high') {
      pausedForReview.push({
        ...item,
        pauseReason: item.riskEscalated
          ? `风险等级上升（${item.previousRisk} → ${item.latestRiskHint}），已自动暂停等待人工确认`
          : '高风险扩展不参与静默批量更新，需人工确认'
      });
    } else {
      safeQueue.push(item);
    }
  }
  return {
    concurrencyLimit: 2,
    safeQueue,
    pausedForReview
  };
}
