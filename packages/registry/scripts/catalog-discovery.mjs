import { PLUGIN_DOMAINS, isRepositorySubdir, normalizeCatalogAuthorMetadata } from '../../shared/src/index.mjs';
import { resolvePackageCommit } from '../../plugin/server/github-package.mjs';
import { fetchWithFallback } from '../../plugin/server/network.mjs';
import { retryDetails, observeRateLimits, planDiscovery, intakeQueueLimit, maxDshCandidates as maxCandidates } from './catalog-throughput.mjs';

const discoveryTopics = ['antigravity-plugin', 'antigravity-theme', 'gemini-extension', 'agent-skill', 'antigravity-sidecar',
  'antigravity-plugins', 'agy-plugin', 'claude-code-plugin', 'mcp-server', 'antigravity'];

export function topicRound(nextTopic = discoveryTopics[0]) {
  const index = discoveryTopics.indexOf(nextTopic);
  if (index < 0) throw new Error('Invalid next GitHub topic');
  return Array.from({ length: 5 }, (_, i) => ({
    topic: discoveryTopics[(index + i) % discoveryTopics.length],
    next: discoveryTopics[(index + i + 1) % discoveryTopics.length]
  }));
}
const dshCatalog = 'https://awesome-dsh-plugin.com/plugins.json';
const maxProbes = 96;
const maxPending = maxProbes * 4;
const maxFailures = 3;
const maxTreeRequests = 4;
const maxRootsPerProbe = 8;
const gitSha = /^[a-f0-9]{40}$/;
const nonProductionDirectories = new Set(['node_modules', 'vendor', 'test', 'tests', '__tests__', 'fixture', 'fixtures', 'testdata']);

export const kinds = {
  native: { type: 'plugin', sourceFormat: 'antigravity', compatibility: 'native-manifest' },
  claude: { type: 'plugin', sourceFormat: 'claude-plugin', compatibility: 'convertible-manifest' },
  gemini: { type: 'plugin', sourceFormat: 'gemini-extension', compatibility: 'convertible-manifest' },
  sidecar: { type: 'sidecar', sourceFormat: 'antigravity', compatibility: 'sidecar-manifest' },
  skill: { type: 'skill', sourceFormat: 'skill-md', compatibility: 'standalone-skill' },
  mcp: { type: 'mcp', sourceFormat: 'antigravity', compatibility: 'mcp-config' }
};

const manifests = new Map([
  ['.antigravity-plugin/plugin.json', kinds.native], ['plugin.json', kinds.native],
  ['sidecar.json', kinds.sidecar], ['.claude-plugin/plugin.json', kinds.claude],
  ['.cursor-plugin/plugin.json', kinds.claude], ['gemini-extension.json', kinds.gemini],
  ['SKILL.md', kinds.skill], ['mcp_config.json', kinds.mcp]
]);

export function readKind(files) {
  for (const [file, kind] of manifests) if (files.has(file)) return [kind, file];
  return [];
}

export function plainText(value, limit) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, limit) : '';
}

export function normalizeCandidate(input, origin = 'submission') {
  const match = /^https:\/\/github\.com\/([a-z\d][a-z\d-]{0,38})\/([a-z\d_.-]{1,100})\/?$/i.exec(input?.url || '');
  const subdir = input?.subdir ?? '';
  const ref = input?.branch ?? '';
  if (!match || /^\.{1,2}$/.test(match[2]) || /\.git$/i.test(match[2]) ||
      !isRepositorySubdir(subdir) || subdir.length > 230 ||
      (ref && !/^[a-z\d][a-z\d._/-]{0,149}$/i.test(ref)) || typeof ref !== 'string') {
    throw new Error('Expected a canonical HTTPS GitHub repository URL, optional branch and safe subdirectory');
  }
  const [, owner, name] = match;
  const url = `https://github.com/${owner}/${name}`;
  if (url.toLowerCase() === 'https://github.com/yunzhouli-hub/agy-market') throw new Error('AGY Market is released separately');
  const summary = { en: plainText(input.summary?.en, 400), 'zh-CN': plainText(input.summary?.['zh-CN'], 400) };
  if (origin === 'submission' && !summary.en && !summary['zh-CN']) throw new Error('A submission needs a description in at least one language');
  const domain = input.domain || '';
  if (domain && !PLUGIN_DOMAINS.some((entry) => entry.id !== 'all' && entry.id === domain)) throw new Error('Unknown plugin category');
  return {
    key: JSON.stringify([url.toLowerCase(), ref, subdir]), origin, url, owner, name, ref, subdir, domain, summary,
    ...normalizeCatalogAuthorMetadata(input, { owner, name, url, defaultBranch: ref || 'main', subdir }),
    ...(origin === 'dsh-market' && manifests.has(input.discoveredManifest) ? { discoveredManifest: input.discoveredManifest } : {}),
    displayName: { en: plainText(input.displayName?.en, 90), 'zh-CN': plainText(input.displayName?.['zh-CN'], 90) },
    stars: Number.isSafeInteger(input.stars) && input.stars >= 0 ? input.stars : 0
  };
}

export async function directJson(url, { token, fetchImpl, signal, maxBytes, timeoutMs = 20000 } = {}) {
  const observation = observeRateLimits(fetchImpl);
  try { return (await fetchWithFallback(url, {
    expect: 'json', directOnly: true, timeoutMs, maxBytes, fetchImpl: observation.fetchImpl, signal,
    redirectOrigins: ['https://release-assets.githubusercontent.com'],
    headers: token ? { Authorization: `Bearer ${token}` } : {}
  })).data; } catch (error) { if (observation.retryAt) error.retryAt = observation.retryAt; throw error; }
}

const sourceKey = (candidate, ref = candidate.ref) => JSON.stringify([candidate.url.toLowerCase(), ref]);

function dshSources(plugins, metrics, warnings) {
  const groups = new Map();
  for (const item of plugins) {
    try {
      const source = typeof item?.url === 'string' &&
        /^(https:\/\/github\.com\/[\w.-]+\/[\w.-]+)(?:\/tree\/([^/?#]+)(?:\/([^?#]+?))?)?\/?$/i.exec(item.url);
      if (!source) throw new Error('Unsupported GitHub source URL');
      const candidate = normalizeCandidate({ url: source[1], branch: source[2] && decodeURIComponent(source[2]),
        subdir: source[3]?.split('/').map(decodeURIComponent).join('/'),
        summary: { en: item.description?.en, 'zh-CN': item.description?.zh }, stars: item.stars }, 'dsh-market');
      const key = sourceKey(candidate);
      if (!groups.has(key)) groups.set(key, { key, candidate, scopes: new Map() });
      groups.get(key).scopes.set(candidate.subdir, candidate);
    } catch (error) {
      metrics.dshInvalidRows += 1;
      if (metrics.dshInvalidRows <= 5) warnings.push(`DSH source: ${plainText(item?.url, 120)} — ${error.message}`);
    }
  }
  return groups;
}

const compare = (a, b) => (a < b ? -1 : Number(a > b));
const below = (path, directory) => !directory || path === directory || path.startsWith(directory + '/');
const safePath = (value) => isRepositorySubdir(value) && value.length <= 230;
const joinPath = (prefix, name) => prefix ? `${prefix}/${name}` : name;

function inScope(path, scope) {
  return below(path, scope) && !path.slice(scope ? scope.length + 1 : 0).split('/')
    .some((part) => nonProductionDirectories.has(part.toLowerCase()));
}

const day = 86400000;
const windowMs = 30 * day;

export function topicSearch(topic, saved, now) {
  const until = Math.floor(now / 1000) * 1000;
  const cursor = saved || { until, from: until - windowMs, page: 1, offset: 0 };
  const range = new Date(cursor.from).toISOString() + '..' + new Date(cursor.until).toISOString();
  const q = encodeURIComponent(`topic:${topic} fork:false archived:false is:public pushed:${range}`);
  return { cursor, url: `https://api.github.com/search/repositories?q=${q}&sort=updated&order=desc&per_page=25&page=${cursor.page}` };
}

export function advanceTopic(cursor, data, offset) {
  if (offset < data.items.length) return { ...cursor, offset };
  if (data.total_count > 1000 && cursor.page === 1 && cursor.until - cursor.from > 1000) {
    return { ...cursor, from: Math.floor((cursor.from + cursor.until) / 2000) * 1000, offset: 0 };
  }
  if (data.items.length === 25 && cursor.page < 40 && cursor.page * 25 < (data.total_count ?? Infinity)) {
    return { ...cursor, page: cursor.page + 1, offset: 0 };
  }
  const until = cursor.from - 1000;
  return { until, from: until - windowMs, page: 1, offset: 0 };
}

export function readDiscoveryState(previous) {
  if (previous === undefined) return { version: 1, cursor: '', preferFresh: false, pending: [] };
  if (previous?.version !== 1 || typeof previous.cursor !== 'string' || previous.cursor.length > 350 ||
      (previous.preferFresh !== undefined && typeof previous.preferFresh !== 'boolean') ||
      !Array.isArray(previous.pending) || previous.pending.length > maxPending) {
    throw new Error('Invalid published catalog discovery state');
  }
  const seen = new Set();
  const pending = previous.pending.map((entry) => {
    if (typeof entry?.key !== 'string' || entry.key.length > 350 || seen.has(entry.key) ||
        !Number.isSafeInteger(entry.failures) || entry.failures < 0 || entry.failures >= maxFailures ||
        !Array.isArray(entry.frames) || entry.frames.length > 116 || entry.frames.some((frame) =>
          !frame || !gitSha.test(frame.sha) || !safePath(frame.path) || typeof frame.split !== 'boolean' ||
          (frame.afterRoot !== null && !safePath(frame.afterRoot)) ||
          (frame.afterChild !== null && (!safePath(frame.afterChild) || frame.afterChild.includes('/'))))) {
      throw new Error('Invalid pending catalog discovery probe');
    }
    seen.add(entry.key);
    return { key: entry.key, failures: entry.failures, frames: entry.frames.map((frame) => ({ ...frame })) };
  });
  if (previous.retryAt !== undefined && previous.retryAt !== null && !Number.isFinite(Date.parse(previous.retryAt))) throw new Error('Invalid discovery retry time');
  const topics = {};
  for (const [topic,cursor] of Object.entries(previous.topics || {})) {
    if (!discoveryTopics.includes(topic) || !Number.isSafeInteger(cursor?.from) || !Number.isSafeInteger(cursor?.until) ||
        cursor.from < 0 || cursor.from >= cursor.until || cursor.until > 8.64e15 ||
        !Number.isInteger(cursor.page) || cursor.page < 1 || cursor.page > 40 ||
        !Number.isInteger(cursor.offset) || cursor.offset < 0 || cursor.offset >= 25) {
      throw new Error('Invalid GitHub topic cursor');
    }
    topics[topic] = cursor;
  }
  if (previous.nextTopic !== undefined && !discoveryTopics.includes(previous.nextTopic)) throw new Error('Invalid next GitHub topic');
  return { version: 1, cursor: previous.cursor, preferFresh: previous.preferFresh ?? false, pending, topics, nextTopic: previous.nextTopic,
    retryAt: previous.retryAt || null, stopReason: previous.stopReason || null, throughput: previous.throughput };
}

function structuralRoots(entries, prefix, scopes) {
  const rootFiles = new Map();
  const directories = [...scopes.keys()];
  for (const entry of entries) {
    if (entry?.type !== 'blob' || !['100644', '100755'].includes(entry.mode) || typeof entry.path !== 'string') continue;
    const parts = joinPath(prefix, entry.path).split('/');
    let file = parts.pop();
    const scopedManifest = `${parts.at(-1)}/${file}`;
    if (manifests.has(scopedManifest)) {
      parts.pop();
      file = scopedManifest;
    }
    if (!manifests.has(file) && file !== 'README.md') continue;
    const root = parts.join('/');
    if (!safePath(root) || !directories.some((scope) => inScope(root, scope))) continue;
    if (!rootFiles.has(root)) rootFiles.set(root, new Set());
    rootFiles.get(root).add(file);
  }
  return [...rootFiles].flatMap(([root, files]) => {
    const [, file] = readKind(files);
    return file ? [[root, file]] : [];
  }).sort(([a], [b]) => compare(a, b));
}

function frameFor(sha, path) {
  return { sha, path, split: false, afterRoot: null, afterChild: null };
}

async function probeDshSource(group, frames, take, sources, repositoryRequests, options) {
  const { candidate } = group;
  const api = `https://api.github.com/repos/${candidate.owner}/${candidate.name}`;
  const request = (url, maxBytes) => directJson(url, { ...options, maxBytes, timeoutMs: 8000 });
  let scopes = group.scopes;
  let ref = candidate.ref;
  const key = candidate.url.toLowerCase();
  if (!repositoryRequests.has(key)) repositoryRequests.set(key, request(api, 256 * 1024));
  const repo = await repositoryRequests.get(key);
  if (repo?.private !== false || repo.archived || repo.disabled ||
      repo.full_name?.toLowerCase() !== `${candidate.owner}/${candidate.name}`.toLowerCase()) {
    return { candidates: [], frames, unavailable: true };
  }
  const defaultRef = repo.default_branch;
  if (typeof defaultRef !== 'string' || !defaultRef || defaultRef.length > 255) throw new Error('GitHub did not identify the default branch');
  if (ref === defaultRef && sources.has(sourceKey(candidate, ''))) return { candidates: [], frames: [], alias: true };
  if (!ref) {
    ref = defaultRef;
    const aliases = sources.get(sourceKey(candidate, defaultRef));
    if (aliases) scopes = new Map([...scopes, ...aliases.scopes]);
  }
  const readTree = async (treeRef, recursive, immutableTree) => {
    const data = await request(`${api}/git/trees/${encodeURIComponent(treeRef)}${recursive ? '?recursive=1' : ''}`, 8 * 1024 * 1024);
    if (!gitSha.test(data?.sha) || (immutableTree && data.sha !== treeRef) ||
        !Array.isArray(data.tree) || typeof data.truncated !== 'boolean' || (!recursive && data.truncated)) {
      throw new Error('GitHub returned an incomplete or mismatched tree');
    }
    return data;
  };

  let unresolvedRef = frames.length === 0;
  if (unresolvedRef) {
    if (gitSha.test(ref)) {
      const commit = await resolvePackageCommit({ owner: candidate.owner, repoName: candidate.name, branch: ref }, options);
      ref = commit.treeSha;
      unresolvedRef = false;
    }
    frames.push(frameFor(ref, ''));
  }
  const candidates = [];
  const emitted = new Set();
  const flatTrees = new Map();
  let requests = 0;
  while (frames.length && candidates.length < take && requests < maxTreeRequests) {
    const frame = frames.at(-1);
    let data = flatTrees.get(frame.sha);
    if (!data) {
      requests += 1;
      try {
        data = await readTree(frame.sha, !frame.split, !unresolvedRef);
      } catch (error) {
        if (unresolvedRef) frames.pop();
        return { candidates, frames, error, failedTree: true };
      }
      unresolvedRef = false;
      frame.sha = data.sha;
      if (frame.split) flatTrees.set(data.sha, data);
    }
    // Continue with immutable child trees when GitHub cannot return the full tree.
    if (data.truncated) {
      frame.split = true;
      continue;
    }
    const roots = structuralRoots(data.tree, frame.path, scopes);
    for (const [root, file] of roots) {
      if (frame.afterRoot !== null && root <= frame.afterRoot) continue;
      if (candidates.length === take) return { candidates, frames };
      frame.afterRoot = root;
      if (emitted.has(root) || frames.slice(0, -1).some((parent) => parent.afterRoot === root)) continue;
      emitted.add(root);
      const listed = scopes.get(root);
      const discovered = listed?.ref === candidate.ref ? listed : normalizeCandidate({ url: candidate.url, branch: candidate.ref,
        subdir: root, summary: listed?.summary, stars: listed?.stars ?? candidate.stars }, 'dsh-market');
      candidates.push({ ...discovered, discoveredManifest: file });
    }
    if (frame.split) {
      const children = data.tree.filter((entry) => entry?.type === 'tree' && gitSha.test(entry.sha) &&
        typeof entry.path === 'string' && !entry.path.includes('/') &&
        (frame.afterChild === null || entry.path > frame.afterChild) && safePath(joinPath(frame.path, entry.path)))
        .sort((a, b) => compare(a.path, b.path));
      const child = children.find((entry) => {
        const path = joinPath(frame.path, entry.path);
        return [...scopes.keys()].some((scope) => inScope(path, scope) || below(scope, path));
      });
      if (child) {
        frame.afterChild = child.path;
        frames.push(frameFor(child.sha, joinPath(frame.path, child.path)));
        continue;
      }
    }
    frames.pop();
  }
  return { candidates, frames };
}

async function probeDshSources(sources, state, limits, options, metrics, warnings) {
  if (!limits.probes || !limits.candidates) return [];
  const pending = new Map(state.pending.filter(({ key }) => sources.has(key)).map((entry) => [entry.key, entry]));
  const sorted = [...sources.keys()].sort(compare);
  const start = sorted.findIndex((key) => key > state.cursor);
  const rotated = start < 0 ? sorted : [...sorted.slice(start), ...sorted.slice(0, start)];
  const eligibleFresh = rotated.filter((key) => !pending.has(key)).slice(0, maxPending - pending.size);
  const retryLimit = limits.probes === 1 && state.preferFresh && eligibleFresh.length ? 0 :
    Math.max(Math.ceil(limits.probes / 4), limits.probes - eligibleFresh.length);
  const retries = [...pending.keys()].slice(0, retryLimit);
  const fresh = eligibleFresh.slice(0, limits.probes - retries.length);
  const work = [];
  let preferFresh = state.preferFresh;
  while (fresh.length || retries.length) {
    const queue = (preferFresh && fresh.length) || !retries.length ? fresh : retries;
    work.push(queue.shift());
    preferFresh = queue === retries;
  }
  const candidates = [];
  const repositoryRequests = new Map();
  while (work.length && candidates.length < limits.candidates) {
    if (options.clock() >= options.deadline) { state.stopReason = 'time-budget'; break; }
    const remaining = limits.candidates - candidates.length;
    const batch = work.splice(0, Math.min(options.concurrency, remaining));
    const take = Math.min(maxRootsPerProbe, Math.floor(remaining / batch.length));
    const outcomes = await Promise.allSettled(batch.map(async (key) => {
      const started = options.clock();
      try { return await probeDshSource(sources.get(key),
        (pending.get(key)?.frames || []).map((frame) => ({ ...frame })), take, sources, repositoryRequests, options); }
      finally { metrics.dshProbeTotalMs += Math.max(0, options.clock() - started); }
    }));
    let rateLimited = false;
    for (const [index, outcome] of outcomes.entries()) {
      const key = batch[index];
      const previous = pending.get(key);
      if (!previous) state.cursor = key;
      state.preferFresh = Boolean(previous);
      pending.delete(key);
      metrics.dshProbes += 1;
      const hit = outcome.status === 'fulfilled' ? outcome.value : {
        candidates: [], frames: previous?.frames || [], error: outcome.reason
      };
      candidates.push(...hit.candidates);
      if (!('error' in hit)) {
        if (hit.unavailable) {
          metrics.dshUnavailable += 1;
          warnings.push('DSH probe skipped a repository that is private, inactive or noncanonical');
        } else if (hit.alias) metrics.dshAliases += 1;
        else if (hit.frames.length) pending.set(key, { key, frames: hit.frames, failures: 0 });
        else metrics.dshCompleted += 1;
        continue;
      }
      const error = hit.error;
      const status = error?.httpStatus;
      const unavailable = [404, 409, 410].includes(status);
      const failedFrame = hit.failedTree && hit.frames.at(-1);
      const previousFrame = previous?.frames.at(-1);
      const sameTree = failedFrame?.sha === previousFrame?.sha && failedFrame?.path === previousFrame?.path &&
        failedFrame?.split === previousFrame?.split;
      const failures = (sameTree || !hit.failedTree ? previous?.failures || 0 : 0) + 1;
      const reason = plainText(error?.message, 200);
      const directory = failedFrame?.path ? ` at ${failedFrame.path}` : '';
      warnings.push(`DSH probe ${key}${directory}: ${reason}`);
      rateLimited ||= status === 403 || status === 429;
      if ([403, 429].includes(status)) {
        state.stopReason = 'rate-limited';
        const retryAt = retryDetails(error, options.now).retryAt;
        if (!state.retryAt || retryAt > state.retryAt) state.retryAt = retryAt;
      }
      if (unavailable) metrics.dshUnavailable += 1;
      else metrics.dshDeferred += 1;
      if (!unavailable && ([403, 429].includes(status) || failures < maxFailures)) {
        pending.set(key, { key, frames: hit.frames, failures: [403, 429].includes(status) ? previous?.failures || 0 : failures });
      } else if (hit.failedTree && hit.frames.length > 1) {
        warnings.push(`DSH probe ${key} will revisit ${failedFrame.path} on the next repository rotation`);
        pending.set(key, { key, frames: hit.frames.slice(0, -1), failures: 0 });
      }
    }
    if (rateLimited) break;
  }
  state.pending = [...pending.values()];
  return candidates;
}

export async function discoverCandidates({ token, fetchImpl, previous, now = Date.now(), clock = Date.now, budgetMs = 5 * 60 * 1000,
  maxDshRepositories = token ? maxProbes : 12, maxDshCandidates = maxCandidates,
  verificationBacklog = 0, maintenanceBacklog = 0 } = {}) {
  for (const [limit, max, name] of [[maxDshRepositories, maxProbes, 'repository'], [maxDshCandidates, maxCandidates, 'candidate']]) {
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > max) throw new Error(`Invalid DSH discovery ${name} limit`);
  }
  const state = readDiscoveryState(previous);
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 1000 || budgetMs > 10 * 60 * 1000) throw new Error('Invalid discovery time budget');
  const startedAt = clock();
  const deadline = startedAt + budgetMs;
  const plan = planDiscovery({ previous: state.throughput, token, backlog: verificationBacklog, maintenanceBacklog, budgetMs,
    probeLimit: maxDshRepositories, candidateLimit: maxDshCandidates });
  const found = new Map();
  const warnings = [];
  const metrics = { dshRows: 0, dshSources: 0, dshInvalidRows: 0, dshProbes: 0, dshCompleted: 0,
    dshDeferred: 0, dshUnavailable: 0, dshAliases: 0, dshCandidates: 0, dshPending: 0,
    githubTopicCandidates: 0, githubTopics: {}, dshProbeTotalMs: 0 };
  const finish = () => {
    const measured = metrics.dshProbes && metrics.dshProbeTotalMs > 0 ? metrics.dshProbeTotalMs / metrics.dshProbes : null;
    const averageProbeMs = measured ? Math.ceil(plan.averageProbeMs ? (plan.averageProbeMs + measured) / 2 : measured) : plan.averageProbeMs;
    state.throughput = { ...plan, averageProbeMs, elapsedMs: Math.max(0, clock() - startedAt), probed: metrics.dshProbes,
      stopReason: state.stopReason, retryAt: state.retryAt };
    metrics.dshPending = state.pending.length;
    metrics.throughput = state.throughput;
    return { candidates: [...found.values()], warnings, state, metrics };
  };
  if (Date.parse(state.retryAt) > now) {
    warnings.push('Discovery deferred until ' + state.retryAt);
    return finish();
  }
  state.retryAt = null;
  state.stopReason = null;

  if (!plan.topicLimit && !plan.candidateLimit) {
    warnings.push(`Discovery paused: first verification and retry backlog has reached ${intakeQueueLimit} candidates`);
    return finish();
  }

  state.topics ??= {};
  const round = topicRound(state.nextTopic);
  for (const [index, { topic, next }] of round.entries()) {
    if (found.size >= plan.topicLimit) break;
    if (clock() >= deadline) { state.stopReason = 'time-budget'; break; }
    const before = found.size;
    const topicLimit = before + Math.ceil((plan.topicLimit - before) / (round.length - index));
    try {
      const { url, cursor } = topicSearch(topic, state.topics[topic], now);
      const data = await directJson(url, {
        token, fetchImpl, maxBytes: 1024 * 1024
      });
      if (!Array.isArray(data.items) || data.items.length > 25 || data.incomplete_results) throw new Error('Incomplete GitHub repository search results');
      let offset = cursor.offset;
      while (offset < data.items.length && found.size < topicLimit) {
        const item = data.items[offset++];
        try {
          const candidate = normalizeCandidate({ url: item.html_url, summary: { en: item.description }, stars: item.stargazers_count }, 'github-topic');
          found.set(candidate.key, candidate);
        } catch (error) {
          warnings.push(`GitHub topic ${topic}: ${plainText(item?.html_url, 120)} — ${error.message}`);
        }
      }
      const advanced = advanceTopic(cursor, data, offset);
      metrics.githubTopics[topic] = { page: cursor.page, scanned: offset - cursor.offset, candidates: found.size - before };
      if (now - advanced.until > 365 * day) delete state.topics[topic];
      else state.topics[topic] = advanced;
    } catch (error) {
      metrics.githubTopics[topic] = { failed: true, httpStatus: error.httpStatus ?? null };
      warnings.push(`GitHub topic ${topic}: ${error.message}`);
      if ([403, 429].includes(error.httpStatus)) {
        state.stopReason = 'rate-limited';
        state.retryAt = retryDetails(error, now).retryAt;
        break;
      }
    }
    state.nextTopic = next;
  }
  metrics.githubTopicCandidates = found.size;
  let plugins;
  try {
    if (state.retryAt || state.stopReason === 'time-budget') {
      metrics.dshPending = state.pending.length;
      return finish();
    }
    const data = await directJson(dshCatalog, { fetchImpl, maxBytes: 48 * 1024 * 1024 });
    if (!Array.isArray(data?.plugins) || (data.count !== undefined && data.count !== data.plugins.length)) {
      throw new Error('DSH did not return a complete plugin list');
    }
    plugins = data.plugins;
  } catch (error) {
    warnings.push(`DSH catalog: ${error.message}`);
  }
  if (plugins) {
    metrics.dshRows = plugins.length;
    const sources = dshSources(plugins, metrics, warnings);
    metrics.dshSources = sources.size;
    const candidates = await probeDshSources(sources, state, { probes: plan.probeLimit, candidates: plan.candidateLimit },
      { token, fetchImpl, now, clock, deadline, concurrency: plan.concurrency }, metrics, warnings);
    metrics.dshCandidates = candidates.length;
    for (const candidate of candidates) found.set(candidate.key, candidate);
  }
  return finish();
}
