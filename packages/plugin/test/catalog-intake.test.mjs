import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { catalogIntakePresentation, getCatalog, invalidateCatalogMemoryCache } from '../server/catalog.mjs';
import { handleRpcMessage } from '../server/index.mjs';

const generatedAt = '2026-12-01T04:00:00.000Z';
const intake = { version: 1, generatedAt, checked: 4, accepted: 2, rejected: 1, reviewRequired: 0, deferred: 1, pending: 5, verifiedTotal: 2 };

test('an absent or malformed intake summary does not become a zero-count run', () => {
  assert.deepEqual(catalogIntakePresentation({}), { intake: null, intakeStatus: 'unavailable' });
  const emptyCatalog = { generatedAt, items: [] };
  const empty = { ...intake, verifiedTotal: 0 };
  assert.equal(catalogIntakePresentation({ ...emptyCatalog, intake: empty }).intakeStatus, 'available');
  for (const invalid of [null, { ...empty, version: 2 }, { ...empty, pending: -1 }, { ...empty, checked: '4' },
    { ...empty, rejected: 0.5 }, { ...empty, generatedAt: '2026-11-31T04:00:00.000Z' }, { ...empty, dshProbes: '1' },
    { ...empty, checked: 1 }, { ...empty, verifiedTotal: 1 }, { ...empty, generatedAt: '2026-12-02T04:00:00.000Z' }]) {
    assert.deepEqual(catalogIntakePresentation({ ...emptyCatalog, intake: invalid }), { intake: null, intakeStatus: 'invalid' });
  }
});

test('catalog_list returns a sanitized intake summary and paginates only pinned verified entries', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-catalog-intake-'));
  const previousHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    invalidateCatalogMemoryCache();
    if (previousHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  });

  const commitSha = 'a'.repeat(40);
  const item = (id, type, verified) => ({
    id, name: id, type,
    category: type === 'skill' ? 'skills-mcp' : 'workflow',
    sourceFormat: type === 'skill' ? 'skill-md' : 'antigravity',
    riskHint: 'low', status: 'active', platforms: ['windows'],
    displayName: { 'zh-CN': id, en: id },
    summary: { 'zh-CN': '说明', en: 'Description' },
    repo: { owner: 'example', name: id, url: `https://github.com/example/${id}`, defaultBranch: 'main' },
    latest: { commitSha },
    ...(verified ? { verifiedInstall: { commitSha, checkedAt: generatedAt } } : { verifiedCommit: commitSha })
  });
  const items = [item('legacy-skill', 'skill', false), item('verified-skill', 'skill', true), item('verified-plugin', 'plugin', true)];
  const publishedIntake = { ...intake, dshProbes: 8, dshCandidates: 3, discoveryWarnings: 0 };
  const catalog = { schemaVersion: '1.0.0', generatedAt, itemCount: items.length, items, intake: { ...publishedIntake, reportUrl: 'https://example.com' } };
  await getCatalog({ forceRefresh: true, fetchImpl: async () => Response.json(catalog) });

  async function list(args) {
    const reply = await handleRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'catalog_list', arguments: args } });
    return reply.result.structuredContent;
  }

  const all = await list({ section: 'skills-mcp' });
  assert.equal(all.source, 'remote');
  assert.deepEqual(all.intake, publishedIntake);
  assert.equal(all.intakeStatus, 'available');
  assert.equal(all.verifiedOnly, false);
  assert.deepEqual(all.items.map((entry) => [entry.id, entry.verifiedCommit]), [['legacy-skill', ''], ['verified-skill', commitSha]]);

  const verified = await list({ section: 'skills-mcp', domain: 'skill', verifiedOnly: true, pageSize: 1, page: 2 });
  assert.equal(verified.verifiedOnly, true);
  assert.deepEqual(verified.items.map((entry) => entry.id), ['verified-skill']);
  assert.equal(verified.filteredCount, 1);
  assert.equal(verified.page, 1);
  assert.equal(verified.totalPages, 1);
  assert.equal(verified.domainCounts['skills-mcp'].skill, 1);
  assert.equal(verified.sectionCounts['skills-mcp'], 2);
});
