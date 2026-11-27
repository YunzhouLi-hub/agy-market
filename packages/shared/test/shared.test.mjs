import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeDirName,
  parseGitHubUrl,
  validateCatalog,
  compareRiskLevel
} from '../src/index.mjs';

test('sanitizeDirName cleans unsafe characters', () => {
  assert.equal(sanitizeDirName('My Cool Plugin!'), 'my-cool-plugin');
  assert.equal(sanitizeDirName('  agy_market  '), 'agy_market');
  assert.throws(() => sanitizeDirName('..'));
});

test('parseGitHubUrl handles standard, tree subdir, and shorthand formats', () => {
  assert.deepEqual(parseGitHubUrl('YunzhouLi-hub/agy-market'), {
    owner: 'YunzhouLi-hub',
    name: 'agy-market',
    branch: 'main',
    subdir: '',
    url: 'https://github.com/YunzhouLi-hub/agy-market'
  });

  assert.deepEqual(
    parseGitHubUrl('https://github.com/org/mono/tree/dev/skills/pdf-reader'),
    {
      owner: 'org',
      name: 'mono',
      branch: 'dev',
      subdir: 'skills/pdf-reader',
      url: 'https://github.com/org/mono'
    }
  );

  assert.throws(() => parseGitHubUrl('https://gitlab.com/a/b'));
});

test('validateCatalog validates structure and catches duplicate IDs', () => {
  const sampleItem = {
    id: 'org__demo',
    name: 'demo',
    displayName: { 'zh-CN': '示例', en: 'Demo' },
    summary: { 'zh-CN': '示例插件', en: 'Demo plugin' },
    category: 'workflow',
    type: 'plugin',
    sourceFormat: 'antigravity',
    repo: {
      owner: 'org',
      name: 'demo',
      defaultBranch: 'main',
      subdir: '',
      url: 'https://github.com/org/demo'
    },
    latest: {
      version: '1.0.0',
      tag: 'v1.0.0',
      commitSha: 'abc1234',
      publishedAt: '2026-11-27T00:00:00Z'
    },
    platforms: ['windows', 'macos', 'linux'],
    tags: ['demo'],
    iconUrl: '',
    readmeUrl: '',
    stats: { stars: 10, forks: 1 },
    riskHint: 'low',
    capabilities: [],
    status: 'active'
  };

  const ok = validateCatalog({
    schemaVersion: '1.0.0',
    generatedAt: '2026-11-27T00:00:00Z',
    itemCount: 1,
    items: [sampleItem]
  });
  assert.equal(ok.valid, true);

  const dup = validateCatalog({
    schemaVersion: '1.0.0',
    generatedAt: '2026-11-27T00:00:00Z',
    itemCount: 2,
    items: [sampleItem, sampleItem]
  });
  assert.equal(dup.valid, false);
  assert.ok(dup.errors.some((e) => e.includes('duplicate item id')));
});

test('compareRiskLevel orders low < medium < high', () => {
  assert.ok(compareRiskLevel('low', 'medium') < 0);
  assert.ok(compareRiskLevel('high', 'medium') > 0);
  assert.equal(compareRiskLevel('high', 'high'), 0);
});
