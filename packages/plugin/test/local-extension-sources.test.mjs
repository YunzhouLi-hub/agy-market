import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { discoverExternalExtensions, parsePortableSkillHeader } from '../server/local-extension-sources.mjs';

async function fixtureHome(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-source-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return fs.realpath(root);
}

async function fixtureFile(home, name, content) {
  const target = path.join(home, name);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
  return target;
}

function fixtureJson(home, name, data) {
  return fixtureFile(home, name, JSON.stringify(data));
}

test('discovers known personal skill folders and distinguishes foreign and native plugins', async (t) => {
  const home = await fixtureHome(t);
  const sources = [
    ['.agents', 'Agents'], ['.codex', 'Codex'], ['.claude', 'Claude Code'],
    ['.gemini', 'Gemini CLI'], ['.cursor', 'Cursor']
  ];
  for (const [folder] of sources) {
    await fixtureFile(home, `${folder}/skills/common/SKILL.md`, '\ufeff---\r\nname: "declared-name"\r\ndescription: Example skill\r\n---\r\n# Example');
  }
  await fixtureFile(home, '.codex/skills/.system/built-in/SKILL.md', '# Built in');
  await fixtureFile(home, '.agents/skills/unrelated/child/SKILL.md', '# Unrelated');
  await fixtureFile(home, 'workspace/.agents/skills/project-only/SKILL.md', '# Project');
  await fixtureJson(home, '.gemini/extensions/foreign/gemini-extension.json', { name: 'gemini-plugin' });
  await fixtureJson(home, '.gemini/extensions/foreign/plugin.json', { name: 'ignore-native-marker' });
  const native = await fixtureJson(home, '.gemini/extensions/native/plugin.json', { name: 'native-plugin' });
  await fixtureJson(home, '.cursor/plugins/local/other/.cursor-plugin/plugin.json', { name: 'cursor-plugin' });
  await fixtureJson(home, '.cursor/plugins/local/portable/plugin.json', { name: 'portable-plugin' });
  await fixtureJson(home, '.cursor/plugins/local/portable/mcp.json', { mcpServers: {} });
  await fixtureJson(home, '.cursor/plugins/local/alternate/.antigravity-plugin/plugin.json', { name: 'alternate-plugin' });

  const result = await discoverExternalExtensions(home);
  assert.deepEqual(result.warnings, []);
  const skills = result.items.filter((item) => item.type === 'skill');
  assert.equal(skills.length, sources.length);
  for (const [folder, provider] of sources) {
    const skill = skills.find((item) => item.provider === provider);
    assert.equal(skill.name, 'declared-name');
    assert.equal(skill.sourcePath, path.join(home, folder, 'skills/common'));
    assert.equal(skill.mode, 'reference');
    assert.equal(skill.status, 'available');
  }
  assert.equal(new Set(result.items.map((item) => item.id)).size, result.items.length);
  assert.deepEqual(result, await discoverExternalExtensions(home));
  const plugins = Object.fromEntries(result.items.filter((item) => item.type === 'plugin').map((item) => [item.name, item]));
  assert.deepEqual(Object.keys(plugins).sort(), ['alternate-plugin', 'cursor-plugin', 'gemini-plugin', 'native-plugin', 'portable-plugin']);
  assert.equal(plugins['native-plugin'].sourcePath, path.dirname(native));
  assert.equal(plugins['native-plugin'].mode, 'reference');
  for (const name of ['alternate-plugin', 'cursor-plugin', 'gemini-plugin', 'portable-plugin']) {
    assert.equal(plugins[name].status, 'manual');
    assert.ok(plugins[name].reason);
  }
});

test('validates common portable skill frontmatter forms and leaves incomplete skills manual', async (t) => {
  assert.deepEqual(parsePortableSkillHeader("---\nname: 'simple' # comment\ndescription: 'It''s useful # here'\n---"), { name: 'simple' });
  assert.deepEqual(parsePortableSkillHeader('---\nname: folded\ndescription: >- # multiline\n  First line\n  Second line\nmetadata:\n  owner: demo\n---'), { name: 'folded' });
  assert.deepEqual(parsePortableSkillHeader('---\nname: literal\ndescription: |2-\n  Text with a # and a colon: supported as content\n---'), { name: 'literal' });
  assert.deepEqual(parsePortableSkillHeader('---\ndescription: Demo\n---', 'folder-name'), { name: 'folder-name' });
  assert.equal(parsePortableSkillHeader('---\nname: ""\ndescription: Demo\n---', 'folder-name'), null);
  const incomplete = {
    plain: '# Plain Markdown',
    empty: '',
    unnamed: '---\nname: ""\ndescription: Demo\n---',
    undescribed: '---\nname: undescribed\n---',
    'blank-description': '---\nname: blank-description\ndescription: " "\n---',
    'comment-description': '---\nname: comment-description\ndescription: # No description\n---',
    'null-description': '---\nname: null-description\ndescription: null\n---',
    'empty-block': '---\nname: empty-block\ndescription: >-\n  \nmetadata:\n  owner: demo\n---',
    'array-description': '---\nname: array-description\ndescription: [description]\n---',
    duplicate: '---\nname: first\nname: duplicate\ndescription: Demo\n---'
  };
  const home = await fixtureHome(t);
  for (const [name, text] of Object.entries(incomplete)) {
    assert.equal(parsePortableSkillHeader(text), null, name);
    await fixtureFile(home, `.agents/skills/${name}/SKILL.md`, text);
  }
  const { items, warnings } = await discoverExternalExtensions(home);
  assert.deepEqual(warnings, []);
  assert.deepEqual(items.map((item) => item.name).sort(), Object.keys(incomplete).sort());
  assert.ok(items.every((item) => item.type === 'skill' && item.mode === 'manual' && item.status === 'manual' && item.reason));
});

test('reads only user-scoped Claude plugin index entries inside the known cache', async (t) => {
  const home = await fixtureHome(t);
  const cache = '.claude/plugins/cache/test-market';
  const paths = {};
  for (const name of ['user-plugin', 'project-plugin', 'unregistered', 'outside']) {
    const relative = name === 'outside' ? 'workspace' : `${cache}/${name}/1.2.3`;
    const manifest = await fixtureJson(home, `${relative}/.claude-plugin/plugin.json`, { name });
    paths[name] = path.dirname(path.dirname(manifest));
  }
  await fixtureJson(home, '.claude/plugins/installed_plugins.json', {
    version: 2,
    plugins: {
      'stale@market': [{ scope: 'user', installPath: path.join(home, cache, 'missing') }],
      'malformed@market': {},
      'user-plugin@market': Array.from({ length: 2 }, () => ({ scope: 'user', installPath: paths['user-plugin'] })),
      'project-plugin@market': [{ scope: 'project', installPath: paths['project-plugin'] }],
      'outside@market': [{ scope: 'user', installPath: paths.outside }]
    }
  });

  const { items, warnings } = await discoverExternalExtensions(home);
  assert.equal(items.length, 1);
  assert.equal(items[0].name, 'user-plugin');
  assert.equal(items[0].sourcePath, paths['user-plugin']);
  assert.equal(items[0].mode, 'manual');
  assert.equal(warnings.length, 3);
  assert.ok(warnings.every((warning) => warning.includes('installed_plugins.json') && !warning.includes(paths.outside)));
});

test('normalizes only supported MCP definitions and leaves credential-bearing entries manual', async (t) => {
  const home = await fixtureHome(t);
  const cwd = path.join(home, 'original-working-directory');
  await fs.mkdir(cwd);
  await fs.symlink(cwd, path.join(home, 'redirected-cwd'), 'junction');
  const claude = await fixtureJson(home, '.claude.json', {
    projects: { workspace: { mcpServers: { 'project-only': { command: 'node' } } } },
    mcpServers: {
      local: { type: 'stdio', command: 'node', args: ['server.js'], cwd },
      relative: { command: 'node', args: ['server.js'] },
      'redirected-cwd': { command: 'node', args: ['server.js'], cwd: path.join(home, 'redirected-cwd') },
      'inline-command': { command: 'node', args: ['-e', 'inline-marker'] },
      'expanded-command': { command: 'node', args: ['${HOME}/server.js'] },
      'credential-arg': { command: 'tool', args: ['--api-key', 'arg-secret-value'] },
      'credential-camelcase': { command: 'tool', args: ['--accessToken=camelcase-marker'] },
      'credential-positional': { command: 'tool', args: ['postgresql://user:database-secret@localhost/db'] },
      remote: { type: 'http', url: 'https://mcp.example.org/service' },
      'explicit-sse': { type: 'sse', url: 'https://mcp.example.org/sse' },
      'remote-login': { url: 'https://user:login-secret@mcp.example.org/service' },
      'remote-query': { url: 'https://mcp.example.org/service?x=query-secret' },
      'remote-path': { url: 'https://mcp.example.org/%74oken/path-secret' },
      'remote-escaped-path': { url: 'https://mcp.example.org/%2574oken/escaped-secret' },
      'insecure-remote': { url: 'http://mcp.example.org/service' },
      'unknown-field': { command: 'node', disabled: true },
      'nested-env': { command: 'node', env: { TOKEN: 'env-secret-value' } },
      'remote-header': { url: 'https://mcp.example.org/service', headers: { 'X-Auth': 'header-secret-value' } }
    }
  });
  await fixtureJson(home, '.gemini/settings.json', {
    mcpServers: { gemini: { httpUrl: 'https://mcp.example.org/gemini' }, 'gemini-sse': { url: 'https://mcp.example.org/sse' } }
  });
  await fixtureJson(home, '.cursor/mcp.json', {
    mcpServers: { cursor: { command: 'npx', args: ['-y', '@example/mcp@latest'] }, 'bare-command': { command: 'tool' } }
  });

  const { items, warnings } = await discoverExternalExtensions(home);
  assert.deepEqual(warnings, []);
  const available = Object.fromEntries(items.filter((item) => item.status === 'available').map((item) => [item.name, item.config]));
  assert.deepEqual(available, {
    local: { command: 'node', args: ['server.js'], cwd },
    remote: { url: 'https://mcp.example.org/service' },
    'bare-command': { command: 'tool', args: [] },
    cursor: { command: 'npx', args: ['-y', '@example/mcp@latest'] },
    gemini: { url: 'https://mcp.example.org/gemini' }
  });
  assert.equal(items.find((item) => item.name === 'local').sourcePath, claude);
  assert.equal(items.some((item) => item.name === 'project-only'), false);
  assert.equal(items.length, 22);
  const manual = items.filter((item) => item.status === 'manual');
  assert.ok(manual.every((item) => item.mode === 'manual' && item.reason && !Object.hasOwn(item, 'config')));
  assert.doesNotMatch(JSON.stringify(manual), /arg-secret-value|camelcase-marker|database-secret|login-secret|query-secret|path-secret|escaped-secret|env-secret-value|header-secret-value|inline-marker/);
});

test('retains an MCP candidate ID as its known user configuration changes', async (t) => {
  const home = await fixtureHome(t);
  const file = '.cursor/mcp.json';
  await fixtureJson(home, file, { mcpServers: { example: { command: 'node' } } });
  const [before] = (await discoverExternalExtensions(home)).items;
  await fixtureJson(home, file, { mcpServers: { example: { command: 'node', env: { TOKEN: 'private-setting' } } } });
  const [after] = (await discoverExternalExtensions(home)).items;
  assert.equal(before.id, after.id);
  assert.equal(before.status, 'available');
  assert.equal(after.status, 'manual');
  assert.equal(Object.hasOwn(after, 'config'), false);
});

test('uses only explicit Codex user settings and refuses to guess an active cache version', async (t) => {
  const home = await fixtureHome(t);
  const config = await fixtureFile(home, '.codex/config.toml', `
[mcp_servers.docs]
url = "https://mcp.example.org/codex"
enabled = true

[mcp_servers.repo]
command = "npx"
args = ["-y", "@example/mcp"]

[mcp_servers.private]
url = "https://mcp.example.org/private"
bearer_token_env_var = "PRIVATE_TOKEN_MARKER"

[mcp_servers.disabled]
command = "node"
enabled = false

[mcp_servers.filtered]
url = "https://mcp.example.org/tools"
enabled_tools = ["read"]

[plugins."native@market"]
enabled = true

[plugins."foreign@market"]
enabled = true

[plugins."ambiguous@market"]
enabled = true

[plugins."missing@market"]
enabled = true

[plugins."missing@another"]
enabled = true

[plugins."disabled@market"]
enabled = false

[plugins."unsafe@../escaped"]
enabled = true
`);
  const cache = '.codex/plugins/cache/market';
  const native = await fixtureJson(home, `${cache}/native/local/plugin.json`, { name: 'native' });
  const foreign = await fixtureJson(home, `${cache}/foreign/1.0.0/.codex-plugin/plugin.json`, { name: 'foreign' });
  await fixtureJson(home, `${cache}/ambiguous/1.0.0/plugin.json`, { name: 'old-version' });
  await fixtureJson(home, `${cache}/ambiguous/2.0.0/plugin.json`, { name: 'new-version' });
  await fixtureJson(home, `${cache}/unregistered/1.0.0/plugin.json`, { name: 'unregistered' });
  await fixtureJson(home, `${cache}/disabled/1.0.0/plugin.json`, { name: 'do-not-read-disabled' });
  await fixtureFile(home, 'workspace/.codex/config.toml', '[mcp_servers.project]\ncommand = "node"');

  const { items, warnings } = await discoverExternalExtensions(home);
  assert.ok(items.every((item) => item.provider === 'Codex'));
  assert.equal(new Set(items.map((item) => item.id)).size, items.length);
  assert.deepEqual(items.filter((item) => item.type === 'mcp').map((item) => item.name).sort(), ['disabled', 'docs', 'filtered', 'private', 'repo']);
  const mcp = Object.fromEntries(items.filter((item) => item.type === 'mcp').map((item) => [item.name, item]));
  assert.deepEqual(mcp.docs.config, { url: 'https://mcp.example.org/codex' });
  assert.equal(mcp.docs.sourcePath, config);
  assert.deepEqual(mcp.repo.config, { command: 'npx', args: ['-y', '@example/mcp'] });
  for (const name of ['disabled', 'filtered', 'private']) {
    assert.equal(mcp[name].status, 'manual');
    assert.equal(Object.hasOwn(mcp[name], 'config'), false);
  }
  assert.match(mcp.disabled.reason, /停用/);
  const plugins = items.filter((item) => item.type === 'plugin');
  assert.deepEqual(plugins.map((item) => item.name).sort(), ['ambiguous', 'disabled', 'foreign', 'missing', 'missing', 'native']);
  assert.deepEqual(plugins.filter((item) => item.status === 'available').map((item) => item.name), ['native']);
  assert.equal(plugins.find((item) => item.name === 'native').sourcePath, path.dirname(native));
  assert.equal(plugins.find((item) => item.name === 'foreign').sourcePath, path.dirname(path.dirname(foreign)));
  assert.equal(plugins.find((item) => item.name === 'ambiguous').sourcePath, path.join(home, cache, 'ambiguous'));
  assert.match(plugins.find((item) => item.name === 'ambiguous').reason, /多个/);
  assert.ok(plugins.filter((item) => ['disabled', 'missing'].includes(item.name)).every((item) => item.sourcePath === config));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /config\.toml.*市场名称/);
  assert.doesNotMatch(JSON.stringify({ items, warnings }), /PRIVATE_TOKEN_MARKER|escaped|do-not-read-disabled/);
});

test('skips redirected source roots, candidates, and declaration paths', async (t) => {
  const home = await fixtureHome(t);
  const other = await fixtureHome(t);
  await fixtureFile(other, 'outside/SKILL.md', '# Outside');
  await fixtureJson(other, 'outside/plugin.json', { name: 'outside-plugin' });
  await fixtureJson(other, 'outside/mcp.json', { mcpServers: { outside: { command: 'node' } } });
  await fs.symlink(path.join(other, 'outside'), path.join(home, '.cursor'), 'junction');
  await fs.mkdir(path.join(home, '.agents/skills'), { recursive: true });
  await fs.symlink(path.join(other, 'outside'), path.join(home, '.agents/skills/linked'), 'junction');
  await fs.mkdir(path.join(home, '.gemini/extensions/foreign'), { recursive: true });
  await fs.symlink(path.join(other, 'outside'), path.join(home, '.gemini/extensions/foreign/.claude-plugin'), 'junction');
  await fs.symlink(path.join(other, 'outside'), path.join(home, '.gemini/settings.json'), 'junction');
  await fixtureFile(home, '.agents/skills/inside/SKILL.md', '---\nname: inside\ndescription: Inside fixture\n---');
  const codex = await fixtureFile(home, '.codex/config.toml', '[plugins."linked@market"]\nenabled = true');
  await fs.mkdir(path.join(home, '.codex/plugins/cache/market/linked'), { recursive: true });
  await fs.symlink(path.join(other, 'outside'), path.join(home, '.codex/plugins/cache/market/linked/local'), 'junction');

  const { items, warnings } = await discoverExternalExtensions(home);
  assert.deepEqual(items.map((item) => item.name), ['inside', 'linked']);
  assert.equal(items.find((item) => item.name === 'linked').sourcePath, codex);
  assert.equal(items.find((item) => item.name === 'linked').status, 'manual');
  assert.ok(warnings.some((warning) => warning.includes(path.join(home, '.cursor/skills'))));
  assert.ok(warnings.some((warning) => warning.includes(path.join(home, '.agents/skills/linked'))));
  assert.ok(warnings.some((warning) => warning.includes(path.join(home, '.gemini/extensions/foreign'))));
  assert.ok(warnings.some((warning) => warning.includes(path.join(home, '.gemini/settings.json'))));
  assert.ok(warnings.some((warning) => warning.includes(codex)));
  assert.ok(warnings.every((warning) => !warning.includes(other)));
});

test('reports malformed or capped sources while scanning independent providers', async (t) => {
  const home = await fixtureHome(t);
  await fixtureFile(home, '.claude.json', '{"private":"parser-secret",');
  await fixtureFile(home, '.codex/config.toml', '[mcp_servers.secret]\ninvalid = "toml-parser-secret');
  await fixtureFile(home, '.gemini/settings.json', ' '.repeat(2 * 1024 * 1024 + 1));
  await fixtureJson(home, '.cursor/mcp.json', { mcpServers: [] });
  await fixtureJson(home, '.claude/plugins/installed_plugins.json', { version: 1, plugins: {} });
  for (let offset = 0; offset <= 1024; offset += 64) {
    const batchSize = Math.min(64, 1025 - offset);
    const batch = Array.from({ length: batchSize }, (_, index) => fixtureFile(home, `.cursor/skills/${offset + index}.txt`, ''));
    await Promise.all(batch);
  }
  await fixtureFile(home, '.agents/skills/inside/SKILL.md', '---\nname: inside\ndescription: Inside fixture\n---');

  const { items, warnings } = await discoverExternalExtensions(home);
  assert.deepEqual(items.map((item) => item.name), ['inside']);
  assert.equal(warnings.length, 6);
  assert.match(warnings.join('\n'), /\.claude\.json.*JSON/);
  assert.match(warnings.join('\n'), /config\.toml.*TOML/);
  assert.match(warnings.join('\n'), /settings\.json.*读取上限/);
  assert.match(warnings.join('\n'), /mcp\.json.*mcpServers/);
  assert.match(warnings.join('\n'), /installed_plugins\.json.*不受支持/);
  assert.match(warnings.join('\n'), /skills.*1024.*扫描上限/);
  assert.doesNotMatch(warnings.join('\n'), /parser-secret/);
});
