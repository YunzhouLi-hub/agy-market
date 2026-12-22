import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPatchSnapshot,
  dryRunImportManifest,
  exportBackupManifest,
  listPatchSnapshots,
  pullBackupFromGist,
  pullBackupFromWebDav,
  syncBackupToGist,
  syncBackupToWebDav
} from '../server/backup.mjs';
import { listInstalledExtensions } from '../server/agy-bridge.mjs';
import { convertIfNeeded } from '../server/converter.mjs';
import { filterCatalogItems, getCatalog } from '../server/catalog.mjs';
import { handleRpcMessage, handleToolCall } from '../server/index.mjs';
import { adoptInstalledExtensions, installCancel, installCommit, installPrepare, uninstallItem } from '../server/installer.mjs';
import { buildCandidateUrls } from '../server/network.mjs';
import { loadInstalledState, saveInstalledState, saveSettings } from '../server/state.mjs';
import { checkUpdates, planBatchUpdates } from '../server/updater.mjs';
import { createTarGzBuffer } from '../server/tar.mjs';

test('backup Gist push/pull and WebDAV push/pull work cleanly without leaking tokens', async () => {
  const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-cloud-sync-'));
  const prevHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = fakeHome;

  try {
    let uploadedGistBody = '';
    const mockGistFetch = async (url, opts = {}) => {
      if (opts.method === 'POST') {
        uploadedGistBody = opts.body;
        return new Response(JSON.stringify({ id: 'gist_123', html_url: 'https://gist.github.com/gist_123' }));
      }
      const parsed = JSON.parse(uploadedGistBody);
      return new Response(JSON.stringify({ files: parsed.files }));
    };

    const pushed = await syncBackupToGist({ token: 'ghp_secret_test', fetchImpl: mockGistFetch });
    assert.equal(pushed.gistId, 'gist_123');
    assert.ok(!uploadedGistBody.includes('ghp_secret_test'));

    const pulled = await pullBackupFromGist({
      token: 'ghp_secret_test',
      gistId: 'gist_123',
      fetchImpl: mockGistFetch
    });
    assert.equal(pulled.manifest.schemaVersion, '1.1.0');
    assert.deepEqual(pulled.dryRun.toInstall, []);

    let davContent = '';
    const mockDavFetch = async (_url, opts = {}) => {
      assert.equal(opts.redirect, 'manual');
      assert.ok(opts.signal instanceof AbortSignal);
      assert.equal(opts.headers.Authorization, 'Basic dTpw');
      if (opts.method === 'PUT') {
        davContent = opts.body;
        return new Response(null, { status: 204 });
      }
      return new Response(davContent);
    };
    const davUp = await syncBackupToWebDav({
      url: 'https://dav.example/agy.json',
      username: 'u',
      password: 'p',
      fetchImpl: mockDavFetch
    });
    assert.equal(davUp.uploaded, true);
    const davDown = await pullBackupFromWebDav({
      url: 'https://dav.example/agy.json',
      username: 'u',
      password: 'p',
      fetchImpl: mockDavFetch
    });
    assert.equal(davDown.manifest.schemaVersion, '1.1.0');
  } finally {
    if (prevHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = prevHome;
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});

test('WebDAV requires an HTTPS file URL without inline credentials', async () => {
  const fetchImpl = () => assert.fail('Invalid WebDAV URLs must not start a request');
  await assert.rejects(pullBackupFromWebDav({ url: 'http://dav.example/backup.json', fetchImpl }), /HTTPS/);
  await assert.rejects(pullBackupFromWebDav({ url: 'https://demo@dav.example/backup.json', fetchImpl }), /凭据/);
  await assert.rejects(handleToolCall('settings_set', { webdavUrl: 'http://dav.example/backup.json' }), /HTTPS/);
});

test('WebDAV rejects oversized uploads before starting a request', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webdav-limit-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  await saveSettings({ savedIds: ['a'.repeat(4 * 1024 * 1024)] });
  await assert.rejects(syncBackupToWebDav({
    url: 'https://dav.example/backup.json',
    fetchImpl: () => assert.fail('Oversized WebDAV uploads must not start a request')
  }), /超过.*大小/);
});

test('WebDAV reports redirects as an invalid file URL', async () => {
  const fetchImpl = async () => new Response(null, {
    status: 307, headers: { Location: 'https://dav.example/archive/backup.json' }
  });
  await assert.rejects(pullBackupFromWebDav({ url: 'https://dav.example/backup.json', fetchImpl }), /重定向/);
});

test('WebDAV bounds streamed backups and surfaces timeout errors', async (t) => {
  let canceled = false;
  const response = new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(2 * 1024 * 1024)); },
    cancel() { canceled = true; }
  }));
  // Against the old transport, fail at the unbounded reader rather than consuming the fixture.
  t.mock.method(response, 'text', () => assert.fail('WebDAV must use a bounded reader'));
  await assert.rejects(pullBackupFromWebDav({
    url: 'https://dav.example/backup.json', fetchImpl: async () => response
  }), /超过.*大小/);
  assert.equal(canceled, true);

  const timeout = new DOMException('fixture deadline', 'TimeoutError');
  const signal = AbortSignal.abort(timeout);
  t.mock.method(AbortSignal, 'timeout', () => signal);
  await assert.rejects(pullBackupFromWebDav({
    url: 'https://dav.example/backup.json',
    fetchImpl: async (_url, options) => {
      assert.equal(options.signal, signal);
      throw timeout;
    }
  }), /超时/);
});

test('planBatchUpdates pauses risk-escalated and high-risk items automatically', () => {
  const plan = planBatchUpdates([
    { id: 'safe-skill', direction: 'upgrade', previousRisk: 'low', latestRiskHint: 'low', riskEscalated: false },
    { id: 'escalated', direction: 'upgrade', previousRisk: 'low', latestRiskHint: 'medium', riskEscalated: true },
    { id: 'patch-ui', direction: 'upgrade', previousRisk: 'high', latestRiskHint: 'high', riskEscalated: false }
  ]);
  assert.equal(plan.concurrencyLimit, 2);
  assert.equal(plan.safeQueue.length, 1);
  assert.equal(plan.safeQueue[0].id, 'safe-skill');
  assert.equal(plan.pausedForReview.length, 2);
});

test('converter translates Gemini Extension to Antigravity plugin.json + mcp_config.json', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-gem-conv-'));
  try {
    await fs.writeFile(
      path.join(dir, 'gemini-extension.json'),
      JSON.stringify({
        name: 'gem-ext',
        version: '0.2.0',
        contextFileName: 'GEMINI.md',
        mcpServers: { ext: { command: 'node', args: ['${extensionPath}/server.js'] } }
      }),
      'utf8'
    );
    const report = await convertIfNeeded(dir, 'gemini-extension');
    assert.ok(report);
    assert.equal(report.converted.length, 2);
    assert.equal(report.incompatible.length, 1);
    const mcpText = await fs.readFile(path.join(dir, 'mcp_config.json'), 'utf8');
    assert.ok(mcpText.includes('${PLUGIN_ROOT}/server.js'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('MCP Server handles search_catalog_for_agent inline mode and host_env_info', async () => {
  const res = await handleRpcMessage({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'search_catalog_for_agent', arguments: { query: 'PDF', limit: 3 } }
  });
  const payload = res.result.structuredContent;
  assert.equal(payload.ui.mode, 'inline');
  assert.ok(payload.count >= 1);
  assert.ok(payload.matches[0].repo?.owner, 'inline match must include repo.owner for cardHtml');
  assert.ok(payload.matches[0].readmeUrl !== undefined, 'inline match must include readmeUrl for detail modal');

  const envRes = await handleRpcMessage({
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { name: 'host_env_info', arguments: {} }
  });
  assert.ok(envRes.result.structuredContent.platform);
});

test('listPatchSnapshots lists created snapshots and dryRunImportManifest classifies items', async () => {
  const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-snap-list-'));
  const prevHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  const previousPatchRoots = process.env.AGY_MARKET_PATCH_ROOTS;
  const appRoot = path.join(fakeHome, 'Antigravity');
  process.env.AGY_MARKET_HOME_OVERRIDE = fakeHome;
  process.env.AGY_MARKET_PATCH_ROOTS = appRoot;
  try {
    const f = path.join(appRoot, 'demo.txt');
    await fs.mkdir(appRoot);
    await fs.writeFile(f, 'hello', 'utf8');
    await createPatchSnapshot('demo-patch', [f]);
    const list = await listPatchSnapshots();
    assert.equal(list.length, 1);

    const exported = await exportBackupManifest();
    const dryRun = await dryRunImportManifest({
      ...exported,
      items: [{ id: 'new__plugin', repoUrl: 'https://github.com/a/b' }]
    });
    assert.equal(dryRun.toInstall.length, 0);
    assert.equal(dryRun.needsSourceConfirmation.length, 1);

    // Test snapshot_create and settings_set with mirrors/catalogUrl/resetDefaults via RPC
    const snapRpc = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'snapshot_create', arguments: { pluginId: 'rpc-patch', paths: [f] } }
    });
    assert.match(snapRpc.result.structuredContent.snapshotId, /^[a-f0-9-]{36}$/);
    assert.equal(snapRpc.result.structuredContent.pluginId, 'rpc-patch');

    const setRes = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: {
        name: 'settings_set',
        arguments: {
          mirrors: ['https://custom-mirror.example/'],
          catalogUrl: 'https://custom.example/catalog.json'
        }
      }
    });
    assert.deepEqual(setRes.result.structuredContent.mirrors, ['https://custom-mirror.example/']);
    assert.equal(setRes.result.structuredContent.catalogUrl, 'https://custom.example/catalog.json');

    const resetRes = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: { name: 'settings_set', arguments: { resetDefaults: true } }
    });
    assert.ok(resetRes.result.structuredContent.mirrors.length >= 2);
    assert.deepEqual(resetRes.result.structuredContent.routeOrder, ['proxy', 'direct', 'mirror']);

    // Test snapshot_record_post_patch RPC & settings_set custom routeOrder
    await fs.writeFile(f, 'patched-hello', 'utf8');
    const postRes = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 24,
      method: 'tools/call',
      params: {
        name: 'snapshot_record_post_patch',
        arguments: { snapshotId: snapRpc.result.structuredContent.snapshotId }
      }
    });
    assert.ok(postRes.result.structuredContent.entries[0].postPatchSha256);

    const orderRes = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 25,
      method: 'tools/call',
      params: {
        name: 'settings_set',
        arguments: { routeOrder: ['direct', 'mirror', 'proxy'] }
      }
    });
    assert.deepEqual(orderRes.result.structuredContent.routeOrder, ['direct', 'mirror', 'proxy']);
  } finally {
    if (prevHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = prevHome;
    if (previousPatchRoots === undefined) delete process.env.AGY_MARKET_PATCH_ROOTS;
    else process.env.AGY_MARKET_PATCH_ROOTS = previousPatchRoots;
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});

test('buildCandidateUrls respects routeOrder and filterCatalogItems supports statusFilter', () => {
  const candidates = buildCandidateUrls('https://github.com/org/repo/archive/refs/heads/main.tar.gz', {
    proxyPrefix: 'https://my-proxy.example/',
    mirrors: ['https://mirror-a.example/'],
    routeOrder: ['direct', 'mirror', 'proxy']
  });
  assert.equal(candidates[0].key, 'direct');
  assert.ok(candidates[1].key.startsWith('mirror:'));
  assert.ok(candidates[2].key.startsWith('proxy:'));

  const sample = [
    { id: 'a__one', name: 'one', type: 'plugin', category: 'workflow', riskHint: 'low', stats: { stars: 10 } },
    { id: 'b__two', name: 'two', type: 'plugin', category: 'workflow', riskHint: 'low', stats: { stars: 5 } }
  ];
  const onlyInstalled = filterCatalogItems(sample, { statusFilter: 'installed', installedIds: ['a__one'] });
  assert.deepEqual(onlyInstalled.map((x) => x.id), ['a__one']);
  const onlyNotInstalled = filterCatalogItems(sample, { statusFilter: 'not-installed', installedIds: ['a__one'] });
  assert.deepEqual(onlyNotInstalled.map((x) => x.id), ['b__two']);
  const onlyUpdatable = filterCatalogItems(sample, { statusFilter: 'updatable', updatableIds: ['b__two'] });
  assert.deepEqual(onlyUpdatable.map((x) => x.id), ['b__two']);
});

test('checkUpdates returns the update summary and safe batch plan together', async () => {
  const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-cap-diff-'));
  const prevHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = fakeHome;

  try {
    const catalog = {
        schemaVersion: '1.0.0',
        generatedAt: new Date().toISOString(),
        itemCount: 1,
        items: [
          {
            id: 'org__cap-demo',
            name: 'cap-demo',
            displayName: { 'zh-CN': '能力测试', en: 'Cap Demo' },
            summary: { 'zh-CN': '测试', en: 'Test' },
            category: 'workflow',
            type: 'plugin',
            sourceFormat: 'antigravity',
            repo: { owner: 'org', name: 'cap-demo', defaultBranch: 'main', subdir: '', url: 'https://github.com/org/cap-demo' },
            latest: { version: '2.0.0', tag: 'v2.0.0', commitSha: 'newsha222', publishedAt: '2026-11-28T00:00:00Z' },
            platforms: ['windows', 'macos', 'linux'],
            tags: ['workflow'],
            iconUrl: '',
            readmeUrl: '',
            stats: { stars: 10, forks: 0 },
            riskHint: 'medium',
            capabilities: ['hooks', 'mcp'],
            status: 'active'
          }
        ]
    };
    const refreshed = await getCatalog({ forceRefresh: true, fetchImpl: async () => Response.json(catalog) });
    assert.equal(refreshed.source, 'remote');
    const installedState = {
      schemaVersion: '1.0.0',
      records: {
        'org__cap-demo': {
          id: 'org__cap-demo',
          installDirName: 'cap-demo',
          targetPath: path.join(fakeHome, '.gemini', 'config', 'plugins', 'cap-demo'),
          type: 'plugin',
          source: { installedVersion: '1.0.0', installedCommitSha: 'oldsha111' },
          lastScanRisk: 'medium',
          installedCapabilities: ['mcp']
        }
      }
    };
    await saveInstalledState(installedState);

    const res = await checkUpdates({ includeChangelog: false, fetchImpl: null });
    assert.equal(res.updateCount, 1);
    assert.deepEqual(res.updates[0].addedCapabilities, ['hooks']);
    assert.equal(res.updates[0].riskEscalated, true);
    assert.deepEqual(res.batchPlan, { concurrencyLimit: 2, safeIds: [], pausedCount: 1 });

    installedState.records['org__cap-demo'].installedCapabilities = ['hooks', 'mcp'];
    const [record] = Object.values(installedState.records);
    record.lastScanRisk = 'medium';
    await saveInstalledState(installedState);
    const safe = await checkUpdates({ includeChangelog: false, fetchImpl: null });
    assert.equal(safe.updates[0].riskEscalated, false);
    assert.deepEqual(safe.batchPlan, { concurrencyLimit: 2, safeIds: ['org__cap-demo'], pausedCount: 0 });
  } finally {
    if (prevHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = prevHome;
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});

test('real stdio MCP Server subprocess handles initialize, tools/list, resources/read, and catalog_list', async () => {
  const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-stdio-'));
  const serverEntry = fileURLToPath(new URL('../server/index.mjs', import.meta.url));

  try {
    const child = spawn(process.execPath, [serverEntry], {
      env: { ...process.env, AGY_MARKET_HOME_OVERRIDE: fakeHome },
      stdio: ['pipe', 'pipe', 'pipe']
    });

    const responses = [];
    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (line.trim()) responses.push(JSON.parse(line));
      }
    });

    const sendReq = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
    sendReq({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    sendReq({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    sendReq({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'ui://market/app.html' } });
    sendReq({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'host_env_info', arguments: {} } });
    sendReq({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'catalog_list', arguments: { section: 'plugins', pageSize: 3 } }
    });

    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`Timed out waiting for stdio MCP responses (got ${responses.length})`)), 12000);
      const timer = setInterval(() => {
        if (responses.length >= 5) {
          clearInterval(timer);
          clearTimeout(deadline);
          resolve();
        }
      }, 50);
    });

    child.stdin.end();
    child.kill();

    const byId = new Map(responses.map((r) => [r.id, r]));
    assert.equal(byId.get(1).result.serverInfo.name, 'agy-market');
    assert.ok(byId.get(2).result.tools.some((t) => t.name === 'snapshot_record_post_patch'));
    assert.ok(byId.get(3).result.contents[0].text.includes('AGY Market'));
    assert.ok(byId.get(4).result.structuredContent.platform);
    assert.equal(byId.get(5).result.structuredContent.items.length, 3);
  } finally {
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});

test('listInstalledExtensions auto-matches pre-existing extensions and adoptInstalledExtensions brings them under management', async () => {
  const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-adopt-'));
  const prevHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = fakeHome;

  try {
    const skillDir = path.join(fakeHome, '.agents', 'skills', 'custom-helper-skill');
    const matchedPluginDir = path.join(fakeHome, '.gemini', 'config', 'plugins', 'agy-fast');
    const selfDir = path.join(fakeHome, '.gemini', 'config', 'plugins', 'agy-market');

    await fs.mkdir(skillDir, { recursive: true });
    await fs.mkdir(matchedPluginDir, { recursive: true });
    await fs.mkdir(selfDir, { recursive: true });

    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: Custom Helper Skill\ndescription: Pre-installed user skill\n---\n# Helper\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(matchedPluginDir, 'plugin.json'),
      JSON.stringify({ name: 'agy-fast', version: '0.2.0', repository: 'https://github.com/INK-Q/agy-fast' }),
      'utf8'
    );
    await fs.writeFile(
      path.join(selfDir, 'plugin.json'),
      JSON.stringify({ name: 'agy-market', version: '0.1.0' }),
      'utf8'
    );

    const before = await listInstalledExtensions();
    assert.equal(before.length, 3);
    assert.ok(before.every((x) => !x.managed));

    const matchedExt = before.find((x) => x.installDirName === 'agy-fast');
    assert.equal(matchedExt.matchedCatalogId, 'ink-q__agy-fast');

    const skillExt = before.find((x) => x.installDirName === 'custom-helper-skill');
    assert.equal(skillExt.displayName, 'Custom Helper Skill');
    assert.equal(skillExt.summary, 'Pre-installed user skill');

    const adopted = await adoptInstalledExtensions({ adoptAll: true });
    assert.equal(adopted.adoptedCount, 3);

    const after = await listInstalledExtensions();
    assert.ok(after.every((x) => x.managed));

    const manifest = await exportBackupManifest();
    assert.equal(manifest.itemCount, 3);

    // Prevent self-uninstall of agy-market, allow clean uninstall of adopted custom skill
    await assert.rejects(
      () => uninstallItem({ id: after.find((x) => x.installDirName === 'agy-market').id }),
      /不能在 AGY Market 界面内卸载/
    );
    const removed = await uninstallItem({ id: after.find((x) => x.installDirName === 'custom-helper-skill').id });
    assert.equal(removed.success, true);
  } finally {
    if (prevHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = prevHome;
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});

test('installed inventory separates standalone MCP tools and retains their update identity', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-installed-types-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  const plugins = path.join(home, '.gemini', 'config', 'plugins');
  const plugin = path.join(plugins, 'fixture-plugin');
  const adapted = path.join(plugins, 'fixture-adapted');
  const standalone = path.join(plugins, 'fixture-standalone');
  const skill = path.join(home, '.agents', 'skills', 'fixture-skill');
  await Promise.all([plugin, adapted, standalone, skill].map((dir) => fs.mkdir(dir, { recursive: true })));
  const mcpConfig = JSON.stringify({ mcpServers: { fixture: { command: 'node', args: ['fixture.mjs'] } } });
  const repoUrl = 'https://github.com/example/fixture-standalone';
  const packageJson = (version) => JSON.stringify({ name: 'fixture-standalone', repository: repoUrl, version });
  await Promise.all([
    fs.writeFile(path.join(plugin, 'plugin.json'), '{"name":"fixture-plugin"}'),
    fs.writeFile(path.join(plugin, 'mcp_config.json'), mcpConfig),
    fs.writeFile(path.join(adapted, 'plugin.json'), '{"name":"fixture-adapted","convertedFrom":"mcp-repo"}'),
    fs.writeFile(path.join(adapted, 'mcp_config.json'), mcpConfig),
    fs.writeFile(path.join(standalone, 'mcp_config.json'), mcpConfig),
    fs.writeFile(path.join(standalone, 'package.json'), packageJson('1.0.0')),
    fs.writeFile(path.join(skill, 'SKILL.md'), '# Fixture skill')
  ]);
  const managedId = 'demo__fixture-adapted';
  await saveInstalledState({ records: { [managedId]: {
    id: managedId, installDirName: 'fixture-adapted', targetPath: adapted, type: 'plugin', convertedFrom: 'mcp-repo'
  } } });
  const items = await listInstalledExtensions();
  const byName = new Map(items.map((item) => [item.installDirName, item]));
  assert.equal(byName.get('fixture-plugin').installedType, 'plugin');
  assert.equal(byName.get('fixture-adapted').installedType, 'mcp');
  assert.equal(byName.get('fixture-adapted').type, 'plugin');
  assert.equal(byName.get('fixture-adapted').id, managedId);
  assert.equal(byName.get('fixture-standalone').installedType, 'mcp');
  assert.equal(byName.get('fixture-skill').installedType, 'skill');

  const local = byName.get('fixture-standalone');
  await adoptInstalledExtensions({ ids: [local.id] });
  const state = await loadInstalledState();
  assert.equal(state.records[local.id].type, 'mcp');

  // Simulate a record created by an earlier version, before native tools were identified.
  state.records[local.id].type = 'plugin';
  await saveInstalledState(state);
  const fetchImpl = async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname === '/repos/example/fixture-standalone') return Response.json({ default_branch: 'main' });
    assert.equal(pathname, '/repos/example/fixture-standalone/commits/main');
    return Response.json({ sha: 'a'.repeat(40), commit: { tree: { sha: 'b'.repeat(40) } } });
  };
  await assert.rejects(adoptInstalledExtensions({ ids: [local.id], confirmedSource: local.suggestedSource, fetchImpl }), /来源已变更/);
  const refreshed = (await listInstalledExtensions()).find(item => item.id === local.id);
  const preview = await adoptInstalledExtensions({ ids: [local.id], confirmedSource: refreshed.suggestedSource, fetchImpl });
  await adoptInstalledExtensions({ ids: [local.id], confirmedSource: preview.source, fetchImpl });
  const options = {
    source: local.id,
    archiveBuffer: createTarGzBuffer([
      { path: 'repo/package.json', content: packageJson('1.1.0') },
      { path: 'repo/mcp_config.json', content: mcpConfig }
    ])
  };
  const update = await installPrepare(options);
  assert.equal(update.targetPath, standalone);
  assert.equal(update.id, local.id);
  const replacement = path.join(standalone, 'plugin.json');
  await fs.writeFile(replacement, '{"name":"replacement-fixture"}');
  await assert.rejects(installCommit({ jobId: update.jobId }), /结构已变更/);
  assert.equal(await fs.readFile(replacement, 'utf8'), '{"name":"replacement-fixture"}');
  await fs.unlink(replacement);
  const rescanned = await installPrepare(options);
  assert.equal((await installCommit({ jobId: rescanned.jobId })).success, true);
  assert.equal((await loadInstalledState()).records[local.id].type, 'mcp');
});

test('directory-name suggestions stay unbound until individually confirmed', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-adopt-source-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  const targetPath = path.join(home, '.gemini', 'config', 'plugins', 'agy-fast');
  await fs.mkdir(targetPath, { recursive: true });
  await fs.writeFile(path.join(targetPath, 'plugin.json'), JSON.stringify({ name: 'agy-fast', version: '0.2.0' }));
  const [discovered] = await listInstalledExtensions();
  assert.equal(discovered.matchedCatalogId, '');
  assert.equal(discovered.suggestedSource.catalogId, 'ink-q__agy-fast');
  await adoptInstalledExtensions({ adoptAll: true });
  const [managed] = await listInstalledExtensions();
  assert.equal(managed.source.repoUrl, '');
  assert.equal((await checkUpdates()).updateCount, 0);
  const backup = await exportBackupManifest();
  const plan = await dryRunImportManifest(backup);
  assert.deepEqual(plan.needsSourceConfirmation.map((item) => item.id), [managed.id]);
  const confirmedSource = managed.suggestedSource;
  await assert.rejects(adoptInstalledExtensions({
    ids: [managed.id], confirmedSource: { ...confirmedSource, repoUrl: 'https://github.com/example/different' }
  }), /来源/);
  await adoptInstalledExtensions({ ids: [managed.id], confirmedSource });
  const [bound] = await listInstalledExtensions();
  assert.equal(bound.id, managed.id);
  assert.equal(bound.source.repoUrl.toLowerCase(), 'https://github.com/ink-q/agy-fast');
  assert.equal(bound.source.binding, 'confirmed');
  const archiveBuffer = createTarGzBuffer([
    { path: 'repo/plugin.json', content: JSON.stringify({ name: 'agy-fast', version: '0.3.0' }) }
  ]);
  const update = await installPrepare({ source: bound.id, archiveBuffer });
  assert.equal(update.id, bound.id);
  assert.equal(update.hasUnmanagedConflict, false);
  assert.equal(update.targetPath, targetPath);
  await installCancel(update.jobId);
});

test('legacy adoption records require confirmation before update checks or portable restores', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-legacy-adopt-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  const id = 'ink-q__agy-fast';
  await saveInstalledState({ records: { [id]: {
    id, type: 'plugin', installDirName: 'agy-fast',
    targetPath: path.join(home, '.gemini', 'config', 'plugins', 'agy-fast'),
    adoptedAt: '2026-11-30T00:00:00.000Z',
    source: {
      type: 'catalog-adopted', repoUrl: 'https://github.com/ink-q/agy-fast',
      branch: 'main', subdir: '', installedVersion: '0.2.0', installedCommitSha: ''
    }
  } } });
  assert.equal((await checkUpdates()).checkedCount, 0);
  await assert.rejects(installPrepare({ source: id }), /确认更新来源/);
  const { items } = await exportBackupManifest();
  assert.equal(items[0].repoUrl, '');
  assert.equal(items[0].sourceRequiresConfirmation, true);
});

test('a declared repository outside the catalog binds only the branch shown for confirmation', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-adopt-branch-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  const target = path.join(home, '.gemini', 'config', 'plugins', 'local-test-plugin');
  const repoUrl = 'https://github.com/example/local-test-plugin';
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(path.join(target, 'plugin.json'), JSON.stringify({ name: 'local-test-plugin', repository: repoUrl }));
  await adoptInstalledExtensions({ adoptAll: true });

  const [item] = await listInstalledExtensions();
  let branch = 'stable';
  const fetchImpl = async (url) => {
    const suffix = new URL(url).pathname;
    if (suffix === '/repos/example/local-test-plugin') return Response.json({ default_branch: branch });
    assert.equal(suffix, '/repos/example/local-test-plugin/commits/' + branch);
    return Response.json({ sha: 'a'.repeat(40), commit: { tree: { sha: 'b'.repeat(40) } } });
  };
  const confirm = (confirmedSource) => adoptInstalledExtensions({ ids: [item.id], confirmedSource, fetchImpl });
  const preview = await confirm(item.suggestedSource);
  assert.deepEqual(preview, { confirmed: false, source: {
    catalogId: '', repoUrl, branch: 'stable', subdir: '', installationFingerprint: item.installationFingerprint
  } });
  assert.equal((await listInstalledExtensions())[0].source.repoUrl, '');
  branch = 'release';
  await assert.rejects(confirm(preview.source), /更新分支已变更/);
  const current = await confirm(item.suggestedSource);
  assert.equal((await confirm(current.source)).confirmed, true);
  assert.equal((await listInstalledExtensions())[0].source.branch, 'release');
});

test('diagnostics_info, cache_clear, and cloud settings persistence with portable backup preferences work end-to-end', async () => {
  const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-diag-backup-'));
  const prevHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = fakeHome;

  try {
    await handleRpcMessage({
      jsonrpc: '2.0',
      id: 70,
      method: 'tools/call',
      params: {
        name: 'settings_set',
        arguments: {
          gistId: 'my_gist_42',
          webdavUrl: 'https://dav.example.com/agy.json',
          webdavUser: 'alice',
          savedIds: ['ink-q__agy-fast'],
          githubToken: 'ghp_never_export_secret'
        }
      }
    });

    const manifest = await exportBackupManifest();
    assert.deepEqual(manifest.preferences.savedIds, ['ink-q__agy-fast']);
    assert.ok(!JSON.stringify(manifest).includes('ghp_never_export_secret'));

    const dry = await dryRunImportManifest(manifest);
    assert.equal(dry.hasPreferences, true);

    const getRes = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 71,
      method: 'tools/call',
      params: { name: 'settings_get', arguments: {} }
    });
    assert.equal(getRes.result.structuredContent.gistId, 'my_gist_42');
    assert.equal(getRes.result.structuredContent.webdavUrl, 'https://dav.example.com/agy.json');
    assert.equal(getRes.result.structuredContent.webdavUser, 'alice');
    assert.equal(getRes.result.structuredContent.webdavUrlNeedsReview, false);

    await saveSettings({ webdavUrl: 'https://alice:fixture-secret@dav.example.com/agy.json' });
    const legacy = await handleToolCall('settings_get');
    assert.equal(legacy.webdavUrl, '');
    assert.equal(legacy.webdavUrlNeedsReview, true);
    assert.ok(!JSON.stringify(legacy).includes('fixture-secret'));

    const assetFile = path.join(fakeHome, '.agy-market', 'cache', 'assets', 'sample.json');
    await fs.mkdir(path.dirname(assetFile), { recursive: true });
    await fs.writeFile(assetFile, '{"dataUri":"data:image/png;base64,AA=="}', 'utf8');

    const diagRes = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 72,
      method: 'tools/call',
      params: { name: 'diagnostics_info', arguments: {} }
    });
    assert.equal(diagRes.result.structuredContent.cache.assetFiles, 1);
    assert.ok(diagRes.result.structuredContent.cache.assetBytes > 0);
    assert.ok(Array.isArray(diagRes.result.structuredContent.network.cooldowns));

    const clearRes = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 73,
      method: 'tools/call',
      params: { name: 'cache_clear', arguments: { assets: true, catalog: false } }
    });
    assert.equal(clearRes.result.structuredContent.clearedAssets, true);
    const diagAfter = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 74,
      method: 'tools/call',
      params: { name: 'diagnostics_info', arguments: {} }
    });
    assert.equal(diagAfter.result.structuredContent.cache.assetFiles, 0);
  } finally {
    if (prevHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = prevHome;
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});

test('same-named skills in separate directories get path-unique IDs so adopting or uninstalling one never affects the other', async () => {
  const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-dup-skill-'));
  const prevHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = fakeHome;

  try {
    const geminiSkillDir = path.join(fakeHome, '.gemini', 'config', 'skills', 'dup-skill');
    const agentsSkillDir = path.join(fakeHome, '.agents', 'skills', 'dup-skill');
    await fs.mkdir(geminiSkillDir, { recursive: true });
    await fs.mkdir(agentsSkillDir, { recursive: true });
    await fs.writeFile(path.join(geminiSkillDir, 'SKILL.md'), '---\nname: Dup Gemini\n---\n# Gemini copy\n', 'utf8');
    await fs.writeFile(path.join(agentsSkillDir, 'SKILL.md'), '---\nname: Dup Agents\n---\n# Agents copy\n', 'utf8');

    const discovered = await listInstalledExtensions();
    const gemItem = discovered.find((x) => path.resolve(x.targetPath) === path.resolve(geminiSkillDir));
    const agtItem = discovered.find((x) => path.resolve(x.targetPath) === path.resolve(agentsSkillDir));
    assert.ok(gemItem && agtItem);
    assert.notEqual(gemItem.id, agtItem.id, 'Same-named directories in different roots must have distinct IDs');

    // Adopt ONLY the .gemini/config/skills copy
    const res1 = await adoptInstalledExtensions({ ids: [gemItem.id] });
    assert.equal(res1.adoptedCount, 1);

    const afterFirstAdopt = await listInstalledExtensions();
    const gemManaged = afterFirstAdopt.find((x) => path.resolve(x.targetPath) === path.resolve(geminiSkillDir));
    const agtStillUnmanaged = afterFirstAdopt.find((x) => path.resolve(x.targetPath) === path.resolve(agentsSkillDir));
    assert.equal(gemManaged.managed, true);
    assert.equal(agtStillUnmanaged.managed, false);

    // Adopt the .agents/skills copy separately
    const res2 = await adoptInstalledExtensions({ ids: [agtItem.id] });
    assert.equal(res2.adoptedCount, 1);

    // Uninstall ONLY the .gemini/config/skills copy and verify .agents/skills copy remains intact
    const uninst = await uninstallItem({ id: gemManaged.id });
    assert.equal(uninst.success, true);
    assert.equal(path.resolve(uninst.removedPath), path.resolve(geminiSkillDir));
    await assert.rejects(() => fs.access(geminiSkillDir));
    await fs.access(path.join(agentsSkillDir, 'SKILL.md'));
  } finally {
    if (prevHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = prevHome;
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});
