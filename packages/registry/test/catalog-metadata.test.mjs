import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCatalogMetadata, fetchRepositoryMetadata, refreshCatalogMetadata } from '../scripts/catalog-metadata.mjs';

const NOW = Date.parse('2026-12-08T00:00:00Z');
const quiet = { warn() {} };
const itemsFor = (count) => Array.from({ length: count }, (_, index) => ({
  id: `repo-${index}`, repo: { owner: 'acme', name: `repo-${String(index).padStart(4, '0')}`, defaultBranch: 'main' },
  stats: { stars: 1, forks: 0 }, latest: { version: '1.0.0', commitSha: 'a'.repeat(40), publishedAt: '2025-01-01T00:00:00Z' },
  type: 'plugin', status: 'active'
}));
const keysIn = (options) => [...JSON.parse(options.body).query.matchAll(/r\d+: repository\(owner: "([^"]+)", name: "([^"]+)"\)/g)]
  .map((match) => `${match[1]}/${match[2]}`);
const nodeFor = (key) => ({ defaultBranchRef: { name: 'main', target: { oid: 'b'.repeat(40) } },
  latestRelease: { tagName: 'v2.0.0', publishedAt: '2026-12-07T00:00:00Z' },
  pushedAt: '2026-12-07T00:00:00Z', stargazerCount: 42, forkCount: 3, isArchived: false, name: key });
const reply = (keys, remaining = 5000) => Response.json({ data: {
  ...Object.fromEntries(keys.map((key, index) => [`r${index}`, nodeFor(key)])), rateLimit: { remaining }
} });

test('metadata rotation covers more than 1600 repos and survives serialized state without dropping cache', async () => {
  const items = itemsFor(3601);
  const observed = new Set();
  let previous = { metadata: { 'retired/repository': { stars: 900, fetchedAt: '2025-01-01T00:00:00Z' } }, state: {} };
  for (let run = 0; run < 4; run += 1) {
    const result = await refreshCatalogMetadata({ items, token: 'fixture', now: NOW + run * 1000,
      previousMetadata: previous.metadata, previousState: previous.state, logger: quiet,
      fetchImpl: async (_, options) => {
        const keys = keysIn(options); keys.forEach((key) => observed.add(key)); return reply(keys);
      }
    });
    assert.equal(result.report.attempted, 1600);
    assert.equal(result.metadata['retired/repository'].stars, 900);
    previous = JSON.parse(JSON.stringify(result));
  }
  assert.equal(observed.size, 3601);
  assert.equal(Object.keys(previous.metadata).length, 3602);
  assert.ok(previous.state.cycle >= 1);
  assert.equal(previous.metadata['acme/repo-3600'].source, 'github-graphql');
  assert.ok(previous.metadata['acme/repo-3600'].fetchedAt);
});

test('recent updates and stale metadata receive priority without displacing rotation progress', async () => {
  const items = itemsFor(20);
  items[19].latest.publishedAt = '2026-12-08T00:00:00Z';
  const previousMetadata = Object.fromEntries(items.map((item) => [`acme/${item.repo.name}`, {
    stars: 2, fetchedAt: '2026-12-07T00:00:00Z'
  }]));
  previousMetadata['acme/repo-0018'].fetchedAt = '2020-01-01T00:00:00Z';
  let selected;
  const result = await refreshCatalogMetadata({ items, previousMetadata, token: 'fixture', now: NOW, limit: 8,
    logger: quiet, fetchImpl: async (_, options) => { selected = keysIn(options); return reply(selected); }
  });
  assert.deepEqual(selected.slice(0, 6), items.slice(0, 6).map((item) => `acme/${item.repo.name}`));
  assert.ok(selected.includes('acme/repo-0019'));
  assert.ok(selected.includes('acme/repo-0018'));
  assert.equal(result.state.cursor, 'acme/repo-0005');
});

test('GraphQL partial failure preserves successful data, old failed data and per-repo error evidence', async () => {
  const warnings = [];
  const result = await refreshCatalogMetadata({ items: itemsFor(2), token: 'fixture', now: NOW,
    previousMetadata: { 'acme/repo-0001': { stars: 7, fetchedAt: '2026-12-01T00:00:00Z', source: 'github-graphql' } },
    logger: { warn: (...args) => warnings.push(args) }, fetchImpl: async () => Response.json({
      data: { r0: nodeFor('success'), r1: null },
      errors: [{ path: ['r1'], type: 'NOT_FOUND', message: 'Repository not accessible' }]
    })
  });
  assert.equal(result.refreshed, 1);
  assert.equal(result.metadata['acme/repo-0000'].stars, 42);
  assert.equal(result.metadata['acme/repo-0001'].stars, 7);
  assert.equal(result.metadata['acme/repo-0001'].fetchedAt, '2026-12-01T00:00:00Z');
  assert.equal(result.metadata['acme/repo-0001'].refreshStatus, 'failed');
  assert.match(result.metadata['acme/repo-0001'].lastError.message, /not accessible/);
  assert.deepEqual(result.state.pending, ['acme/repo-0001']);
  assert.equal(result.report.status, 'partial');
  assert.equal(warnings.length, 1);
});

test('rate-limit reserve persists the unattempted tail and resumes from the last attempted rotation repository', async () => {
  const items = itemsFor(90);
  const first = await refreshCatalogMetadata({ items, token: 'fixture', now: NOW, limit: 80, logger: quiet,
    fetchImpl: async (_, options) => reply(keysIn(options), 100)
  });
  assert.equal(first.report.attempted, 40);
  assert.equal(first.report.deferred, 40);
  assert.equal(first.report.status, 'rate-limit-reserve');
  assert.equal(first.state.cursor, 'acme/repo-0039');
  assert.equal(first.state.pending[0], 'acme/repo-0040');
  const persisted = JSON.parse(JSON.stringify(first));
  const queried = [];
  const next = await refreshCatalogMetadata({ items, token: 'fixture', now: NOW + 1000, limit: 80,
    previousMetadata: persisted.metadata, previousState: persisted.state, logger: quiet,
    fetchImpl: async (_, options) => { const keys = keysIn(options); queried.push(...keys); return reply(keys); }
  });
  assert.equal(queried[0], 'acme/repo-0040');
  assert.deepEqual(next.state.pending, []);
  assert.equal(Object.keys(next.metadata).length, 90);
});

test('HTTP rate limit and transport errors are explicit and keep old snapshots for retry', async () => {
  for (const [status, fetchImpl] of [
    ['rate-limited', async () => new Response('', { status: 429 })],
    ['request-failed', async () => { throw new Error('socket interrupted'); }],
    ['partial', async () => Response.json({ errors: [{ message: 'Unexpected query failure' }] })]
  ]) {
    const result = await refreshCatalogMetadata({ items: itemsFor(50), token: 'fixture', now: NOW, logger: quiet, fetchImpl });
    assert.equal(result.report.status, status);
    assert.ok(result.report.failed > 0);
    assert.equal(result.state.pending.length, 50);
    assert.ok(result.report.errors.every((error) => error.repo && error.message));
  }
});

test('verified install targets stay pinned while display metadata and its provenance refresh', () => {
  const [item] = itemsFor(1);
  item.verifiedInstall = { commitSha: 'a'.repeat(40), status: 'passed' };
  const metadata = { 'acme/repo-0000': { stars: 100, forks: 10, defaultBranch: 'next', commitSha: 'b'.repeat(40),
    tag: 'v9.0.0', source: 'github-graphql', fetchedAt: new Date(NOW).toISOString(), refreshStatus: 'success' } };
  const [updated] = applyCatalogMetadata([item], metadata, { updateBranch: true });
  assert.deepEqual(updated.latest, item.latest);
  assert.deepEqual(updated.repo, item.repo);
  assert.deepEqual(updated.verifiedInstall, item.verifiedInstall);
  assert.equal(updated.stats.stars, 100);
  assert.equal(updated.metadataProvenance.source, 'github-graphql');
});

test('renamed case and catalog additions retain the cursor and cache instead of restarting at the top', async () => {
  const items = itemsFor(10);
  items[0].repo.owner = 'Acme';
  const queried = [];
  const result = await refreshCatalogMetadata({ items, previousState: { version: 1, cursor: 'acme/repo-0004' },
    previousMetadata: { 'Acme/repo-0000': { stars: 999 } }, limit: 4, token: 'fixture', now: NOW, logger: quiet,
    fetchImpl: async (_, options) => { const keys = keysIn(options); queried.push(...keys); return reply(keys); }
  });
  assert.equal(queried[0], 'acme/repo-0005');
  assert.equal(result.state.cursor, 'acme/repo-0007');
  assert.ok(result.metadata['acme/repo-0000']);
  assert.equal(result.metadata['Acme/repo-0000'], undefined);
});

test('REST refresh rotates too and cannot bind an old GraphQL commit to a changed default branch', async () => {
  const urls = [];
  const result = await refreshCatalogMetadata({ items: itemsFor(6), now: NOW, limit: 4,
    previousState: { version: 1, cursor: 'acme/repo-0002' },
    previousMetadata: { 'acme/repo-0003': { defaultBranch: 'main', commitSha: 'a'.repeat(40), tag: 'v1.0.0' } },
    logger: quiet, fetchImpl: async (url) => {
      urls.push(url);
      return Response.json({ default_branch: 'next', pushed_at: '2026-12-08T00:00:00Z',
        stargazers_count: 8, forks_count: 1, archived: false });
    }
  });
  assert.equal(urls[0], 'https://api.github.com/repos/acme/repo-0003');
  assert.equal(result.metadata['acme/repo-0003'].source, 'github-rest');
  assert.equal(result.metadata['acme/repo-0003'].commitSha, '');
  assert.equal(result.metadata['acme/repo-0003'].tag, '');
  assert.equal(result.state.cursor, 'acme/repo-0005');
});

test('corrupt persisted state and cache dates fail before network while empty state and legacy cache migrate', async () => {
  const corruptStates = [null, [], 1, { version: 2 }, { cursor: 'acme/repo-0000' },
    { version: 1, cursor: 10 }, { version: 1, cursor: null }, { version: 1, pending: 'acme/repo-0000' },
    { version: 1, pending: [2] }, { version: 1, pending: ['../../private'] }, { version: 1, cycle: -1 },
    { version: 1, lastRunAt: 'yesterday' }, { version: 1, lastRunAt: '2026-02-30T00:00:00Z' },
    { version: 1, lastRun: [] }, { version: 1, lastRun: { retryAt: 1234 } },
    { version: 1, lastRun: { retryAt: 'bad-date' } }];
  for (const previousState of corruptStates) {
    await assert.rejects(refreshCatalogMetadata({ items: itemsFor(1), previousState,
      fetchImpl: async () => assert.fail('corrupt state must not reach network') }), /Invalid metadata/);
  }
  for (const previousMetadata of [null, [], { 'acme/repo-0000': null },
    { 'acme/repo-0000': { fetchedAt: 'not-a-date' } }, { 'acme/repo-0000': { pushedAt: 'bad' } }]) {
    await assert.rejects(refreshCatalogMetadata({ items: itemsFor(1), previousMetadata,
      fetchImpl: async () => assert.fail('corrupt cache must not reach network') }), /Invalid metadata/);
  }
  const migrated = await refreshCatalogMetadata({ items: itemsFor(1), previousState: {},
    previousMetadata: { 'acme/repo-0000': { stars: 12 } }, token: 'fixture', now: NOW, logger: quiet,
    fetchImpl: async () => new Response('', { status: 404 }) });
  assert.equal(migrated.metadata['acme/repo-0000'].stars, 12);
  assert.equal(migrated.state.version, 1);
});

test('unsafe repository keys and excessive request batches fail without making requests', async () => {
  for (const repoKeys of [['acme/..'], ['acme/../secret'], ['https://example.com/repo'], [null],
    [`${'a'.repeat(40)}/repo`], [`acme/${'r'.repeat(101)}`], Array(1601).fill('acme/repo')]) {
    await assert.rejects(fetchRepositoryMetadata({ repoKeys, fetchImpl: async () => assert.fail('unsafe input reached network') }),
      /Invalid metadata/);
  }
  await assert.rejects(refreshCatalogMetadata({ items: [{ repo: { owner: 'acme', name: '..' } }] }), /Invalid metadata/);
  await assert.rejects(refreshCatalogMetadata({ items: [], limit: 1601 }), /from 1 to 1600/);
});

test('persisted retry-after cooldown prevents network work and resumes after expiry', async () => {
  const items = itemsFor(40);
  const limited = await refreshCatalogMetadata({ items, now: NOW, clock: () => NOW, token: 'fixture', logger: quiet,
    fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '3600' } }) });
  assert.equal(limited.report.retryAt, new Date(NOW + 3_600_000).toISOString());
  const restored = JSON.parse(JSON.stringify(limited));
  const cooling = await refreshCatalogMetadata({ items, now: NOW + 1000, token: 'fixture', logger: quiet,
    previousState: restored.state, previousMetadata: restored.metadata,
    fetchImpl: async () => assert.fail('cooldown must skip network') });
  assert.equal(cooling.report.status, 'rate-limit-cooldown');
  assert.equal(cooling.report.attempted, 0);
  assert.equal(cooling.report.deferred, 40);
  assert.equal(cooling.state.cursor, limited.state.cursor);
  assert.deepEqual(cooling.metadata, limited.metadata);
  const resumed = await refreshCatalogMetadata({ items, now: NOW + 3_600_001, token: 'fixture', logger: quiet,
    previousState: cooling.state, previousMetadata: cooling.metadata,
    fetchImpl: async (_, options) => reply(keysIn(options)) });
  assert.equal(resumed.report.refreshed, 40);
  assert.equal(resumed.report.retryAt, '');
});

test('time budget bounds GraphQL batches and persists the unattempted tail for the next run', async () => {
  let elapsed = 0;
  let calls = 0;
  const result = await refreshCatalogMetadata({ items: itemsFor(120), token: 'fixture', now: NOW,
    timeBudgetMs: 90, clock: () => elapsed, logger: quiet, fetchImpl: async (_, options) => {
      calls += 1;
      elapsed += 50;
      return reply(keysIn(options));
    } });
  assert.equal(calls, 2);
  assert.equal(result.report.status, 'time-budget');
  assert.equal(result.report.attempted, 80);
  assert.equal(result.report.refreshed, 80);
  assert.equal(result.report.deferred, 40);
  assert.equal(result.state.pending[0], 'acme/repo-0080');
  assert.equal(result.state.cursor, 'acme/repo-0079');
  await assert.rejects(refreshCatalogMetadata({ items: [], timeBudgetMs: 90_001 }), /time budget/);
});
