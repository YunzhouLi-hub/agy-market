import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { handleToolCall, TOOL_DEFINITIONS } from '../server/index.mjs';

test('management tools remain app-only and backup retention saves validate before mutation', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-management-runtime-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(root, { recursive: true, force: true });
  });
  for (const name of ['management_overview', 'extension_annotations', 'extension_annotation_set',
    'extension_backups', 'extension_rollback_prepare', 'extension_rollback_commit',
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
});
