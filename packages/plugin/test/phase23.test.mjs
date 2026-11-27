import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
import { convertIfNeeded } from '../server/converter.mjs';
import { handleRpcMessage } from '../server/index.mjs';
import { planBatchUpdates } from '../server/updater.mjs';

test('backup Gist push/pull and WebDAV push/pull work cleanly without leaking tokens', async () => {
  const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-cloud-sync-'));
  const prevHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = fakeHome;

  try {
    let uploadedGistBody = '';
    const mockGistFetch = async (url, opts = {}) => {
      if (opts.method === 'POST') {
        uploadedGistBody = opts.body;
        return {
          ok: true,
          json: async () => ({ id: 'gist_123', html_url: 'https://gist.github.com/gist_123' })
        };
      }
      const parsed = JSON.parse(uploadedGistBody);
      return {
        ok: true,
        json: async () => ({ files: parsed.files })
      };
    };

    const pushed = await syncBackupToGist({ token: 'ghp_secret_test', fetchImpl: mockGistFetch });
    assert.equal(pushed.gistId, 'gist_123');
    assert.ok(!uploadedGistBody.includes('ghp_secret_test'));

    const pulled = await pullBackupFromGist({
      token: 'ghp_secret_test',
      gistId: 'gist_123',
      fetchImpl: mockGistFetch
    });
    assert.equal(pulled.manifest.schemaVersion, '1.0.0');
    assert.deepEqual(pulled.dryRun.toInstall, []);

    let davContent = '';
    const mockDavFetch = async (_url, opts = {}) => {
      if (opts.method === 'PUT') {
        davContent = opts.body;
        return { ok: true };
      }
      return { ok: true, text: async () => davContent };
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
    assert.equal(davDown.manifest.schemaVersion, '1.0.0');
  } finally {
    if (prevHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = prevHome;
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});

test('planBatchUpdates pauses risk-escalated and high-risk items automatically', () => {
  const plan = planBatchUpdates([
    { id: 'safe-skill', previousRisk: 'low', latestRiskHint: 'low', riskEscalated: false },
    { id: 'escalated', previousRisk: 'low', latestRiskHint: 'medium', riskEscalated: true },
    { id: 'patch-ui', previousRisk: 'high', latestRiskHint: 'high', riskEscalated: false }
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
  process.env.AGY_MARKET_HOME_OVERRIDE = fakeHome;
  try {
    const f = path.join(fakeHome, 'demo.txt');
    await fs.writeFile(f, 'hello', 'utf8');
    await createPatchSnapshot('demo-patch', [f]);
    const list = await listPatchSnapshots();
    assert.equal(list.length, 1);

    const exported = await exportBackupManifest();
    const dryRun = await dryRunImportManifest({
      ...exported,
      items: [{ id: 'new__plugin', repoUrl: 'https://github.com/a/b' }]
    });
    assert.equal(dryRun.toInstall.length, 1);

    // Test snapshot_create and settings_set with mirrors/catalogUrl/resetDefaults via RPC
    const snapRpc = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'snapshot_create', arguments: { pluginId: 'rpc-patch', paths: [f] } }
    });
    assert.ok(snapRpc.result.structuredContent.snapshotId.startsWith('rpc-patch_'));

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
  } finally {
    if (prevHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = prevHome;
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});
