import { compareRiskLevel } from '../../shared/src/index.mjs';
import { getCatalog } from './catalog.mjs';
import { fetchWithFallback } from './network.mjs';
import { loadInstalledState, loadSettings } from './state.mjs';

export async function checkUpdates({ ids = null, fetchImpl } = {}) {
  const state = await loadInstalledState();
  const settings = await loadSettings();
  const { catalog } = await getCatalog({ forceRefresh: false, fetchImpl });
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
      const hasUpdate = Boolean(
        (latestSha && currentSha && latestSha !== currentSha) ||
          (latestVersion && rec.source?.installedVersion && latestVersion !== rec.source.installedVersion)
      );
      if (hasUpdate) {
        updates.push({
          id: rec.id,
          name: remote.displayName?.['zh-CN'] || remote.name,
          currentVersion: rec.source?.installedVersion || currentSha.slice(0, 7),
          latestVersion: latestVersion || latestSha.slice(0, 7),
          riskEscalated: compareRiskLevel(remote.riskHint, rec.lastScanRisk || 'low') > 0,
          previousRisk: rec.lastScanRisk || 'low',
          latestRiskHint: remote.riskHint,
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
            changelog: data.commit?.message || '',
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
