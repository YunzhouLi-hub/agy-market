const REPOSITORY_KEY = /^[a-z0-9][a-z0-9_.-]{0,38}\/[a-z0-9_.-]{1,100}$/i;
const MAX_REPOSITORIES = 100_000;
const MAX_REFRESH_BATCH = 1600;
const DAY = 86_400_000;

function assertRepositoryKey(key, field) {
  if (typeof key !== 'string' || !REPOSITORY_KEY.test(key) || ['.', '..'].includes(key.split('/')[1])) {
    throw new Error(`Invalid metadata repository key in ${field}`);
  }
}

function assertRecord(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid metadata ${field}: expected an object`);
}

function assertDate(value, field, allowEmpty = false) {
  if (allowEmpty && value === '') return;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 19) !== value.slice(0, 19)) {
    throw new Error(`Invalid metadata date in ${field}`);
  }
}

export function validateRefreshState(state) {
  assertRecord(state, 'refresh state');
  if (Object.keys(state).length && state.version !== 1) throw new Error('Invalid metadata refresh state version');
  if (state.cursor !== undefined && state.cursor !== '') assertRepositoryKey(state.cursor, 'state.cursor');
  if (state.cycle !== undefined && (!Number.isSafeInteger(state.cycle) || state.cycle < 0)) {
    throw new Error('Invalid metadata refresh state cycle');
  }
  if (state.pending !== undefined) {
    if (!Array.isArray(state.pending) || state.pending.length > MAX_REPOSITORIES) throw new Error('Invalid metadata refresh state pending');
    state.pending.forEach((key) => assertRepositoryKey(key, 'state.pending'));
  }
  if (state.lastRunAt !== undefined) assertDate(state.lastRunAt, 'state.lastRunAt');
  if (state.lastRun !== undefined) {
    assertRecord(state.lastRun, 'state.lastRun');
    if (state.lastRun.retryAt !== undefined) assertDate(state.lastRun.retryAt, 'state.lastRun.retryAt', true);
    for (const field of ['totalRepositories', 'selected', 'attempted', 'refreshed', 'failed', 'deferred']) {
      if (state.lastRun[field] !== undefined && (!Number.isSafeInteger(state.lastRun[field]) || state.lastRun[field] < 0)) {
        throw new Error(`Invalid metadata refresh state lastRun.${field}`);
      }
    }
  }
}

export function validateMetadataCache(metadata) {
  assertRecord(metadata, 'cache');
  const entries = Object.entries(metadata);
  if (entries.length > MAX_REPOSITORIES) throw new Error('Metadata cache exceeds repository limit');
  for (const [key, value] of entries) {
    assertRepositoryKey(key, 'cache');
    assertRecord(value, `cache entry ${key}`);
    // Legacy cache rows have no fetchedAt; a present timestamp must remain trustworthy.
    for (const field of ['fetchedAt', 'lastAttemptAt', 'pushedAt', 'publishedAt']) {
      if (value[field] !== undefined) assertDate(value[field], `cache.${key}.${field}`, field === 'pushedAt' || field === 'publishedAt');
    }
  }
}

function timestamp(value) {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function repositoryKey(item) {
  if (typeof item?.repo?.owner !== 'string' || typeof item?.repo?.name !== 'string') {
    throw new Error('Invalid metadata item repository');
  }
  const key = `${item.repo.owner}/${item.repo.name}`;
  assertRepositoryKey(key, 'item.repo');
  return key.toLowerCase();
}

function describeError(error, code = 'request-failed') {
  return { code, message: String(error?.message || error) };
}

function rateLimitRetryAt(response, now) {
  const reset = response.headers?.get?.('x-ratelimit-reset');
  const after = response.headers?.get?.('retry-after');
  const times = [];
  if (reset) {
    if (!/^\d+$/.test(reset)) throw new Error('Invalid GitHub rate-limit reset header');
    times.push(Number(reset) * 1000);
  }
  if (after) {
    const retry = /^\d+$/.test(after) ? now + Number(after) * 1000 : Date.parse(after);
    if (!Number.isFinite(retry)) throw new Error('Invalid GitHub retry-after header');
    times.push(retry);
  }
  return times.length ? new Date(Math.max(...times)).toISOString() : '';
}

function validateTimeBudget(timeBudgetMs) {
  if (!Number.isSafeInteger(timeBudgetMs) || timeBudgetMs < 1 || timeBudgetMs > 90_000) {
    throw new Error('Metadata time budget must be an integer from 1 to 90000 milliseconds');
  }
}

/** Read public metadata only. A partial GraphQL response never becomes a successful empty lookup. */
export async function fetchRepositoryMetadata({ repoKeys, token, fetchImpl = fetch, timeBudgetMs = 90_000, clock = Date.now }) {
  if (!Array.isArray(repoKeys) || repoKeys.length > MAX_REFRESH_BATCH) throw new Error('Invalid metadata request repository count');
  repoKeys.forEach((key) => assertRepositoryKey(key, 'request'));
  validateTimeBudget(timeBudgetMs);
  const deadline = clock() + timeBudgetMs;
  const metadata = new Map();
  const errors = new Map();
  const attempted = [];
  let stopReason = '';
  let retryAt = '';
  const batchSize = token ? 40 : 1;
  for (let offset = 0; offset < repoKeys.length; offset += batchSize) {
    const remainingMs = Math.floor(deadline - clock());
    if (remainingMs <= 0) { stopReason = 'time-budget'; break; }
    const batch = repoKeys.slice(offset, offset + batchSize);
    attempted.push(...batch);
    try {
      let response;
      if (token) {
        const fields = batch.map((key, index) => {
          const [owner, name] = key.split('/');
          return `r${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
            defaultBranchRef { name target { oid } } latestRelease { tagName publishedAt }
            stargazerCount forkCount isArchived pushedAt usesCustomOpenGraphImage openGraphImageUrl
          }`;
        }).join('\n');
        response = await fetchImpl('https://api.github.com/graphql', {
          method: 'POST',
          headers: { 'User-Agent': 'agy-market-registry-builder/0.1', Accept: 'application/vnd.github+json',
            'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ query: `query { rateLimit { remaining resetAt } ${fields} }` }),
          signal: AbortSignal.timeout(Math.min(15_000, remainingMs))
        });
      } else {
        response = await fetchImpl(`https://api.github.com/repos/${batch[0]}`, {
          headers: { 'User-Agent': 'agy-market-registry-builder/0.1', Accept: 'application/vnd.github+json' },
          signal: AbortSignal.timeout(Math.min(8000, remainingMs))
        });
      }
      if (!response.ok) {
        const limited = response.status === 429 || (response.status === 403 &&
          (response.headers?.get?.('x-ratelimit-remaining') === '0' || response.headers?.get?.('retry-after')));
        const code = limited ? 'rate-limited' : `http-${response.status}`;
        for (const key of batch) errors.set(key, describeError(`GitHub metadata HTTP ${response.status}`, code));
        if (limited || response.status === 401 || response.status === 403 || response.status >= 500) {
          stopReason = code;
          retryAt = rateLimitRetryAt(response, clock());
          break;
        }
        continue;
      }
      const json = await response.json();
      if (token) {
        const graphErrors = Array.isArray(json.errors) ? json.errors : [];
        for (const [index, key] of batch.entries()) {
          const alias = `r${index}`;
          const relevant = graphErrors.filter((error) => !/^r\d+$/.test(error.path?.[0] || '') || error.path[0] === alias);
          const node = json.data?.[alias];
          if (relevant.length || !node || !Number.isSafeInteger(node.stargazerCount) || !Number.isSafeInteger(node.forkCount)) {
            errors.set(key, describeError(relevant.map((error) => error.message).join('; ') ||
              'Repository missing from GitHub GraphQL response', relevant.length ? 'graphql-error' : 'repository-unavailable'));
            continue;
          }
          metadata.set(key, {
            defaultBranch: node.defaultBranchRef?.name || '', commitSha: node.defaultBranchRef?.target?.oid || '',
            tag: node.latestRelease?.tagName || '', publishedAt: node.latestRelease?.publishedAt || node.pushedAt || '',
            pushedAt: node.pushedAt || '', stars: node.stargazerCount, forks: node.forkCount,
            archived: Boolean(node.isArchived), customOgImage: node.usesCustomOpenGraphImage ? (node.openGraphImageUrl || '') : ''
          });
        }
        const limited = graphErrors.some((error) => error.type === 'RATE_LIMITED' ||
          error.extensions?.code === 'RATE_LIMITED' || /rate limit/i.test(error.message || ''));
        if (limited || (typeof json.data?.rateLimit?.remaining === 'number' && json.data.rateLimit.remaining < 200)) {
          stopReason = limited ? 'rate-limited' : 'rate-limit-reserve';
          retryAt = json.data?.rateLimit?.resetAt || '';
          assertDate(retryAt, 'GitHub rateLimit.resetAt', true);
          break;
        }
      } else {
        if (!json || typeof json !== 'object' || !Number.isSafeInteger(json.stargazers_count)) {
          throw new Error('Invalid GitHub repository metadata response');
        }
        metadata.set(batch[0], {
          defaultBranch: json.default_branch || '', commitSha: '', tag: '',
          publishedAt: json.pushed_at || '', pushedAt: json.pushed_at || '',
          stars: json.stargazers_count, forks: json.forks_count, archived: Boolean(json.archived)
        });
        const remaining = response.headers?.get?.('x-ratelimit-remaining');
        if (remaining !== null && remaining !== undefined && Number(remaining) < 5) {
          stopReason = 'rate-limit-reserve';
          retryAt = rateLimitRetryAt(response, clock());
          break;
        }
      }
    } catch (error) {
      for (const key of batch) {
        errors.set(key, describeError(error));
        metadata.delete(key);
      }
      retryAt = '';
      stopReason = clock() >= deadline ? 'time-budget' : 'request-failed';
      break;
    }
  }
  return { metadata, errors, attempted, deferred: repoKeys.slice(attempted.length), stopReason, retryAt };
}

/** Reserve at least 75% of each batch for a stable full rotation; priority work cannot starve it. */
export async function refreshCatalogMetadata({
  items, previousMetadata = {}, previousState = {}, token = '', fetchImpl = fetch,
  now = Date.now(), limit = token ? 1600 : 40, logger = console, timeBudgetMs = 90_000, clock = Date.now
}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_REFRESH_BATCH) throw new Error('Metadata refresh limit must be an integer from 1 to 1600');
  if (!Number.isSafeInteger(now) || !Number.isFinite(new Date(now).getTime())) throw new Error('Invalid metadata refresh time');
  if (!Array.isArray(items) || items.length > 250_000) throw new Error('Invalid metadata catalog item count');
  validateRefreshState(previousState);
  validateMetadataCache(previousMetadata);
  validateTimeBudget(timeBudgetMs);
  const at = new Date(now).toISOString();
  const keys = [...new Set(items.map(repositoryKey))].sort();
  if (keys.length > MAX_REPOSITORIES) throw new Error('Metadata catalog exceeds repository limit');
  const metadata = Object.fromEntries(Object.entries(previousMetadata).map(([key, value]) => [key.toLowerCase(), { ...value }]));
  const keySet = new Set(keys);
  const cursor = (previousState.cursor ?? '').toLowerCase();
  let start = keys.findIndex((key) => key > cursor);
  if (start < 0) start = 0;
  const ordered = [...keys.slice(start), ...keys.slice(0, start)];
  const budget = Math.min(limit, keys.length);
  const rotation = ordered.slice(0, Math.ceil(budget * 0.75));
  const chosen = new Set(rotation);
  const pending = [...new Set((previousState.pending || []).map((key) => key.toLowerCase()).filter((key) => keySet.has(key)))];
  const observedUpdates = new Map();
  for (const item of items) {
    const key = repositoryKey(item);
    observedUpdates.set(key, Math.max(observedUpdates.get(key) || 0, timestamp(item.latest?.publishedAt)));
  }
  const priority = keys.filter((key) => !chosen.has(key)).sort((a, b) => {
    const score = (key) => {
      const cached = metadata[key];
      const fetchedAt = timestamp(cached?.fetchedAt);
      const updated = Math.max(timestamp(cached?.pushedAt), observedUpdates.get(key) || 0);
      return [updated > fetchedAt ? 1 : 0, !fetchedAt || now - fetchedAt >= 7 * DAY ? 1 : 0, -fetchedAt];
    };
    const left = score(a), right = score(b);
    return right[0] - left[0] || right[1] - left[1] || right[2] - left[2] || a.localeCompare(b);
  });
  const selected = [...rotation];
  for (const key of [...pending, ...priority]) {
    if (selected.length >= budget) break;
    if (!chosen.has(key)) { chosen.add(key); selected.push(key); }
  }
  const retryAt = previousState.lastRun?.retryAt || '';
  const response = timestamp(retryAt) > now
    ? { metadata: new Map(), errors: new Map(), attempted: [], deferred: selected, stopReason: 'rate-limit-cooldown', retryAt }
    : await fetchRepositoryMetadata({ repoKeys: selected, token, fetchImpl, timeBudgetMs, clock });
  const source = token ? 'github-graphql' : 'github-rest';
  let nextCursor = cursor;
  let cycle = previousState.cycle ?? 0;
  const rotationSet = new Set(rotation);
  for (const key of response.attempted) {
    if (rotationSet.has(key)) {
      if (nextCursor && key <= nextCursor) cycle += 1;
      nextCursor = key;
    }
    const error = response.errors.get(key);
    metadata[key] = error
      ? { ...metadata[key], lastAttemptAt: at, refreshStatus: 'failed', lastError: error }
      : { ...metadata[key], ...response.metadata.get(key), fetchedAt: at, lastAttemptAt: at,
        source, refreshStatus: 'success', lastError: null };
  }
  const attempted = new Set(response.attempted);
  const nextPending = [...new Set([...response.deferred, ...pending.filter((key) => !attempted.has(key)), ...response.errors.keys()])];
  const report = {
    totalRepositories: keys.length, selected: selected.length, attempted: response.attempted.length,
    refreshed: response.metadata.size, failed: response.errors.size, deferred: response.deferred.length,
    status: response.stopReason || (response.errors.size ? 'partial' : 'complete'),
    retryAt: response.retryAt, errors: [...response.errors].map(([repo, error]) => ({ repo, ...error }))
  };
  if (report.failed || report.deferred || response.stopReason) logger.warn('[catalog] Metadata refresh incomplete', report);
  return { metadata, state: { version: 1, cursor: nextCursor, cycle, pending: nextPending, lastRunAt: at, lastRun: report },
    refreshed: response.metadata.size, report };
}

/** Metadata describes the repository; a verified installation target remains immutable. */
export function applyCatalogMetadata(items, metadata, { updateBranch = false } = {}) {
  return items.map((item) => {
    const source = metadata[repositoryKey(item)];
    if (!source) return item;
    const reviewed = item.tags?.includes('dsh-market') && item.compatibility;
    const pinned = Boolean(item.verifiedInstall);
    const branch = updateBranch && !pinned && !reviewed
      ? source.defaultBranch || item.repo.defaultBranch || 'main' : item.repo.defaultBranch || 'main';
    const sameBranch = source.defaultBranch === branch;
    const release = !pinned && sameBranch && !item.repo.subdir && item.type !== 'skill' && !reviewed &&
      /^v?\d+\.\d+\.\d+(?:[-+][\da-z.+-]+)?$/i.test(source.tag || '');
    return {
      ...item,
      status: source.archived ? 'archived' : item.status,
      stats: { ...item.stats,
        stars: Number.isSafeInteger(source.stars) ? source.stars : item.stats?.stars,
        forks: Number.isSafeInteger(source.forks) ? source.forks : item.stats?.forks },
      iconUrl: item.iconUrl || source.customOgImage || '',
      metadataProvenance: { source: source.source || 'legacy-cache', fetchedAt: source.fetchedAt || '',
        lastAttemptAt: source.lastAttemptAt || '', status: source.refreshStatus || 'cached', error: source.lastError || null },
      latest: pinned ? item.latest : {
        ...item.latest,
        ...(release ? { version: source.tag.replace(/^v/i, ''), tag: source.tag,
          publishedAt: source.publishedAt || item.latest?.publishedAt } : {}),
        ...(updateBranch && sameBranch && source.commitSha ? { commitSha: source.commitSha } : {})
      },
      repo: pinned ? item.repo : { ...item.repo, defaultBranch: branch },
      readmeUrl: updateBranch && !pinned && !item.repo.subdir
        ? `https://raw.githubusercontent.com/${item.repo.owner}/${item.repo.name}/${branch}/README.md` : item.readmeUrl
    };
  });
}
