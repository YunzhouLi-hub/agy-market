import { isDeepStrictEqual } from 'node:util';
import { verifiedCatalogCommit } from '../../shared/src/index.mjs';
import { classifyCatalogSection } from '../../plugin/server/catalog.mjs';
import { normalizeCandidate, readKind, kinds } from './catalog-discovery.mjs';

const hour = 3600000;
export const ruleVersion = 'static-install-2';

export function reusableVerdict(previous, candidate, commit) {
  if (!previous || previous.ruleVersion !== ruleVersion || previous.commitSha !== commit.sha ||
      previous.verifiedBranch !== commit.branch || candidate.key !== previous.candidate.key ||
      candidate.origin !== previous.candidate.origin || candidate.discoveredManifest !== previous.candidate.discoveredManifest ||
      (candidate.origin === 'submission' && !isDeepStrictEqual(candidate, previous.candidate))) return null;
  const { status, reasonCode, reason, evidence, item } = previous;
  if (status === 'accepted' && verifiedCatalogCommit(item) === commit.sha ||
      status === 'review-required' && ['compatibility-unproven','safety-review'].includes(reasonCode) ||
      status === 'rejected' && ['unsupported-manifest','installer-mismatch'].includes(reasonCode)) {
    return { status, reasonCode, reason, evidence, item, reused: true };
  }
  return null;
}

function baselinePriority(item) {
  if (item.compatibility || item.type === 'sidecar' || item.tags?.includes('antigravity-plugin')) return 2;
  return item.tags?.includes('openvsx') ? 0 : 1;
}

export function baselineCandidates(base, existing, limit) {
  if (limit <= 0) return [];
  const seen = new Set(existing.map(c => JSON.stringify([c.url.toLowerCase(), c.subdir, c.ref])));
  const groups = { plugins: [], themes: [], skill: [], mcp: [] };
  const ranked = [...base.items].sort((a, b) =>
    baselinePriority(b) - baselinePriority(a) ||
    (b.featuredWeight || 0) - (a.featuredWeight || 0) ||
    (b.stats?.stars || 0) - (a.stats?.stars || 0));
  const sampled = new Set();
  const remaining = new Map(Object.values(groups).map(group => [group, []]));
  for (const item of ranked) {
    if (verifiedCatalogCommit(item) || item.type === 'patch' || item.sourceFormat === 'patch-script') continue;
    const section = classifyCatalogSection(item);
    const group = groups[section === 'themes' ? 'themes' : ['skill', 'mcp'].includes(item.type) ? item.type : 'plugins'];
    if (group.length >= limit) continue;
    const { url, subdir = '', defaultBranch } = item.repo;
    if (!url || !defaultBranch || url.toLowerCase() === 'https://github.com/yunzhouli-hub/agy-market') continue;
    if (seen.has(JSON.stringify([url.toLowerCase(), subdir, '']))) continue;
    const key = JSON.stringify([url.toLowerCase(), subdir, defaultBranch]);
    if (seen.has(key)) continue;
    const duplicate = sampled.has(url.toLowerCase());
    if (duplicate && remaining.get(group).length >= limit) continue;
    seen.add(key);
    try {
      const candidate = normalizeCandidate({ url, subdir, branch: defaultBranch }, 'baseline');
      if (duplicate) {
        remaining.get(group).push(candidate);
        continue;
      }
      group.push(candidate);
      sampled.add(url.toLowerCase());
    } catch (error) {
      console.warn('[catalog] Ineligible baseline source', item.id, error.message);
    }
  }
  for (const [group, others] of remaining) group.push(...others.slice(0, limit - group.length));
  const result = [];
  for (let i = 0; result.length < limit && i < limit; i++) {
    for (const group of Object.values(groups)) {
      if (group[i]) result.push(group[i]);
      if (result.length === limit) break;
    }
  }
  return result;
}

export function prepareQueue({ previous, submissions, discovered, now }) {
  const submitted = new Set(submissions.map(c => c.key));
  const kept = c => c?.key && (c.origin !== 'submission' || submitted.has(c.key));
  const known = new Map((previous.results || []).filter(row => kept(row.candidate)).map(row => [row.candidate.key,row]));
  const candidates = new Map([...known].map(([key,row]) => [key,row.candidate]));
  for (const c of [...(previous.pending || []).filter(kept), ...discovered, ...submissions]) {
    if (c.origin === 'github-topic' && candidates.get(c.key)?.discoveredManifest) continue;
    candidates.set(c.key,c);
  }
  const pending = new Map();
  const waitingSince = {};
  const due = [];
  for (const candidate of candidates.values()) {
    const { key, origin, discoveredManifest } = candidate;
    const last = known.get(key);
    const changed = !last || (origin === 'submission' && !isDeepStrictEqual(last.candidate,candidate)) ||
      (discoveredManifest && last.candidate.discoveredManifest !== discoveredManifest);
    const kind = changed ? 'first' : last.status === 'deferred' ? 'retry' :
      last.status === 'review-required' ? 'review' : 'recheck';
    if (changed) pending.set(key,candidate);
    const ready = changed ? now : last.retryAt ? Date.parse(last.retryAt) :
      Date.parse(last.checkedAt) + (kind === 'retry' ? 6 : 7 * 24) * hour;
    if (ready > now) continue;
    waitingSince[key] = previous.waitingSince?.[key] ?? new Date(ready).toISOString();
    due.push({candidate,kind,since:Date.parse(waitingSince[key])});
  }
  due.sort((a,b) => a.since - b.since);
  const maintenanceBacklog = due.filter(row => row.kind === 'review' || row.kind === 'recheck').length;
  return { known, pending, waitingSince, due, maintenanceBacklog };
}

export function queueStats({due,waitingSince}, completed, now) {
  const queues = { first:0, recheck:0, retry:0, review:0 };
  let oldestWaitMs = 0;
  for (const { candidate,kind,since } of due) {
    if (completed.has(candidate.key)) { delete waitingSince[candidate.key]; continue; }
    queues[kind]++;
    oldestWaitMs = Math.max(oldestWaitMs, now - since);
  }
  return { queues, oldestWaitMs, backlog: due.length - completed.size };
}

export function selectBatch({ due }, limit) {
  const selected = new Set();
  const take = (matches, slots) => {
    for (const row of due) {
      if (slots <= 0 || selected.size >= limit) break;
      if (selected.has(row.candidate) || !matches(row)) continue;
      selected.add(row.candidate);
      slots--;
    }
  };
  const manifest = row => readKind(new Set([row.candidate.discoveredManifest]))[0];
  take(row => row.candidate.origin === 'submission', Math.ceil(limit / 6));
  take(row => row.kind === 'first' && [kinds.native,kinds.sidecar].includes(manifest(row)), Math.floor(limit / 8));
  take(row => row.kind === 'first' && [kinds.claude,kinds.gemini].includes(manifest(row)), Math.floor(limit / 8));
  take(row => row.kind === 'first' && row.candidate.origin === 'baseline', Math.floor(limit / 8));
  take(row => row.kind === 'first' && manifest(row) === kinds.mcp, Math.floor(limit / 16));
  take(row => row.kind === 'first' && manifest(row) === kinds.skill, Math.floor(limit / 16));
  take(row => row.kind === 'first' && row.candidate.discoveredManifest, Math.max(1, Math.floor(limit / 16)));
  take(row => row.kind === 'first' && row.candidate.origin === 'github-topic', Math.floor(limit / 16));
  for (const kind of ['retry','recheck','review']) take(row => row.kind === kind, Math.floor(limit / 16));
  take(row => row.kind === 'first', Math.max(1, Math.floor(limit / 10)));
  take(() => true, limit);
  return [...selected];
}

export function requestReserve(limit) {
  return Number.isSafeInteger(limit) && limit > 0 ? Math.min(500, Math.ceil(limit / 10)) : 0;
}

export function nextWindow(plan, {remaining,elapsedMs,completed}) {
  if (!Number.isFinite(remaining) || !completed || !elapsedMs) return 0;
  const timeCapacity = Math.floor((plan.budgetMs - elapsedMs) * completed * 0.8 / elapsedMs);
  const requestCapacity = Math.floor((remaining - (plan.reserve ?? 0)) / 12);
  return Math.max(0, Math.min(plan.batchLimit, timeCapacity, requestCapacity));
}

export function recordRound(catalog, throughput, metadata) {
  const history = throughput.history || [];
  const previous = history.at(-1)?.sections;
  const sections = Object.fromEntries(['plugins','themes','skills-mcp'].map(key => [key,{total:0,verified:0}]));
  for (const item of catalog.items) {
    const section = sections[classifyCatalogSection(item)];
    section.total++;
    if (verifiedCatalogCommit(item)) section.verified++;
  }
  for (const [key,section] of Object.entries(sections)) {
    const last = previous?.[key];
    section.net = last ? section.total - last.total : null;
    section.verifiedNet = last ? section.verified - last.verified : null;
  }
  const { checked, reused, queues, oldestWaitMs, elapsedMs, remaining, stopReason, reasons, windows } = throughput;
  throughput.sections = sections;
  throughput.history = [...history.slice(-7), { generatedAt:catalog.generatedAt, sections, checked, reused, queues,
    oldestWaitMs, elapsedMs, remaining, stopReason, reasons, windows, metadataFailed:metadata.failed }];
}
