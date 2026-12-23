import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { classifyCatalogSection, filterCatalogItems, searchCatalog } from '../server/catalog.mjs';
import { parseSickn33SkillsIndex } from '../../registry/scripts/build-catalog.mjs';

const { items } = JSON.parse(await readFile(new URL('../../registry/data/catalog.json', import.meta.url), 'utf8'));

test('完整名称优先于简介，用户选择 Star 时按仓库星数排序', () => {
  const options = { section: 'plugins', query: 'Obsidian Prism' };
  const results = filterCatalogItems(items, options);
  assert.equal(results[0].repo.name, 'obsidian-prism');
  const byStars = filterCatalogItems(items, { ...options, sort: 'stars' });
  assert.deepEqual(byStars.map(i => i.stats.stars), results.map(i => i.stats.stars).sort((a, b) => b - a));
});

test('旧目录中带外观分类的 Skill 和 MCP 仍归入对应类型', () => {
  for (const type of ['skill', 'mcp']) {
    assert.equal(classifyCatalogSection({ type, category: 'theme-patch' }), 'skills-mcp');
  }
  const themes = filterCatalogItems(items, { section: 'themes', sort: 'stars' });
  assert.ok(themes.length > 0);
  assert.ok(themes.every(item => !['skill', 'mcp'].includes(item.type)));
});

test('生成目录时外观关键词必须完整匹配', () => {
  const entries = ['local seo', 'lifestyle', 'localization', 'style'].map((category, index) => ({
    category, id: 'skill-' + index, path: 'skills/' + index
  }));
  const rows = parseSickn33SkillsIndex(entries, 'example/skills');
  assert.deepEqual(rows.map(row => row.category), ['skills-mcp', 'skills-mcp', 'theme-patch', 'theme-patch']);
  assert.ok(rows.every(row => classifyCatalogSection(row) === 'skills-mcp'));
});

test('跨区命中数遵守公共筛选，分区跳转不沿用其他分区的子类', () => {
  const options = { query: '浏览器自动化', section: 'plugins', domain: 'development' };
  const { matchCounts, domainCounts } = searchCatalog(items, options);
  const skills = filterCatalogItems(items, { query: options.query, section: 'skills-mcp' });
  assert.ok(skills.length > 0);
  assert.equal(matchCounts['skills-mcp'], skills.length);
  assert.equal(domainCounts['skills-mcp'].all, skills.length);
  assert.equal(domainCounts.plugins.all, matchCounts.plugins);
  const verified = searchCatalog(items, { ...options, verifiedOnly: true });
  assert.equal(verified.matchCounts['skills-mcp'], searchCatalog(items, { query: options.query, section: 'skills-mcp' }).verifiedCount);
});

test('同仓库合并在分页之前执行，保留排序及所有子项', () => {
  const options = { section: 'skills-mcp', sort: 'stars' };
  const all = filterCatalogItems(items, options);
  const grouped = searchCatalog(items, { ...options, groupByRepo: true }).items;
  assert.ok(grouped.length < all.length);
  assert.equal(grouped[0].id, all[0].id);
  assert.equal(new Set(grouped.map(i => i.repo.url.toLowerCase())).size, grouped.length);
  assert.equal(grouped.reduce((sum, item) => sum + item.repositoryCount, 0), all.length);
  const first = searchCatalog(items, { ...options, repository: grouped[0].repo.url }).items;
  assert.equal(first.length, grouped[0].repositoryCount);
});
