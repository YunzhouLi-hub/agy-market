#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  CATALOG_SCHEMA_VERSION, PLATFORMS,
  removeCatalogAliases, sanitizeDirName, validateCatalog, validateCatalogItem, verifiedCatalogCommit
} from '../../shared/src/index.mjs';
import { readPackageTree, resolvePackageCommit } from '../../plugin/server/github-package.mjs';
import { installCancel, installCommit, installPrepare } from '../../plugin/server/installer.mjs';
import { fetchWithFallback } from '../../plugin/server/network.mjs';
import { saveSettings } from '../../plugin/server/state.mjs';
import { enrichReposViaGraphQL } from './build-catalog.mjs';
import { directJson, discoverCandidates, kinds, normalizeCandidate, plainText, readKind } from './catalog-discovery.mjs';

export { discoverCandidates, normalizeCandidate };

const registry = fileURLToPath(new URL('..', import.meta.url));
const submissionDir = path.join(registry, 'submissions');
const releaseUrl = 'https://github.com/YunzhouLi-hub/agy-market/releases/download/catalog-latest';
const hours = 60 * 60 * 1000;
const maxStateBytes = 8 * 1024 * 1024;
const verificationBacklogSoftLimit = 700;
const verificationStatuses = ['accepted', 'rejected', 'deferred', 'review-required'];
const supportedRequirement = /\.gemini\/config\/(?:plugins|sidecars)|\.antigravity-plugin|\bagy plugin (?:install|enable)\b/i;

export async function loadSubmissions(dir = submissionDir) {
  const files = await fs.readdir(dir, { withFileTypes: true });
  const items = [];
  const keys = new Set();
  for (const file of files.filter((entry) => entry.name.endsWith('.json')).sort((a, b) => a.name.localeCompare(b.name))) {
    try {
      if (!file.isFile()) throw new Error('Submissions must be regular files');
      const full = path.join(dir, file.name);
      if ((await fs.stat(full)).size > 8192) throw new Error('Submission exceeds 8 KiB');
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

export async function verifyCandidate(candidate, { token, fetchImpl } = {}) {
  const { owner, name, subdir, url } = candidate;
  let commit;
  try {
    const repo = await directJson(`https://api.github.com/repos/${owner}/${name}`, { token, fetchImpl, maxBytes: 256 * 1024 });
    if (repo.private !== false || repo.archived || repo.disabled || repo.full_name?.toLowerCase() !== `${owner}/${name}`.toLowerCase()) {
      return { status: 'rejected', reason: 'Repository must be public, active and use its canonical GitHub name' };
    }
    commit = await resolvePackageCommit({ owner, repoName: name, branch: candidate.ref || repo.default_branch }, { token, fetchImpl });
    const files = await readPackageTree(commit, subdir);
    const [kind, file] = readKind(files);
    if (!kind) return { status: 'rejected', reason: 'No supported Antigravity, Claude, Cursor, Gemini, Skill, sidecar or MCP manifest' };
    const raw = `https://raw.githubusercontent.com/${owner}/${name}/${commit.sha}/${subdir ? subdir.split('/').map(encodeURIComponent).join('/') + '/' : ''}`;
    const read = async (filename) => (await fetchWithFallback(raw + filename, {
      expect: 'text', directOnly: true, timeoutMs: 8000, maxBytes: 512 * 1024, fetchImpl
    })).data;
    const data = parsedMarker(kind, await read(file), file);
    if ((file === 'plugin.json' || file === 'sidecar.json') &&
        (!files.has('README.md') || !supportedRequirement.test(await read('README.md')))) {
      return { status: 'rejected', reason: 'Generic manifest lacks documented Antigravity installation' };
    }
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-catalog-intake-'));
    const previousHome = process.env.AGY_MARKET_HOME_OVERRIDE;
    let jobId;
    try {
      process.env.AGY_MARKET_HOME_OVERRIDE = home;
      await saveSettings({ blockInstallScripts: true, githubToken: token || '', routeOrder: ['direct'] });
      const source = `${url}/tree/${commit.sha}${subdir ? '/' + subdir.split('/').map(encodeURIComponent).join('/') : ''}`;
      const prepared = await installPrepare({ source, fetchImpl, validateHostCli: false });
      jobId = prepared.jobId;
      const report = prepared.scanReport;
      if (prepared.updateComparison?.targetCommitSha !== commit.sha || prepared.detectedType !== kind.type) {
        return { status: 'rejected', reason: 'Installer does not recognize the declared package at the verified commit' };
      }
      const review = [];
      if (report.requiresExplicitRiskAck || report.riskLevel === 'high') review.push('high-risk findings');
      if (report.requiresCoverageReview) review.push('incomplete scan coverage');
      if (prepared.conversionReport?.incompatible?.length) review.push('unsupported conversion features');
      if (report.capabilities?.installScripts?.length || report.capabilities?.npmLifecycleHooks?.length) review.push('build or install scripts');
      if (review.length) return { status: 'review-required', reason: 'Manual review: ' + review.join(', ') };
      const result = await installCommit({ jobId });
      if (!result.success || !path.resolve(result.targetPath).startsWith(home + path.sep)) throw new Error('Isolated install did not finish');
      jobId = null;
      const itemName = plainText(data.name, 100) || plainText(data.display_name, 100) || (subdir ? subdir.split('/').at(-1) : name);
      const title = plainText(data.displayName, 90) || itemName.slice(0, 90);
      const description = plainText(data.description, 400) || candidate.summary.en || candidate.summary['zh-CN'] || title;
      const id = `${owner.toLowerCase()}__${sanitizeDirName(name)}${subdir ? '__' + sanitizeDirName(subdir.split('/').at(-1)) : ''}`;
      const checkedAt = new Date().toISOString();
      const item = {
        id, name: sanitizeDirName(itemName), ...kind,
        displayName: { en: candidate.displayName.en || title, 'zh-CN': candidate.displayName['zh-CN'] || title },
        summary: { en: candidate.summary.en || description, 'zh-CN': candidate.summary['zh-CN'] || description },
        category: ['skill', 'mcp'].includes(kind.type) ? 'skills-mcp' : 'workflow',
        discoveryDomain: candidate.domain || undefined,
        repo: { owner, name, url, defaultBranch: commit.branch, ...(subdir ? { subdir } : {}) },
        latest: { version: plainText(prepared.updateComparison.targetVersion, 128) || plainText(data.version, 128) || commit.branch,
          tag: '', commitSha: commit.sha, publishedAt: commit.date },
        verifiedInstall: { commitSha: commit.sha, checkedAt },
        platforms: PLATFORMS,
        tags: [candidate.origin === 'dsh-market' ? 'dsh-market' : 'community', 'install-verified'],
        stats: { stars: Number.isSafeInteger(repo.stargazers_count) ? repo.stargazers_count : candidate.stars,
          forks: Number.isSafeInteger(repo.forks_count) ? repo.forks_count : 0 },
        readmeUrl: files.has('README.md') ? raw + 'README.md' : kind === kinds.skill ? raw + 'SKILL.md' : '',
        riskHint: report.riskLevel, status: 'active', featuredWeight: 52
      };
      const errors = validateCatalogItem(item);
      if (errors.length) return { status: 'rejected', reason: `Invalid catalog entry: ${errors.join('; ')}` };
      return { status: 'accepted', item };
    } finally {
      try {
        if (jobId) await installCancel(jobId);
      } finally {
        if (previousHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
        else process.env.AGY_MARKET_HOME_OVERRIDE = previousHome;
        await fs.rm(home, { recursive: true, force: true });
      }
    }
  } catch (error) {
    return { status: deferred(error) ? 'deferred' : 'rejected', reason: plainText(error.message, 250) };
  }
}

export function mergeCatalog(base, accepted, generatedAt = new Date().toISOString()) {
  const identity = (item) => JSON.stringify([item.repo.url.toLowerCase(), item.repo.defaultBranch || 'main', item.repo.subdir || '']);
  const items = new Map(base.items.map((item) => [item.id, item]));
  const matches = new Map(base.items.map((item) => [identity(item), item]));
  for (const item of accepted) {
    if (!verifiedCatalogCommit(item)) throw new Error(`Catalog item lacks a verified install commit: ${item.id}`);
    const known = matches.get(identity(item));
    const id = known?.id || (items.has(item.id) ? item.id + '__' + createHash('sha256').update(identity(item)).digest('hex').slice(0, 10) : item.id);
    const merged = { ...known, ...item, id };
    if (known) {
      merged.displayName = known.displayName;
      merged.summary = known.summary;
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

async function refreshBaselineMetadata(base, previous, token) {
  const refs = [...new Set(base.items.map((item) => `${item.repo.owner}/${item.repo.name}`))].slice(0, 1600);
  const wanted = new Set(refs);
  const metadata = new Map(Object.entries(previous || {}).filter(([key]) => wanted.has(key)));
  const fresh = await enrichReposViaGraphQL(refs, token);
  for (const [key, data] of fresh) metadata.set(key, data);
  if (token && fresh.size < refs.length) {
    console.warn(`[catalog] Refreshed metadata for ${fresh.size}/${refs.length} baseline repositories`);
  }
  const items = base.items.map((item) => {
    const source = metadata.get(`${item.repo.owner}/${item.repo.name}`);
    if (!source || item.verifiedInstall) return item;
    const sameBranch = source.defaultBranch === (item.repo.defaultBranch || 'main');
    const useRelease = sameBranch && !item.repo.subdir && item.type !== 'skill' &&
      !item.tags?.includes('dsh-market') && /^v?\d+\.\d+\.\d+(?:[-+][\da-z.+-]+)?$/i.test(source.tag || '');
    return {
      ...item,
      status: source.archived ? 'archived' : item.status,
      stats: {
        ...item.stats,
        stars: Number.isSafeInteger(source.stars) ? source.stars : item.stats?.stars,
        forks: Number.isSafeInteger(source.forks) ? source.forks : item.stats?.forks
      },
      latest: useRelease ? {
        ...item.latest, version: source.tag.replace(/^v/i, ''), tag: source.tag,
        publishedAt: source.publishedAt || item.latest?.publishedAt
      } : item.latest
    };
  });
  return { baseline: { ...base, items }, metadata: Object.fromEntries(metadata), refreshed: fresh.size };
}

function verifyCandidateInWorker(candidate) {
  const worker = new Worker(new URL('./catalog-intake-worker.mjs', import.meta.url), { workerData: candidate });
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
  submissions, discovered, previous = {}, now = Date.now(), limit = 64, concurrency = 4, verify = verifyCandidateInWorker
} = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 96) throw new Error('Catalog batch limit must be an integer from 1 to 96');
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 6) throw new Error('Catalog verification concurrency must be an integer from 1 to 6');
  const submittedKeys = new Set(submissions.map((item) => item.key));
  const known = new Map((previous.results || []).flatMap((row) =>
    row?.candidate?.key && (row.candidate.origin !== 'submission' || submittedKeys.has(row.candidate.key)) ? [[row.candidate.key, row]] : []));
  const pending = new Map((previous.pending || []).flatMap((candidate) =>
    candidate?.key && !known.has(candidate.key) &&
      (candidate.origin !== 'submission' || submittedKeys.has(candidate.key)) ? [[candidate.key, candidate]] : []));
  const candidates = new Map([...known].map(([key, row]) => [key, row.candidate]));
  for (const row of [...pending.values(), ...discovered, ...submissions]) {
    if (row.origin === 'github-topic' && candidates.get(row.key)?.discoveredManifest) continue;
    candidates.set(row.key, row);
    if (!known.has(row.key)) pending.set(row.key, row);
  }
  const due = [...candidates.values()].filter((candidate) => {
    const last = known.get(candidate.key);
    if (!last || (candidate.origin === 'submission' && JSON.stringify(last.candidate) !== JSON.stringify(candidate))) return true;
    if (candidate.discoveredManifest && candidate.discoveredManifest !== last.candidate.discoveredManifest) return true;
    return now - Date.parse(last.checkedAt) >= (last.status === 'deferred' ? 6 : 7 * 24) * hours;
  }).sort((a, b) => {
    const prior = (b.origin === 'submission') - (a.origin === 'submission');
    return prior || (Date.parse(known.get(a.key)?.checkedAt) || 0) - (Date.parse(known.get(b.key)?.checkedAt) || 0);
  });
  const selected = new Set();
  const take = (items, count) => {
    for (const candidate of items.filter((item) => !selected.has(item)).slice(0, Math.min(count, limit - selected.size))) {
      selected.add(candidate);
    }
  };
  take(due.filter((candidate) => candidate.origin === 'submission'), Math.ceil(limit / 3));
  take(due.filter((candidate) => verifiedCatalogCommit(known.get(candidate.key)?.item)), Math.floor(limit / 6));
  const dsh = due.filter((candidate) => candidate.origin === 'dsh-market');
  const dshQuota = Math.floor(limit / 4);
  const beforeDsh = selected.size;
  take(dsh.filter((candidate) => candidate.discoveredManifest), dshQuota);
  take(dsh, dshQuota - (selected.size - beforeDsh));
  take(due, limit);
  const batch = [...selected];
  const verified = new Array(batch.length);
  let next = 0;
  async function verifyBatchEntries() {
    while (next < batch.length) {
      const index = next++;
      verified[index] = await verify(batch[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(batch.length, concurrency) }, verifyBatchEntries));

  const report = batch.map((candidate, index) => {
    const result = verified[index];
    if (!verificationStatuses.includes(result?.status)) {
      throw new Error(`Invalid verification result for ${candidate.key}`);
    }
    if (result.status === 'accepted' && !verifiedCatalogCommit(result.item)) {
      throw new Error(`Verifier did not supply a valid install record for ${candidate.url}`);
    }
    const checkedAt = new Date(now).toISOString();
    const lastItem = known.get(candidate.key)?.item;
    const item = result.status === 'accepted' ? result.item :
      result.status === 'deferred' && verifiedCatalogCommit(lastItem) ? lastItem : undefined;
    const entry = { candidate, checkedAt, status: result.status, reason: result.reason, item };
    known.set(candidate.key, entry);
    pending.delete(candidate.key);
    return {
      url: candidate.url, subdir: candidate.subdir, origin: candidate.origin, status: result.status, reason: result.reason,
      discoveredManifest: candidate.discoveredManifest,
      commitSha: result.status === 'accepted' ? verifiedCatalogCommit(result.item) : undefined
    };
  });
  const results = [...known.values()].filter((row) => verifiedCatalogCommit(row.item) || now - Date.parse(row.checkedAt) < 21 * 24 * hours);
  return { results, pending: [...pending.values()], report, accepted: results.map((row) => row.item).filter(verifiedCatalogCommit) };
}

async function previousResults(fetchImpl) {
  try {
    const state = await directJson(releaseUrl + '/verified-intake.json', { fetchImpl, maxBytes: maxStateBytes });
    if (state?.version !== 1 || !Array.isArray(state.results) || (state.pending && !Array.isArray(state.pending))) {
      throw new Error('Invalid published intake state');
    }
    function restore(input) {
      if (!['submission', 'github-topic', 'dsh-market'].includes(input?.origin)) throw new Error('Invalid stored candidate origin');
      const candidate = normalizeCandidate({ ...input, branch: input.ref }, input.origin);
      if (input.key !== candidate.key) throw new Error('Stored candidate identity mismatch');
      return candidate;
    }
    return {
      baselineMetadata: state.baselineMetadata,
      discovery: state.discovery,
      pending: (state.pending || []).map(restore),
      results: state.results.map((row) => {
        const candidate = restore(row.candidate);
        if (!Number.isFinite(Date.parse(row.checkedAt)) || !verificationStatuses.includes(row.status)) {
          throw new Error('Invalid stored candidate verification');
        }
        if (row.item && (!verifiedCatalogCommit(row.item) || row.item.repo?.url !== candidate.url ||
            (row.item.repo?.subdir || '') !== candidate.subdir || (candidate.ref && row.item.repo?.defaultBranch !== candidate.ref))) {
          throw new Error('Stored verification references a different package');
        }
        return { ...row, candidate };
      })
    };
  } catch (error) {
    if (error.httpStatus === 404) {
      console.log('[catalog] No published intake state yet');
      return {};
    }
    throw error;
  }
}

async function writeArtifacts(outDir, catalog, refState, report) {
  const compact = (value) => JSON.stringify(value) + '\n';
  const min = {
    ...catalog,
    items: catalog.items.map(({ id, name, displayName, summary, category, type, platforms, tags, riskHint, status, stats, repo }) =>
      ({ id, name, displayName, summary, category, type, platforms, tags, riskHint, status, stars: stats?.stars || 0, repoUrl: repo.url }))
  };
  const files = {
    'catalog.json': compact(catalog),
    'catalog.min.json': compact(min),
    'verified-intake.json': compact(refState),
    'catalog-verification.json': compact(report)
  };
  if (Buffer.byteLength(files['verified-intake.json']) > maxStateBytes) {
    throw new Error('Intake state exceeds the size limit for the next run');
  }
  files['sha256sums.txt'] = Object.entries(files).map(([name, data]) => `${createHash('sha256').update(data).digest('hex')}  ${name}\n`).join('');
  await fs.mkdir(outDir, { recursive: true });
  await Promise.all(Object.entries(files).map(([name, data]) => fs.writeFile(path.join(outDir, name), data)));
}

function intakeSummary(catalog, attempts, pending, discovery) {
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
    discoveryWarnings: discovery.warnings.length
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
  const limit = Number(process.env.AGY_CATALOG_BATCH_SIZE || 64);
  const concurrency = Number(process.env.AGY_CATALOG_CONCURRENCY || 4);
  const base = JSON.parse(await fs.readFile(path.join(registry, 'data', 'catalog.json'), 'utf8'));
  const previous = await previousResults();
  const maxDshCandidates = Math.min(64, Math.max(0, verificationBacklogSoftLimit - (previous.pending?.length ?? 0)));
  const discovery = await discoverCandidates({ token, previous: previous.discovery, maxDshCandidates });
  for (const warning of discovery.warnings) console.warn('[catalog] Discovery:', warning);
  console.info('[catalog] Discovery summary', JSON.stringify(discovery.metrics));
  const verify = async (candidate) => {
    const start = Date.now();
    const result = await verifyCandidateInWorker(candidate);
    console.info('[catalog] Verified candidate', JSON.stringify({
      url: candidate.url, subdir: candidate.subdir, origin: candidate.origin, status: result.status,
      elapsedMs: Date.now() - start, reason: result.reason
    }));
    return result;
  };
  const { results, pending, report, accepted } = await runIntake({
    submissions, discovered: discovery.candidates, previous, limit, concurrency, verify
  });
  const { baseline, metadata, refreshed } = await refreshBaselineMetadata(base, previous.baselineMetadata, token);
  const catalog = mergeCatalog(baseline, accepted);
  catalog.intake = intakeSummary(catalog, report, pending.length, discovery);
  await writeArtifacts(outputDir, catalog, { version: 1, results, pending, baselineMetadata: metadata, discovery: discovery.state }, {
    ...catalog.intake, attempts: report, discovery: discovery.metrics, concurrency, batchLimit: limit,
    baselineRepositoriesRefreshed: refreshed, warnings: discovery.warnings
  });
  console.log(`[catalog] Built ${catalog.itemCount} entries, ${catalog.intake.verifiedTotal} with verified installs, ${report.length} checked this run, ${pending.length} queued`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error('[catalog]', error.message);
    process.exitCode = 1;
  });
}
