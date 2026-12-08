import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { validateCatalog } from '../../shared/src/index.mjs';
import { mergeCatalog, refreshPublishedMetadata } from '../scripts/catalog-intake.mjs';

test('historical bundled catalog remains publishable under author metadata validation', async () => {
  const bundled = JSON.parse(await fs.readFile(new URL('../data/catalog.json', import.meta.url), 'utf8'));
  const result = validateCatalog(bundled);
  assert.deepEqual(result.errors, []);
  assert.equal(result.valid, true);
});

test('published metadata refresh includes newly accepted entries and preserves their approved installation target', async () => {
  const sha = 'a'.repeat(40);
  const checkedAt = '2026-12-08T00:00:00.000Z';
  const item = {
    id: 'sample__skill', name: 'sample-skill', type: 'skill', sourceFormat: 'skill-md', category: 'skills-mcp',
    displayName: { en: 'Sample', 'zh-CN': '示例' }, summary: { en: 'Sample skill', 'zh-CN': '示例技能' },
    repo: { owner: 'sample', name: 'skill', url: 'https://github.com/sample/skill', defaultBranch: 'main' },
    platforms: ['windows'], riskHint: 'low', status: 'active', latest: { version: '1.0.0', commitSha: sha },
    stats: { stars: 1 }, verifiedInstall: { commitSha: sha, checkedAt }
  };
  const catalog = mergeCatalog({ items: [] }, [item], checkedAt);
  const result = await refreshPublishedMetadata(catalog, {}, 'fixture', {
    now: Date.parse(checkedAt), fetchImpl: async (_, request) => {
      assert.match(JSON.parse(request.body).query, /owner: "sample", name: "skill"/);
      return Response.json({ data: { r0: { stargazerCount: 3000, forkCount: 12, isArchived: false,
        defaultBranchRef: { name: 'next', target: { oid: 'b'.repeat(40) } },
        latestRelease: { tagName: 'v9.0.0', publishedAt: checkedAt }, pushedAt: checkedAt }, rateLimit: { remaining: 5000 } } });
    }
  });
  const updated = result.catalog.items[0];
  assert.equal(updated.stats.stars, 3000);
  assert.equal(updated.metadataProvenance.fetchedAt, checkedAt);
  assert.deepEqual(updated.latest, item.latest);
  assert.deepEqual(updated.verifiedInstall, item.verifiedInstall);
  assert.equal(updated.repo.defaultBranch, 'main');
  assert.equal(result.state.cursor, 'sample/skill');
  assert.equal(result.metadata['sample/skill'].stars, 3000);
});
