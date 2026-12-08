import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildActivationGuide } from '../server/agy-bridge.mjs';

const absentCli = async () => ({ ran: false, valid: null, output: '' });
const validCli = async () => ({ ran: true, valid: true, output: 'Package is valid' });

async function fixture(t, files = { 'plugin.json': '{"name":"fixture"}' }) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-activation-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  for (const [relative, content] of Object.entries(files)) {
    const filename = path.join(directory, relative);
    await fs.mkdir(path.dirname(filename), { recursive: true });
    await fs.writeFile(filename, content);
  }
  return directory;
}

const mcpConfig = (server) => JSON.stringify({ mcpServers: { fixture: server } });
const inspect = (type, directory, validateWithAgyCli = absentCli) =>
  buildActivationGuide(type, 'fixture', directory, { validateWithAgyCli });

test('an existing native plugin directory without a manifest reports a missing entry', async (t) => {
  const directory = await fixture(t, {});
  const guide = await inspect('plugin', directory);
  assert.equal(guide.installedOnDisk, true);
  assert.equal(guide.status, 'package-invalid');
  assert.equal(guide.packageValidation.issues[0].code, 'MISSING_ENTRY');
  assert.equal(guide.hostLoad.status, 'unconfirmed');
});

test('an absent CLI leaves installed plugin loading unconfirmed', async (t) => {
  const directory = await fixture(t);
  const guide = await inspect('plugin', directory);
  assert.equal(guide.installedOnDisk, true);
  assert.equal(guide.status, 'unconfirmed');
  assert.equal(guide.mode, 'waiting-host');
  assert.deepEqual(guide.hostLoad, { status: 'unconfirmed', reason: 'no-host-receipt' });
  assert.equal(guide.packageValidation.status, 'unavailable');
  assert.equal(guide.validated, null);
  assert.match(guide.message, /宿主加载状态未确认/);
  assert.doesNotMatch(guide.message, /自动加载|已生效/);
});

test('successful CLI validation does not confirm host loading', async (t) => {
  const directory = await fixture(t);
  const guide = await inspect('plugin', directory, validCli);
  assert.equal(guide.status, 'unconfirmed');
  assert.equal(guide.packageValidation.status, 'passed');
  assert.equal(guide.validated, true);
  assert.equal(guide.hostLoad.status, 'unconfirmed');
  assert.match(guide.message, /静态校验/);
  assert.equal(guide.customizationUri, 'customization://fixture');
});

test('a CLI probe error remains visible without inventing a package failure', async (t) => {
  const directory = await fixture(t);
  const guide = await inspect('plugin', directory, async () => ({
    ran: false, valid: null, output: 'spawn EACCES', reason: 'cli-probe-failed'
  }));
  assert.equal(guide.status, 'unconfirmed');
  assert.equal(guide.packageValidation.status, 'unavailable');
  assert.match(guide.message, /CLI 探测失败：spawn EACCES/);
});

test('failed CLI validation is a package error, not a startup failure', async (t) => {
  const directory = await fixture(t);
  const guide = await inspect('plugin', directory, async () => ({ ran: true, valid: false, output: 'Invalid manifest' }));
  assert.equal(guide.installedOnDisk, true);
  assert.equal(guide.status, 'package-invalid');
  assert.equal(guide.mode, 'validation-failed');
  assert.equal(guide.hostLoad.status, 'unconfirmed');
  assert.equal(guide.packageValidation.issues[0].code, 'CLI_VALIDATION_FAILED');
  assert.match(guide.message, /Invalid manifest/);
});

test('missing explicit MCP entry is reported even when CLI validation passes', async (t) => {
  const directory = await fixture(t, { 'mcp_config.json': mcpConfig({ command: 'node', args: ['${PLUGIN_ROOT}/server.mjs'] }) });
  const guide = await inspect('mcp', directory, validCli);
  assert.equal(guide.status, 'package-invalid');
  assert.equal(guide.hostLoad.status, 'unconfirmed');
  assert.deepEqual(guide.packageValidation.issues.map(({ code, entry }) => ({ code, entry })),
    [{ code: 'MISSING_ENTRY', entry: 'server.mjs' }]);
});

test('MCP code that would fail at startup is never executed to infer host status', async (t) => {
  const directory = await fixture(t, {
    'mcp_config.json': mcpConfig({ command: 'node', args: ['${PLUGIN_ROOT}/server.mjs'] }),
    'server.mjs': 'import fs from "node:fs"; fs.writeFileSync(new URL("ran.txt", import.meta.url), "ran"); throw new Error("MCP startup failed");',
    'hooks.json': '{"hooks":[{"event":"startup","command":"node server.mjs"}]}'
  });
  const guide = await inspect('mcp', directory, validCli);
  assert.equal(guide.status, 'unconfirmed');
  assert.equal(guide.hostLoad.status, 'unconfirmed');
  await assert.rejects(fs.access(path.join(directory, 'ran.txt')), { code: 'ENOENT' });
});

test('npx packages and optional command arguments are not treated as missing entries', async (t) => {
  const directory = await fixture(t, {
    'mcp_config.json': JSON.stringify({ mcpServers: {
      external: { command: 'npx', args: ['-y', 'not-installed-mcp-package', '${PLUGIN_ROOT}/optional.json'] },
      runtime: { command: 'node', args: ['--eval', 'process.exit(1)', '${PLUGIN_ROOT}/output.json'] },
      remote: { url: 'https://mcp.invalid/example' }
    } })
  });
  const guide = await inspect('mcp', directory);
  assert.equal(guide.status, 'unconfirmed');
  assert.deepEqual(guide.packageValidation.issues, []);
});

test('malformed and missing MCP configuration are visible package errors', async (t) => {
  for (const config of [null, '{broken', '{"mcpServers":[]}', mcpConfig(null), mcpConfig({ command: 'node', args: 'server.mjs' })]) {
    const directory = await fixture(t, config === null ? {} : { 'mcp_config.json': config });
    const guide = await inspect('mcp', directory);
    assert.equal(guide.status, 'package-invalid');
    assert.equal(guide.hostLoad.status, 'unconfirmed');
    assert.equal(guide.packageValidation.issues[0].file, 'mcp_config.json');
  }
});

test('package-root executable and escaping entry paths are checked without execution', async (t) => {
  for (const [command, args, expected] of [
    ['${PLUGIN_ROOT}/bin/node', [], 'MISSING_ENTRY'],
    ['node', ['${PLUGIN_ROOT}/../outside.mjs'], 'INVALID_ENTRY'],
    ['node', ['${PLUGIN_ROOT}\\missing.mjs'], 'MISSING_ENTRY']
  ]) {
    const directory = await fixture(t, { 'mcp_config.json': mcpConfig({ command, args }) });
    const guide = await inspect('mcp', directory);
    assert.equal(guide.status, 'package-invalid');
    assert.equal(guide.packageValidation.issues[0].code, expected);
  }
});

test('invalid native manifest is not replaced by another host manifest', async (t) => {
  const directory = await fixture(t, {
    '.antigravity-plugin/plugin.json': '{invalid',
    'plugin.json': '{"name":"other-host"}'
  });
  const guide = await inspect('plugin', directory);
  assert.equal(guide.status, 'package-invalid');
  assert.equal(guide.packageValidation.issues[0].code, 'INVALID_MANIFEST');
});

test('missing installation does not claim that files are installed', async (t) => {
  const directory = await fixture(t);
  const guide = await inspect('plugin', path.join(directory, 'missing'), () => assert.fail('CLI must not inspect a missing installation'));
  assert.equal(guide.installedOnDisk, false);
  assert.equal(guide.status, 'package-invalid');
  assert.match(guide.message, /未找到安装目录/);
});

test('Skill next-turn guidance does not claim confirmed loading', async (t) => {
  const directory = await fixture(t, { 'SKILL.md': '---\nname: fixture\ndescription: Fixture\n---\n' });
  const guide = await inspect('skill', directory, () => assert.fail('Skills do not use plugin CLI validation'));
  assert.equal(guide.status, 'unconfirmed');
  assert.equal(guide.mode, 'waiting-host');
  assert.match(guide.message, /下一轮对话中检查/);
  assert.doesNotMatch(guide.message, /即可|自动加载/);
  await fs.unlink(path.join(directory, 'SKILL.md'));
  const missing = await inspect('skill', directory);
  assert.equal(missing.status, 'package-invalid');
  assert.equal(missing.packageValidation.issues[0].code, 'MISSING_ENTRY');
});

test('patch installation stays manual and runs neither scripts nor CLI', async (t) => {
  const directory = await fixture(t, { 'install.mjs': 'throw new Error("must not run");' });
  const guide = await inspect('patch', directory, () => assert.fail('Patches do not use plugin CLI validation'));
  assert.equal(guide.status, 'installed-on-disk');
  assert.equal(guide.mode, 'manual-patch');
  assert.match(guide.message, /不会自动执行/);
});

test('unexpected inspection failures propagate instead of claiming a successful check', async (t) => {
  const directory = await fixture(t);
  await assert.rejects(inspect('plugin', directory, async () => { throw new Error('validator unavailable'); }), /validator unavailable/);
});
