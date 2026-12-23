import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { catalogPresentation, classifyCatalogSection, filterCatalogItems, searchCatalog, searchCatalogSnapshot } from '../server/catalog.mjs';
import { parseSickn33SkillsIndex } from '../../registry/scripts/build-catalog.mjs';

const { items } = JSON.parse(await readFile(new URL('../../registry/data/catalog.json', import.meta.url), 'utf8'));

test('快照索引保留全局计数和筛选结果，换源时即便时间相同也不复用', () => {
  const catalog = { items, generatedAt: '2026-01-01T00:00:00Z' };
  const totals = searchCatalog(items);
  const ids = items.slice(0, 10).map(item => item.id);
  for (const options of [
    { section: 'plugins', domain: 'development' },
    { section: 'skills-mcp', verifiedOnly: true, groupByRepo: true },
    { query: 'obsidian', sort: 'stars' },
    { ids }, { repository: items[0].repo.url },
    { statusFilter: 'installed', installedIds: ids },
    { statusFilter: 'updatable', updatableIds: ids },
    { riskHint: 'low', platform: 'windows' },
    { category: items[0].category, type: items[0].type },
    { section: 'themes' }
  ]) {
    const { sectionCounts, categoryCounts, ...results } = searchCatalogSnapshot(catalog, options);
    assert.deepEqual(results, searchCatalog(items, options));
    assert.deepEqual(sectionCounts, totals.matchCounts);
    assert.equal(categoryCounts.all, items.length);
    results.domainCounts.plugins.all = -1;
    sectionCounts.all = -1;
  }
  const smaller = searchCatalogSnapshot({ ...catalog, items: items.slice(0, 2) }, {});
  assert.equal(smaller.sectionCounts.all, 2);
  assert.equal(smaller.matchCounts.all, 2);
  assert.equal(smaller.categoryCounts.all, 2);
});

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

test('推荐取样覆盖三个分区，仓库只占一席，保留普通搜索的完整结果', () => {
  const picks = searchCatalog(items, { sort: 'recommended' }).items.slice(0, 120);
  assert.equal(new Set(picks.map(item => item.repo.url.toLowerCase())).size, 120);
  for (const section of ['plugins', 'themes', 'skills-mcp']) {
    assert.equal(picks.filter(item => classifyCatalogSection(item) === section).length, 40);
  }
  assert.equal(searchCatalog(items).items.length, items.length);
});

test('内置中文简介参与搜索，仅应用于对应仓库和子目录，保留作者内容', () => {
  const pdf = items.find(item => item.id === 'anthropics__skills__pdf');
  const localized = catalogPresentation(pdf);
  assert.match(localized.functionDescription['zh-CN'], /拆分/);
  assert.equal(localized.functionDescription.en, pdf.summary.en);
  assert.ok(filterCatalogItems(items, { query: '拆分 PDF' }).includes(pdf));
  const custom = { 'zh-CN': '作者说明', en: 'Author' };
  assert.deepEqual(catalogPresentation({ ...pdf, functionDescription: custom }).functionDescription, custom);
  assert.equal(catalogPresentation({ ...pdf, summary: custom }).functionDescription, undefined);
  for (const repo of [{ ...pdf.repo, subdir: 'other' }, { ...pdf.repo, url: 'https://github.com/other/skills' }]) {
    assert.equal(catalogPresentation({ ...pdf, repo }).functionDescription, undefined);
  }
});

test('主题补图保留作者选择，未核验的分支图片不附加到已核验条目', () => {
  const theme = items.find(item => item.id === 'primer__github-vscode-theme');
  const presentation = catalogPresentation(theme);
  assert.match(presentation.screenshots[0], /^https:\/\/user-images\.githubusercontent\.com\//);
  const screenshots = ['https://raw.githubusercontent.com/primer/github-vscode-theme/main/ui.png'];
  assert.deepEqual(catalogPresentation({ ...theme, screenshots }).screenshots, screenshots);
  assert.deepEqual(catalogPresentation({ ...theme, verifiedInstall: {} }).screenshots, []);
});
