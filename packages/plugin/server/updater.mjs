import { compareRiskLevel, parseGitHubUrl, verifiedCatalogCommit } from '../../shared/src/index.mjs';
import { getCatalog } from './catalog.mjs';
import { fetchWithFallback } from './network.mjs';
import { getMarketPaths, hasConfirmedAdoptedSource, isAdoptedRecord, loadInstalledState } from './state.mjs';
import { isUpdateRecord, isUpdateSkipped, OFFICIAL_MARKET_REPOSITORY, parseRelease, updateTargetKey, updateDirection, needsDirectionReview } from './update-policy.mjs';
import { extractGitHubSlugFromUrl } from './plugin-manifest.mjs';
import { localManifest, remoteManifest } from './update-manifest.mjs';
import { installationFingerprint, withUpdateResults } from './update-results.mjs';

export { OFFICIAL_MARKET_REPOSITORY };

export { checkOfficialMarketRelease } from './market-release.mjs';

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
  return withUpdateResults((entries, limit, settings) => checkUpdateRecords(options, entries, limit, settings));
}

async function checkUpdateRecords({ ids = null, includeChangelog = false, refreshCatalog = false, fetchImpl, scheduled = false }, entries, limit, settings) {
  const state = await loadInstalledState();
  let catalogResult = await getCatalog({ preferLocal: true, fetchImpl });
  if (refreshCatalog && !limit.retryAt && fetchImpl !== null && (catalogResult.isStale || catalogResult.source === 'bundled-seed')) {
    catalogResult = await getCatalog({ forceRefresh: true, fetchImpl });
  }
  const { catalog } = catalogResult;
  const catalogMap = new Map(catalog.items.map((item) => [item.id, item]));

  const paths = getMarketPaths();
  const inventory = Object.values(state.records || {}).filter(r => isUpdateRecord(r, paths) && (!ids || ids.includes(r.id)));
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
  const manifestRequests = new Map();
  let nextRecord = 0;
  const headers = settings.githubToken ? { Authorization: `Bearer ${settings.githubToken}` } : {};

  function observeQuota(quota) {
    if (!quota) return;
    const prev = limit.quota;
    if (prev && (Date.parse(prev.resetAt) > Date.parse(quota.resetAt) ||
        prev.resetAt === quota.resetAt && prev.remaining < quota.remaining)) return;
    limit.quota = quota;
    if (!quota.remaining && Date.parse(quota.resetAt) > Date.now() &&
        !(Date.parse(limit.retryAt) >= Date.parse(quota.resetAt))) limit.retryAt = quota.resetAt;
  }

  function branchHead(repo, branch) {
    const url = `${githubRepoApi(repo.owner, repo.name)}/commits/${encodeURIComponent(branch)}`;
    const key = JSON.stringify([repo.owner.toLowerCase(), repo.name.toLowerCase(), branch]);
    if (!branchRequests.has(key)) {
      const timeoutMs = Math.min(8000, deadline - Date.now());
      if (limit.retryAt) throw Object.assign(new Error('GitHub 请求限流'), { retryAt: limit.retryAt });
      if (timeoutMs <= 0) throw new Error('GitHub update check timed out');
      branchRequests.set(key, fetchWithFallback(url, {
        expect: 'json', timeoutMs, directOnly: true, maxBytes: 1024 * 1024, headers, fetchImpl
      }).then(({ data, githubQuota }) => {
        observeQuota(githubQuota);
        if (!fullSha.test(data?.sha || '')) throw new Error('GitHub did not return a full commit SHA');
        return data;
      }).catch((error) => {
        observeQuota(error.githubQuota);
        if (error.retryAt && (!limit.retryAt || error.retryAt > limit.retryAt)) limit.retryAt = error.retryAt;
        throw error;
      }));
    }
    return branchRequests.get(key);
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
    const outcome = coverage.get(rec.id);
    const missing = reason => {
      outcome.reason = reason;
      return null;
    };
    const slug = extractGitHubSlugFromUrl(repoUrl);
    const local = !fullSha.test(currentSha) && slug ? await localManifest(rec, paths, slug) : null;
    if (local?.reason) return missing(local.reason);
    const currentVersion = local ? local.version : rec.source?.installedVersion || '';
    const catalogSha = remote?.latest?.commitSha || '';
    const catalogVersion = remote?.latest?.version || '';
    const verifiedAge = Date.now() - Date.parse(remote?.verifiedInstall?.checkedAt);
    const recentlyVerified = scheduled && !catalogResult.isStale && verifiedAge >= 0 && verifiedAge < 15 * 60_000 &&
      currentSha && verifiedCatalogCommit(remote) === currentSha;
    const useManifest = local && !parseRelease(catalogVersion) && fetchImpl !== null;
    if (local && !currentVersion) return missing('local-version');
    if (local) outcome.currentVersion = currentVersion;
    const manifest = useManifest ? await remoteManifest({ slug, branch, subdir, deadline, fetchImpl, requests: manifestRequests }) : null;
    if (manifest?.reason) return missing(manifest.reason);
    if (manifest && !manifest.declared && (!manifest.name || manifest.name !== local.name)) return missing('source-mismatch');
    const catalogUpgrade = ['upgrade', 'prerelease'].includes(updateDirection(currentVersion, catalogVersion));
    const live = fetchImpl !== null && repoUrl && (fullSha.test(currentSha) || catalogUpgrade) && !recentlyVerified
      ? await branchHead(parseGitHubUrl(repoUrl), branch) : null;
    const latestSha = manifest ? '' : live?.sha || catalogSha;
    const latestVersion = manifest ? manifest.version : !live || latestSha === catalogSha ? catalogVersion : '';
    const history = live?.parents?.some(parent => parent.sha === currentSha) ? 'ahead' : undefined;
    const direction = updateDirection(currentVersion, latestVersion, currentSha, latestSha, history);
    if (manifest) {
      outcome.latestVersion = latestVersion;
      outcome.manifestChanged = manifest.file !== local.file || manifest.name !== local.name;
    }
    if (direction === 'current' || direction === 'downgrade') {
      outcome.status = direction === 'current' ? 'current' : 'local-newer';
      return null;
    }
    if (!catalogUpgrade && !['upgrade', 'prerelease'].includes(direction) && !(fullSha.test(latestSha) && fullSha.test(currentSha))) {
      return missing(parseRelease(currentVersion) ? 'remote-version' : 'local-version');
    }
    outcome.status = 'update';

    const prevRisk = rec.lastScanRisk || 'low';
    const nextRisk = remote?.riskHint || prevRisk;
    const nextCaps = Array.isArray(remote?.capabilities) ? remote.capabilities : [];
    const prevCaps = Array.isArray(rec.installedCapabilities) ? rec.installedCapabilities : null;
    const addedCapabilities = prevCaps ? nextCaps.filter((capability) => !prevCaps.includes(capability)) : [];
    const elevatedByCap = addedCapabilities.some((capability) => ['hooks', 'mcp', 'sidecar', 'install-script', 'patch'].includes(capability));
    const whatChanged = includeChangelog && repoUrl && fullSha.test(latestSha) && fetchImpl !== null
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
      direction, directionReview: Boolean(manifest) || needsDirectionReview(direction),
      ...(outcome.manifestChanged && { manifestChanged: true }),
      currentVersion: currentVersion || currentSha.slice(0, 7),
      latestVersion: releaseVersion.test(latestVersion) ? latestVersion : latestSha.slice(0, 7),
      targetKey: updateTargetKey({ repoUrl, branch, subdir }, latestSha, latestVersion),
      riskEscalated: compareRiskLevel(nextRisk, prevRisk) > 0 || elevatedByCap,
      previousRisk: prevRisk, latestRiskHint: nextRisk, riskDelta: `${prevRisk} -> ${nextRisk}`,
      latestCapabilities: nextCaps, addedCapabilities, whatChanged, repoUrl,
      source: manifest ? 'github-manifest' : live ? 'github-api' : 'catalog'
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
          reason: error.message, retryAt: error.retryAt, remaining: limit.quota?.remaining,
          retainedUpdate: Boolean(last?.update), lastSuccessAt: last?.checkedAt || ''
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
    ...(limit.quota && { githubQuota: limit.quota }),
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
