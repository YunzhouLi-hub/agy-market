import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  applyOverridesToExistingCatalog,
  buildCatalog,
  extractCatalogScreenshots,
  fetchReviewedDshEntries,
  parseAwesomeMarkdown,
  parseClaudeCodeTemplatesJson,
  parseClaudeMarketplaceJson,
  parseClineEntryJson,
  parseGitHubSkillTree,
  parseHangarRegistryJson,
  parseMcpRegistryServer,
  parseOpenVsxExtension,
  parsePluginMarketJson,
  parseRmyndharisCatalogJson,
  parseSkillMarkdownFrontmatter,
  parseSickn33SkillsIndex,
  parseTopicRepoItem,
  enrichReposViaGraphQL,
  synthesizeZhSummary
} from '../scripts/build-catalog.mjs';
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

test('parseAwesomeMarkdown reads repository titles and Stars from ranked tables', () => {
  const [popular, withoutStars] = parseAwesomeMarkdown([
    '| # | Repo Name | Description | Stars | Watchers | Plugins |',
    '|---|-----------|-------------|-------|----------|---------|',
    '| 1 | [Workflow Kit](https://github.com/example/workflow-kit) | Reusable workflows | 1,800+ | 52 | 3 |',
    '| 2 | [12](https://github.com/example/12) | | 0 | 17 | 1 |'
  ].join('\n'));

  assert.deepEqual(popular.displayName, { 'zh-CN': 'Workflow Kit', en: 'Workflow Kit' });
  assert.equal(popular.stats.stars, 1800);
  assert.equal(popular.summary.en, 'Reusable workflows');
  assert.equal(withoutStars.displayName.en, '12');
  assert.equal(withoutStars.stats.stars, 0);
  assert.equal(withoutStars.summary.en, '12 community extension');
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

test('multi-registry parsers normalize Hangar, Claude Marketplace, and Skill vaults', () => {
  const hangar = parseHangarRegistryJson({
    packages: [
      {
        id: 'context-monitor',
        name: 'Context Monitor',
        tagline: 'Live telemetry',
        categories: ['telemetry'],
        release: { gitRepo: 'https://github.com/arthurcavallari/antigravity-context-monitor' }
      }
    ]
  });
  assert.equal(hangar[0].type, 'sidecar');
  assert.equal(hangar[0].category, 'monitor');

  const claude = parseClaudeMarketplaceJson(
    {
      plugins: [
        { name: 'debug-kit', source: './plugins/debug-kit', description: 'Debug' },
        {
          name: 'ext-sec',
          description: 'External security plugin',
          category: 'security',
          source: {
            source: 'git-subdir',
            url: 'https://github.com/acme/plugins.git',
            path: 'plugins/ext-sec',
            ref: 'v1.0.0',
            sha: 'abc1234'
          }
        }
      ]
    },
    'wshobson/agents'
  );
  assert.equal(claude[0].sourceFormat, 'claude-plugin');
  assert.equal(claude[0].repo.subdir, 'plugins/debug-kit');
  assert.equal(claude[1].repo.owner, 'acme');
  assert.equal(claude[1].repo.subdir, 'plugins/ext-sec');
  assert.equal(claude[1].latest.commitSha, 'abc1234');

  const mcpParsed = parseAwesomeMarkdown(
    '## DB\n- [acme/db-mcp](https://github.com/acme/db-mcp) [![score](https://img.example/s.svg)](https://glama.ai/x) - Database MCP\n- **[Fetch](https://github.com/modelcontextprotocol/servers/tree/main/src/fetch)** - Fetch MCP\n- **[Git](https://github.com/modelcontextprotocol/servers/tree/main/src/git)** - Git MCP\n',
    'skills-mcp',
    { defaultType: 'mcp', defaultSourceFormat: 'antigravity', lockCategory: true }
  );
  assert.equal(mcpParsed.length, 3);
  assert.equal(mcpParsed[0].type, 'mcp');
  assert.notEqual(mcpParsed[1].id, mcpParsed[2].id);

  const rmy = parseRmyndharisCatalogJson(
    { skills: [{ id: 'a11y', name: 'a11y', description: 'WCAG', path: 'skills/a11y/SKILL.md' }] },
    'rmyndharis/antigravity-skills'
  );
  assert.equal(rmy[0].type, 'skill');
  assert.equal(rmy[0].repo.subdir, 'skills/a11y');

  const sick = parseSickn33SkillsIndex(
    [{ id: 'consult', name: 'consult', description: 'Consultant', path: 'skills/consult', risk: 'safe' }],
    'sickn33/agentic-awesome-skills'
  );
  assert.equal(sick[0].riskHint, 'low');
  assert.equal(sick[0].repo.subdir, 'skills/consult');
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

test('parseTopicRepoItem normalizes GitHub topic search results and merges cleanly', async () => {
  const topicItem = parseTopicRepoItem({
    full_name: 'demo-org/context-radar',
    html_url: 'https://github.com/demo-org/context-radar',
    description: 'Live sidecar HUD monitor for Antigravity tokens',
    topics: ['antigravity-sidecar', 'telemetry'],
    default_branch: 'main',
    stargazers_count: 88,
    forks_count: 7,
    archived: false,
    pushed_at: '2026-11-25T10:00:00Z'
  });
  assert.equal(topicItem.id, 'demo-org__context-radar');
  assert.equal(topicItem.type, 'sidecar');
  assert.equal(topicItem.category, 'monitor');
  assert.equal(topicItem.stats.stars, 88);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-topic-test-'));
  try {
    const { fullCatalog } = await buildCatalog({
      offline: true,
      outDir: tmpDir,
      extraTopicRepos: [
        {
          full_name: 'demo-org/context-radar',
          html_url: 'https://github.com/demo-org/context-radar',
          description: 'Live sidecar HUD monitor',
          topics: ['antigravity-sidecar'],
          stargazers_count: 88
        }
      ]
    });
    assert.ok(fullCatalog.items.some((x) => x.id === 'demo-org__context-radar'));

    // Also verify applyOverridesToExistingCatalog preserves existing items and merges overrides
    const updated = await applyOverridesToExistingCatalog({ outDir: tmpDir });
    const agyFast = updated.fullCatalog.items.find((x) => x.id === 'ink-q__agy-fast');
    assert.ok(agyFast);
    assert.equal(agyFast.featuredWeight, 108);
    assert.ok(updated.fullCatalog.items.some((x) => x.id === 'demo-org__context-radar'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('extended parsers support table star columns, HTML details blocks, official skill trees, MCP Registry, OpenVSX, and Cursor marketplace', () => {
  const md = [
    '| [pro-workflow](https://github.com/rohitg00/pro-workflow) | 1,800+ | Battle-tested workflows |',
    '<div id="themes"></div>',
    '<details><summary><b>opencode-catppuccin</b> - <i>Pastel theme</i></summary><blockquote>Soothing pastel palette.<br><a href="https://github.com/demo/opencode-catppuccin">Repo</a></blockquote></details>'
  ].join('\n');
  const parsedMd = parseAwesomeMarkdown(md, 'workflow', { defaultRiskHint: 'low' });
  assert.equal(parsedMd.length, 2);
  assert.equal(parsedMd[0].stats.stars, 1800);
  assert.equal(parsedMd[0].summary.en, 'Battle-tested workflows');
  assert.equal(parsedMd[1].category, 'theme-patch');
  assert.equal(parsedMd[1].riskHint, 'low');

  const fm = parseSkillMarkdownFrontmatter('---\nname: pdf-pro\ndescription: Read and edit PDF files\n---\n# PDF');
  assert.equal(fm.name, 'pdf-pro');
  const treeItems = parseGitHubSkillTree(
    { tree: [{ type: 'blob', path: 'skills/pdf-pro/SKILL.md' }] },
    'anthropics/skills',
    new Map([['skills/pdf-pro/SKILL.md', fm]])
  );
  assert.equal(treeItems.length, 1);
  assert.equal(treeItems[0].id, 'anthropics__skills__pdf-pro');
  assert.equal(treeItems[0].summary.en, 'Read and edit PDF files');

  const mcpItem = parseMcpRegistryServer({
    server: {
      name: 'io.github.demo/db-mcp',
      title: 'Demo DB MCP',
      description: 'SQL MCP server',
      version: '1.2.0',
      repository: { url: 'https://github.com/demo/db-mcp.git' }
    },
    _meta: {
      'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true }
    }
  });
  assert.equal(mcpItem.id, 'demo__db-mcp');
  assert.equal(mcpItem.type, 'mcp');

  const ovsxItem = parseOpenVsxExtension({
    namespace: 'Catppuccin',
    name: 'catppuccin-vsc',
    displayName: 'Catppuccin',
    description: 'Soothing pastel theme',
    downloadCount: 600000,
    version: '3.15.0',
    repository: 'https://github.com/catppuccin/vscode.git',
    files: { icon: 'https://open-vsx.org/api/Catppuccin/catppuccin-vsc/logo.png' }
  });
  assert.equal(ovsxItem.id, 'catppuccin__vscode');
  assert.equal(ovsxItem.category, 'theme-patch');
  assert.equal(ovsxItem.riskHint, 'low');
  assert.equal(ovsxItem.featuredWeight, 74);

  const cursorParsed = parseClaudeMarketplaceJson(
    { plugins: [{ name: 'teaching', source: 'teaching', description: 'Skill mapping' }] },
    'cursor/plugins',
    { extraTags: ['cursor-port'] }
  );
  assert.equal(cursorParsed[0].repo.subdir, 'teaching');
  assert.ok(cursorParsed[0].tags.includes('cursor-port'));

  const clinePlugin = parseClineEntryJson(
    {
      id: 'agent-browser',
      type: 'plugin',
      name: 'Agent Browser',
      tagline: 'Browser automation',
      repo: 'https://github.com/cline/plugins/tree/main/plugins/agent-browser',
      icon: './icon.svg',
      tags: ['software'],
      verified: true,
      featured: true
    },
    'registry/plugins/agent-browser/entry.json'
  );
  assert.equal(clinePlugin.id, 'cline__plugins__plugins-agent-browser');
  assert.equal(clinePlugin.type, 'plugin');
  assert.match(clinePlugin.iconUrl, /cline\/marketplace\/main\/registry\/plugins\/agent-browser\/icon\.svg/);

  const tplSkills = parseClaudeCodeTemplatesJson({
    skills: [
      { name: 'agent-management', path: 'ai-maestro/agent-management', category: 'ai-maestro', description: 'Manage agents' },
      { name: 'single-md-ignored', path: 'foo/bar.md', category: 'misc' }
    ]
  });
  assert.equal(tplSkills.length, 1);
  assert.equal(tplSkills[0].repo.subdir, 'cli-tool/components/skills/ai-maestro/agent-management');
  assert.equal(tplSkills[0].type, 'skill');
});

test('DSH ingestion checks the reviewed source and keeps the declared subpackage version', async () => {
  const repo = 'Acme/widgets';
  const entry = {
    repo, branch: 'main', subdir: 'skills/writing', manifest: 'SKILL.md', includeScreenshots: true,
    displayName: { 'zh-CN': '写作', en: 'Writing' }, summary: { 'zh-CN': '辅助写作', en: 'Help with writing.' }
  };
  const indexUrl = 'https://awesome-dsh-plugin.com/plugins.json';
  const root = 'https://raw.githubusercontent.com/Acme/widgets/main/skills/writing/';
  const images = [root + 'screenshots/preview.png', 'https://example.org/preview.png'];
  const dsh = { plugins: [
    { url: 'https://github.com/Acme/widgets', stars: 17, version: '9.9.9', screenshots: images },
    { url: 'https://github.com/Acme/dsh-only', stars: 100 }
  ] };
  const fetchImpl = async (url) => {
    if (url === indexUrl) return Response.json(dsh);
    if (url === root + 'SKILL.md') return new Response('---\nname: writing\nversion: 1.2.3\ndescription: Help with writing.\n---\n');
    return new Response('', { status: 404 });
  };
  const [item] = await fetchReviewedDshEntries([entry], fetchImpl);
  assert.equal(item.compatibility, 'standalone-skill');
  assert.equal(item.repo.subdir, entry.subdir);
  assert.equal(item.latest.version, '1.2.3');
  assert.deepEqual(item.screenshots, [images[0]]);
  assert.deepEqual(extractCatalogScreenshots(
    '![Screenshot](screenshots/preview.png) ![Logo](logo.png) ![Preview](https://example.org/preview.png)', item, root
  ), [images[0]]);
  await assert.rejects(fetchReviewedDshEntries([{ ...entry, repo: 'Acme/dsh-only' }], fetchImpl), /compatibility check failed.*HTTP 404/);
});

test('README previews include repository pictures with ordinary filenames, reference links and GitHub blob URLs', () => {
  const item = { repo: { owner: 'Acme', name: 'widgets' } };
  const root = 'https://raw.githubusercontent.com/Acme/widgets/main/packages/ui/';
  const markdown = [
    '![Logo](assets/logo.png)',
    '![Home screen][main-ui]',
    '<img src="https://github.com/Acme/widgets/blob/main/docs/detail.webp?raw=true" alt="Details">',
    '![Panel](<assets/side panel.png>)',
    '![Unrelated](https://raw.githubusercontent.com/Other/widgets/main/ui.png)',
    '[main-ui]: ../../docs/home.png',
    '<!-- ![Screenshot](assets/unused.png) -->',
    '~~~md',
    '![Screenshot](assets/example.png)',
    '~~~'
  ].join('\n');
  assert.deepEqual(extractCatalogScreenshots(markdown, item, root), [
    'https://raw.githubusercontent.com/Acme/widgets/main/docs/home.png',
    'https://raw.githubusercontent.com/Acme/widgets/main/docs/detail.webp',
    root + 'assets/side%20panel.png'
  ]);
});

test('online catalog refresh updates a previously collected release and keeps subpackage versions', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-catalog-enrichment-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sourcesPath = path.join(dir, 'sources.json');
  const entry = parseAwesomeMarkdown('- [example/extension](https://github.com/example/extension) - Test extension.')[0];
  assert.ok(entry);
  const root = {
    ...entry, iconUrl: 'https://raw.githubusercontent.com/example/extension/main/logo.png',
    stats: { stars: 10, forks: 1 }, latest: { version: '1.0.0', tag: 'v1.0.0' }
  };
  const skill = { ...root, id: root.id + '__skill', type: 'skill', repo: { ...root.repo, subdir: 'skills/subtool' } };
  await fs.writeFile(sourcesPath, JSON.stringify({ curated: [root, skill] }));
  const fetchImpl = async (url) => {
    assert.equal(url, 'https://api.github.com/graphql');
    return Response.json({ data: { r0: {
      defaultBranchRef: { name: 'main', target: { oid: 'a'.repeat(40) } },
      latestRelease: { tagName: 'v2.1.0', publishedAt: '2026-11-30T00:00:00Z' },
      stargazerCount: 42, forkCount: 3
    }, rateLimit: { remaining: 1000 } } });
  };
  const { fullCatalog } = await buildCatalog({ sourcesPath, overridesDir: dir, outDir: dir, githubToken: 'fixture', fetchImpl });
  const found = fullCatalog.items.find((item) => item.id === root.id);
  assert.equal(found.latest.version, '2.1.0');
  assert.equal(found.latest.tag, 'v2.1.0');
  assert.equal(found.stats.stars, 42);
  assert.equal(fullCatalog.items.find((item) => item.id === skill.id).latest.version, '1.0.0');
});

test('enrichReposViaGraphQL batches repo lookups for commitSha/stars/releases and synthesizeZhSummary enriches English summaries', async () => {
  const queries = [];
  const mockFetch = async (url, opts) => {
    assert.equal(url, 'https://api.github.com/graphql');
    const body = JSON.parse(opts.body);
    queries.push(body.query);
    return {
      ok: true,
      json: async () => ({
        data: {
          rateLimit: { remaining: 4800 },
          r0: {
            defaultBranchRef: { name: 'main', target: { oid: 'deadbeef1234567890' } },
            latestRelease: { tagName: 'v2.4.1', publishedAt: '2026-11-29T10:00:00Z' },
            stargazerCount: 345,
            forkCount: 28,
            isArchived: false,
            pushedAt: '2026-11-29T12:00:00Z',
            usesCustomOpenGraphImage: true,
            openGraphImageUrl: 'https://opengraph.githubassets.com/123/org/mcp-db'
          }
        }
      })
    };
  };

  const map = await enrichReposViaGraphQL(['org/mcp-db'], 'ghp_test', mockFetch);
  assert.equal(queries.length, 1);
  assert.equal(map.get('org/mcp-db').commitSha, 'deadbeef1234567890');
  assert.equal(map.get('org/mcp-db').tag, 'v2.4.1');
  assert.equal(map.get('org/mcp-db').stars, 345);
  assert.equal(map.get('org/mcp-db').customOgImage, 'https://opengraph.githubassets.com/123/org/mcp-db');

  const enMcp = {
    type: 'mcp',
    category: 'skills-mcp',
    tags: ['postgres', 'database'],
    displayName: { 'zh-CN': 'Postgres MCP', en: 'Postgres MCP' },
    summary: { 'zh-CN': 'Read-only PostgreSQL database MCP server for SQL queries', en: 'Read-only PostgreSQL database MCP server for SQL queries' }
  };
  const zhRes = synthesizeZhSummary(enMcp);
  assert.ok(/[\u4e00-\u9fa5]/.test(zhRes['zh-CN']), 'Should add Chinese semantic prefix/summary');
  assert.ok(zhRes['zh-CN'].includes('数据库') || zhRes['zh-CN'].includes('MCP'));

  const curated = {
    type: 'plugin',
    category: 'workflow',
    summary: { 'zh-CN': '人工翻译的中文简介', en: 'English description' }
  };
  assert.equal(synthesizeZhSummary(curated)['zh-CN'], '人工翻译的中文简介');
});
