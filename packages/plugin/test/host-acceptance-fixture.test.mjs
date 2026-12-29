import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { buildHostFixture, validateHostToolNames } from '../../../scripts/acceptance/build-host-fixture.mjs';
import { extensionFixture } from '../../../scripts/acceptance/fixture-data.mjs';
import { createHeadingSlugger, documentLanguage, resolveReadmeFile, resolveReadmeLink } from '../web/src/readme-links.mjs';

test('README heading IDs skip occupied suffixes and restart for each page', () => {
  const slug = createHeadingSlugger();
  assert.deepEqual(['安装', '安装-1', '安装', '安装', '安装-1', '安装-2'].map(slug),
    ['安装', '安装-1', '安装-2', '安装-3', '安装-1-1', '安装-2-1']);
  const next = createHeadingSlugger();
  assert.deepEqual(['安装', '安装', '安装-1'].map(next), ['安装', '安装-1', '安装-1-1']);
});

test('README language links stay within the current repository and revision', () => {
  const item = { repo: { owner: 'yuhuan-dev', name: 'antigravity-usage-monitor', defaultBranch: 'main' },
    readmeUrl: 'https://raw.githubusercontent.com/yuhuan-dev/antigravity-usage-monitor/main/README.md' };
  const zh = item.readmeUrl.replace('README.md', 'README.zh-CN.md');
  for (const href of ['README.zh-CN.md', 'https://github.com/yuhuan-dev/antigravity-usage-monitor/blob/main/README.zh-CN.md?plain=1', zh]) {
    assert.deepEqual(resolveReadmeLink(href, item, '简体中文'), { kind: 'language', language: 'zh-CN', url: zh, anchor: '' });
  }
  for (const href of ['docs/zh/README.md', 'README_CN.md', 'README.zh-Hans.md', 'docs/zh.md']) {
    assert.equal(resolveReadmeLink(href, item, '中文').kind, 'language');
  }
  const pinned = { ...item, readmeUrl: item.readmeUrl.replace('/main/', '/' + 'a'.repeat(40) + '/') };
  const translated = { ...pinned, readmeUrl: resolveReadmeLink('docs/zh/README.md', pinned).url };
  assert.deepEqual(resolveReadmeLink('../../README.md', translated, 'English'),
    { kind: 'language', language: 'en', url: pinned.readmeUrl, anchor: '' });
  assert.equal(resolveReadmeLink('examples/README.md', item, '示例').kind, 'document');
  assert.equal(resolveReadmeLink('docs/installation.md', item).kind, 'document');
  for (const [href, label] of [
    ['examples/README.zh-CN.md', '中文示例'], ['examples/README.zh-CN.md', '简体中文'],
    ['examples/README.md', 'English'], ['docs/zh.md', '接口说明'], ['README.zh-CN.md#install', '安装说明'],
    ['README.zh-CN.md#install', '简体中文'], ['README.zh-CN.md', 'English'], ['README.zh-CN.md', ''],
    ['README.zh-CN.md', '说明']
  ]) {
    assert.equal(resolveReadmeLink(href, item, label).kind, 'document', href + ' ' + label);
  }
  const guide = { ...item, readmeUrl: new URL('examples/guide.md', item.readmeUrl).href };
  assert.equal(resolveReadmeLink('../README.zh-CN.md', guide, '说明').kind, 'document');
  assert.equal(resolveReadmeLink('../README.zh-CN.md', guide, '中文').kind, 'document');
  assert.equal(resolveReadmeLink('README.zh-CN.md#install', item, '安装说明').anchor, 'install');
  assert.deepEqual(resolveReadmeLink('guide.md#install', translated),
    { kind: 'document', language: '', url: pinned.readmeUrl.replace('README.md', 'docs/zh/guide.md'), anchor: 'install' });
  assert.equal(resolveReadmeLink('../usage.md', translated).url, pinned.readmeUrl.replace('README.md', 'docs/usage.md'));
  assert.equal(resolveReadmeFile('assets/demo.png', translated).href, pinned.readmeUrl.replace('README.md', 'docs/zh/assets/demo.png'));
  assert.equal(resolveReadmeLink('README.md#install', translated).kind, 'anchor');
  assert.equal(resolveReadmeLink('#%E5%AE%89%E8%A3%85', translated).anchor, '%E5%AE%89%E8%A3%85');
  assert.equal(resolveReadmeLink('../file.txt', translated).url, 'https://github.com/yuhuan-dev/antigravity-usage-monitor/blob/' + 'a'.repeat(40) + '/docs/file.txt');
  for (const href of ['https://example.org/README.md', 'https://github.com/other/project/blob/main/README.md', item.readmeUrl]) {
    assert.deepEqual(resolveReadmeLink(href, pinned), { kind: 'external', url: href });
  }
  for (const href of ['../dev/README.md', 'javascript:README.md', 'file:///README.md', 'a%2fb.md']) {
    assert.equal(resolveReadmeLink(href, item), null, href);
  }
  const namespaced = { ...item, readmeUrl: item.readmeUrl.replace('/main/', '/refs/heads/main/') };
  assert.equal(resolveReadmeLink('../dev/README.md', namespaced), null);
  const blob = 'https://github.com/yuhuan-dev/antigravity-usage-monitor/blob/';
  for (const base of [item, namespaced]) {
    for (const ref of ['main', 'refs/heads/main']) {
      for (const prefix of [blob, 'https://raw.githubusercontent.com/yuhuan-dev/antigravity-usage-monitor/']) {
        const translated = resolveReadmeLink(prefix + ref + '/README.zh-CN.md?plain=1', base, '简体中文');
        assert.equal(translated.kind, 'language');
        assert.equal(translated.url, base.readmeUrl.replace('README.md', 'README.zh-CN.md'));
        assert.deepEqual(resolveReadmeLink(prefix + ref + '/README.md#install', base), { kind: 'anchor', anchor: 'install' });
      }
    }
    for (const ref of ['Main', 'dev', 'refs/heads/develop', 'refs/tags/main', 'main-next']) {
      assert.equal(resolveReadmeLink(blob + ref + '/README.zh-CN.md', base, '中文').kind, 'external');
    }
  }
  const feature = { repo: { ...item.repo, defaultBranch: 'feature/docs' },
    readmeUrl: namespaced.readmeUrl.replace('heads/main/', 'heads/feature/docs/') };
  assert.equal(resolveReadmeLink(blob + 'feature/docs/guide.md', feature).url, feature.readmeUrl.replace('README.md', 'guide.md'));
  assert.equal(resolveReadmeLink(blob + 'feature/other/guide.md', feature).kind, 'external');
  assert.equal(resolveReadmeLink(blob + 'refs/heads/main/README.zh-CN.md', pinned, '中文').kind, 'external');
  assert.equal(resolveReadmeLink(blob + 'refs/heads/' + 'a'.repeat(40) + '/README.md', pinned).kind, 'external');
  assert.equal(resolveReadmeLink(blob + 'a'.repeat(40) + '/guide.md', pinned).kind, 'document');
  const tag = { ...item, readmeUrl: namespaced.readmeUrl.replace('/heads/', '/tags/') };
  assert.equal(resolveReadmeLink(blob + 'main/guide.md', tag).kind, 'external');
});

test('README language labels accept flag and locale decorations without inferring language from prose', () => {
  const item = { repo: { owner: 'org', name: 'demo', defaultBranch: 'main' },
    readmeUrl: 'https://raw.githubusercontent.com/org/demo/main/README.md' };
  for (const label of ['🇨🇳 简体中文', '简体中文 (zh-CN)', '**🇨🇳 中文（zh-Hans）**', '中文 🇨🇳']) {
    assert.equal(resolveReadmeLink('README.zh-CN.md', item, label).language, 'zh-CN', label);
  }
  for (const label of ['🇺🇸 English (en-US)', 'English 🇬🇧', 'English (en)']) {
    assert.equal(resolveReadmeLink('README.en.md', item, label).language, 'en', label);
  }
  for (const label of ['🇨🇳 中文示例', '简体中文 (en-US)', '简体中文 (指南)', 'English (en-US)', '🇨🇳']) {
    assert.equal(resolveReadmeLink('README.zh-CN.md', item, label).kind, 'document', label);
  }
  for (const href of ['examples/README.zh-CN.md', 'README.zh-CN.md#install']) {
    assert.equal(resolveReadmeLink(href, item, '🇨🇳 简体中文').kind, 'document');
  }
});

test('README files stay on the complete non-default ref across nested document navigation', () => {
  const raw = 'https://raw.githubusercontent.com/org/demo/';
  const blob = 'https://github.com/org/demo/blob/';
  const repo = { owner: 'org', name: 'demo', defaultBranch: 'main' };
  for (const ns of ['', 'refs/heads/']) {
    for (const subdir of ['', 'packages/plugin']) {
      const prefix = raw + ns + 'feature/docs/';
      const rootReadmeUrl = prefix + (subdir ? subdir + '/' : '') + 'README.md';
      const root = { repo: { ...repo, subdir }, readmeUrl: rootReadmeUrl };
      assert.equal(resolveReadmeLink('/guide.md', root).url, prefix + 'guide.md');
      const nested = { ...root, rootReadmeUrl, readmeUrl: resolveReadmeLink('/examples/guide.md', root).url };
      assert.equal(resolveReadmeFile('/icon.png', nested).href, prefix + 'icon.png');
      assert.equal(resolveReadmeLink('../../other/page.md', nested), null);
      for (const ref of ['feature/docs', 'refs/heads/feature/docs']) {
        assert.equal(resolveReadmeLink(blob + ref + '/guide.md', nested).url, prefix + 'guide.md');
      }
      for (const ref of ['feature/other', 'feature/docs-next', 'refs/tags/feature/docs']) {
        assert.equal(resolveReadmeLink(blob + ref + '/guide.md', nested).kind, 'external');
      }
    }
  }
  const tag = { repo: { ...repo, defaultBranch: 'release' }, readmeUrl: raw + 'refs/tags/release/v1/README.md' };
  assert.equal(resolveReadmeLink('/guide.md', tag).url, raw + 'refs/tags/release/v1/guide.md');
  assert.equal(resolveReadmeLink(blob + 'release/v1/guide.md', tag).kind, 'external');
});

test('README navigation compares catalog directories against decoded URL segments only once', () => {
  const prefix = 'https://raw.githubusercontent.com/org/demo/refs/heads/feature/docs/';
  for (const [subdir, path, alias] of [
    ['packages/@org/plugin', 'packages/@org/plugin', 'packages/%40org/plugin'],
    ['packages/a+b', 'packages/a+b', 'packages/a%2bb'],
    ['packages/工具 +', 'packages/工具%20+', 'packages/%E5%B7%A5%E5%85%B7%20%2B'],
    ['packages/%40org', 'packages/%2540org', 'packages/%2540org']
  ]) {
    const repo = { owner: 'org', name: 'demo', defaultBranch: 'main', subdir };
    for (const dir of [path, alias]) {
      const item = { repo, readmeUrl: prefix + dir + '/README.md' };
      assert.equal(resolveReadmeFile('/icon.png', item).href, prefix + 'icon.png', dir);
      assert.equal(resolveReadmeLink('../guide.md', item).url, new URL('../guide.md', item.readmeUrl).href);
      assert.equal(resolveReadmeLink('/' + alias + '/README.zh-CN.md', item, '中文').kind, 'language');
      assert.equal(resolveReadmeLink('/packages/other/README.zh-CN.md', item, '中文').kind, 'document');
      assert.equal(resolveReadmeLink('https://github.com/org/demo/blob/feature/other/page.md', item).kind, 'external');
      for (const href of ['a%2Fb.md', 'a%5Cb.md']) assert.equal(resolveReadmeLink(href, item), null);
    }
  }
});

test('README language detection excludes locale-like branch and tag names but keeps language folders', () => {
  const raw = 'https://raw.githubusercontent.com/org/demo/';
  for (const ref of ['feature/zh', 'feature/en', 'refs/heads/zh', 'refs/heads/feature/en', 'refs/tags/release/zh-CN']) {
    const repo = { owner: 'org', name: 'demo', defaultBranch: 'main' };
    const rootReadmeUrl = raw + ref + '/README.md';
    const item = { repo, readmeUrl: rootReadmeUrl };
    assert.equal(resolveReadmeLink('README.zh-CN.md', item, '简体中文').kind, 'language', ref);
    assert.equal(documentLanguage(item), '', ref);
    for (const [dir, label, expected] of [['zh', '中文', 'zh-CN'], ['en', 'English', 'en']]) {
      const dest = resolveReadmeLink('docs/' + dir + '/README.md', item, label);
      assert.equal(dest.language, expected);
      const nested = { repo, rootReadmeUrl, readmeUrl: dest.url };
      assert.equal(documentLanguage(nested), expected);
      assert.equal(resolveReadmeLink('../../README.md', nested, dir === 'en' ? '中文' : 'English').kind, 'language');
    }
  }
});

test('host acceptance fixture uses real package hashes, isolated transport, and production lifecycle', { timeout: 120000 }, async (t) => {
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-host-acceptance-'));
  let child;
  let exited;
  t.after(async () => {
    if (child) {
      child.stdin.end();
      const stopped = await Promise.race([exited.then(() => true), delay(3000).then(() => false)]);
      if (!stopped) {
        const entries = (await fs.readFile(path.join(output, 'trace.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
        for (const pid of new Set(entries.filter((entry) => entry.event === 'process-start').map((entry) => entry.pid))) {
          try { process.kill(pid); } catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
        await exited;
      }
    }
    await fs.rm(output, { recursive: true, force: true });
  });
  const fixture = await buildHostFixture(output);
  const sourceManifest = JSON.parse(await fs.readFile(new URL('../plugin.json', import.meta.url), 'utf8'));
  assert.equal(fixture.sourceVersion, sourceManifest.version);
  assert.equal(fixture.wrapperName, 'agy-p5-20261208');
  assert.throws(() => validateHostToolNames('agy-market-acceptance-20261208'), /invalid host MCP tool names/);
  assert.throws(() => validateHostToolNames('invalid.wrapper'), /invalid host MCP tool names/);
  await assert.rejects(buildHostFixture(output), /refusing to overwrite/);
  await assert.rejects(buildHostFixture('relative-output'), /absolute/);
  const wrapper = JSON.parse(await fs.readFile(path.join(fixture.wrapperRoot, 'mcp_config.json')));
  assert.equal(wrapper.mcpServers['agy-market'].args[0], fixture.args[0]);
  assert.equal(wrapper.mcpServers['agy-market'].env.AGY_MARKET_HOME_OVERRIDE, fixture.home);
  const archive = await fs.readFile(path.join(output, 'release', 'agy-market-v0.1.19.zip'));
  assert.equal(createHash('sha256').update(archive).digest('hex'), fixture.releaseSha256);
  for (const [root, version] of [[fixture.runningRoot, '0.1.18'], [path.join(output, 'release', 'agy-market'), '0.1.19']]) {
    assert.equal(JSON.parse(await fs.readFile(path.join(root, 'plugin.json'))).version, version);
    assert.equal(JSON.parse(await fs.readFile(path.join(root, 'package.json'))).version, version);
    assert.match(await fs.readFile(path.join(root, 'web', 'dist', 'app.html'), 'utf8'), new RegExp(`name="agy-market-version" content="${version.replaceAll('.', '\\.')}"`));
  }
  const env = { ...process.env, ...fixture.env };
  const probe = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import https from 'node:https';
    import dns from 'node:dns/promises';
    import net from 'node:net';
    await assert.rejects(fetch('https://example.com/private?token=secret'), { code: 'AGY_ACCEPTANCE_NETWORK_BLOCKED' });
    await assert.rejects(dns.lookup('example.com'), { code: 'AGY_ACCEPTANCE_NETWORK_BLOCKED' });
    assert.throws(() => net.connect(443, 'example.com'), { code: 'AGY_ACCEPTANCE_NETWORK_BLOCKED' });
    const socket = new net.Socket();
    try {
      assert.throws(() => socket.connect(443, 'example.com'), { code: 'AGY_ACCEPTANCE_NETWORK_BLOCKED' });
      assert.equal(socket.connecting, false);
      assert.equal(socket.remoteAddress, undefined);
    } finally { socket.destroy(); }
    await new Promise((resolve, reject) => https.get('https://example.com/').on('error', (error) => {
      try { assert.equal(error.code, 'AGY_ACCEPTANCE_NETWORK_BLOCKED'); resolve(); } catch (failure) { reject(failure); }
    }));
    console.log('isolated');
  `], { env, windowsHide: true });
  assert.equal(probe.stdout.trim(), 'isolated');
  assert.ok(!probe.stderr.includes('token=secret'));

  child = spawn(fixture.command, fixture.args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  exited = once(child, 'exit');
  const lines = readline.createInterface({ input: child.stdout });
  const waiting = new Map();
  let nextId = 0;
  lines.on('line', (line) => {
    const message = JSON.parse(line);
    const pending = waiting.get(message.id);
    if (!pending) return;
    waiting.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error || message.result?.isError) pending.reject(new Error(JSON.stringify(message) + '\n' + stderr));
    else pending.resolve(message.result);
  });
  child.on('exit', () => {
    for (const pending of waiting.values()) { clearTimeout(pending.timer); pending.reject(new Error('Fixture MCP exited: ' + stderr)); }
    waiting.clear();
  });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`RPC timeout: ${method}\n${stderr}`)); }, 20000);
    waiting.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const tool = async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).structuredContent;
  assert.equal((await rpc('initialize')).serverInfo.version, '0.1.18');
  const registeredTools = (await rpc('tools/list')).tools;
  assert.deepEqual(fixture.hostToolNames, registeredTools.map(({ name }) => `mcp_${fixture.wrapperName}_agy-market_${name}`));
  assert.ok(fixture.hostToolNames.every((name) => /^[a-zA-Z0-9_-]{1,64}$/.test(name)));
  const catalog = await tool('catalog_list');
  assert.ok(JSON.stringify(catalog).includes(fixture.fixtureId));
  const item = extensionFixture(1).catalog.items[0];
  const english = await tool('catalog_readme', { readmeUrl: item.readmeUrl });
  const [, label, href] = english.markdown.match(/\[([^\]]+)\]\((README\.zh-CN\.md)\)/);
  const { kind, url: readmeUrl } = resolveReadmeLink(href, item, label);
  assert.equal(kind, 'language');
  assert.equal(readmeUrl, item.readmeUrl.replace('README.md', 'README.zh-CN.md'));
  const control = path.join(output, 'control.json');
  await fs.writeFile(control, JSON.stringify({ extensionVersion: 1, unavailableDocument: readmeUrl }));
  assert.equal((await tool('catalog_readme', { readmeUrl })).fallback, true);
  await fs.writeFile(control, JSON.stringify({ extensionVersion: 1 }));
  const chinese = await tool('catalog_readme', { readmeUrl });
  assert.match(chinese.markdown, /仅包含静态文件/);
  const { url: original } = resolveReadmeLink(chinese.markdown.match(/href="([^"]+)"/)[1], { ...item, readmeUrl }, 'English');
  assert.equal(original, item.readmeUrl);
  assert.deepEqual(await tool('catalog_readme', { readmeUrl: original }), english);
  const preference = (id, language) => tool('market_view_state', { readmePreference: { id, language } });
  assert.deepEqual(await preference(item.id), { language: 'auto' });
  const choices = Array.from({ length: 12 }, (_, i) => i % 2 ? 'en' : 'zh-CN');
  const replies = await Promise.all(choices.flatMap(language => [preference(item.id, language), preference(item.id)]));
  assert.deepEqual(replies.map(reply => reply.language), choices.flatMap(language => [language, language]));
  assert.deepEqual(await preference(item.id), { language: choices.at(-1) });
  assert.deepEqual(await preference(item.id, 'en'), { language: 'en' });
  assert.deepEqual(await preference('another-plugin'), { language: 'auto' });
  await assert.rejects(preference(item.id, 'invalid'), /Invalid README language|Invalid arguments/);
  const prepared = await tool('install_prepare', { source: fixture.fixtureId });
  const first = await tool('install_commit', { jobId: prepared.jobId, acceptRisk: true, acceptCoverageReview: true });
  assert.equal(first.success, true);
  assert.equal(JSON.parse(await fs.readFile(path.join(first.targetPath, 'plugin.json'))).version, '1.0.0');
  await fs.writeFile(path.join(first.targetPath, 'config.json'), '{"local":true}\n');
  await fs.writeFile(path.join(first.targetPath, 'data', 'state.txt'), 'local data\n');
  await fs.writeFile(path.join(output, 'control.json'), '{"extensionVersion":2}\n');
  const secondPrepared = await tool('install_prepare', { source: fixture.fixtureId, checkForUpdate: true });
  await tool('install_commit', { jobId: secondPrepared.jobId, acceptRisk: true, acceptCoverageReview: true, acceptUpdateReview: true });
  assert.equal(JSON.parse(await fs.readFile(path.join(first.targetPath, 'plugin.json'))).version, '2.0.0');
  const backups = await tool('extension_backups', { id: fixture.fixtureId });
  const review = await tool('extension_rollback_prepare', { id: fixture.fixtureId, backupId: backups.backups[0].backupId });
  await tool('extension_rollback_commit', { rollbackId: review.rollbackId, acceptRollbackReview: true });
  assert.equal(JSON.parse(await fs.readFile(path.join(first.targetPath, 'plugin.json'))).version, '1.0.0');
  assert.equal(await fs.readFile(path.join(first.targetPath, 'config.json'), 'utf8'), '{"local":true}\n');
  assert.equal(await fs.readFile(path.join(first.targetPath, 'data', 'state.txt'), 'utf8'), 'local data\n');
  const initial = await tool('market_update_check', { automatic: true });
  assert.equal(initial.latestVersion, '0.1.19');
  assert.ok(initial.nextCheckAt > Date.now() + 29 * 60_000 && initial.nextCheckAt <= Date.now() + 30 * 60_000);
  await fs.writeFile(path.join(output, 'control.json'), JSON.stringify({ extensionVersion: 2, releaseMetadataEmpty: true }));
  assert.deepEqual(await tool('market_update_check', { automatic: true }), initial);
  const refreshed = await tool('market_update_check');
  assert.equal(refreshed.source, 'release-checksum');
  assert.equal(refreshed.apiIssue.code, 'missing-assets');
  assert.equal(refreshed.latestVersion, '0.1.19');
  const settingsPath = path.join(fixture.home, '.agy-market', 'settings.json');
  const settings = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
  await fs.writeFile(settingsPath, JSON.stringify({ ...settings, githubToken: 'isolated-acceptance-only' }));
  const limited = { extensionVersion: 2, releaseRateLimitSeconds: 3600 };
  await fs.writeFile(path.join(output, 'control.json'), JSON.stringify({ ...limited, invalidReleaseChecksum: true }));
  const unavailable = await tool('market_update_check');
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.apiIssue.code, 'rate-limit');
  assert.ok(Date.parse(unavailable.apiIssue.retryAt) > Date.now());
  assert.equal(unavailable.assetIssue.code, 'invalid-checksum');
  assert.equal(unavailable.latestVersion, '');
  assert.ok(unavailable.nextCheckAt > Date.now() && unavailable.nextCheckAt <= Date.now() + 5 * 60_000);
  await fs.writeFile(path.join(output, 'control.json'), JSON.stringify(limited));
  assert.deepEqual(await tool('market_update_check', { automatic: true }), unavailable);
  const release = await tool('market_update_check');
  assert.equal(release.status, 'update-available');
  assert.equal(release.source, 'release-checksum');
  assert.equal(release.latestVersion, '0.1.19');
  assert.deepEqual(await tool('market_update_check', { automatic: true }), release);
  const staged = await tool('market_update_stage', { expectedVersion: '0.1.19' });
  assert.equal(staged.version, '0.1.19');
  let status;
  const deadline = Date.now() + 30000;
  do { status = await tool('market_update_status'); if (status.status !== 'installed') await delay(50); } while (status.status !== 'installed' && Date.now() < deadline);
  assert.equal(status.status, 'installed', JSON.stringify(status) + '\n' + stderr);
  assert.equal((await rpc('initialize')).serverInfo.version, '0.1.19');
  assert.deepEqual(await preference(item.id), { language: 'en' });
  assert.deepEqual(await preference(item.id, 'auto'), { language: 'auto' });
  const trace = (await fs.readFile(path.join(output, 'trace.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const runtimes = trace.filter((entry) => entry.event === 'process-start' && entry.role === 'runtime');
  const queries = trace.filter(entry => entry.url?.endsWith('/releases?per_page=20'));
  assert.deepEqual(queries.map(entry => entry.authenticated), [false, false, true]);
  assert.equal(trace.filter(entry => entry.url?.endsWith('/latest/download/sha256sums.txt')).length, 5);
  assert.ok(trace.filter(entry => entry.url?.startsWith('https://github.com/')).every(entry => !entry.authenticated));
  assert.deepEqual(runtimes.map((entry) => entry.version), ['0.1.18', '0.1.19']);
  assert.ok(runtimes.every((entry) => entry.ppid === child.pid));
  assert.ok(trace.some((entry) => entry.event === 'process-start' && entry.role === 'worker'));
  const blockedRequests = trace.filter((entry) => entry.event === 'blocked-network');
  assert.deepEqual(trace.filter(entry => entry.url === readmeUrl && entry.status).slice(0, 2).map(entry => entry.status), [404, 200]);
  assert.equal(blockedRequests.length, 5);
  assert.ok(blockedRequests.some((entry) => entry.kind === 'socket' &&
    entry.inputSha256 === createHash('sha256').update('Socket.prototype.connect').digest('hex')));
  assert.ok(trace.some((entry) => entry.url?.includes(extensionFixture(2).commit.sha)));
});
