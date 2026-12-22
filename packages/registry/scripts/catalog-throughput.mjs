const defaultBudgetMs = 15 * 60 * 1000;

export function observeRateLimits(fetchImpl = globalThis.fetch) {
  const observation = { retryAt: null, remaining: null, limit: null, resetAt: null };
  observation.fetchImpl = async (...args) => {
    const response = await fetchImpl(...args);
    const remaining = response.headers.get('x-ratelimit-remaining');
    if (new URL(args[0]).hostname === 'api.github.com' && response.headers.get('x-ratelimit-resource') === 'core' &&
        /^\d+$/.test(remaining) && (observation.remaining === null || Number(remaining) <= observation.remaining)) {
      observation.remaining = Number(remaining);
      const limit = Number(response.headers.get('x-ratelimit-limit'));
      if (Number.isSafeInteger(limit) && limit > 0) observation.limit = limit;
      const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000;
      if (reset > Date.now() && reset < 8.64e15) observation.resetAt = new Date(reset).toISOString();
    }
    if ([403, 429].includes(response.status)) {
      const after = response.headers.get('retry-after');
      const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000;
      const delay = after && /^\d+$/.test(after) ? Date.now() + Number(after) * 1000 : Date.parse(after);
      const date = Math.max(Number.isFinite(delay) ? delay : 0, Number.isFinite(reset) ? reset : 0);
      if (date > Date.now() && date <= 8640000000000000) observation.retryAt = new Date(date).toISOString();
    }
    return response;
  };
  return observation;
}

export function retryDetails(error, now = Date.now()) {
  const rateLimited = [403, 429].includes(error?.httpStatus) || error?.reasonCode === 'rate-limited';
  if (!rateLimited) return { reasonCode: error?.reasonCode || (error?.httpStatus >= 500 ? 'upstream-unavailable' : 'verification-error') };
  const supplied = Date.parse(error.retryAt);
  return { reasonCode: 'rate-limited', retryAt: new Date(Number.isFinite(supplied) && supplied > now ? supplied : now + 60 * 60 * 1000).toISOString() };
}

export function planIntake({ previous = {}, backlog = 0, limit, concurrency, budgetMs = defaultBudgetMs } = {}) {
  if (!Number.isInteger(budgetMs) || budgetMs < 1000 || budgetMs > 30 * 60 * 1000) throw new Error('Catalog budget must be between 1000 and 1800000 ms');
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 96)) throw new Error('Catalog batch limit must be an integer from 1 to 96');
  if (concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 6)) throw new Error('Catalog verification concurrency must be an integer from 1 to 6');
  const samples = (previous.results || []).map((row) => row.elapsedMs).filter((ms) => Number.isFinite(ms) && ms > 0);
  const averageElapsedMs = samples.length ? Math.ceil(samples.reduce((sum, ms) => sum + ms, 0) / samples.length) : null;
  const throttled = previous.throughput?.stopReason === 'rate-limited';
  const workers = concurrency ?? (throttled ? 2 : averageElapsedMs && backlog > 128 ? 6 : 4);
  const capacity = averageElapsedMs ? Math.max(1, Math.floor(budgetMs * workers * 0.8 / averageElapsedMs)) : 64;
  return { batchLimit: Math.min(limit ?? (throttled ? 32 : averageElapsedMs && backlog > 64 ? 96 : 64), capacity),
    concurrency: workers, budgetMs, averageElapsedMs, backlog, stopReason: null, retryAt: null };
}

export const maxDshCandidates = 128;
export const intakeQueueLimit = 700;

export function planDiscovery({ previous, token, backlog = 0, maintenanceBacklog = 0, budgetMs = 300000,
  probeLimit, candidateLimit = maxDshCandidates } = {}) {
  if (!Number.isSafeInteger(backlog) || backlog < 0 || !Number.isSafeInteger(maintenanceBacklog) ||
      maintenanceBacklog < 0 || maintenanceBacklog > backlog) throw new Error('Invalid discovery verification backlog');
  const maximum = probeLimit ?? (token ? 96 : 12);
  if (!Number.isSafeInteger(maximum) || maximum < 0 || maximum > 96 ||
      !Number.isSafeInteger(candidateLimit) || candidateLimit < 0 || candidateLimit > maxDshCandidates ||
      !Number.isSafeInteger(budgetMs) || budgetMs < 1000 || budgetMs > 600000) throw new Error('Invalid discovery budget or limit');
  if (previous && (typeof previous !== 'object' ||
      (previous.averageProbeMs !== null && (!Number.isFinite(previous.averageProbeMs) || previous.averageProbeMs <= 0)) ||
      ![null, 'rate-limited', 'time-budget', 'request-budget'].includes(previous.stopReason) ||
      (previous.retryAt !== null && !Number.isFinite(Date.parse(previous.retryAt))))) throw new Error('Invalid discovery throughput state');
  const averageProbeMs = previous?.averageProbeMs || null;
  const throttled = previous?.stopReason === 'rate-limited';
  const incoming = backlog - maintenanceBacklog;
  const pressure = incoming >= 600 || backlog >= intakeQueueLimit;
  const concurrency = throttled || pressure ? 2 : 4;
  const capacity = averageProbeMs ? Math.max(1, Math.floor(budgetMs * concurrency * 0.8 / averageProbeMs)) : maximum;
  const headroom = Math.min(Math.max(0, intakeQueueLimit - incoming), pressure || throttled ? 64 : intakeQueueLimit);
  const candidates = Math.min(candidateLimit, headroom, throttled || incoming >= 600 ? 16 : pressure ? 32 : maxDshCandidates);
  const topicLimit = Math.min(125, headroom - candidates);
  return { probeLimit: candidates ? Math.min(maximum, capacity, throttled || pressure ? Math.max(1, Math.ceil(maximum / 2)) : maximum) : 0,
    candidateLimit: candidates, topicLimit, concurrency, budgetMs, backlog, maintenanceBacklog, averageProbeMs,
    stopReason: null, retryAt: null };
}
