import fs from 'node:fs/promises';
import { compareRiskLevel, parseGitHubUrl } from '../../shared/src/index.mjs';
import { getCatalog } from './catalog.mjs';
import { fetchWithFallback } from './network.mjs';
import { hasConfirmedAdoptedSource, isAdoptedRecord, loadInstalledState, loadSettings } from './state.mjs';
import { isMarketExtension, isUpdateSkipped, OFFICIAL_MARKET_REPOSITORY, updateTargetKey, updateDirection, needsDirectionReview } from './update-policy.mjs';
import { installationFingerprint, withUpdateResults } from './update-results.mjs';

export { OFFICIAL_MARKET_REPOSITORY };

export async function checkOfficialMarketRelease({
  fetchImpl, signal, manifestPath = new URL('../plugin.json', import.meta.url), requireAvailable = false
} = {}) {
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const installedVersion = manifest.version;
  if (typeof installedVersion !== 'string' || !installedVersion.trim()) {
    throw new Error('Installed AGY Market manifest has no version');
  }
  const releases = 'https://github.com/' + OFFICIAL_MARKET_REPOSITORY + '/releases';
  try {
    const { data } = await fetchWithFallback('https://api.github.com/repos/' + OFFICIAL_MARKET_REPOSITORY + '/releases?per_page=20', {
      expect: 'json', directOnly: true, timeoutMs: 8000, maxBytes: 1024 * 1024,
      headers: { 'Cache-Control': 'no-cache' }, fetchImpl, signal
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
    signal?.throwIfAborted();
    console.warn('[agy-market:updates] Official release check unavailable:', error.message);
    if (requireAvailable) throw error;
    return { status: 'unavailable', installedVersion, latestVersion: '', releaseUrl: releases };
  }
}

function githubRepoApi(owner, repo) {
  const validSegment = (value) => /^[a-z\d_.-]+$/i.test(value) && value !== '.' && value !== '..';
  if (!validSegment(owner) || !validSegment(repo)) throw new Error('Invalid GitHub repository identifier');
  return `https://api.github.com/repos/${owner}/${repo}`;
}

export async function fetchWhatChanged(owner, repo, {
  branch = 'main', currentCommitSha = '', targetCommitSha = '', targetTag = '', token = '', fetchImpl, signal
} = {}) {
  const headers = { Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const api = githubRepoApi(owner, repo);
  const request = { expect: 'json', timeoutMs: 8000, directOnly: true, maxBytes: 4 * 1024 * 1024, headers, fetchImpl, signal };

  const fullSha = /^[a-f0-9]{40}$/;
  const warnings = [];
  try {
    let target = targetCommitSha;
    if (target && !fullSha.test(target)) throw new Error('Invalid changelog target commit');
    if (currentCommitSha && !fullSha.test(currentCommitSha)) throw new Error('Invalid changelog base commit');
    if (!target) {
      const { data } = await fetchWithFallback(`${api}/commits/${encodeURIComponent(branch)}`, request);
      if (!fullSha.test(data?.sha || '')) throw new Error('Changelog target did not resolve to an immutable commit');
      target = data.sha;
    }
    if (currentCommitSha === target) {
      return { source: 'commits', title: '已是目标提交', summary: '', targetCommitSha: target, currentCommitSha };
    }
    // A release may describe another branch or an older stable version. Only use
    // its notes after resolving that exact tag to the package being installed.
    if (targetTag) {
      try {
        const { data: release } = await fetchWithFallback(`${api}/releases/tags/${encodeURIComponent(targetTag)}`, request);
        if (release?.tag_name !== targetTag || release.draft !== false) throw new Error('Release metadata does not match the requested tag');
        const { data: tagged } = await fetchWithFallback(`${api}/commits/${encodeURIComponent(targetTag)}`, request);
        if (tagged?.sha !== target) throw new Error('Release tag does not point to the update target');
        return { source: 'release', title: String(release.name || targetTag).slice(0, 200),
          summary: String(release.body || '').slice(0, 1200), targetCommitSha: target, targetTag };
      } catch (error) {
        signal?.throwIfAborted();
        if (error.httpStatus !== 404) {
          warnings.push(error.message);
          console.warn('[agy-market:updates] Target release notes unavailable:', { target, targetTag, error: error.message });
        }
      }
    }
    const url = currentCommitSha
      ? `${api}/compare/${currentCommitSha}...${target}?per_page=10`
      : `${api}/commits?sha=${target}&per_page=10`;
    const { data } = await fetchWithFallback(url, request);
    const commits = currentCommitSha ? data?.commits : data;
    if (!Array.isArray(commits) || commits.some((commit) => !fullSha.test(commit?.sha || '') || typeof commit.commit?.message !== 'string') ||
        (currentCommitSha && (data.base_commit?.sha !== currentCommitSha || !['ahead', 'behind', 'diverged', 'identical'].includes(data.status))) ||
        (!currentCommitSha && commits[0]?.sha !== target)) throw new Error('Unexpected target commit history');
    const total = currentCommitSha ? data.total_commits : commits.length;
    if (!Number.isSafeInteger(total) || total < commits.length) throw new Error('Unexpected commit range size');
    return {
      source: currentCommitSha ? 'compare' : 'commits',
      history: currentCommitSha ? data.status : undefined,
      title: currentCommitSha ? `${currentCommitSha.slice(0, 7)} → ${target.slice(0, 7)}（${total} 条提交）` : `目标 ${target.slice(0, 7)} 的最近提交`,
      summary: commits.slice(0, 10).map((commit) => `- ${commit.sha.slice(0, 7)} ${commit.commit.message.split('\n')[0].slice(0, 200)}`).join('\n'),
      targetCommitSha: target, currentCommitSha, truncated: total > 10, warning: warnings.join('; ')
    };
  } catch (error) {
    signal?.throwIfAborted();
    console.warn('[agy-market:updates] Target changelog unavailable:', { owner, repo, currentCommitSha, targetCommitSha, error: error.message });
    return { source: 'unavailable', title: '目标更新说明暂不可用', summary: error.message, error: error.message, currentCommitSha, targetCommitSha };
  }
}

function updateFailureStage(error) {
  if (error.retryAt) return 'rate-limit';
  const code = error.cause?.code || error.code || '';
  if (/DNS lookup/i.test(error.message) || ['ENOTFOUND', 'EAI_AGAIN'].includes(code)) return 'dns';
  if (error.httpStatus || code.startsWith('AGY_RESPONSE_')) return 'response';
  if (/JSON|commit SHA|Content-Type/i.test(error.message)) return 'validation';
  if (/^E(CONN|HOST|NET|PIPE|TIMEDOUT)|^UND_ERR_CONNECT/.test(code) || /fetch failed/i.test(error.message)) return 'connection';
  return 'check';
}

export function checkUpdates(options = {}) {
  return withUpdateResults((entries, limit) => checkUpdateRecords(options, entries, limit));
}

async function checkUpdateRecords({ ids = null, includeChangelog = false, refreshCatalog = false, fetchImpl }, entries, limit) {
  const state = await loadInstalledState();
  const settings = await loadSettings();
  let catalogResult = await getCatalog({ preferLocal: true, fetchImpl });
  if (refreshCatalog && !limit.retryAt && fetchImpl !== null && (catalogResult.isStale || catalogResult.source === 'bundled-seed')) {
    catalogResult = await getCatalog({ forceRefresh: true, fetchImpl });
  }
  const { catalog } = catalogResult;
  const catalogMap = new Map(catalog.items.map((item) => [item.id, item]));

  const inventory = Object.values(state.records || {}).filter(r => !isMarketExtension(r) && (!ids || ids.includes(r.id)));
  const coverage = new Map(inventory.map(record => [record.id, {
    id: record.id, installationFingerprint: installationFingerprint(record),
    status: isAdoptedRecord(record) && !hasConfirmedAdoptedSource(record) ? 'unconfirmed' : 'unavailable'
  }]));
  const records = inventory.filter(record => coverage.get(record.id).status !== 'unconfirmed');

  const updates = new Array(records.length);
  const failures = new Array(records.length);
  const fingerprints = records.map(installationFingerprint);
  let failedCount = 0;
  const fullSha = /^[a-f0-9]{40}$/;
  const releaseVersion = /^v?\d+\.\d+\.\d+(?:[-+][\da-z.+-]+)?$/i;
  const deadline = Date.now() + 16000;
  const branchRequests = new Map();
  let nextRecord = 0;
  const headers = settings.githubToken ? { Authorization: `Bearer ${settings.githubToken}` } : {};

  function branchHead(repo, branch) {
    const url = `${githubRepoApi(repo.owner, repo.name)}/commits/${encodeURIComponent(branch)}`;
    if (!branchRequests.has(url)) {
      const timeoutMs = Math.min(8000, deadline - Date.now());
      if (limit.retryAt) throw Object.assign(new Error('GitHub 请求限流'), { retryAt: limit.retryAt });
      if (timeoutMs <= 0) throw new Error('GitHub update check timed out');
      branchRequests.set(url, fetchWithFallback(url, {
        expect: 'json', timeoutMs, directOnly: true, maxBytes: 1024 * 1024, headers, fetchImpl
      }).then(({ data }) => {
        if (!fullSha.test(data?.sha || '')) throw new Error('GitHub did not return a full commit SHA');
        return data;
      }).catch((error) => {
        if (error.retryAt && (!limit.retryAt || error.retryAt > limit.retryAt)) limit.retryAt = error.retryAt;
        throw error;
      }));
    }
    return branchRequests.get(url);
  }

  async function checkRecord(rec) {
    const adopted = isAdoptedRecord(rec);
    const catalogItem = catalogMap.get(adopted ? rec.source.catalogId : rec.id);
    const sameSource = catalogItem && (!rec.source?.repoUrl || (
      catalogItem.repo.url.toLowerCase() === rec.source.repoUrl.toLowerCase() &&
      (catalogItem.repo.subdir || '') === (rec.source.subdir || '') &&
      (catalogItem.repo.defaultBranch || 'main') === (rec.source.branch || 'main')
    ));
    const remote = sameSource ? catalogItem : null;
    const repoUrl = rec.source?.repoUrl || remote?.repo.url || '';
    const branch = rec.source?.branch || remote?.repo.defaultBranch || 'main';
    const subdir = rec.source?.subdir ?? remote?.repo.subdir ?? '';
    const currentSha = rec.source?.installedCommitSha || '';
    const currentVersion = rec.source?.installedVersion || '';
    const catalogSha = remote?.latest?.commitSha || '';
    const catalogVersion = remote?.latest?.version || '';
    const catalogDirection = updateDirection(currentVersion, catalogVersion, currentSha, catalogSha);
    const versionSuggestsUpdate = ['upgrade', 'prerelease'].includes(catalogDirection);
    const outcome = coverage.get(rec.id);
    const live = fetchImpl !== null && repoUrl && (fullSha.test(currentSha) || versionSuggestsUpdate)
      ? await branchHead(parseGitHubUrl(repoUrl), branch) : null;
    const latestSha = live?.sha || catalogSha;
    const latestVersion = !live || latestSha === catalogSha ? catalogVersion : '';
    const history = live?.parents?.some(parent => parent.sha === currentSha) ? 'ahead' : undefined;
    const direction = updateDirection(currentVersion, latestVersion, currentSha, latestSha, history);
    if (direction === 'current' || direction === 'downgrade') {
      outcome.status = direction === 'current' ? 'current' : 'local-newer';
      return null;
    }
    if (!versionSuggestsUpdate && !(fullSha.test(latestSha) && fullSha.test(currentSha))) return null;
    outcome.status = 'update';

    const prevRisk = rec.lastScanRisk || 'low';
    const nextRisk = remote?.riskHint || prevRisk;
    const nextCaps = Array.isArray(remote?.capabilities) ? remote.capabilities : [];
    const prevCaps = Array.isArray(rec.installedCapabilities) ? rec.installedCapabilities : null;
    const addedCapabilities = prevCaps ? nextCaps.filter((capability) => !prevCaps.includes(capability)) : [];
    const elevatedByCap = addedCapabilities.some((capability) => ['hooks', 'mcp', 'sidecar', 'install-script', 'patch'].includes(capability));
    const whatChanged = includeChangelog && repoUrl && fetchImpl !== null
        ? await fetchWhatChanged(parseGitHubUrl(repoUrl).owner, parseGitHubUrl(repoUrl).name, {
          branch, currentCommitSha: currentSha, targetCommitSha: latestSha,
          targetTag: !subdir && latestSha === catalogSha ? remote?.latest?.tag || '' : '',
          token: settings.githubToken, fetchImpl
        })
      : live
        ? { source: 'commits', title: `目标提交 ${latestSha.slice(0, 7)}`, summary: String(live.commit?.message || '').slice(0, 1200), targetCommitSha: latestSha }
        : { source: 'deferred', title: '', summary: '' };
    return {
      id: rec.id, name: remote?.displayName?.['zh-CN'] || remote?.name || rec.installDirName,
      installationFingerprint: installationFingerprint(rec),
      direction, directionReview: needsDirectionReview(direction),
      currentVersion: currentVersion || currentSha.slice(0, 7),
      latestVersion: releaseVersion.test(latestVersion) ? latestVersion : latestSha.slice(0, 7),
      targetKey: updateTargetKey({ repoUrl, branch, subdir }, latestSha, latestVersion),
      riskEscalated: compareRiskLevel(nextRisk, prevRisk) > 0 || elevatedByCap,
      previousRisk: prevRisk, latestRiskHint: nextRisk, riskDelta: `${prevRisk} -> ${nextRisk}`,
      latestCapabilities: nextCaps, addedCapabilities, whatChanged, repoUrl,
      source: live ? 'github-api' : 'catalog'
    };
  }

  await Promise.all(Array.from({ length: Math.min(4, records.length) }, async () => {
    while (nextRecord < records.length) {
      const index = nextRecord++;
      const record = records[index];
      const fingerprint = fingerprints[index];
      if (entries.get(record.id)?.fingerprint !== fingerprint) entries.delete(record.id);
      try {
        updates[index] = await checkRecord(record);
        if (coverage.get(record.id).status !== 'unavailable') {
          const checkedAt = new Date().toISOString();
          coverage.get(record.id).lastSuccessAt = checkedAt;
          entries.set(record.id, { fingerprint, checkedAt, update: updates[index] });
        }
      } catch (error) {
        coverage.get(record.id).status = 'failed';
        failedCount += 1;
        const last = entries.get(record.id);
        failures[index] = {
          id: record.id, name: record.installDirName || record.id,
          installationFingerprint: fingerprint,
          error: error.message, stage: updateFailureStage(error), retryAt: error.retryAt,
          lastSuccessAt: last?.checkedAt || '', retainedUpdate: Boolean(last?.update)
        };
        if (last?.update) updates[index] = { ...last.update, checkFailed: true, lastConfirmedAt: last.checkedAt };
        console.warn('[agy-market:updates] Version lookup failed', record.id, {
          reason: error.message, retainedUpdate: Boolean(last?.update), lastSuccessAt: last?.checkedAt || ''
        });
      }
    }
  }));
  if (failedCount > 4) console.warn('[agy-market:updates] Failed version lookups:', failedCount);
  const current = (await loadInstalledState()).records || {};
  const stillInstalled = (index) => fingerprints[index] === installationFingerprint(current[records[index].id]);
  const found = updates.filter((item, index) => item && stillInstalled(index));
  const failedChecks = failures.filter((item, index) => item && stillInstalled(index));
  const skipped = await Promise.all(found.map((item) => isUpdateSkipped(item.id, item.targetKey)));
  const available = found.filter((_, index) => !skipped[index]);
  const { concurrencyLimit, safeQueue, pausedForReview } = planBatchUpdates(available);
  return {
    checkedAt: new Date().toISOString(),
    coverage: [...coverage.values()].filter(row => row.installationFingerprint === installationFingerprint(current[row.id])),
    checkedCount: records.filter((_, i) => stillInstalled(i)).length,
    failedCount: failedChecks.length,
    failedChecks,
    catalogWarning: catalogResult.staleWarning || '',
    updateCount: available.length,
    updates: available,
    skippedUpdates: found.filter((_, index) => skipped[index]),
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
    const versions = updateDirection(item.currentVersion, item.latestVersion);
    const directionReview = item.directionReview || (item.direction ?? versions) !== 'upgrade' ||
      versions === 'downgrade' || versions === 'prerelease';
    if (item.checkFailed || directionReview || item.riskEscalated || item.latestRiskHint === 'high') {
      pausedForReview.push({
        ...item,
        pauseReason: item.checkFailed ? '本次检查失败，保留上次结果；重新检查成功后才可批量更新' : directionReview
          ? '版本方向或提交关系需单独确认' : item.riskEscalated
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
