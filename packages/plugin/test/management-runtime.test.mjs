import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { handleToolCall, TOOL_DEFINITIONS } from '../server/index.mjs';
import { atomicWriteJson, getMarketPaths } from '../server/state.mjs';

test('management tools remain app-only and backup retention saves validate before mutation', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-management-runtime-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(root, { recursive: true, force: true });
  });
  for (const name of ['management_overview', 'extension_annotations', 'extension_annotation_set', 'extension_group_change',
    'extension_backups', 'extension_backup_delete', 'extension_backup_reconcile', 'extension_rollback_prepare', 'extension_rollback_cancel', 'extension_rollback_commit',
    'diagnostics_export', 'host_management_capabilities']) {
    assert.deepEqual(TOOL_DEFINITIONS.find((tool) => tool.name === name)?._meta.ui.visibility, ['app'], name);
  }
  assert.equal((await handleToolCall('settings_get')).backupRetentionCount, 3);
  await handleToolCall('settings_set', { backupRetentionCount: 2 });
  for (const value of [0, 21, 1.5, '3', null]) {
    await assert.rejects(handleToolCall('settings_set', { backupRetentionCount: value }), /backupRetentionCount/);
    assert.equal((await handleToolCall('settings_get')).backupRetentionCount, 2);
  }
  const capabilities = await handleToolCall('host_management_capabilities');
  assert.equal(capabilities.supported, false);
  assert.equal(capabilities.hostLoad.status, 'unconfirmed');
  assert.match(capabilities.manualPath, /Antigravity/);
  await assert.rejects(handleToolCall('extension_rollback_commit', { rollbackId: '../invalid', acceptRollbackReview: false }));
  const marketPaths = getMarketPaths();
  const workDirectory = path.join(marketPaths.geminiPluginsDir, '.agy-market-self-update');
  await fs.mkdir(workDirectory, { recursive: true });
  await atomicWriteJson(marketPaths.installedFile, { records: { obsolete: {
    id: 'obsolete', installDirName: '.agy-market-self-update', type: 'plugin', targetPath: workDirectory
  } } });
  const installed = await handleToolCall('installed_list', {});
  assert.ok(!installed.items.some((item) => item.installDirName === '.agy-market-self-update'));
  const groups = await handleToolCall('extension_group_change', { action: 'create', name: 'Empty' });
  assert.deepEqual(groups.groups, ['Empty']);
});

test('referenced annotations survive incomplete inventory and follow declared source identity', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-reference-annotations-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(root, { recursive: true, force: true });
  });
  const paths = getMarketPaths();
  const pluginRoot = path.join(root, 'referenced-plugin');
  await fs.mkdir(pluginRoot);
  await fs.mkdir(paths.geminiConfigDir, { recursive: true });
  const manifestFile = path.join(pluginRoot, 'plugin.json');
  const pluginsFile = path.join(paths.geminiConfigDir, 'plugins.json');
  const mcpFile = path.join(paths.geminiConfigDir, 'mcp_config.json');
  const manifest = { name: 'Referenced plugin', version: '1.0.0', repository: 'https://github.com/example/original' };
  const references = { entries: [{ path: pluginRoot }] };
  await atomicWriteJson(manifestFile, manifest);
  await atomicWriteJson(pluginsFile, references);
  await atomicWriteJson(mcpFile, { mcpServers: { demo: { url: 'https://example.com/mcp', headers: { Authorization: 'secret-one' } } } });
  const inventory = await handleToolCall('installed_list');
  const plugin = inventory.items.find((item) => item.type === 'plugin');
  const mcp = inventory.items.find((item) => item.type === 'mcp');
  assert.ok(plugin && mcp);
  assert.ok(!JSON.stringify(inventory).includes('secret-one'));
  await handleToolCall('extension_annotation_set', { id: plugin.id, group: 'Work', note: 'keep plugin note' });
  await handleToolCall('extension_annotation_set', { id: mcp.id, group: 'Work', note: 'keep MCP note' });
  const saved = await fs.readFile(paths.annotationsFile, 'utf8');

  await fs.writeFile(pluginsFile, '{broken JSON');
  await assert.rejects(handleToolCall('extension_annotations'), /plugins.json/);
  await assert.rejects(handleToolCall('extension_annotation_set', { id: mcp.id, group: '', note: 'replacement' }), { code: 'INVENTORY_INCOMPLETE' });
  await assert.rejects(handleToolCall('extension_group_change', { action: 'delete', name: 'Work' }), { code: 'INVENTORY_INCOMPLETE' });
  const overview = await handleToolCall('management_overview');
  assert.equal(overview.components.installed.status, 'error');
  assert.match(overview.components.installed.error.message, /plugins.json/);
  const diagnostic = await handleToolCall('diagnostics_export');
  assert.equal(diagnostic.report.components.installed.error.code, 'INVENTORY_INCOMPLETE');
  assert.ok(!JSON.stringify(diagnostic.report).includes('plugins.json'));
  assert.equal(await fs.readFile(paths.annotationsFile, 'utf8'), saved);

  await atomicWriteJson(pluginsFile, references);
  await atomicWriteJson(manifestFile, { ...manifest, version: '2.0.0' });
  await atomicWriteJson(mcpFile, { mcpServers: { demo: { url: 'https://example.com/mcp', headers: { Authorization: 'secret-two' } } } });
  assert.equal((await handleToolCall('extension_annotations')).annotations.length, 2);
  await atomicWriteJson(manifestFile, { ...manifest, repository: 'https://github.com/example/replacement' });
  const changedSource = await handleToolCall('extension_annotations');
  assert.deepEqual(changedSource.annotations.map((entry) => entry.id), [mcp.id]);
  await atomicWriteJson(mcpFile, { mcpServers: { demo: { url: 'https://different.example/mcp' } } });
  assert.deepEqual((await handleToolCall('extension_annotations')).annotations, []);
});
