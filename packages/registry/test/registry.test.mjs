import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildCatalog, parseAwesomeMarkdown, parsePluginMarketJson } from '../scripts/build-catalog.mjs';
import { validateSubmissionFile } from '../scripts/validate-submission.mjs';
import { validateCatalog } from '../../shared/src/index.mjs';

test('parseAwesomeMarkdown extracts bold and standard repos and maps section categories', () => {
  const md = [
    '## Monitoring & HUD',
    '- **[Token Meter](https://github.com/demo/token-meter)** — Live token gauge `Sidecar + HUD`',
    '## Theme & Patch',
    '- [Dark UI Patch](https://github.com/demo/dark-patch) - Custom theme patch'
  ].join('\n');

  const parsed = parseAwesomeMarkdown(md);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].category, 'monitor');
  assert.equal(parsed[0].type, 'sidecar');
  assert.equal(parsed[0].riskHint, 'medium');
  assert.equal(parsed[1].category, 'theme-patch');
  assert.equal(parsed[1].type, 'patch');
  assert.equal(parsed[1].riskHint, 'high');
});

test('parsePluginMarketJson maps categories and stars cleanly', () => {
  const parsed = parsePluginMarketJson({
    updatedAt: '2026-11-16',
    plugins: [
      {
        name: 'Demo Context',
        repo: 'demo/context-view',
        category: 'context',
        stars: 99,
        summary: '上下文面板'
      }
    ]
  });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].category, 'monitor');
  assert.equal(parsed[0].stats.stars, 99);
});

test('buildCatalog offline merges awesome list + curated seeds + overrides cleanly', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-registry-test-'));
  try {
    const sampleMd = '## Workflow\n- [Swarm Helper](https://github.com/demo/swarm-helper) - Multi-agent orchestrator\n';
    const { fullCatalog, minCatalog, checksums } = await buildCatalog({
      offline: true,
      outDir: tmpDir,
      extraMarkdownSources: [sampleMd]
    });

    const validation = validateCatalog(fullCatalog);
    assert.equal(validation.valid, true, validation.errors.join('; '));
    assert.ok(fullCatalog.itemCount >= 8);
    assert.equal(minCatalog.itemCount, fullCatalog.itemCount);
    assert.ok(fullCatalog.items.some((i) => i.id === 'demo__swarm-helper'));

    const hangar = fullCatalog.items.find((i) => i.id === 'arthurcavallari__antigravity-hangar');
    assert.ok(hangar);
    assert.equal(hangar.featuredWeight, 110);
    assert.match(checksums, /catalog\.json/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('validateSubmissionFile validates a plugin submission JSON', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-sub-test-'));
  const filePath = path.join(tmpDir, 'sub.json');
  try {
    await fs.writeFile(
      filePath,
      JSON.stringify({
        id: 'dev__my-skill',
        name: 'my-skill',
        displayName: { 'zh-CN': '我的技能', en: 'My Skill' },
        summary: { 'zh-CN': '简洁实用技能', en: 'Useful skill' },
        category: 'skills-mcp',
        type: 'skill',
        sourceFormat: 'skill-md',
        repo: {
          owner: 'dev',
          name: 'my-skill',
          defaultBranch: 'main',
          subdir: '',
          url: 'https://github.com/dev/my-skill'
        },
        latest: { version: '1.0.0', tag: 'v1.0.0', commitSha: '', publishedAt: '2026-11-27T00:00:00Z' },
        platforms: ['windows', 'macos', 'linux'],
        tags: ['skill'],
        iconUrl: '',
        readmeUrl: '',
        stats: { stars: 0, forks: 0 },
        riskHint: 'low',
        capabilities: ['skill'],
        status: 'active'
      }),
      'utf8'
    );
    const res = await validateSubmissionFile(filePath);
    assert.equal(res.valid, true, res.errors.join('; '));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
