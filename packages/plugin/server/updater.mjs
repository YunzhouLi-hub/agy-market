import fs from 'node:fs/promises';
import { compareRiskLevel } from '../../shared/src/index.mjs';
import { getCatalog } from './catalog.mjs';
import { fetchWithFallback } from './network.mjs';
import { hasConfirmedAdoptedSource, isAdoptedRecord, loadInstalledState, loadSettings } from './state.mjs';

export const OFFICIAL_MARKET_REPOSITORY = 'YunzhouLi-hub/agy-market';

export async function checkOfficialMarketRelease({ fetchImpl } = {}) {
  const manifest = JSON.parse(await fs.readFile(new URL('../plugin.json', import.meta.url), 'utf8'));
  const installedVersion = manifest.version;
  if (typeof installedVersion !== 'string' || !installedVersion.trim()) {
    throw new Error('Installed AGY Market manifest has no version');
  }
  const releases = 'https://github.com/' + OFFICIAL_MARKET_REPOSITORY + '/releases';
  try {
    const { data } = await fetchWithFallback('https://api.github.com/repos/' + OFFICIAL_MARKET_REPOSITORY + '/releases?per_page=20', {
      expect: 'json', directOnly: true, timeoutMs: 8000, maxBytes: 1024 * 1024, fetchImpl
    });
    if (!Array.isArray(data)) throw new Error('Unexpected AGY Market release metadata');
    const compareVersions = new Intl.Collator('en', { numeric: true }).compare;
    let latestVersion = '';
    for (const release of data) {
      const match = typeof release?.tag_name === 'string' && /^v(\d+\.\d+\.\d+)$/.exec(release.tag_name);
      if (!match || release.draft !== false || release.prerelease !== false || !Array.isArray(release.assets)) continue;
      const names = release.assets.map((asset) => asset?.name);
      if (!names.includes('agy-market-' + release.tag_name + '.zip') || !names.includes('sha256sums.txt')) continue;
      if (!latestVersion || compareVersions(match[1], latestVersion) > 0) latestVersion = match[1];
    }
    if (!latestVersion) throw new Error('No AGY Market release with a standalone package and checksum');
    const order = compareVersions(installedVersion, latestVersion);
    const status = order < 0 ? 'update-available' : order > 0 ? 'ahead' : 'up-to-date';
    return { status, installedVersion, latestVersion, releaseUrl: releases + '/tag/v' + latestVersion };
  } catch (error) {
    console.warn('[agy-market:updates] Official release check unavailable:', error.message);
    return { status: 'unavailable', installedVersion, latestVersion: '', releaseUrl: releases };
  }
}

function githubRepoApi(owner, repo) {
  const validSegment = (value) => /^[a-z\d_.-]+$/i.test(value) && value !== '.' && value !== '..';
  if (!validSegment(owner) || !validSegment(repo)) throw new Error('Invalid GitHub repository identifier');
  return `https://api.github.com/repos/${owner}/${repo}`;
}

export async function fetchWhatChanged(owner, repo, { branch = 'main', token = '', fetchImpl } = {}) {
  const headers = { Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const api = githubRepoApi(owner, repo);
  const request = { expect: 'json', timeoutMs: 8000, directOnly: true, maxBytes: 4 * 1024 * 1024, headers, fetchImpl };

  try {
    const { data } = await fetchWithFallback(`${api}/releases/latest`, request);
    if (data?.body || data?.name) {
      return {
        source: 'release',
        title: data.name || data.tag_name || '',
        summary: String(data.body || '').slice(0, 1200)
      };
    }
  } catch (error) {
    if (error.httpStatus !== 404) console.warn(`[agy-market:updates] Latest release lookup failed: ${error.message}`);
  }

  try {
    const { data } = await fetchWithFallback(
      `${api}/commits?sha=${encodeURIComponent(branch)}&per_page=10`,
      request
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
  } catch (error) {
    console.warn(`[agy-market:updates] Recent commits lookup failed: ${error.message}`);
  }

  return { source: 'none', title: '', summary: '' };
}

export async function checkUpdates({ ids = null, includeChangelog = false, fetchImpl } = {}) {
  const state = await loadInstalledState();
  const settings = await loadSettings();
  const { catalog } = await getCatalog({ forceRefresh: false, preferLocal: true, fetchImpl });
  const catalogMap = new Map(catalog.items.map((item) => [item.id, item]));

  const records = Object.values(state.records || {}).filter(
    (r) => (!ids || ids.includes(r.id)) && (!isAdoptedRecord(r) || hasConfirmedAdoptedSource(r))
  );

  const updates = [];
  for (const rec of records) {
    const adopted = isAdoptedRecord(rec);
    const catalogItem = catalogMap.get(adopted ? rec.source.catalogId : rec.id);
    const remote = !adopted || (catalogItem?.repo?.url?.toLowerCase() === rec.source.repoUrl.toLowerCase() &&
        (catalogItem.repo.subdir || '') === rec.source.subdir &&
        (catalogItem.repo.defaultBranch || 'main') === rec.source.branch) ? catalogItem : null;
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
          `${githubRepoApi(owner, repo)}/commits/${encodeURIComponent(rec.source.branch || 'main')}`,
          { expect: 'json', timeoutMs: 8000, directOnly: true, maxBytes: 4 * 1024 * 1024, headers, fetchImpl }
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
      } catch (error) {
        console.warn(`[agy-market:updates] Sideload version lookup failed: ${error.message}`);
      }
    }
  }

  const { concurrencyLimit, safeQueue, pausedForReview } = planBatchUpdates(updates);
  return {
    checkedAt: new Date().toISOString(),
    checkedCount: records.length,
    updateCount: updates.length,
    updates,
    batchPlan: {
      concurrencyLimit,
      safeIds: safeQueue.map((item) => item.id),
      pausedCount: pausedForReview.length
    }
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
