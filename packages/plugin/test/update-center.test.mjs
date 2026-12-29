import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getCatalog } from '../server/catalog.mjs';
import { installCancel, installCommit, installPrepare } from '../server/installer.mjs';
import { listAntigravityExtensions } from '../server/local-extensions.mjs';
import { loadInstalledState, saveInstalledState } from '../server/state.mjs';
import { createTarGzBuffer } from '../server/tar.mjs';
import { setUpdateSkipped, updateTargetKey } from '../server/update-policy.mjs';
import { checkUpdates } from '../server/updater.mjs';

async function isolatedHome(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-update-center-'));
  const previousHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  });
  return home;
}

test('normal inventory and update scans exclude the market and its test copies', async (t) => {
  const home = await isolatedHome(t);
  const repoUrl = 'https://github.com/YunzhouLi-hub/agy-market';
  const fixtures = [
    { name: 'agy-market', repository: repoUrl },
    { name: 'agy-market-e2e-20261130' },
    { name: 'renamed-market', repository: repoUrl },
    { name: 'agy-market-dev-tools', repository: 'https://github.com/org/agy-market-dev-tools' }
  ];
  const records = {};
  for (const manifest of fixtures) {
    const targetPath = path.join(home, '.gemini', 'config', 'plugins', manifest.name);
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'plugin.json'), JSON.stringify(manifest));
    records[manifest.name] = {
      id: manifest.name, installDirName: manifest.name, targetPath, type: 'plugin',
      source: { type: 'sideload', repoUrl: manifest.repository, installedCommitSha: 'a'.repeat(40) }
    };
  }
  await saveInstalledState({ records });
  const config = path.join(home, '.gemini', 'config');
  const linkedCopy = path.join(home, 'market-link');
  await fs.mkdir(linkedCopy);
  await fs.writeFile(path.join(linkedCopy, 'plugin.json'), JSON.stringify({ name: 'market-link', repository: repoUrl }));
  await fs.writeFile(path.join(config, 'plugins.json'), JSON.stringify({
    entries: [{ path: records['renamed-market'].targetPath }, { path: linkedCopy }]
  }));
  const inventory = await listAntigravityExtensions();
  assert.deepEqual(inventory.items.map((item) => item.id), ['agy-market-dev-tools']);
  const requests = [];
  const checked = await checkUpdates({
    fetchImpl: async (url) => {
      requests.push(url);
      return Response.json({ sha: 'b'.repeat(40) });
    }
  });
  assert.equal(checked.checkedCount, 1);
  assert.deepEqual(checked.updates.map((item) => item.id), ['agy-market-dev-tools']);
  assert.deepEqual(requests, ['https://api.github.com/repos/org/agy-market-dev-tools/commits/main']);
});

test('skip persists for one exact GitHub commit and keeps it out of the batch queue', async (t) => {
  const home = await isolatedHome(t);
  const id = 'org__example';
  await saveInstalledState({ records: { [id]: {
    id, installDirName: 'example', type: 'plugin',
    targetPath: path.join(home, '.gemini', 'config', 'plugins', 'example'),
    source: { type: 'sideload', repoUrl: 'https://github.com/org/example', branch: 'main', installedCommitSha: 'a'.repeat(40) }
  } } });
  let latest = 'b'.repeat(40);
  const check = () => checkUpdates({ fetchImpl: async () => Response.json({ sha: latest }) });
  const first = await check();
  const { targetKey } = first.updates[0];
  assert.equal(first.updates[0].direction, 'unknown');
  assert.deepEqual(first.batchPlan.safeIds, []);
  await setUpdateSkipped({ id, targetKey, skip: true });
  const skipped = await check();
  assert.deepEqual(skipped.updates, []);
  assert.deepEqual(skipped.batchPlan.safeIds, []);
  assert.deepEqual(skipped.skippedUpdates.map((item) => item.targetKey), [targetKey]);

  // Keep the abbreviated version unchanged to exercise full-SHA identity.
  latest = 'b'.repeat(7) + 'c'.repeat(33);
  const next = await check();
  assert.equal(next.updates[0].latestVersion, first.updates[0].latestVersion);
  assert.notEqual(next.updates[0].targetKey, targetKey);
  assert.equal(next.skippedUpdates.length, 0);
  const nextTargetKey = next.updates[0].targetKey;
  await setUpdateSkipped({ id, targetKey: nextTargetKey, skip: true });

  await setUpdateSkipped({ id, targetKey, skip: false });
  assert.deepEqual((await check()).skippedUpdates.map((item) => item.targetKey), [nextTargetKey]);
  latest = 'b'.repeat(40);
  const restored = await check();
  assert.equal(restored.updates[0].targetKey, targetKey);
  assert.deepEqual(restored.batchPlan.safeIds, []);
});

test('catalog updates verify the recorded branch even if catalog release metadata is incomplete or stale', async (t) => {
  const home = await isolatedHome(t);
  const repoUrl = 'https://github.com/org/example-catalog';
  const id = 'org__example-catalog';
  const record = {
    id, installDirName: 'example-catalog', type: 'plugin',
    targetPath: path.join(home, '.gemini', 'config', 'plugins', 'example-catalog'),
    source: {
      type: 'catalog', repoUrl, branch: 'main', subdir: '', installedVersion: '1.0.0', installedCommitSha: 'a'.repeat(40)
    }
  };
  await saveInstalledState({ records: { [id]: record } });
  const catalogItem = {
    id, name: 'example-catalog', displayName: { 'zh-CN': '示例', en: 'Example' },
    summary: { 'zh-CN': '示例', en: 'Example' }, type: 'plugin',
    sourceFormat: 'antigravity', category: 'workflow', status: 'active', platforms: ['windows'],
    repo: { owner: 'org', name: 'example-catalog', defaultBranch: 'main', subdir: '', url: repoUrl },
    riskHint: 'high', latest: { version: 'main', commitSha: '' }
  };
  const saveCatalog = () => getCatalog({
    forceRefresh: true,
    fetchImpl: async () => Response.json({
      schemaVersion: '1.0.0', generatedAt: new Date().toISOString(), itemCount: 1, items: [catalogItem]
    })
  });
  await saveCatalog();
  assert.equal((await checkUpdates({ fetchImpl: null })).updateCount, 0);
  const liveSha = 'b'.repeat(40);
  const fetchImpl = async (url) => {
    assert.equal(url, 'https://api.github.com/repos/org/example-catalog/commits/main');
    return Response.json({ sha: liveSha });
  };
  const missingCatalogSha = await checkUpdates({ fetchImpl });
  assert.equal(missingCatalogSha.updates[0].latestVersion, liveSha.slice(0, 7));
  assert.equal(missingCatalogSha.updates[0].targetKey, updateTargetKey(record.source, liveSha));
  assert.deepEqual(missingCatalogSha.batchPlan.safeIds, []);
  catalogItem.latest = { version: '1.0.0', commitSha: record.source.installedCommitSha };
  await saveCatalog();
  assert.equal((await checkUpdates({ fetchImpl })).updates[0].targetKey, missingCatalogSha.updates[0].targetKey);

  record.adoptedAt = new Date().toISOString();
  record.type = 'skill';
  record.targetPath = path.join(home, '.gemini', 'config', 'skills', 'example-catalog');
  await fs.mkdir(record.targetPath, { recursive: true });
  await fs.writeFile(path.join(record.targetPath, 'SKILL.md'), '# Old skill');
  Object.assign(record.source, { type: 'catalog-adopted', catalogId: id, binding: 'confirmed', installedCommitSha: '' });
  catalogItem.latest = { version: '1.1.0', commitSha: 'c'.repeat(40) };
  await saveInstalledState({ records: { [id]: record } });
  await saveCatalog();
  const [adoptedUpdate] = (await checkUpdates({ fetchImpl })).updates;
  assert.equal(adoptedUpdate.targetKey, updateTargetKey(record.source, liveSha));

  const content = Buffer.from('---\nname: example-catalog\ndescription: Example\n---\n# New skill');
  const blob = createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
  const tree = 'd'.repeat(40);
  const api = 'https://api.github.com/repos/org/example-catalog';
  const installFetch = async (url) => {
    if (url === `${api}/commits/main`) return Response.json({ sha: liveSha, commit: { tree: { sha: tree } } });
    if (url === `${api}/git/trees/${tree}?recursive=1`) {
      return Response.json({ sha: tree, truncated: false, tree: [
        { path: 'SKILL.md', type: 'blob', mode: '100644', size: content.length, sha: blob }
      ] });
    }
    if (url === `https://codeload.github.com/org/example-catalog/tar.gz/${liveSha}`) {
      return new Response(createTarGzBuffer([{ path: 'example/SKILL.md', content }]));
    }
    if (url === `${api}/commits?sha=${liveSha}&per_page=10`) return Response.json([
      { sha: liveSha, commit: { message: 'Example target change' } }
    ]);
    throw new Error(`Unexpected request ${url}`);
  };
  const prepared = await installPrepare({ source: id, expectedUpdateTarget: adoptedUpdate.targetKey, fetchImpl: installFetch });
  assert.equal(prepared.updateComparison.directionReview, true);
  await assert.rejects(installCommit({ jobId: prepared.jobId }), /确认更新/);
  assert.equal((await installCommit({ jobId: prepared.jobId, acceptUpdateReview: true })).success, true);
  assert.deepEqual(await fs.readFile(path.join(record.targetPath, 'SKILL.md')), content);
});

test('a verified catalog install fetches the approved commit and records the original update branch', async (t) => {
  await isolatedHome(t);
  const sha = 'a'.repeat(40);
  const tree = 'b'.repeat(40);
  const id = 'org__verified-skill';
  const api = 'https://api.github.com/repos/org/verified-skill';
  const content = Buffer.from('---\nname: verified-skill\ndescription: Test skill\n---\n');
  const blob = createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
  const verified = {
    id, name: 'verified-skill', displayName: { 'zh-CN': '示例', en: 'Example' },
    summary: { 'zh-CN': '示例', en: 'Example' }, type: 'skill', category: 'skills-mcp',
    sourceFormat: 'skill-md', status: 'active', platforms: ['windows'], riskHint: 'low',
    repo: { owner: 'org', name: 'verified-skill', defaultBranch: 'main', url: 'https://github.com/org/verified-skill' },
    latest: { version: 'main', commitSha: sha },
    verifiedInstall: { commitSha: sha, checkedAt: new Date().toISOString() }
  };
  await getCatalog({ forceRefresh: true, fetchImpl: async () => Response.json({
    schemaVersion: '1.0.1', generatedAt: new Date().toISOString(), itemCount: 1, items: [verified]
  }) });
  const fetchImpl = async (url) => {
    if (url === api + '/commits/' + sha) return Response.json({ sha, commit: { tree: { sha: tree } } });
    if (url === api + '/git/trees/' + tree + '?recursive=1') return Response.json({ sha: tree, truncated: false, tree: [
      { path: 'SKILL.md', type: 'blob', mode: '100644', size: content.length, sha: blob }
    ] });
    if (url === 'https://codeload.github.com/org/verified-skill/tar.gz/' + sha) {
      return new Response(createTarGzBuffer([{ path: 'verified-skill/SKILL.md', content }]));
    }
    throw new Error('Unexpected request: ' + url);
  };
  const prepared = await installPrepare({ source: id, fetchImpl });
  await installCommit({ jobId: prepared.jobId });
  const installed = (await loadInstalledState()).records[id].source;
  assert.equal(installed.installedCommitSha, sha);
  assert.equal(installed.branch, 'main');
});

test('update confirmation uses the recorded sideload source and refuses changed or skipped targets', async (t) => {
  await isolatedHome(t);
  const repoUrl = 'https://github.com/org/retry-update-center';
  const archive = (version) => createTarGzBuffer([
    { path: 'repo-main/plugin.json', content: JSON.stringify({ name: 'retry-update-center', version }) }
  ]);
  const installed = await installPrepare({ source: repoUrl, archiveBuffer: archive('1.0.0') });
  await installCommit({ jobId: installed.jobId });
  const targetKey = updateTargetKey({ repoUrl, branch: 'main', subdir: '' }, '', '1.1.0');
  const options = { source: installed.id, expectedUpdateTarget: targetKey };
  await assert.rejects(installPrepare({ ...options, archiveBuffer: archive('1.2.0') }), /AGY_UPDATE_TARGET_CHANGED/);

  const prepared = await installPrepare({ ...options, archiveBuffer: archive('1.1.0') });
  assert.equal(prepared.updateComparison.currentVersion, '1.0.0');
  await setUpdateSkipped({ id: installed.id, targetKey, skip: true });
  await assert.rejects(installCommit({ jobId: prepared.jobId }), /已跳过/);
  await assert.rejects(installPrepare({ ...options, archiveBuffer: archive('1.1.0') }), /已跳过/);
  await setUpdateSkipped({ id: installed.id, targetKey, skip: false });
  await installCancel(prepared.jobId);
  const stale = await installPrepare({ ...options, archiveBuffer: archive('1.1.0') });
  const manifest = path.join(installed.targetPath, 'plugin.json');
  const original = await fs.readFile(manifest);
  await fs.writeFile(manifest, JSON.stringify({ ...JSON.parse(original), repository:'https://github.com/other/plugin' }));
  await assert.rejects(installCommit({ jobId: stale.jobId }), /请重新扫描/);
  assert.equal(JSON.parse(await fs.readFile(manifest)).repository, 'https://github.com/other/plugin');
  await fs.writeFile(manifest, original);
  await installCancel(stale.jobId);
  const retry = await installPrepare({ ...options, archiveBuffer: archive('1.1.0') });
  assert.equal((await installCommit({ jobId: retry.jobId })).success, true);
});
