import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { handleToolCall } from '../server/index.mjs';

async function setup(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-local-import-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  const config = path.join(home, '.gemini', 'config');
  const shared = path.join(home, '.agents', 'skills', 'shared-fixture');
  await fs.mkdir(shared, { recursive: true });
  await fs.writeFile(path.join(shared, 'SKILL.md'), '---\nname: shared-fixture\ndescription: Demo\n---\n');
  await fs.mkdir(config, { recursive: true });
  return { config, home, shared };
}

test('local extensions are opted into Antigravity globally using references and merge-safe MCP settings', async (t) => {
  const { config, home, shared } = await setup(t);
  await fs.mkdir(path.join(home, '.cursor'));
  const remote = { url: 'https://mcp.example.com/tools' };
  await fs.writeFile(path.join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { demo: remote } }));
  const existing = { serverUrl: 'https://existing.example.com/mcp' };
  await fs.writeFile(path.join(config, 'mcp_config.json'), JSON.stringify({ mcpServers: { existing } }));
  await fs.writeFile(path.join(config, 'skills.json'), JSON.stringify({ entries: [], exclude: ['other'] }));
  const plugin = path.join(home, '.gemini', 'extensions', 'native-fixture');
  await fs.mkdir(plugin, { recursive: true });
  await fs.writeFile(path.join(plugin, 'plugin.json'), '{"name":"native-fixture","version":"1.0.0"}');

  const scan = await handleToolCall('scan_local_extensions', {});
  const skill = scan.items.find((item) => item.type === 'skill' && item.name === 'shared-fixture');
  const mcp = scan.items.find((item) => item.type === 'mcp' && item.name === 'demo');
  const native = scan.items.find((item) => item.type === 'plugin' && item.name === 'native-fixture');
  assert.equal(skill?.mode, 'reference');
  assert.equal(mcp?.mode, 'configuration');
  assert.ok(!Object.hasOwn(mcp, 'config'));
  assert.equal(native?.mode, 'reference');
  assert.ok(native.warning);
  assert.ok(!(await handleToolCall('installed_list')).items.some((item) => item.installDirName === 'shared-fixture'));
  const ids = [skill.id, mcp.id, native.id];
  await assert.rejects(handleToolCall('connect_local_extensions', { ids }), /确认/);
  const connected = await handleToolCall('connect_local_extensions', { ids, confirmed: true });
  assert.equal(connected.connectedCount, 3);

  const skills = JSON.parse(await fs.readFile(path.join(config, 'skills.json'), 'utf8'));
  assert.deepEqual(skills.exclude, ['other']);
  assert.equal(skills.entries.length, 1);
  assert.equal(await fs.realpath(skills.entries[0].path), await fs.realpath(shared));
  await assert.rejects(fs.stat(path.join(config, 'skills', 'shared-fixture')), { code: 'ENOENT' });
  const plugins = JSON.parse(await fs.readFile(path.join(config, 'plugins.json'), 'utf8'));
  assert.equal(await fs.realpath(plugins.entries[0].path), await fs.realpath(plugin));
  await assert.rejects(fs.stat(path.join(config, 'plugins', 'native-fixture')), { code: 'ENOENT' });
  const servers = JSON.parse(await fs.readFile(path.join(config, 'mcp_config.json'), 'utf8')).mcpServers;
  assert.deepEqual(servers.existing, existing);
  assert.equal(servers.demo.serverUrl || servers.demo.url, remote.url);

  const inventory = await handleToolCall('installed_list');
  assert.ok(inventory.items.some((item) => item.installDirName === 'shared-fixture' && item.linked));
  assert.ok(inventory.items.some((item) => item.installDirName === 'demo' && item.linked));
  assert.ok(inventory.items.some((item) => item.installDirName === 'native-fixture' && item.linked));
  const again = await handleToolCall('connect_local_extensions', { ids, confirmed: true });
  assert.equal(again.connectedCount, 0);
  assert.ok((await handleToolCall('scan_local_extensions', {})).items.filter((item) => ids.includes(item.id))
    .every((item) => item.status === 'connected'));
});

test('local registration preserves conflicting configuration and ignores stale selections', async (t) => {
  const { config, home } = await setup(t);
  const source = path.join(home, '.cursor', 'mcp.json');
  await fs.mkdir(path.dirname(source));
  const existing = { url: 'https://existing.example.com/mcp' };
  const hostFile = path.join(config, 'mcp_config.json');
  await fs.writeFile(hostFile, JSON.stringify({ mcpServers: { Existing: existing } }));
  const declared = { url: 'https://example.com/mcp' };
  const definitions = {
    existing: declared,
    changed: declared,
    private: { ...declared, headers: { Authorization: 'fixture-private-value' } }
  };
  const write = () => fs.writeFile(source, JSON.stringify({ mcpServers: definitions }));
  await write();
  const scan = await handleToolCall('scan_local_extensions', {});
  const byName = new Map(scan.items.map((item) => [item.name, item]));
  assert.equal(byName.get('existing').status, 'conflict');
  assert.equal(byName.get('private').status, 'manual');
  assert.ok(!JSON.stringify(scan).includes('fixture-private-value'));
  definitions.changed = { url: 'https://new.example.com/mcp' };
  await write();
  const ids = ['existing', 'private', 'changed'].map((name) => byName.get(name).id);
  const result = await handleToolCall('connect_local_extensions', { confirmed: true, ids });
  assert.equal(result.connectedCount, 0);
  assert.ok(result.items.every((item) => item.status === 'skipped'));
  assert.deepEqual(JSON.parse(await fs.readFile(hostFile, 'utf8')), { mcpServers: { Existing: existing } });
});

test('global inventory finds explicitly included nested Skills', async (t) => {
  const { config, home } = await setup(t);
  const library = path.join(await fs.realpath(home), 'skill-library');
  const nested = path.join(library, 'database', 'migration');
  await fs.mkdir(nested, { recursive: true });
  await fs.writeFile(path.join(nested, 'SKILL.md'), '---\ndescription: Migration help\n---\n');
  await fs.writeFile(path.join(config, 'skills.json'), JSON.stringify({
    entries: [{ path: library, include_only: ['database/migration'] }]
  }));
  const installed = await handleToolCall('installed_list');
  assert.deepEqual(installed.warnings, []);
  assert.ok(installed.items.some((item) => item.linked && item.installDirName === 'migration'));
});

test('global inventory warns on unsupported network references without opening them', async (t) => {
  const { config } = await setup(t);
  const networkPath = '\\\\fixture.invalid\\share';
  await fs.writeFile(path.join(config, 'skills.json'), JSON.stringify({ entries: [{ path: networkPath }] }));
  const lstat = fs.lstat;
  t.mock.method(fs, 'lstat', async (file, ...args) => {
    assert.ok(!String(file).includes('fixture.invalid'), 'inventory must validate the address before filesystem access');
    return lstat(file, ...args);
  });
  const installed = await handleToolCall('installed_list');
  assert.ok(installed.warnings.some((warning) => /网络地址/.test(warning)));
});
