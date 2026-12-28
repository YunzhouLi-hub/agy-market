import { startReleaseService } from './release-http.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateCatalogItem } from '../../shared/src/index.mjs';
import { handleToolCall } from '../server/index.mjs';
import { installCancel, installCommit, installPrepare, uninstallItem } from '../server/installer.mjs';
import { loadInstalledState, saveInstalledState, saveSettings } from '../server/state.mjs';
import { createTarGzBuffer } from '../server/tar.mjs';

async function uninstallFixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-uninstall-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  const id = 'example__test-skill';
  const root = path.join(home, '.gemini', 'config', 'skills');
  const target = path.join(root, 'test-skill');
  await saveInstalledState({ records: { [id]: {
    id, installDirName: 'test-skill', type: 'skill', targetPath: target
  } } });
  t.after(async () => {
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  return { home, id, root, target };
}

test('uninstall restores the extension directory when saving the install records fails', async (t) => {
  const { home, id, root, target } = await uninstallFixture(t);
  const fixture = path.join(target, 'SKILL.md');
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(fixture, '# Fixture');
  const rename = fs.rename;
  const remove = fs.rm;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to === path.join(home, '.agy-market', 'installed.json')) throw new Error('simulated install index write failure');
    return rename(from, to);
  });
  t.mock.method(fs, 'rm', async (file, options) => {
    assert.notEqual(file, target, 'original install directory must be staged before index persistence');
    return remove(file, options);
  });
  await assert.rejects(uninstallItem({ id }), /simulated install index write failure/);
  assert.equal(await fs.readFile(fixture, 'utf8'), '# Fixture');
  assert.ok((await loadInstalledState()).records[id]);
  assert.deepEqual(await fs.readdir(root), ['test-skill']);
});

test('uninstall refuses extension roots redirected by a filesystem link', async (t) => {
  const { home, id, root, target } = await uninstallFixture(t);
  const redirected = path.join(home, 'other-files');
  const fixture = path.join(redirected, 'test-skill', 'SKILL.md');
  await fs.mkdir(path.dirname(fixture), { recursive: true });
  await fs.writeFile(fixture, '# Fixture');
  await fs.mkdir(path.dirname(root), { recursive: true });
  await fs.symlink(redirected, root, process.platform === 'win32' ? 'junction' : 'dir');
  const remove = fs.rm;
  t.mock.method(fs, 'rm', async (file, options) => {
    assert.notEqual(file, target, 'a redirected target must never reach deletion');
    return remove(file, options);
  });
  await assert.rejects(uninstallItem({ id }), /父目录指向其他位置/);
  assert.equal(await fs.readFile(fixture, 'utf8'), '# Fixture');
  assert.ok((await loadInstalledState()).records[id]);
});

test('uninstall reports cleanup failure after the extension is removed from the index', async (t) => {
  const { id, target } = await uninstallFixture(t);
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(path.join(target, 'SKILL.md'), '# Fixture');
  const remove = fs.rm;
  t.mock.method(fs, 'rm', async (file, options) => {
    if (path.basename(file).startsWith('.agy-uninstall-')) throw new Error('simulated staging cleanup failure');
    return remove(file, options);
  });
  const result = await uninstallItem({ id });
  assert.equal(result.success, true);
  assert.match(result.cleanupWarning.error, /simulated staging cleanup failure/);
  assert.equal(await fs.readFile(path.join(result.cleanupWarning.path, 'payload', 'SKILL.md'), 'utf8'), '# Fixture');
  await assert.rejects(fs.stat(target), { code: 'ENOENT' });
  assert.equal((await loadInstalledState()).records[id], undefined);
});

test('catalog repository subdirectories must be portable relative paths', () => {
  const repo = { owner: 'example', name: 'skills', url: 'https://github.com/example/skills' };
  assert.ok(validateCatalogItem({ repo: { ...repo, subdir: '/skills' } }).includes('invalid repo subdir'));
  assert.ok(!validateCatalogItem({ repo: { ...repo, subdir: 'skills/example folder' } }).includes('invalid repo subdir'));
});

test('AGY Market repository root checks official releases without creating an install job', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-official-release-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  const { version } = JSON.parse(await fs.readFile(new URL('../plugin.json', import.meta.url), 'utf8'));
  const source = 'https://github.com/YunzhouLi-hub/agy-market';
  const { fetchImpl, routes } = await startReleaseService(t);
  const api = 'https://api.github.com/repos/YunzhouLi-hub/agy-market/releases?per_page=20';
  const publish = latest => routes.set(api, {
    body: JSON.stringify([
      { tag_name: 'catalog-latest', draft: false, prerelease: false, assets: [{ name: 'catalog.json' }] },
      { tag_name: 'v999.0.0', draft: false, prerelease: false, assets: [] },
      {
        tag_name: 'v' + latest, draft: false, prerelease: false,
        assets: [{ name: 'agy-market-v' + latest + '.zip' }, { name: 'sha256sums.txt' }]
      }
    ])
  });
  publish(version);
  const current = await installPrepare({ source, fetchImpl });
  assert.equal(current.jobId, undefined);
  const { checkedAt, nextCheckAt, ...initial } = current.officialRelease;
  assert.equal(nextCheckAt - checkedAt, 30 * 60_000);
  assert.deepEqual(initial, {
    assetIssue: { code: 'HTTP 404' },
    status: 'up-to-date', installedVersion: version, latestVersion: version, releaseUrl: source + '/releases/tag/v' + version
  });

  publish('99.0.0');
  const update = await installPrepare({ source: 'yunzhouli-hub/agy-market', fetchImpl });
  assert.equal(update.jobId, undefined);
  assert.equal(update.officialRelease.status, 'update-available');
  assert.equal(update.officialRelease.latestVersion, '99.0.0');

  routes.set(api, { status: 503 });
  const unavailable = await installPrepare({ source: source + '/releases/latest', fetchImpl });
  assert.equal(unavailable.jobId, undefined);
  const { checkedAt: failedAt, nextCheckAt: retryAt, ...failure } = unavailable.officialRelease;
  assert.equal(retryAt - failedAt, 5 * 60_000);
  assert.deepEqual(failure, {
    status: 'unavailable', installedVersion: version, latestVersion: '', releaseUrl: source + '/releases',
    lastKnownVersion: '99.0.0', lastKnownUpdate: '99.0.0',
    apiIssue: { code: 'HTTP 503' }, assetIssue: { code: 'HTTP 404' }
  });
  assert.deepEqual(await fs.readdir(path.join(home, '.agy-market', 'tmp')), []);
});

test('install preparation pins downloads and verifies the selected commit tree', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-package-integrity-'));
  const previousHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  try {
    const sha = 'a'.repeat(40);
    const tree = 'b'.repeat(40);
    const contents = Buffer.from('---\nname: example\n---\nExample skill.');
    const blob = crypto.createHash('sha1').update(`blob ${contents.length}\0`).update(contents).digest('hex');
    const batchText = '@echo off\nrem Caf\xe9\n';
    const batch = Buffer.from(batchText, 'latin1');
    const batchBlob = crypto.createHash('sha1').update(`blob ${batch.length}\0`).update(batch).digest('hex');
    let archiveContents = contents;
    let archiveBatch = batch;
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      if (String(url) === 'https://api.github.com/repos/example/sample') {
        return Response.json({ default_branch: 'main' });
      }
      if (String(url).endsWith('/commits/main')) {
        return Response.json({ sha, commit: { tree: { sha: tree } } });
      }
      if (String(url).endsWith(`/git/trees/${tree}?recursive=1`)) {
        return Response.json({ sha: tree, truncated: false, tree: [
          { path: 'SKILL.md', type: 'blob', mode: '100644', sha: blob, size: contents.length },
          { path: 'sample.bat', type: 'blob', mode: '100644', sha: batchBlob, size: batch.length }
        ] });
      }
      if (String(url) === `https://codeload.github.com/example/sample/tar.gz/${sha}`) {
        return new Response(createTarGzBuffer([
          { path: 'sample/SKILL.md', content: archiveContents },
          { path: 'sample/sample.bat', content: archiveBatch }
        ]));
      }
      return new Response(null, { status: 404 });
    };
    const prepared = await installPrepare({ source: 'example/sample', fetchImpl });
    assert.equal(prepared.updateComparison.targetCommitSha, sha);
    assert.match(calls[1], /\/commits\/main$/);
    assert.ok(calls.includes(`https://codeload.github.com/example/sample/tar.gz/${sha}`));
    await installCancel(prepared.jobId);

    archiveBatch = Buffer.from(batchText.replaceAll('\n', '\r\n'), 'latin1');
    const exported = await installPrepare({ source: 'example/sample', fetchImpl });
    assert.equal(exported.updateComparison.targetCommitSha, sha);
    const committed = await installCommit({ jobId: exported.jobId });
    assert.deepEqual(await fs.readFile(path.join(committed.targetPath, 'sample.bat')), batch);

    archiveBatch = Buffer.from(batchText.replace('off', 'on!').replaceAll('\n', '\r\n'), 'latin1');
    await assert.rejects(installPrepare({ source: 'example/sample', fetchImpl }), /hash mismatch.*sample\.bat/i);
    archiveBatch = batch;
    archiveContents = Buffer.from('A different package file.');
    await assert.rejects(installPrepare({ source: 'example/sample', fetchImpl }), /integrity/i);
  } finally {
    if (previousHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('an update check for the installed Git commit returns just the version without staging a job', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-latest-version-'));
  const previousHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  });
  const id = 'example__latest-demo';
  const targetPath = path.join(home, '.gemini', 'config', 'plugins', 'latest-demo');
  const version = '1.0.9-beta.2';
  const manifest = Buffer.from(JSON.stringify({ name: 'latest-demo', version, description: 'Latest check fixture' }));
  const installedSha = 'a'.repeat(40);
  const tree = 'b'.repeat(40);
  const blob = crypto.createHash('sha1').update(`blob ${manifest.length}\0`).update(manifest).digest('hex');
  await fs.mkdir(targetPath, { recursive: true });
  await fs.writeFile(path.join(targetPath, 'plugin.json'), manifest);
  await saveInstalledState({ records: { [id]: {
    id, installDirName: 'latest-demo', targetPath, type: 'plugin',
    source: { type: 'sideload', repoUrl: 'https://github.com/example/latest-demo', branch: 'main',
      subdir: '', installedVersion: version, installedCommitSha: installedSha }
  } } });
  let remoteSha = installedSha;
  const calls = [];
  const commitUrl = 'https://api.github.com/repos/example/latest-demo/commits/main';
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url === commitUrl) return Response.json({ sha: remoteSha, commit: { tree: { sha: tree } } });
    if (url.endsWith(`/git/trees/${tree}?recursive=1`)) {
      return Response.json({ sha: tree, truncated: false, tree: [
        { path: 'plugin.json', type: 'blob', mode: '100644', sha: blob, size: manifest.length }
      ] });
    }
    if (url === `https://codeload.github.com/example/latest-demo/tar.gz/${remoteSha}`) {
      return new Response(createTarGzBuffer([{ path: 'latest-demo/plugin.json', content: manifest }]));
    }
    if (url.endsWith('/releases/latest')) return new Response(null, { status: 404 });
    if (url.endsWith(`/commits?sha=${remoteSha}&per_page=10`)) return Response.json([]);
    throw new Error('Unexpected request: ' + url);
  };
  const latest = await installPrepare({ source: id, checkForUpdate: true, fetchImpl, validateHostCli: false });
  assert.deepEqual(latest, { latestInstalledVersion: version });
  assert.deepEqual(calls, [commitUrl]);
  assert.deepEqual(await fs.readdir(path.join(home, '.agy-market', 'tmp')), []);

  const reinstall = await installPrepare({ source: id, fetchImpl, validateHostCli: false });
  assert.ok(reinstall.jobId && reinstall.scanReport);
  await installCancel(reinstall.jobId);

  remoteSha = 'c'.repeat(40);
  const update = await installPrepare({ source: id, checkForUpdate: true, fetchImpl, validateHostCli: false });
  assert.equal(update.updateComparison.status, 'update-available');
  assert.ok(update.jobId && update.scanReport);
  await installCancel(update.jobId);
});

test('public settings return credential status after saving and clearing a token', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-settings-security-'));
  const previousHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  try {
    const secret = 'unit-test-secret';
    const saved = await handleToolCall('settings_set', { githubToken: secret });
    const settings = await handleToolCall('settings_get');
    const applied = await handleToolCall('backup_apply_preferences', { manifest: { preferences: { savedIds: [] } } });
    for (const result of [saved, settings, applied.settings]) {
      assert.equal(result.hasGitHubToken, true);
      assert.ok(!JSON.stringify(result).includes(secret));
    }
    assert.equal((await handleToolCall('settings_set', { githubToken: '' })).hasGitHubToken, false);
  } finally {
    if (previousHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('private subdirectory installation uses authenticated official Git blobs', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-private-package-'));
  const previousHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  try {
    await saveSettings({ githubToken: 'test-only', routeOrder: ['mirror', 'direct'] });
    const [sha, rootTree, childTree] = ['a', 'b', 'c'].map((letter) => letter.repeat(40));
    const contents = Buffer.from('# Private sample');
    const blob = crypto.createHash('sha1').update(`blob ${contents.length}\0`).update(contents).digest('hex');
    const calls = [];
    const fetchImpl = async (input, opts) => {
      const url = new URL(input);
      calls.push(url.host);
      const auth = new Headers(opts.headers).get('authorization');
      if (url.host === 'raw.githubusercontent.com') {
        assert.equal(auth, null);
        assert.ok(url.pathname.includes(sha));
        return new Response(null, { status: 404 });
      }
      assert.equal(url.origin, 'https://api.github.com');
      assert.equal(auth, 'Bearer test-only');
      if (url.pathname.endsWith('/commits/main')) return Response.json({ sha, commit: { tree: { sha: rootTree } } });
      if (url.pathname.endsWith(rootTree)) return Response.json({ sha: rootTree, truncated: false, tree: [{ path: 'skills', type: 'tree', sha: childTree }] });
      if (url.pathname.endsWith(childTree)) return Response.json({ sha: childTree, truncated: false, tree: [{ path: 'SKILL.md', type: 'blob', mode: '100644', sha: blob, size: contents.length }] });
      assert.ok(url.pathname.endsWith(`/git/blobs/${blob}`));
      return Response.json({ sha: blob, size: contents.length, encoding: 'base64', content: contents.toString('base64') });
    };
    const prepared = await installPrepare({ source: 'https://github.com/example/private/tree/main/skills', fetchImpl });
    assert.equal(prepared.scanReport.fileCount, 1);
    assert.equal(prepared.updateComparison.targetCommitSha, sha);
    assert.equal(calls.length, 5);
    await installCancel(prepared.jobId);
  } finally {
    if (previousHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('commit refuses old jobs and changes to already scanned files', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-staged-integrity-'));
  const previousHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  try {
    const tmpDir = path.join(home, '.agy-market', 'tmp');
    const oldJob = path.join(tmpDir, 'job_previous');
    await fs.mkdir(oldJob, { recursive: true });
    await fs.writeFile(path.join(oldJob, '.job.json'), JSON.stringify({
      jobId: 'job_previous',
      stagingDir: path.join(oldJob, 'extracted')
    }));
    await assert.rejects(installCommit({ jobId: 'job_previous' }), /重新扫描/);

    const prepared = await installPrepare({
      source: 'example/safe-skill',
      archiveBuffer: createTarGzBuffer([{ path: 'repo/SKILL.md', content: '# Original skill' }])
    });
    await fs.writeFile(path.join(tmpDir, prepared.jobId, 'extracted', 'SKILL.md'), '# Unreviewed revision');
    await assert.rejects(installCommit({ jobId: prepared.jobId }), /完整性校验失败/);
    await assert.rejects(fs.access(prepared.targetPath), { code: 'ENOENT' });
  } finally {
    if (previousHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('concurrent installation commits preserve both installed records', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-concurrent-install-'));
  const previousHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  try {
    const archiveBuffer = createTarGzBuffer([{ path: 'repo/SKILL.md', content: '# Sample' }]);
    const prepared = await Promise.all(['first', 'second'].map((name) =>
      installPrepare({ source: `example/${name}`, archiveBuffer })
    ));
    await Promise.all(prepared.map(({ jobId }) => installCommit({ jobId })));
    assert.deepEqual(Object.keys((await loadInstalledState()).records).sort(), ['example__first', 'example__second']);
  } finally {
    if (previousHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('a failed cross-volume copy leaves a new package uninstalled', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-cross-volume-install-'));
  const previousHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  try {
    const prepared = await installPrepare({
      source: 'example/cross-volume',
      archiveBuffer: createTarGzBuffer([{ path: 'repo/SKILL.md', content: '# New package' }])
    });
    const realRename = fs.rename;
    const realCopy = fs.copyFile;
    t.mock.method(fs, 'rename', async (src, dest) => {
      if (path.basename(src) === 'commit-stage' && dest === prepared.targetPath) {
        throw Object.assign(new Error('separate volume'), { code: 'EXDEV' });
      }
      return realRename(src, dest);
    });
    t.mock.method(fs, 'copyFile', async (src, dest) => {
      if (dest.includes(`${path.sep}.agy-install-`)) throw new Error('simulated failed copy');
      return realCopy(src, dest);
    });
    await assert.rejects(installCommit({ jobId: prepared.jobId }), /simulated failed copy/);
    assert.deepEqual(await fs.readdir(path.dirname(prepared.targetPath)), []);
    assert.deepEqual((await loadInstalledState()).records, {});
  } finally {
    if (previousHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});
