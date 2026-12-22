import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { atomicWriteJson, ensureMarketDirs, loadInstalledState, loadSettings, saveSettings, saveInstalledState } from '../server/state.mjs';
import { handleRpcMessage } from '../server/index.mjs';
import { dryRunImportManifest } from '../server/backup.mjs';
import { marketUpdatePackageInventory } from '../server/market-update-worker.mjs';
import { createHash } from 'node:crypto';
import { checkUpdates } from '../server/updater.mjs';
import { installCommit, installPrepare } from '../server/installer.mjs';
import { createTarGzBuffer } from '../server/tar.mjs';
import { createUpdateScheduler } from '../server/update-scheduler.mjs';
import { listInstalledExtensions } from '../server/agy-bridge.mjs';
import { setUpdateSkipped, updateDirection } from '../server/update-policy.mjs';

async function isolated(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-reliability-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

async function call(name, args) {
  const response = await handleRpcMessage({ jsonrpc:'2.0', id:1, method:'tools/call', params:{ name, arguments:args } });
  if (response.error || response.result.isError) throw Error(response.error?.message || response.result.content[0].text);
  return response.result.structuredContent;
}

test('separate MCP processes retain concurrent independent settings', { timeout: 30000 }, async (t) => {
  await isolated(t);
  const code = `
    import { saveSettings } from '${new URL('../server/state.mjs', import.meta.url)}';
    process.on('message', async (patch) => {
      try { await saveSettings(patch); process.send('saved'); }
      catch (error) { process.send(error.stack); }
    });
    process.send('ready');`;
  const workers = [0, 1].map(() => spawn(process.execPath, ['--input-type=module','-e',code],
    { stdio: ['ignore','ignore','inherit','ipc'], windowsHide:true }));
  try {
    await Promise.all(workers.map(worker => once(worker, 'message')));
    for (let i = 0; i < 100; i++) {
      const replies = workers.map(worker => once(worker, 'message'));
      workers[0].send({ savedIds: ['id-' + i] });
      workers[1].send({ activeThemeId: 'theme-' + i });
      assert.deepEqual((await Promise.all(replies)).map(([reply]) => reply), ['saved', 'saved']);
      const settings = await loadSettings();
      assert.deepEqual(settings.savedIds, ['id-' + i]);
      assert.equal(settings.activeThemeId, 'theme-' + i);
    }
  } finally {
    await Promise.all(workers.map(async worker => {
      if (worker.exitCode !== null) return;
      const stopped = once(worker, 'exit');
      worker.disconnect();
      await stopped;
    }));
  }
});

test('favorite changes merge under lock and remove aliases without dropping other selections', async t => {
  await isolated(t);
  const initial = await saveSettings({ savedIds: ['prior', 'alias'] });
  await call('settings_set', { favoriteChange: { add: ['new'] } });
  await call('settings_set', { favoriteChange: { remove: ['alias','new'] } });
  assert.deepEqual((await loadSettings()).savedIds, ['prior']);
  await assert.rejects(call('settings_set', { expectedRevision: initial.settingsRevision, savedIds: [] }), /其他窗口/);
  await assert.rejects(call('settings_set', { favoriteChange: { add: [''] } }), /收藏/);
});

test('same pinned commit requires intact program files before skipping a restore', async t => {
  const root = await isolated(t);
  const dir = path.join(root, '.gemini', 'config', 'skills', 'sample');
  const item = { id:'sample', type:'skill', installDirName:'sample', repoUrl:'https://github.com/example/mono',
    subdir:'skills/sample', branch:'main', commitSha:'b'.repeat(40) };
  const record = { ...item, targetPath:dir, source:{ ...item, installedCommitSha:item.commitSha } };
  const plan = async () => {
    await saveInstalledState({ records: { sample:record } });
    return dryRunImportManifest({ items:[item] });
  };
  await fs.mkdir(dir, { recursive:true });
  assert.equal((await plan()).toUpdate.length, 1);
  const script = path.join(dir, 'user-script.js');
  await fs.writeFile(script, 'local edits');
  assert.equal((await plan()).needsSourceConfirmation.length, 1);
  record.source.installedCommitSha = 'c'.repeat(40);
  assert.equal((await plan()).needsSourceConfirmation.length, 1);
  record.source.installedCommitSha = item.commitSha;
  await fs.unlink(script);
  const entry = path.join(dir, 'SKILL.md');
  await fs.writeFile(entry, '# sample');
  assert.equal((await plan()).needsSourceConfirmation.length, 1);
  await fs.writeFile(path.join(dir,'config.json'), '{}');
  record.packageInventory = await marketUpdatePackageInventory(dir);
  await fs.writeFile(path.join(dir,'config.json'), '{"custom":true}');
  assert.equal((await plan()).skipped.length, 1);
  await fs.writeFile(entry, '# changed');
  assert.equal((await plan()).needsSourceConfirmation.length, 1);
  await fs.unlink(entry);
  assert.equal((await plan()).toUpdate.length, 1);
});

async function checkCatalog(t) {
  const root = await isolated(t);
  const paths = await ensureMarketDirs();
  const versions = [
    ['older', '2.9.2', '2.9.1'], ['preview', '2.9.2', '3.0.0-rc.1'],
    ['upgrade','v1.0.0-beta.2','1.0.0-beta.10'], ['same','1.0.0+build','1.0.0+other'],
    ['local','local','main'], ['unbound','1.0.0','2.0.0'], ['changed','1.2.3','1.2.3']
  ];
  const records = {};
  const items = versions.map(([id,installedVersion,version]) => {
    const repoUrl = 'https://github.com/example/' + id;
    records[id] = { id, type:'plugin', installDirName:id, targetPath:path.join(root,id),
      lastScanRisk:'low', adoptedAt:'2026-01-01T00:00:00Z', source:{ type:'catalog-adopted',
        catalogId:id, binding:id === 'unbound' ? '' : 'confirmed', repoUrl, branch:'main',
        installedVersion, installedCommitSha:id === 'changed' ? 'a'.repeat(40) : '' } };
    return { id, type:'plugin', name:id, category:'workflow', riskHint:'low', sourceFormat:'antigravity', status:'active',
      displayName:{'zh-CN':id,en:id}, summary:{'zh-CN':id,en:id}, platforms:['windows'], repo:{owner:'example', name:id, url:repoUrl, defaultBranch:'main'},
      latest:{version, commitSha:'b'.repeat(40)} };
  });
  const catalog = { schemaVersion:'1.0.0', generatedAt:new Date().toISOString(), itemCount:items.length, items };
  await atomicWriteJson(paths.catalogCacheFile, catalog);
  await atomicWriteJson(paths.catalogMetaFile, { catalogUrl:(await loadSettings()).catalogUrl,
    sha256:createHash('sha256').update(JSON.stringify(catalog)).digest('hex'), syncedAt:catalog.generatedAt });
  await saveInstalledState({ records });
  return checkUpdates({fetchImpl:null});
}

test('offline update direction distinguishes downgrade, prerelease, build metadata and changed revision', async t => {
  const result = await checkCatalog(t);
  assert.deepEqual(result.batchPlan.safeIds, ['upgrade']);
  assert.deepEqual(result.updates.map(item => [item.id,item.direction]), [
    ['preview','prerelease'], ['upgrade','upgrade'], ['changed','revision']
  ]);
  assert.deepEqual(result.coverage.filter(item => item.status === 'local-newer').map(item => item.id), ['older']);
});

test('update coverage distinguishes unconfirmed sources and missing evidence from current installs', async t => {
  const result = await checkCatalog(t);
  assert.equal(result.coverage?.length, 7);
  assert.equal(result.coverage.find(x => x.id === 'local').status, 'unavailable');
  assert.equal(result.coverage.find(x => x.id === 'unbound').status, 'unconfirmed');
  assert.equal(result.coverage.find(x => x.id === 'same').status, 'current');
  assert.equal(result.checkedCount, 6);
});

test('install transaction requires explicit review before downgrade or switching to preview', async t => {
  await isolated(t);
  const prepare = version => installPrepare({ source:'https://github.com/example/direction', fetchImpl:null,
    archiveBuffer:createTarGzBuffer([{path:'repo/plugin.json',content:JSON.stringify({name:'direction', version})}]) });
  const first = await prepare('2.9.2');
  await installCommit({ jobId:first.jobId });
  for (const [version,direction] of [['2.9.1','downgrade'],['3.0.0-rc.1','prerelease']]) {
    const next = await prepare(version);
    assert.equal(next.updateComparison.direction, direction);
    assert.equal(next.updateComparison.requiresManualReview, true);
    await assert.rejects(installCommit({jobId:next.jobId}), /安全体检确认更新/);
  }
});

test('a partial retry retains other outcomes and does not postpone scheduled full checks', async t => {
  await checkCatalog(t);
  await saveSettings({autoCheckUpdates:true});
  const scheduler = createUpdateScheduler();
  await scheduler.checkUpdates({fetchImpl:null});
  const before = await scheduler.getStatus();
  const { records } = await loadInstalledState();
  records.upgrade.source.installedVersion = '1.0.0-beta.10';
  await saveInstalledState({ records });
  await scheduler.checkUpdates({fetchImpl:null,ids:['upgrade']});
  const after = await scheduler.getStatus();
  assert.equal(after.lastResult.coverage.length, 7);
  assert.equal(after.lastResult.coverage.find(row => row.id === 'upgrade').status, 'current');
  assert.equal(after.lastResult.updates.length, 2);
  assert.equal(after.nextCheckAt, before.nextCheckAt);
  assert.equal(after.lastSuccessAt, before.lastSuccessAt);
});

test('multiple explicit source selections are validated together before saving any binding', async t => {
  await checkCatalog(t);
  const home = process.env.AGY_MARKET_HOME_OVERRIDE;
  const records = {};
  for (const id of ['upgrade','same']) {
    const targetPath = path.join(home,'.gemini','config','plugins',id);
    await fs.mkdir(targetPath,{recursive:true});
    await fs.writeFile(path.join(targetPath,'plugin.json'), JSON.stringify({
      name:id, repository:'https://github.com/example/' + id, version:'1.0.0'
    }));
    records[id] = { id, targetPath, installDirName:id, type:'plugin', source:{type:'local-adopted'} };
  }
  await saveInstalledState({records});
  const items = await listInstalledExtensions();
  const selections = items.map(item => ({ id:item.id, installationFingerprint:item.installationFingerprint,
    ...item.suggestedSource }));
  assert.equal(selections.length,2);
  assert.ok(selections.every(source => source.branch === 'main'));
  await assert.rejects(call('adopt_installed', { confirmedSources:[selections[0], {...selections[1],branch:'other'}] }), /来源/);
  assert.deepEqual((await loadInstalledState()).records, records);
  const selected = selections[0];
  await assert.rejects(call('adopt_installed', { ids:[selected.id],
    confirmedSource:{ ...selected, installationFingerprint:'stale' } }), /来源/);
  const result = await call('adopt_installed', { confirmedSources:selections });
  assert.equal(result.confirmedIds.length,2);
  assert.ok(Object.values((await loadInstalledState()).records).every(r => r.source.binding === 'confirmed'));
  await assert.rejects(call('adopt_installed', { confirmedSources:selections }), /来源/);
});

test('a diverged or behind branch cannot be promoted by a greater manifest version', () => {
  const versions = ['1.0.0','2.0.0','a'.repeat(40),'b'.repeat(40)];
  assert.equal(updateDirection(...versions,'diverged'), 'diverged');
  assert.equal(updateDirection(...versions,'behind'), 'downgrade');
  assert.equal(updateDirection(...versions,'ahead'), 'upgrade');
  assert.equal(updateDirection(...versions,undefined), 'unknown');
});

test('an older preview cannot overwrite a newer package installed since the scan', async t => {
  await isolated(t);
  const prepare = version => installPrepare({ source:'https://github.com/example/stale', fetchImpl:null,
    archiveBuffer:createTarGzBuffer([{path:'repo/plugin.json',content:JSON.stringify({name:'stale', version})}]) });
  await installCommit({jobId:(await prepare('1.0.0')).jobId});
  const previous = await prepare('1.1.0');
  await installCommit({jobId:(await prepare('2.0.0')).jobId});
  await assert.rejects(installCommit({jobId:previous.jobId}), /重新扫描/);
  const manifest = JSON.parse(await fs.readFile(path.join(previous.targetPath,'plugin.json')));
  assert.equal(manifest.version, '2.0.0');
});

test('resaving identical Gist fields does not lose concurrent changes or block unrelated settings', async t => {
  await isolated(t);
  const initial = await saveSettings({ gistId: 'abc' });
  await saveSettings({ gistId: 'def' });
  await saveSettings({ gistId: 'def', activeThemeId: 'night' }, { expectedRevision: initial.settingsRevision });
  await assert.rejects(saveSettings({ gistId: 'abc' }, { expectedRevision: initial.settingsRevision }), /其他窗口/);
  assert.equal((await loadSettings()).activeThemeId, 'night');
});

test('restoring a skipped update preserves the safe queue and rechecks legacy directions', async t => {
  await checkCatalog(t);
  const scheduler = createUpdateScheduler();
  const result = await scheduler.checkUpdates({ fetchImpl: null });
  const { id, targetKey } = result.updates.find(item => item.id === 'upgrade');
  await setUpdateSkipped({ id, targetKey, skip: true });
  assert.deepEqual((await scheduler.getStatus()).lastResult.batchPlan.safeIds, []);
  await setUpdateSkipped({ id, targetKey, skip: false });
  assert.deepEqual((await scheduler.getStatus()).lastResult.batchPlan.safeIds, ['upgrade']);
  const file = path.join((await ensureMarketDirs()).root, 'update-schedule.json');
  const state = JSON.parse(await fs.readFile(file, 'utf8'));
  const old = state.lastResult.updates.find(item => item.id === id);
  old.latestVersion = '0.2.1';
  delete old.direction;
  delete old.directionReview;
  await atomicWriteJson(file, state);
  assert.deepEqual((await scheduler.getStatus()).lastResult.batchPlan.safeIds, []);
});

test('full check failure keeps all affected sources visible for retry', async t => {
  await checkCatalog(t);
  const scheduler = createUpdateScheduler();
  await scheduler.checkUpdates({ fetchImpl: null });
  const paths = await ensureMarketDirs();
  await fs.writeFile(paths.updateResultsFile, '{');
  await assert.rejects(scheduler.checkUpdates({ fetchImpl: null }));
  const { lastResult } = await scheduler.getStatus();
  assert.equal(lastResult.failedCount, 6);
  assert.deepEqual(lastResult.failedChecks.map(row => row.id).sort(),
    lastResult.coverage.filter(row => row.status === 'failed').map(row => row.id).sort());
});

test('alphanumeric prerelease identifiers and nonstandard versions do not bypass downgrade review', () => {
  const history = ['a'.repeat(40), 'b'.repeat(40), 'ahead'];
  assert.equal(updateDirection('2.9.2-01x','2.9.1-01x', ...history), 'downgrade');
  assert.equal(updateDirection('2.9.2-01','2.9.1-01', ...history), 'unknown');
  assert.equal(updateDirection('', '', ...history), 'upgrade');
});

test('interrupted retry is scoped to its original selections across restarts', async t => {
  await checkCatalog(t);
  await saveSettings({ autoCheckUpdates:true });
  await createUpdateScheduler().checkUpdates({ fetchImpl:null });
  const file = path.join((await ensureMarketDirs()).root,'update-schedule.json');
  const saved = JSON.parse(await fs.readFile(file,'utf8'));
  saved.attempt = { id:'interrupted', ids:['preview'], startedAt:saved.lastAttemptAt, source:'manual' };
  await atomicWriteJson(file, saved);
  await createUpdateScheduler().refresh();
  const after = await createUpdateScheduler().getStatus();
  assert.deepEqual(after.lastResult.failedChecks.map(row => row.id), ['preview']);
  assert.deepEqual(after.lastResult.batchPlan.safeIds, ['upgrade']);
  assert.equal(after.nextCheckAt, saved.nextCheckAt);
});

test('update rate limit survives local checks and blocks a premature network retry', async t => {
  await checkCatalog(t);
  const file = (await ensureMarketDirs()).updateResultsFile;
  const saved = JSON.parse(await fs.readFile(file,'utf8'));
  saved.retryAt = new Date(Date.now() + 120000).toISOString();
  await atomicWriteJson(file, saved);
  await checkUpdates({fetchImpl:null});
  assert.equal(JSON.parse(await fs.readFile(file,'utf8')).retryAt, saved.retryAt);
  const result = await checkUpdates({ids:['changed']});
  assert.equal(result.failedChecks[0].retryAt, saved.retryAt);
  assert.equal(result.failedChecks[0].stage, 'rate-limit');
});

test('stale form fields merge independently while repeated Gist edits keep a separate baseline', async t => {
  await isolated(t);
  const first = await call('settings_set', { gistId:'aa', webdavUser:'one' });
  const second = await call('settings_set', { gistId:'bb', expectedRevision:first.settingsRevision });
  await call('settings_set', { webdavUser:'two', expectedRevision:first.settingsRevision });
  const last = await call('settings_set', { gistId:'cc', expectedRevision:first.settingsRevision,
    expectedFieldRevisions:{gistId:second.settingsRevision} });
  assert.equal(last.gistId,'cc');
  assert.equal(last.webdavUser,'two');
  await assert.rejects(call('settings_set', {webdavUser:'three',expectedRevision:first.settingsRevision}), /其他窗口/);
});

test('export summary separates pinned sources from extensions requiring confirmation', async t => {
  await checkCatalog(t);
  const summary = await call('backup_export', { summaryOnly:true });
  assert.equal(summary.itemCount, 7);
  assert.equal(summary.pinnedCount, 1);
  assert.equal(summary.unconfirmedCount, 6);
});

test('direct batch plans reject downgrades and unknown versions without a direction flag', async t => {
  await isolated(t);
  const plan = await call('updates_batch_plan', { updates: [
    { id:'older', currentVersion:'2.9.2', latestVersion:'2.9.1', directionReview:false },
    { id:'preview', currentVersion:'2.0.0', latestVersion:'3.0.0-rc.1' },
    { id:'unknown', currentVersion:'main', latestVersion:'feature' },
    { id:'known', currentVersion:'2.9.1', latestVersion:'2.9.2' }
  ] });
  assert.deepEqual(plan.safeQueue.map(item => item.id), ['known']);
});
