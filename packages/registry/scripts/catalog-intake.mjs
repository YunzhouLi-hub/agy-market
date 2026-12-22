#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  CATALOG_SCHEMA_VERSION, PLATFORMS, normalizeCatalogAuthorMetadata, extractCatalogReadmePreview,
  removeCatalogAliases, sanitizeDirName, validateCatalog, validateCatalogItem, verifiedCatalogCommit
} from '../../shared/src/index.mjs';
import { readPackageTree, resolvePackageCommit } from '../../plugin/server/github-package.mjs';
import { installCancel, installCommit, installPrepare } from '../../plugin/server/installer.mjs';
import { fetchWithFallback } from '../../plugin/server/network.mjs';
import { saveSettings } from '../../plugin/server/state.mjs';
import { applyCatalogMetadata, refreshCatalogMetadata, validateMetadataCache, validateRefreshState } from './catalog-metadata.mjs';
import { directJson, discoverCandidates, kinds, normalizeCandidate, plainText, readDiscoveryState, readKind } from './catalog-discovery.mjs';
import { inspectCompatibility } from './catalog-compatibility.mjs';
import { planIntake, retryDetails, observeRateLimits, intakeQueueLimit } from './catalog-throughput.mjs';
import { encodeSnapshot, readSnapshot, resumeSnapshot, saveCheckpoint } from './catalog-intake-state.mjs';

import { baselineCandidates, nextWindow, prepareQueue, queueStats, recordRound, requestReserve, reusableVerdict, ruleVersion, selectBatch } from './catalog-intake-queue.mjs';

export { discoverCandidates, normalizeCandidate };

const registry = fileURLToPath(new URL('..', import.meta.url));
const submissionDir = path.join(registry, 'submissions');
const hours = 60 * 60 * 1000;
const verificationStatuses = ['accepted', 'rejected', 'deferred', 'review-required'];

export async function loadSubmissions(dir = submissionDir) {
  const files = await fs.readdir(dir, { withFileTypes: true });
  const items = [];
  const keys = new Set();
  for (const file of files.filter((entry) => entry.name.endsWith('.json')).sort((a, b) => a.name.localeCompare(b.name))) {
    try {
      if (!file.isFile()) throw new Error('Submissions must be regular files');
      const full = path.join(dir, file.name);
      if ((await fs.stat(full)).size > 65536) throw new Error('Submission exceeds 64 KiB');
      const item = normalizeCandidate(JSON.parse(await fs.readFile(full, 'utf8')));
      if (keys.has(item.key)) throw new Error('Duplicate submission for this repository, branch and subdirectory');
      keys.add(item.key);
      items.push(item);
    } catch (error) {
      throw new Error(`${file.name}: ${error.message}`, { cause: error });
    }
  }
  return items;
}

function parsedMarker(marker, text, file) {
  if (marker === kinds.skill) {
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] || '';
    const name = /^name:\s*["']?([a-z\d][a-z\d-]{0,63})["']?\s*$/im.exec(frontmatter)?.[1];
    if (!name || !/^description:\s*\S/m.test(frontmatter)) throw new Error('SKILL.md needs valid name and description frontmatter');
    return { name };
  }
  const doc = JSON.parse(text);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error(`Invalid ${file} document`);
  if (marker === kinds.mcp) {
    const servers = Object.values(doc.mcpServers || {});
    if (!servers.length || servers.some((server) => !server || typeof server !== 'object' ||
        !(typeof server.command === 'string' && server.command.trim()) && !/^https:\/\//i.test(server.url || server.serverUrl || ''))) {
      throw new Error('MCP configuration does not declare valid servers');
    }
  } else if (!plainText(doc.name || doc.display_name, 100)) {
    throw new Error(`Missing package name in ${file}`);
  }
  return doc;
}

function deferred(error) {
  return error.httpStatus === 403 || error.httpStatus === 429 || error.httpStatus >= 500 ||
    /timeout|aborted|fetch failed|socket|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i.test(error.message);
}

export async function verifyCandidate(candidate, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Catalog verification timeout')), 120000);
  timer.unref();
  const rateLimit = observeRateLimits(options.fetchImpl);
  try {
    const result = await verifyCandidateWithSignal(candidate, { ...options, fetchImpl: rateLimit.fetchImpl, rateLimit, signal: controller.signal });
    return { ...result, remaining: rateLimit.remaining, requestLimit: rateLimit.limit, resetAt: rateLimit.resetAt };
  }
  finally { clearTimeout(timer); }
}

async function verifyCandidateWithSignal(candidate, { token, fetchImpl, signal, rateLimit, previous } = {}) {
  const { owner, name } = candidate;
  let commit;
  try {
    const repo = await directJson(`https://api.github.com/repos/${owner}/${name}`, { token, fetchImpl, signal, maxBytes: 256 * 1024 });
    if (repo.private !== false || repo.archived || repo.disabled || repo.full_name?.toLowerCase() !== `${owner}/${name}`.toLowerCase()) {
      return { status: 'rejected', reason: 'Repository must be public, active and use its canonical GitHub name' };
    }
    commit = await resolvePackageCommit({ owner, repoName: name, branch: candidate.ref || repo.default_branch }, { token, fetchImpl, signal });
    const reused = reusableVerdict(previous, candidate, commit);
    const result = reused || await inspectPackage(candidate, repo, commit, { token, fetchImpl, signal });
    return { ...result, commitSha: commit.sha, verifiedBranch: commit.branch, ruleVersion };
  } catch (error) {
    if (rateLimit.retryAt) error.retryAt = rateLimit.retryAt;
    return { status: deferred(error) ? 'deferred' : 'rejected', reason: plainText(error.message, 250),
      ...retryDetails(error), commitSha: commit?.sha };
  }
}

export function verifiedCategory(kind, data, repo) {
  if (kind === kinds.skill || kind === kinds.mcp) return 'skills-mcp';
  if ((typeof data.category === 'string' && /^(themes?|theme-patch|appearance|主题)$/i.test(data.category)) ||
      (Array.isArray(repo.topics) && repo.topics.includes('antigravity-theme'))) return 'theme-patch';
  return 'workflow';
}

async function inspectPackage(candidate, repo, commit, { token, fetchImpl, signal }) {
  const { owner, name, subdir, url } = candidate;
  const files = await readPackageTree(commit, subdir);
  const [kind, file] = readKind(files);
  if (!kind) return { status: 'rejected', reasonCode: 'unsupported-manifest', reason: 'No supported Antigravity, Claude, Cursor, Gemini, Skill, sidecar or MCP manifest' };
  const raw = `https://raw.githubusercontent.com/${owner}/${name}/${commit.sha}/${subdir ? subdir.split('/').map(encodeURIComponent).join('/') + '/' : ''}`;
  const read = async (filename) => (await fetchWithFallback(raw + filename, {
    expect: 'text', directOnly: true, timeoutMs: 8000, maxBytes: 512 * 1024, fetchImpl, signal
  })).data;
  let data = parsedMarker(kind, await read(file), file);
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-catalog-intake-'));
  const previousHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  let jobId;
  try {
    process.env.AGY_MARKET_HOME_OVERRIDE = home;
    await saveSettings({ blockInstallScripts: true, githubToken: token || '', routeOrder: ['direct'] });
    const source = `${url}/tree/${commit.sha}${subdir ? '/' + subdir.split('/').map(encodeURIComponent).join('/') : ''}`;
    const prepared = await installPrepare({ source, fetchImpl, signal, validateHostCli: false });
    jobId = prepared.jobId;
    const report = prepared.scanReport;
    if (prepared.updateComparison?.targetCommitSha !== commit.sha || prepared.detectedType !== kind.type) {
      return { status: 'rejected', reasonCode: 'installer-mismatch', reason: 'Installer does not recognize the declared package at the verified commit' };
    }
    const review = [];
    if (report.requiresExplicitRiskAck || report.riskLevel === 'high') review.push('high-risk findings');
    if (report.requiresCoverageReview) review.push('incomplete scan coverage');
    if (prepared.conversionReport?.incompatible?.length) review.push('unsupported conversion features');
    if (report.capabilities?.installScripts?.length || report.capabilities?.npmLifecycleHooks?.length) review.push('build or install scripts');
    if (review.length) return { status: 'review-required', reasonCode: 'safety-review', reason: 'Manual review: ' + review.join(', ') };
    const result = await installCommit({ jobId });
    if (!result.success || !path.resolve(result.targetPath).startsWith(home + path.sep)) throw new Error('Isolated install did not finish');
    jobId = null;
    data = parsedMarker(kind, await fs.readFile(path.join(result.targetPath, file), 'utf8'), file);
    const compatibility = await inspectCompatibility(result.targetPath, { type: kind.type, sourceManifest: file, sourceData: data });
    if (!compatibility.compatible) return { status: 'review-required', reasonCode: 'compatibility-unproven',
      reason: compatibility.reason, evidence: compatibility.evidence, commitSha: commit.sha };
    const itemName = plainText(data.name, 100) || plainText(data.display_name, 100) || (subdir ? subdir.split('/').at(-1) : name);
    const title = plainText(data.displayName, 90) || itemName.slice(0, 90);
    const description = plainText(data.description, 400) || candidate.summary.en || candidate.summary['zh-CN'] || title;
    const id = `${owner.toLowerCase()}__${sanitizeDirName(name)}${subdir ? '__' + sanitizeDirName(subdir.split('/').at(-1)) : ''}`;
    const checkedAt = new Date().toISOString();
    const repoIdentity = { owner, name, url, defaultBranch: commit.branch, ...(subdir ? { subdir } : {}) };
    const readmeFile = files.has('README.md') ? 'README.md' : kind === kinds.skill ? 'SKILL.md' : '';
    const readmePreview = readmeFile ? extractCatalogReadmePreview(
      await fs.readFile(path.join(result.targetPath, readmeFile), 'utf8'), { ...repoIdentity, defaultBranch: commit.sha }) : undefined;
    const item = {
      id, name: sanitizeDirName(itemName), ...kind,
      displayName: { en: candidate.displayName.en || title, 'zh-CN': candidate.displayName['zh-CN'] || title },
      summary: { en: candidate.summary.en || description, 'zh-CN': candidate.summary['zh-CN'] || description },
      presentationOrigin: candidate.origin,
      category: verifiedCategory(kind, data, repo),
      discoveryDomain: candidate.domain || undefined,
      repo: repoIdentity,
      ...normalizeCatalogAuthorMetadata(candidate, repoIdentity),
      ...(readmePreview ? { readmePreview } : {}),
      latest: { version: plainText(prepared.updateComparison.targetVersion, 128) || plainText(data.version, 128) || commit.branch,
        tag: '', commitSha: commit.sha, publishedAt: commit.date },
      verifiedInstall: { commitSha: commit.sha, checkedAt, compatibilityEvidence: compatibility.evidence },
      platforms: PLATFORMS,
      tags: [candidate.origin === 'dsh-market' ? 'dsh-market' : 'community', 'install-verified'],
      stats: { stars: Number.isSafeInteger(repo.stargazers_count) ? repo.stargazers_count : candidate.stars,
        forks: Number.isSafeInteger(repo.forks_count) ? repo.forks_count : 0 },
      readmeUrl: files.has('README.md') ? raw + 'README.md' : kind === kinds.skill ? raw + 'SKILL.md' : '',
      riskHint: report.riskLevel, status: 'active', featuredWeight: 52
    };
    const errors = validateCatalogItem(item);
    if (errors.length) return { status: 'rejected', reason: `Invalid catalog entry: ${errors.join('; ')}` };
    return { status: 'accepted', reasonCode: 'static-install-verified', evidence: compatibility.evidence, item };
  } finally {
    try {
      if (jobId) await installCancel(jobId);
    } finally {
      if (previousHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
      else process.env.AGY_MARKET_HOME_OVERRIDE = previousHome;
      await fs.rm(home, { recursive: true, force: true });
    }
  }
}

export function mergeCatalog(base, accepted, generatedAt = new Date().toISOString()) {
  const identity = (item) => JSON.stringify([item.repo.url.toLowerCase(), item.repo.defaultBranch || 'main', item.repo.subdir || '']);
  const items = new Map(base.items.map((item) => [item.id, item]));
  const matches = new Map(base.items.map((item) => [identity(item), item]));
  for (const item of accepted) {
    if (!verifiedCatalogCommit(item)) throw new Error(`Catalog item lacks a verified install commit: ${item.id}`);
    const known = matches.get(identity(item));
    if (verifiedCatalogCommit(known) && Date.parse(known.verifiedInstall.checkedAt) > Date.parse(item.verifiedInstall.checkedAt)) continue;
    const id = known?.id || (items.has(item.id) ? item.id + '__' + createHash('sha256').update(identity(item)).digest('hex').slice(0, 10) : item.id);
    const merged = { ...known, ...item, id };
    if (known) {
      if (known.category && item.category === 'workflow') merged.category = known.category;
      if (item.presentationOrigin !== 'submission') {
        merged.displayName = known.displayName;
        merged.summary = known.summary;
      }
      merged.tags = [...new Set([...(known.tags || []), ...(item.tags || [])])];
      merged.discoveryDomain = item.discoveryDomain || known.discoveryDomain;
      merged.featuredWeight = Math.max(known.featuredWeight || 0, item.featuredWeight || 0);
    }
    items.set(id, merged);
    matches.set(identity(item), merged);
  }
  const merged = removeCatalogAliases([...items.values()]).sort((a, b) => (b.featuredWeight || 0) - (a.featuredWeight || 0) || (b.stats?.stars || 0) - (a.stats?.stars || 0));
  const catalog = { schemaVersion: CATALOG_SCHEMA_VERSION, generatedAt, itemCount: merged.length, items: merged };
  const result = validateCatalog(catalog);
  if (!result.valid) throw new Error(`Catalog validation failed: ${result.errors.slice(0, 5).join(', ')}`);
  return catalog;
}

export async function refreshPublishedMetadata(catalog, previous, token, options = {}) {
  const result = await refreshCatalogMetadata({ items: catalog.items, token,
    previousMetadata: previous.baselineMetadata, previousState: previous.metadataRefresh, ...options });
  const updated = { ...catalog, items: applyCatalogMetadata(catalog.items, result.metadata) };
  const validation = validateCatalog(updated);
  if (!validation.valid) throw new Error(`Refreshed catalog validation failed: ${validation.errors.slice(0, 5).join('; ')}`);
  return { ...result, catalog: updated };
}

function verifyCandidateInWorker(candidate, previous) {
  const worker = new Worker(new URL('./catalog-intake-worker.mjs', import.meta.url), { workerData: { candidate, previous } });
  return new Promise((resolve, reject) => {
    let result;
    worker.once('message', (message) => { result = message; });
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code === 0 && result) resolve(result);
      else reject(new Error(`Verification worker exited with code ${code} for ${candidate.key}`));
    });
  });
}

export async function runIntake({
  submissions, discovered, previous = {}, now = Date.now(), limit, concurrency, budgetMs,
  clock = Date.now, verify = verifyCandidateInWorker, checkpoint
} = {}) {
  const queue = prepareQueue({ previous, submissions, discovered, now });
  const { known, pending, waitingSince, due } = queue;
  const throughput = planIntake({ previous, backlog: due.length, limit, concurrency, budgetMs });
  concurrency = throughput.concurrency;
  const startedAt = clock();
  if (Date.parse(previous.throughput?.retryAt) > now) {
    throughput.stopReason = previous.throughput.stopReason === 'request-budget' ? 'request-budget' : 'rate-limited';
    throughput.retryAt = previous.throughput.retryAt;
  }
  const batch = [];
  const verified = [];
  const selected = new Set();
  throughput.history = previous.throughput?.history || [];
  throughput.windows = 0;
  throughput.remaining = null;
  const failures = [];
  let next = 0;
  async function verifyBatchEntries() {
    while (next < batch.length && !failures.length) {
      if (throughput.stopReason) break;
      if (clock() - startedAt >= throughput.budgetMs) { throughput.stopReason = 'time-budget'; break; }
      const index = next++;
      const start = clock();
      const candidate = batch[index];
      let result;
      try {
        result = await verify(candidate, known.get(candidate.key));
        if (!verificationStatuses.includes(result?.status)) throw new Error(`Invalid verification result for ${candidate.key}`);
        if (result.status === 'accepted' && !verifiedCatalogCommit(result.item)) {
          throw new Error(`Verifier did not supply a valid install record for ${candidate.url}`);
        }
      } catch (error) {
        console.error('[catalog] Worker failed', candidate.key, error);
        failures.push(error);
        return;
      }
      verified[index] = { ...result, elapsedMs: Math.max(0, clock() - start) };
      if (Number.isSafeInteger(result.remaining)) {
        throughput.remaining = Math.min(throughput.remaining ?? Infinity, result.remaining);
        throughput.reserve = Math.max(throughput.reserve ?? 0, requestReserve(result.requestLimit));
        if (result.remaining <= throughput.reserve) {
          if (!throughput.stopReason) throughput.stopReason = 'request-budget';
          const retry = result.resetAt || new Date(now + hours).toISOString();
          if (!throughput.retryAt || retry > throughput.retryAt) throughput.retryAt = retry;
        }
      }
      if (result.reasonCode === 'rate-limited') {
        const retry = retryDetails(result, now);
        verified[index] = { ...verified[index], ...retry };
        throughput.stopReason = 'rate-limited';
        if (!throughput.retryAt || retry.retryAt > throughput.retryAt) throughput.retryAt = retry.retryAt;
      }
    }
  }
  let size = throughput.batchLimit;
  while (size && batch.length < due.length && !throughput.stopReason && !failures.length) {
    const window = selectBatch({ due: due.filter(row => !selected.has(row.candidate.key)) }, size);
    batch.push(...window);
    for (const candidate of window) selected.add(candidate.key);
    throughput.windows++;
    await Promise.all(Array.from({ length: Math.min(window.length, concurrency) }, verifyBatchEntries));
    if (limit !== undefined || throughput.windows >= 6 || previous.throughput?.stopReason === 'rate-limited') break;
    size = nextWindow(throughput, { remaining: throughput.remaining, elapsedMs: clock() - startedAt, completed: next });
  }

  const report = batch.flatMap((candidate, index) => {
    const result = verified[index];
    if (!result) return [];
    const checkedAt = new Date(now).toISOString();
    const lastItem = known.get(candidate.key)?.item;
    const item = result.status === 'accepted' ? result.item :
      result.status === 'deferred' && verifiedCatalogCommit(lastItem) ? lastItem : undefined;
    const delayHours = result.status === 'deferred' ? 6 : result.status === 'rejected' && result.reused ? 21 * 24 : 0;
    const retryAt = result.retryAt || (delayHours ? new Date(now + delayHours * hours).toISOString() : undefined);
    const reasonCode = result.reasonCode || result.status;
    const commitSha = result.status === 'accepted' ? verifiedCatalogCommit(result.item) : result.commitSha;
    const entry = { candidate, checkedAt, status: result.status, reason: result.reason, reasonCode,
      ruleVersion: result.ruleVersion, verifiedBranch: result.verifiedBranch,
      elapsedMs: result.elapsedMs, retryAt, evidence: result.evidence, commitSha, item };
    known.set(candidate.key, entry);
    pending.delete(candidate.key);
    return [{
      url: candidate.url, subdir: candidate.subdir, origin: candidate.origin, status: result.status, reason: result.reason,
      discoveredManifest: candidate.discoveredManifest, reused: Boolean(result.reused),
      checkedAt, reasonCode, elapsedMs: result.elapsedMs, retryAt, evidence: result.evidence, commitSha
    }];
  });
  const results = [...known.values()].filter((row) => verifiedCatalogCommit(row.item) ||
    waitingSince[row.candidate.key] || ['review-required', 'deferred'].includes(row.status) || now - Date.parse(row.checkedAt) < 21 * 24 * hours);
  throughput.elapsedMs = Math.max(0, clock() - startedAt);
  throughput.checked = report.length;
  const completed = new Set(batch.filter((_,i) => verified[i]).map(c => c.key));
  Object.assign(throughput, queueStats(queue, completed, now));
  throughput.reused = report.filter(row => row.reused).length;
  throughput.reasons = {};
  for (const row of report) {
    if (row.status === 'accepted') continue;
    throughput.reasons[row.reasonCode] = (throughput.reasons[row.reasonCode] || 0) + 1;
  }
  const progress = { results, pending: [...pending.values()], waitingSince, throughput };
  if (checkpoint) await checkpoint(progress);
  if (failures.length) throw new AggregateError(failures, `Verification stopped after ${report.length} results: ${failures[0].message}`);
  return { ...progress, report, unresolved: unresolvedIntakeResults(results),
    accepted: results.map((row) => row.item).filter(verifiedCatalogCommit) };
}

export function unresolvedIntakeResults(results, limit = 96) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid unresolved report limit');
  const rows = results.filter((row) => ['review-required', 'deferred'].includes(row.status))
    .sort((a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt));
  return { total: rows.length, reviewRequired: rows.filter((row) => row.status === 'review-required').length,
    deferred: rows.filter((row) => row.status === 'deferred').length, truncated: rows.length > limit,
    items: rows.slice(0, limit).map((row) => ({ url: row.candidate.url, subdir: row.candidate.subdir,
      origin: row.candidate.origin, status: row.status, checkedAt: row.checkedAt, reason: row.reason,
      reasonCode: row.reasonCode, elapsedMs: row.elapsedMs, retryAt: row.retryAt,
      evidence: row.evidence, commitSha: row.commitSha || verifiedCatalogCommit(row.item) || undefined })) };
}

export function restoreIntakeState(state) {
  if (state?.version !== 1 || !Array.isArray(state.results) || (state.pending !== undefined && !Array.isArray(state.pending))) {
    throw new Error('Invalid published intake state');
  }
  if (state.baselineMetadata !== undefined) validateMetadataCache(state.baselineMetadata);
  if (state.metadataRefresh !== undefined) validateRefreshState(state.metadataRefresh);
  if (state.throughput && (typeof state.throughput !== 'object' ||
      ![null, 'time-budget', 'rate-limited', 'request-budget'].includes(state.throughput.stopReason) ||
      (state.throughput.retryAt !== null && !Number.isFinite(Date.parse(state.throughput.retryAt))))) {
    throw new Error('Invalid published throughput state');
  }
  function restore(input) {
    if (!['submission', 'github-topic', 'dsh-market', 'baseline'].includes(input?.origin)) throw new Error('Invalid stored candidate origin');
    const candidate = normalizeCandidate({ ...input, branch: input.ref }, input.origin);
    if (input.key !== candidate.key) throw new Error('Stored candidate identity mismatch');
    return candidate;
  }
  return {
    waitingSince: Object.fromEntries(Object.entries(state.waitingSince || {}).map(([key,time]) => {
      if (!Number.isFinite(Date.parse(time))) throw new Error('Invalid candidate queue timestamp');
      return [key,time];
    })),
    baselineMetadata: state.baselineMetadata,
    metadataRefresh: state.metadataRefresh,
    discovery: readDiscoveryState(state.discovery),
    throughput: state.throughput,
    pending: (state.pending || []).map(restore),
    results: state.results.map((row) => {
      const candidate = restore(row.candidate);
      if (!Number.isFinite(Date.parse(row.checkedAt)) || !verificationStatuses.includes(row.status)) {
        throw new Error('Invalid stored candidate verification');
      }
      if ((row.elapsedMs !== undefined && (!Number.isFinite(row.elapsedMs) || row.elapsedMs < 0)) ||
          (row.retryAt !== undefined && !Number.isFinite(Date.parse(row.retryAt)))) throw new Error('Invalid stored verification timing');
      if (row.status === 'accepted' && (!row.item || (row.commitSha !== undefined && row.commitSha !== verifiedCatalogCommit(row.item)))) {
        throw new Error('Stored verification has no matching accepted commit');
      }
      if (row.item && !['accepted', 'deferred'].includes(row.status)) throw new Error('Unexpected install record for unverified candidate');
      if (row.item && (!verifiedCatalogCommit(row.item) || row.item.repo?.url !== candidate.url ||
          (row.item.repo?.subdir || '') !== candidate.subdir || (candidate.ref && row.item.repo?.defaultBranch !== candidate.ref))) {
        throw new Error('Stored verification references a different package');
      }
      return { ...row, candidate };
    })
  };
}

export async function writeArtifacts(outDir, catalog, refState, report, previousSlot) {
  restoreIntakeState(refState);
  const snapshot = encodeSnapshot(refState, previousSlot);
  catalog.intake.storagePeakPercent = snapshot.storage.peakPercent;
  const compact = (value) => JSON.stringify(value) + '\n';
  const min = {
    ...catalog,
    items: catalog.items.map(({ id, name, displayName, summary, category, type, platforms, tags, riskHint, status, stats, repo }) =>
      ({ id, name, displayName, summary, category, type, platforms, tags, riskHint, status, stars: stats?.stars || 0, repoUrl: repo.url }))
  };
  const files = {
    'catalog.json': compact(catalog),
    'catalog.min.json': compact(min),
    ...snapshot.files,
    'catalog-verification.json': compact({ ...report, storage: snapshot.storage })
  };
  files['sha256sums.txt'] = Object.entries(files).map(([name, data]) => `${createHash('sha256').update(data).digest('hex')}  ${name}\n`).join('');
  await fs.mkdir(outDir, { recursive: true });
  await Promise.all(Object.entries(files).map(([name, data]) => fs.writeFile(path.join(outDir, name), data)));
  restoreIntakeState((await readSnapshot(outDir)).state);
}

function intakeSummary(catalog, attempts, pending, discovery, throughput, unresolved) {
  const count = (status) => attempts.filter((attempt) => attempt.status === status).length;
  return {
    version: 1,
    generatedAt: catalog.generatedAt,
    checked: attempts.length,
    accepted: count('accepted'),
    rejected: count('rejected'),
    reviewRequired: count('review-required'),
    deferred: count('deferred'),
    pending,
    verifiedTotal: catalog.items.filter(verifiedCatalogCommit).length,
    dshProbes: discovery.metrics.dshProbes,
    dshCandidates: discovery.metrics.dshCandidates,
    discoveryWarnings: discovery.warnings.length,
    attempts: attempts.slice(-96),
    batch: throughput,
    unresolved
  };
}

async function main(args) {
  const token = process.env.GITHUB_TOKEN || '';
  if (args[0] === '--submissions') {
    if (!args[1]) throw new Error('Pass the submission directory');
    const dir = path.resolve(args[1]);
    await loadSubmissions(dir);
    const selected = [...new Set(args.slice(2))];
    if (!selected.length || selected.length > 5) throw new Error('Pass one to five changed submission filenames');
    let failed = false;
    for (const file of selected) {
      if (!/^[a-z\d][a-z\d_.-]{0,170}\.json$/i.test(file)) throw new Error('Invalid submission filename');
      const full = path.join(dir, file);
      const candidate = normalizeCandidate(JSON.parse(await fs.readFile(full, 'utf8')));
      const result = await verifyCandidate(candidate, { token });
      console.log(JSON.stringify({ file: path.basename(file), status: result.status, reason: result.reason }));
      if (result.status !== 'accepted') failed = true;
    }
    if (failed) process.exitCode = 1;
    return;
  }
  const submissions = await loadSubmissions();
  if (args[0] === '--lint') {
    console.log(`[catalog] ${submissions.length} submission files validated`);
    return;
  }
  const outputDir = args[0];
  if (!outputDir) throw new Error('Pass an output directory or --lint');
  const limit = process.env.AGY_CATALOG_BATCH_SIZE ? Number(process.env.AGY_CATALOG_BATCH_SIZE) : undefined;
  const concurrency = process.env.AGY_CATALOG_CONCURRENCY ? Number(process.env.AGY_CATALOG_CONCURRENCY) : undefined;
  const budgetMs = process.env.AGY_CATALOG_BUDGET_MS ? Number(process.env.AGY_CATALOG_BUDGET_MS) : undefined;
  const base = JSON.parse(await fs.readFile(path.join(registry, 'data', 'catalog.json'), 'utf8'));
  const snapshot = await readSnapshot();
  const checkpointDir = process.env.AGY_INTAKE_CHECKPOINT;
  const previous = restoreIntakeState(await resumeSnapshot(snapshot, checkpointDir));
  const now = Date.now();
  const queue = prepareQueue({ previous, submissions, discovered: [], now });
  const verificationBacklog = queue.due.length;
  const { maintenanceBacklog } = queue;
  const retryAt = previous.throughput?.retryAt;
  if (Date.parse(retryAt) > now && !(Date.parse(previous.discovery.retryAt) >= Date.parse(retryAt))) {
    Object.assign(previous.discovery, { retryAt, stopReason: previous.throughput.stopReason });
  }
  const discovery = await discoverCandidates({ token, previous: previous.discovery, maintenanceBacklog, verificationBacklog, now });
  const queued = [...queue.pending.values()];
  const available = intakeQueueLimit - (verificationBacklog - maintenanceBacklog) - discovery.candidates.length;
  const baseline = baselineCandidates(base, [...queue.known.values()].map(row => row.candidate).concat(queued, discovery.candidates),
    Math.min(available, 32 - queued.filter(c => c.origin === 'baseline').length));
  for (const warning of discovery.warnings) console.warn('[catalog] Discovery:', warning);
  console.info('[catalog] Discovery summary', JSON.stringify(discovery.metrics));
  const verify = async (candidate, previousRow) => {
    const start = Date.now();
    const result = await verifyCandidateInWorker(candidate, previousRow);
    console.info('[catalog] Verified candidate', JSON.stringify({
      url: candidate.url, subdir: candidate.subdir, origin: candidate.origin, status: result.status,
      elapsedMs: Date.now() - start, reason: result.reason
    }));
    return result;
  };
  const checkpoint = async (progress) => {
    await saveCheckpoint(checkpointDir, snapshot.base, { version: 1, ...progress, discovery: discovery.state });
    if (process.env.GITHUB_OUTPUT) await fs.appendFile(process.env.GITHUB_OUTPUT, `checkpoint=true\nbase=${snapshot.base}\n`);
  };
  const { results, pending, waitingSince, report, accepted, throughput, unresolved } = await runIntake({
    now, submissions, discovered: discovery.candidates.concat(baseline),
    previous: discovery.state.retryAt ? { ...previous, throughput: { ...previous.throughput,
      stopReason: discovery.state.stopReason, retryAt: discovery.state.retryAt } } : previous,
    limit, concurrency, budgetMs, verify, checkpoint: checkpointDir ? checkpoint : undefined
  });
  const progress = { version: 1, results, pending, waitingSince, throughput, discovery: discovery.state };
  const { catalog, metadata, state: metadataRefresh, refreshed, report: metadataReport } = await refreshPublishedMetadata(
    mergeCatalog(base, accepted), previous, token);
  recordRound(catalog, throughput, metadataReport);
  console.info('[catalog] Verification summary', JSON.stringify(throughput.history.at(-1)));
  catalog.intake = intakeSummary(catalog, report, pending.length, discovery, throughput, unresolved);
  await writeArtifacts(outputDir, catalog, { ...progress, baselineMetadata: metadata, metadataRefresh }, {
    ...catalog.intake, unresolved: unresolvedIntakeResults(results, Number.MAX_SAFE_INTEGER),
    attempts: report, discovery: discovery.metrics, concurrency: throughput.concurrency, batchLimit: throughput.batchLimit,
    baselineRepositoriesRefreshed: refreshed, metadata: metadataReport, warnings: discovery.warnings
  }, snapshot.slot);
  console.log(`[catalog] Built ${catalog.itemCount} entries, ${catalog.intake.verifiedTotal} with verified installs, ${report.length} checked this run, ${pending.length} queued`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error('[catalog]', error.message);
    process.exitCode = 1;
  });
}
