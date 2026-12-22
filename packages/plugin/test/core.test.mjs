import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { convertIfNeeded } from '../server/converter.mjs';
import { catalogPresentation, classifyCatalogDomain, computeSectionAndDomainCounts, fetchCatalogPreviewImages, fetchReadme, filterCatalogItems, getCatalog, getCatalogRepositoryMetadata, invalidateCatalogMemoryCache } from '../server/catalog.mjs';
import { handleRpcMessage, TOOL_DEFINITIONS } from '../server/index.mjs';
import { detectExtensionStructure } from '../server/scanner.mjs';
import { ensureMarketDirs, loadSettings } from '../server/state.mjs';
import { removeCatalogAliases } from '../../shared/src/index.mjs';
import {
  buildCandidateUrls,
  extractIconUrlFromReadme,
  fetchWithFallback,
  proxyAssetAsDataUri,
  resetCircuitBreakers,
  resolveItemIconDataUri
} from '../server/network.mjs';

test('MCP initialization reports the loaded plugin manifest version', async () => {
  const manifest = JSON.parse(await fs.readFile(new URL('../plugin.json', import.meta.url), 'utf8'));
  const response = await handleRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(response.result.serverInfo.version, manifest.version);
});

test('network fallback rejects HTTP 200 HTML hijack and succeeds on next mirror', async () => {
  resetCircuitBreakers();
  let calls = 0;
  const mockFetch = async (url) => {
    calls += 1;
    if (url.startsWith('https://raw.githubusercontent.com')) {
      return {
        ok: true,
        headers: { get: () => 'text/html' },
        arrayBuffer: async () => Buffer.from('<html>Proxy Error</html>')
      };
    }
    return {
      ok: true,
      headers: { get: () => 'application/json' },
      arrayBuffer: async () => Buffer.from(JSON.stringify({ ok: true }))
    };
  };

  const res = await fetchWithFallback('https://raw.githubusercontent.com/a/b/main/x.json', {
    expect: 'json',
    settings: { proxyPrefix: '', mirrors: ['https://mirror.example/'] },
    fetchImpl: mockFetch
  });
  assert.equal(res.data.ok, true);
  assert.equal(res.sourceKey, 'mirror:https://mirror.example/');
  assert.equal(calls, 2);
});

test('converter translates Claude Code plugin to Antigravity plugin.json + mcp_config.json', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-conv-'));
  try {
    await fs.mkdir(path.join(dir, '.claude-plugin'), { recursive: true });
    await fs.mkdir(path.join(dir, 'hooks'), { recursive: true });
    await fs.writeFile(
      path.join(dir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'claude-demo', version: '1.0.0' }),
      'utf8'
    );
    await fs.writeFile(path.join(dir, 'hooks', 'hooks.json'), JSON.stringify({ hooks: [] }), 'utf8');
    await fs.writeFile(
      path.join(dir, '.mcp.json'),
      JSON.stringify({ mcpServers: { demo: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/index.js'] } } }),
      'utf8'
    );

    const report = await convertIfNeeded(dir, 'claude-plugin');
    assert.ok(report);
    assert.equal(report.converted.length, 3);
    assert.ok(report.incompatible.length >= 1);

    const mcpText = await fs.readFile(path.join(dir, 'mcp_config.json'), 'utf8');
    assert.ok(mcpText.includes('${PLUGIN_ROOT}/index.js'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('MCP Server enforces app-only visibility and announces a versioned market UI resource', async () => {
  const appOnly = TOOL_DEFINITIONS.filter(
    (t) => JSON.stringify(t._meta?.ui?.visibility) === JSON.stringify(['app'])
  );
  const modelVisible = TOOL_DEFINITIONS.filter((t) =>
    t._meta?.ui?.visibility?.includes('model')
  );

  assert.equal(modelVisible.length, 2); // open_market + search_catalog_for_agent
  assert.ok(appOnly.some((t) => t.name === 'install_commit'));
  assert.ok(appOnly.some((t) => t.name === 'catalog_list'));
  assert.ok(appOnly.some((t) => t.name === 'market_update_ui'));

  const openMarket = modelVisible.find((t) => t.name === 'open_market');
  assert.deepEqual(openMarket._meta['com.google.antigravity/ui'].entrypoints, [
    { type: 'aux_pane', title: 'AGY Market' },
    { type: 'global', title: 'AGY Market' }
  ]);

  const fakeColdHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-cold-boot-'));
  const prevHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = fakeColdHome;
  const t0 = Date.now();
  try {
    const bootRes = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'open_market', arguments: {} }
    });
    const elapsed = Date.now() - t0;
    assert.ok(bootRes.result.structuredContent.itemCount >= 1);
    assert.ok(elapsed < 1500, `Expected cold open_market < 1500ms, took ${elapsed}ms`);
  } finally {
    if (prevHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = prevHome;
    await fs.rm(fakeColdHome, { recursive: true, force: true });
  }

  const listRes = await handleRpcMessage({ jsonrpc: '2.0', id: 0, method: 'resources/list' });
  assert.equal(listRes.result.resources[0].mimeType, 'text/html;profile=mcp-app');
  const { result: initialized } = await handleRpcMessage({ jsonrpc: '2.0', id: 4, method: 'initialize' });
  const version = initialized.serverInfo.version;
  const uiUri = 'ui://market/v' + version + '/app.html';
  assert.equal(listRes.result.resources[0].uri, uiUri);
  assert.equal(openMarket._meta.ui.resourceUri, uiUri);
  assert.equal(initialized.capabilities.resources.listChanged, true);

  const pageRes = await handleRpcMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'catalog_list', arguments: { page: 1, pageSize: 5, section: 'plugins' } }
  });
  assert.ok(pageRes.result.structuredContent.items.length <= 5);
  assert.ok(pageRes.result.structuredContent.totalCount >= 1);
  assert.ok(pageRes.result.structuredContent.categoryCounts.all >= 1);
  assert.ok(pageRes.result.structuredContent.sectionCounts.plugins >= 1);

  const res = await handleRpcMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'resources/read',
    params: { uri: 'ui://market/app.html' }
  });
  const html = res.result.contents[0].text;
  assert.ok(html.includes('AGY Market'));
  assert.match(html, /<meta name="agy-market-version" content="\d+\.\d+\.\d+"\s*\/>/);
  assert.ok(html.includes('ui/initialize'));
  assert.ok(html.includes('glass-slab') && html.includes('workspace-shell'));
  const versioned = await handleRpcMessage({
    jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: uiUri }
  });
  assert.equal(versioned.result.contents[0].uri, uiUri);
  assert.equal(versioned.result.contents[0].text, html);
  const previousUri = 'ui://market/v0.1.18/app.html';
  const previous = await handleRpcMessage({
    jsonrpc: '2.0', id: 6, method: 'resources/read', params: { uri: previousUri }
  });
  assert.equal(previous.result.contents[0].uri, previousUri);
  assert.equal(previous.result.contents[0].text, html);

  const inactive = await handleRpcMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'market_update_ui', arguments: { jobId: 'inactive-update' } }
  });
  assert.match(inactive.error.message, /not installed/);
  const advertised = await handleRpcMessage({
    jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'market_update_status' }
  });
  assert.equal(advertised.result.structuredContent.uiVersion, version);
  const currentUi = await handleRpcMessage({
    jsonrpc: '2.0', id: 8, method: 'tools/call',
    params: { name: 'market_update_ui', arguments: { version } }
  });
  assert.deepEqual(currentUi.result.structuredContent, { version, html });
  const outdatedUi = await handleRpcMessage({
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: { name: 'market_update_ui', arguments: { version: '0.1.18' } }
  });
  assert.match(outdatedUi.error.message, /does not match the running version/);
});

test('proxyAssetAsDataUri caches valid images and rejects HTML error responses', async () => {
  resetCircuitBreakers();
  const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-asset-test-'));
  const prevHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = fakeHome;

  try {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const okRes = await proxyAssetAsDataUri('https://example.com/logo.png', {
      settings: { proxyPrefix: '', mirrors: [] },
      fetchImpl: async () => ({
        ok: true,
        headers: { get: () => 'image/png' },
        arrayBuffer: async () => pngBytes
      })
    });
    assert.equal(okRes.mimeType, 'image/png');
    assert.ok(okRes.dataUri.startsWith('data:image/png;base64,'));

    await assert.rejects(
      () =>
        proxyAssetAsDataUri('https://example.com/bad.png', {
          settings: { proxyPrefix: '', mirrors: [] },
          fetchImpl: async () => ({
            ok: true,
            headers: { get: () => 'text/html' },
            arrayBuffer: async () => Buffer.from('<html>blocked</html>')
          })
        }),
      /Rejected HTML/
    );
  } finally {
    if (prevHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = prevHome;
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});

test('extractIconUrlFromReadme skips badges/sponsor QR and resolves real repo logos via resolveItemIconDataUri', async () => {
  resetCircuitBreakers();
  const readmeUrl = extractIconUrlFromReadme(
    [
      '<img src="https://img.shields.io/badge/test-1-blue" />',
      '![sponsor](docs/assets/sponsoring/wechat-pay.png)',
      '<img src="assets/logo.svg" alt="agy-fast logo" width="80" />'
    ].join('\n'),
    'https://raw.githubusercontent.com/INK-Q/agy-fast/main/'
  );
  assert.equal(readmeUrl, 'https://raw.githubusercontent.com/INK-Q/agy-fast/main/assets/logo.svg');

  const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-icon-test-'));
  const prevHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = fakeHome;
  try {
    const pluginIcon = path.join(fakeHome, '.gemini', 'config', 'plugins', 'demo-plug', 'assets', 'logo.svg');
    await fs.mkdir(path.dirname(pluginIcon), { recursive: true });
    await fs.writeFile(pluginIcon, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');

    const localRes = await resolveItemIconDataUri({
      id: 'local-demo-plug',
      localIconPath: pluginIcon
    });
    assert.ok(localRes.dataUri.startsWith('data:image/svg+xml;base64,'));
    assert.equal(localRes.sourceUrl, 'local');

    const remoteRes = await resolveItemIconDataUri(
      {
        id: 'ink-q__agy-fast',
        repoOwner: 'INK-Q',
        repoName: 'agy-fast',
        branch: 'main',
        readmeUrl: 'https://raw.githubusercontent.com/INK-Q/agy-fast/main/README.md'
      },
      {
        settings: { proxyPrefix: '', mirrors: [] },
        fetchImpl: async (url) => {
          if (url.endsWith('README.md')) {
            return {
              ok: true,
              headers: { get: () => 'text/plain' },
              arrayBuffer: async () => Buffer.from('<img src="assets/logo.svg" alt="agy-fast logo" width="80" />')
            };
          }
          if (url.endsWith('assets/logo.svg')) {
            return {
              ok: true,
              headers: { get: () => 'image/svg+xml' },
              arrayBuffer: async () => Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
            };
          }
          return { ok: false, status: 404, headers: { get: () => 'text/plain' } };
        }
      }
    );
    assert.ok(remoteRes.dataUri.startsWith('data:image/svg+xml;base64,'));
    assert.equal(remoteRes.sourceUrl, 'https://raw.githubusercontent.com/INK-Q/agy-fast/main/assets/logo.svg');
  } finally {
    if (prevHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = prevHome;
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});

test('catalog deduplicates canonical repository paths and still resolves saved aliases', () => {
  const path = 'skills/example';
  const old = {
    id: 'sickn33__antigravity-awesome-skills__example',
    type: 'skill', sourceFormat: 'skill-md',
    repo: { owner: 'sickn33', name: 'antigravity-awesome-skills', url: 'https://github.com/sickn33/antigravity-awesome-skills', subdir: path }
  };
  const current = {
    ...old, id: 'sickn33__agentic-awesome-skills__example',
    repo: { ...old.repo, name: 'agentic-awesome-skills', url: 'https://github.com/sickn33/agentic-awesome-skills' }
  };
  const samePath = { ...current, id: 'other-index__example' };
  const differentSubdir = { ...current, id: 'other-index__variant', repo: { ...current.repo, subdir: 'skills/variant' } };
  const differentBranch = { ...current, id: 'other-index__alternate', repo: { ...current.repo, defaultBranch: 'next' } };
  const rows = removeCatalogAliases([old, current, samePath, differentSubdir, differentBranch]);
  assert.deepEqual(rows.map((item) => item.id), [current.id, differentSubdir.id, differentBranch.id]);
  for (const previous of [old.id, samePath.id]) {
    assert.deepEqual(filterCatalogItems(rows, { ids: [previous] }).map((item) => item.id), [current.id]);
  }
});

test('catalog gives card and filter the same category and only accepts repository screenshots', () => {
  const item = { id: 'acme__session-notes', name: 'session notes', type: 'plugin',
    sourceFormat: 'antigravity', category: 'workflow',
    repo: { owner: 'acme', name: 'session-notes' },
    screenshots: [
      'https://raw.githubusercontent.com/acme/session-notes/main/screenshots/one.png',
      'https://raw.githubusercontent.com/other/repo/main/screenshots/one.png',
      'https://github.com/user-attachments/assets/12345678-1234-1234-1234-123456789012',
      'https://user-images.githubusercontent.com/12345/1201234-12345678-1234-1234-1234-123456789012.png',
      'https://raw.githubusercontent.com.example.org/acme/session-notes/main/one.png',
      'https://raw.githubusercontent.com/acme/session-notes/main/unsafe.svg'
    ]
  };
  const tools = { ...item, id: 'acme__build', name: 'build and test', screenshots: [] };
  assert.equal(classifyCatalogDomain(tools), 'development');
  assert.equal(computeSectionAndDomainCounts([item, tools]).domainCounts.plugins.conversation, 1);
  assert.deepEqual(filterCatalogItems([item, tools], { section: 'plugins', domain: 'conversation' }), [item]);
  const presentation = catalogPresentation(item);
  assert.equal(presentation.catalogDomain, 'conversation');
  assert.deepEqual(presentation.screenshots, [item.screenshots[0], item.screenshots[2], item.screenshots[3]]);
});

test('missing catalog previews can be read from the original repository README', async () => {
  const readmeUrl = 'https://raw.githubusercontent.com/acme/widgets/main/plugins/ui/README.md';
  const item = { readmeUrl, repo: { owner: 'acme', name: 'widgets', defaultBranch: 'main' }, screenshots: [] };
  const requests = [];
  const options = {
    requireDirect: true,
    settings: { proxyPrefix: '', mirrors: [] },
    async fetchImpl(url) {
      requests.push(url);
      return new Response('# Widget\n\n![Window](./gallery/main.png)\n![Build status](./build-badge.png)');
    }
  };
  assert.deepEqual(await fetchCatalogPreviewImages(item, options), [
    'https://raw.githubusercontent.com/acme/widgets/main/plugins/ui/gallery/main.png'
  ]);
  assert.deepEqual(await fetchCatalogPreviewImages({ ...item, readmeUrl: readmeUrl.replace('/acme/', '/elsewhere/') }, options), []);
  assert.match((await fetchReadme(readmeUrl, options)).markdown, /Window/);
  assert.deepEqual(requests, [readmeUrl]);
});

test('reopening a stale catalog does not repeat a failed automatic sync, and manual sync still retries', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-catalog-reopen-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    invalidateCatalogMemoryCache();
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  const local = await getCatalog({ preferLocal: true });
  t.mock.method(Date, 'now', () => Date.parse(local.catalog.generatedAt) + 7 * 60 * 60 * 1000);
  let requests = 0;
  const fetchImpl = async () => {
    requests += 1;
    return new Response('Not found', { status: 404 });
  };
  const first = await getCatalog({ refreshIfStale: true, fetchImpl });
  assert.equal(first.refreshStatus, 'failed');
  assert.equal(requests, 1);
  const second = await getCatalog({ refreshIfStale: true, fetchImpl });
  assert.equal(second.refreshStatus, 'reused');
  assert.ok(second.staleWarning);
  assert.equal(requests, 1);
  await getCatalog({ forceRefresh: true, fetchImpl });
  assert.equal(requests, 2);
});

test('the Market navigation state survives restarting the MCP service', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-market-view-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  const request = (name, args = {}, rpc = handleRpcMessage) => rpc({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args }
  });
  const view = { page: 'themes', category: 'patch', pageNumber: 3 };
  const saved = await request('market_view_state', { view });
  assert.deepEqual(saved.result?.structuredContent, { view });
  const { handleRpcMessage: newRuntime } = await import('../server/runtime.mjs?restored-market-view');
  const reopened = await request('market_view_state', {}, newRuntime);
  assert.deepEqual(reopened.result.structuredContent, { view });
  const launch = await request('open_market');
  assert.equal(launch.result.structuredContent.ui.initialTab, undefined);
});

test('getCatalog prefers bundled seed over older disk cache', async () => {
  invalidateCatalogMemoryCache();
  const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-cat-ver-'));
  const prevHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = fakeHome;

  try {
    const cacheDir = path.join(fakeHome, '.agy-market', 'cache');
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(
      path.join(cacheDir, 'catalog.json'),
      JSON.stringify({
        schemaVersion: '1.0.0',
        generatedAt: '2020-01-01T00:00:00Z',
        itemCount: 1,
        items: [{ id: 'stale__one', name: 'stale', displayName: { 'zh-CN': 'stale', en: 'stale' }, summary: { 'zh-CN': 'stale', en: 'stale' }, category: 'workflow', type: 'plugin', repo: { owner: 'a', name: 'b', url: 'https://github.com/a/b' }, stats: { stars: 1 } }]
      }),
      'utf8'
    );
    await fs.writeFile(
      path.join(cacheDir, 'catalog.meta.json'),
      JSON.stringify({ syncedAt: '2020-01-01T00:00:00Z', sourceKey: 'test' }),
      'utf8'
    );

    const res = await getCatalog({ preferLocal: true });
    assert.equal(res.source, 'bundled-seed');
    assert.ok(res.catalog.itemCount > 1);
  } finally {
    invalidateCatalogMemoryCache();
    if (prevHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = prevHome;
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});

test('online catalog replaces the bundled index and shares concurrent refreshes', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-catalog-refresh-'));
  const previousHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    invalidateCatalogMemoryCache();
    if (previousHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  });

  const bundled = await getCatalog({ preferLocal: true });
  assert.equal(bundled.source, 'bundled-seed');
  const example = bundled.catalog.items[0];
  const root = {
    ...example, id: 'catalog-refresh-root',
    repo: { owner: 'example', name: 'catalog-refresh', url: 'https://github.com/example/catalog-refresh', defaultBranch: 'main' },
    stats: { stars: 4 },
    latest: { version: '1.0.0' }
  };
  const skill = { ...root, id: 'catalog-refresh-skill', repo: { ...root.repo, subdir: 'skills/example' } };
  const online = { schemaVersion: '1.0.0', generatedAt: new Date().toISOString(), itemCount: 2, items: [root, skill] };
  let refreshCalls = 0;
  const fetchImpl = async () => {
    refreshCalls++;
    await new Promise((resolve) => setTimeout(resolve, 75));
    return Response.json(online);
  };
  const refreshed = await Promise.all(Array.from({ length: 2 }, () => getCatalog({ forceRefresh: true, fetchImpl })));
  assert.equal(refreshCalls, 1);
  assert.ok(refreshed.every((result) => result.source === 'remote' && !result.isStale));
  invalidateCatalogMemoryCache();
  assert.equal((await getCatalog({ preferLocal: true })).catalog.items[0].id, root.id);

  const requestedPaths = [];
  const github = async (url) => {
    const { origin, pathname } = new URL(url);
    assert.equal(origin, 'https://api.github.com');
    requestedPaths.push(pathname);
    return Response.json(pathname.endsWith('/releases/latest')
      ? { tag_name: 'v1.1.0' }
      : { stargazers_count: 53, default_branch: 'main' });
  };
  const { metadata } = await getCatalogRepositoryMetadata(root.id, { fetchImpl: github });
  assert.equal(metadata.stars, 53);
  assert.equal(metadata.releaseTag, 'v1.1.0');
  assert.equal((await getCatalogRepositoryMetadata(root.id, { fetchImpl: github })).metadata.stars, 53);
  assert.equal((await getCatalogRepositoryMetadata(skill.id, { fetchImpl: github })).metadata.releaseTag, null);
  assert.equal((await getCatalogRepositoryMetadata('missing', { fetchImpl: github })).metadata, null);
  assert.deepEqual(requestedPaths, [
    '/repos/example/catalog-refresh', '/repos/example/catalog-refresh/releases/latest', '/repos/example/catalog-refresh'
  ]);
  assert.deepEqual((await getCatalog({ preferLocal: true })).catalog.items[0], root);

  const failed = await getCatalog({ forceRefresh: true, fetchImpl: async () => new Response('', { status: 503 }) });
  assert.equal(failed.source, 'cache');
  assert.match(failed.staleWarning, /HTTP 503/);
  assert.equal((await getCatalog({ preferLocal: true })).isStale, true);
});

test('catalog loading repairs legacy ranking titles while retaining genuine numeric names and Star order', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-ranked-catalog-'));
  const previousHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    invalidateCatalogMemoryCache();
    if (previousHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  });

  const { catalog: bundled } = await getCatalog({ preferLocal: true });
  const makeItem = (name, title, stars) => ({
    ...bundled.items[0],
    id: `example__${name}`,
    name,
    category: 'workflow',
    type: 'plugin',
    sourceFormat: 'claude-plugin',
    tags: ['workflow', 'plugin', 'claude-port'],
    repo: { owner: 'example', name, url: `https://github.com/example/${name}`, subdir: '' },
    displayName: { 'zh-CN': title, en: title },
    stats: { stars }
  });
  const legacy = makeItem('workflow-kit', '1', 1800);
  const numeric = makeItem('12', '12', 52);
  const oldCatalog = { ...bundled, schemaVersion: '1.0.0', itemCount: 2, items: [numeric, legacy] };
  const { catalogCacheFile, catalogMetaFile } = await ensureMarketDirs();
  const { catalogUrl } = await loadSettings();
  const serialized = JSON.stringify(oldCatalog);
  await fs.writeFile(catalogCacheFile, serialized);
  await fs.writeFile(catalogMetaFile, JSON.stringify({
    catalogUrl,
    syncedAt: new Date().toISOString(),
    sha256: createHash('sha256').update(serialized).digest('hex')
  }));
  invalidateCatalogMemoryCache();

  const assertTitles = (catalog) => {
    const sorted = filterCatalogItems(catalog.items, { sort: 'stars' });
    assert.deepEqual(sorted.map((item) => [item.displayName.en, item.stats.stars]), [['workflow-kit', 1800], ['12', 52]]);
    assert.equal(sorted[0].displayName['zh-CN'], 'workflow-kit');
  };
  const cached = await getCatalog({ preferLocal: true });
  assert.equal(cached.source, 'cache');
  assertTitles(cached.catalog);

  const remote = await getCatalog({ forceRefresh: true, fetchImpl: async () => Response.json(oldCatalog) });
  assert.equal(remote.source, 'remote');
  assertTitles(remote.catalog);
  assert.equal(remote.catalog.schemaVersion, '1.0.1');
  assertTitles(JSON.parse(await fs.readFile(catalogCacheFile, 'utf8')));

  const currentCatalog = { ...oldCatalog, schemaVersion: '1.0.1', itemCount: 1, items: [makeItem('game-2048', '2048', 34)] };
  const current = await getCatalog({ forceRefresh: true, fetchImpl: async () => Response.json(currentCatalog) });
  assert.equal(current.catalog.items[0].displayName.en, '2048');
});

test('standalone Node/Python MCP repo is detected and adapted to plugin.json + mcp_config.json', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-mcp-repo-'));
  try {
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'demo-sql-mcp',
        version: '0.2.0',
        description: 'SQL MCP server',
        main: 'dist/index.js',
        dependencies: { '@modelcontextprotocol/sdk': '^1.0.0' }
      }),
      'utf8'
    );
    const det = await detectExtensionStructure(dir);
    assert.equal(det.detectedType, 'mcp');
    assert.equal(det.sourceFormat, 'mcp-repo');

    const rep = await convertIfNeeded(dir, det.sourceFormat);
    assert.ok(rep);
    assert.ok(rep.converted.some((c) => c.includes('mcp_config.json')));
    const mcpCfg = JSON.parse(await fs.readFile(path.join(dir, 'mcp_config.json'), 'utf8'));
    const srv = Object.values(mcpCfg.mcpServers || {})[0];
    assert.equal(srv.command, 'node');
    assert.deepEqual(srv.args, ['${PLUGIN_ROOT}/dist/index.js']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('filterCatalogItems supports multi-word space-separated queries', () => {
  const items = [
    { id: 'a__pdf-mcp', name: 'pdf-reader', displayName: { en: 'PDF Reader' }, summary: { en: 'Fast document viewer' }, type: 'mcp', tags: ['mcp', 'document'], category: 'skills-mcp', riskHint: 'medium', stats: { stars: 10 } },
    { id: 'b__git', name: 'git-helper', displayName: { en: 'Git Helper' }, summary: { en: 'Commit helper' }, type: 'skill', tags: ['git'], category: 'workflow', riskHint: 'low', stats: { stars: 5 } }
  ];
  const matched = filterCatalogItems(items, { query: 'pdf mcp' });
  assert.deepEqual(matched.map((i) => i.id), ['a__pdf-mcp']);
});

test('buildCandidateUrls rewrites codeload tarballs for mirrors and isolates circuit breakers by host', async () => {
  resetCircuitBreakers();
  const candidates = buildCandidateUrls('https://codeload.github.com/RMvdesi/obsidian-prism/tar.gz/main', {
    proxyPrefix: 'https://my-proxy.example/',
    mirrors: ['https://ghfast.top/'],
    routeOrder: ['proxy', 'direct', 'mirror']
  });
  assert.equal(candidates[0].url, 'https://my-proxy.example/https://github.com/RMvdesi/obsidian-prism/archive/main.tar.gz');
  assert.equal(candidates[1].url, 'https://codeload.github.com/RMvdesi/obsidian-prism/tar.gz/main');
  assert.equal(candidates[2].url, 'https://ghfast.top/https://github.com/RMvdesi/obsidian-prism/archive/main.tar.gz');

  // 3 failures against raw.githubusercontent.com must NOT block direct calls to codeload.github.com
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(() =>
      fetchWithFallback(`https://raw.githubusercontent.com/a/b/main/file${i}.png`, {
        expect: 'binary',
        settings: { proxyPrefix: '', mirrors: [] },
        fetchImpl: async () => ({ ok: false, status: 500, headers: { get: () => 'text/plain' } })
      })
    );
  }

  let codeloadTried = false;
  const okRes = await fetchWithFallback('https://codeload.github.com/a/b/tar.gz/main', {
    expect: 'archive',
    settings: { proxyPrefix: '', mirrors: [] },
    fetchImpl: async () => {
      codeloadTried = true;
      return {
        ok: true,
        headers: { get: () => 'application/gzip' },
        arrayBuffer: async () => Buffer.from([0x1f, 0x8b, 0x08, 0x00])
      };
    }
  });
  assert.equal(codeloadTried, true);
  assert.equal(okRes.sourceKey, 'direct');
});
