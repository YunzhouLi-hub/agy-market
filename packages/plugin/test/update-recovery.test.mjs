import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkUpdates } from '../server/updater.mjs';
import { createUpdateScheduler } from '../server/update-scheduler.mjs';
import { atomicWriteJson, ensureMarketDirs, loadSettings, saveInstalledState } from '../server/state.mjs';
import { installationFingerprint } from '../server/update-results.mjs';
import { updateTargetKey } from '../server/update-policy.mjs';
import { installPrepare } from '../server/installer.mjs';
import { githubQuota } from '../server/network.mjs';
import { listInstallTasks } from '../server/install-tasks.mjs';

async function profile(t) {
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-recovery-'));
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(home, { recursive:true, force:true });
  });
  return ensureMarketDirs();
}

function record(dir, id) {
  return { id, type:'plugin', installDirName:id, targetPath:path.join(dir,id), source:{ type:'local-adopted' } };
}

test('update inventory removes shared skills and market staging from fresh and saved checks', async t => {
  const paths = await profile(t);
  const records = {
    plugin:record(paths.geminiPluginsDir,'plugin'),
    skill:{ ...record(paths.agentsSkillsDir,'skill'), type:'skill' },
    temp:{ ...record(paths.geminiPluginsDir,'.agy-market-self-update'), id:'temp' }
  };
  await saveInstalledState({records});
  const scheduler = createUpdateScheduler();
  const result = await scheduler.checkUpdates({fetchImpl:null});
  assert.deepEqual(result.coverage.map(row=>row.id), ['plugin']);
  const file = path.join(paths.root,'update-schedule.json');
  const saved = JSON.parse(await fs.readFile(file));
  saved.lastResult.coverage = Object.values(records).map(r=>({
    id:r.id, status:'unconfirmed', installationFingerprint:installationFingerprint(r)
  }));
  await atomicWriteJson(file,saved);
  assert.deepEqual((await scheduler.getStatus()).lastResult.coverage.map(row=>row.id), ['plugin']);
});

test('legacy plugin uses the matching disk manifest without rewriting a branch as an installed commit', async t => {
  const paths = await profile(t);
  const demo = record(paths.geminiPluginsDir,'demo');
  const repoUrl = 'https://github.com/example/demo';
  demo.source = { type:'catalog', repoUrl, branch:'main', installedVersion:'main' };
  await fs.mkdir(demo.targetPath,{recursive:true});
  const manifest = path.join(demo.targetPath,'plugin.json');
  await atomicWriteJson(manifest,{name:'demo',version:'2.0.0',repository:repoUrl});
  await saveInstalledState({records:{demo}});
  const catalog = { schemaVersion:'1.0.0', generatedAt:new Date().toISOString(), itemCount:1, items:[
    { id:'demo',type:'plugin',name:'demo',category:'workflow',riskHint:'low',sourceFormat:'antigravity',status:'active',
      displayName:{'zh-CN':'demo',en:'demo'},summary:{'zh-CN':'demo',en:'demo'},platforms:['windows'],
      repo:{owner:'example',name:'demo',url:repoUrl,defaultBranch:'main'},latest:{version:'2.0.0',commitSha:''} }
  ] };
  await atomicWriteJson(paths.catalogCacheFile,catalog);
  await atomicWriteJson(paths.catalogMetaFile,{catalogUrl:(await loadSettings()).catalogUrl,
    syncedAt:catalog.generatedAt,sha256:createHash('sha256').update(JSON.stringify(catalog)).digest('hex')});
  assert.equal((await checkUpdates({fetchImpl:null})).coverage[0].status,'current');
  await atomicWriteJson(manifest,{name:'demo',version:'1.0.0',repository:'https://github.com/example/other'});
  const mismatch = await checkUpdates({fetchImpl:null});
  assert.equal(mismatch.coverage[0].status,'unavailable');
  assert.equal(mismatch.coverage[0].reason,'source-mismatch');
  assert.deepEqual(JSON.parse(await fs.readFile(paths.installedFile)).records.demo.source,demo.source);
});

async function pluginProfile(t, version, installedCommitSha = '') {
  const paths = await profile(t);
  const demo = record(paths.geminiPluginsDir, 'demo');
  const repoUrl = 'https://github.com/example/demo';
  demo.source = { type:'catalog', repoUrl, branch:'main', installedVersion:'1.0.0', installedCommitSha };
  await fs.mkdir(demo.targetPath, {recursive:true});
  const manifest = path.join(demo.targetPath, 'plugin.json');
  await atomicWriteJson(manifest, {name:'demo', repository:repoUrl, version});
  await saveInstalledState({records:{demo}});
  const generatedAt = new Date(Date.now()-180000).toISOString();
  const sha = 'a'.repeat(40);
  const catalog = {schemaVersion:'1.0.0', generatedAt, itemCount:1, items:[
    {id:'demo', type:'plugin', name:'demo', category:'workflow', riskHint:'low', sourceFormat:'antigravity', status:'active',
      displayName:{'zh-CN':'demo', en:'demo'}, summary:{'zh-CN':'demo', en:'demo'}, platforms:['windows'],
      repo:{owner:'example', name:'demo', url:repoUrl, defaultBranch:'main'}, latest:{version:'1.0.0', commitSha:sha},
      verifiedInstall:{commitSha:sha, checkedAt:generatedAt}}
  ]};
  await atomicWriteJson(paths.catalogCacheFile, catalog);
  await atomicWriteJson(paths.catalogMetaFile, {catalogUrl:(await loadSettings()).catalogUrl,
    syncedAt:generatedAt, sha256:createHash('sha256').update(JSON.stringify(catalog)).digest('hex')});
  return {paths, demo, manifest, repoUrl};
}

test('a scheduled check cannot erase a newer API update using an older verified catalog', async t => {
  const {paths, demo} = await pluginProfile(t, '1.0.0', 'a'.repeat(40));
  await checkUpdates({fetchImpl:null});
  const saved = JSON.parse(await fs.readFile(paths.updateResultsFile));
  const targetKey = updateTargetKey(demo.source, 'b'.repeat(40));
  delete saved.entries.demo.manifestFingerprint;
  saved.entries.demo.update = {id:'demo', targetKey, installationFingerprint:installationFingerprint(demo),
    source:'github-api', latestVersion:'bbbbbbb', currentVersion:'1.0.0', directionReview:true};
  saved.retryAt = new Date(Date.now()+600000).toISOString();
  await atomicWriteJson(paths.updateResultsFile, saved);
  const result = await checkUpdates({scheduled:true});
  assert.equal(result.failedChecks[0]?.retainedUpdate, true);
  assert.equal(result.updates[0].checkFailed, true);
  assert.deepEqual(result.batchPlan.safeIds, []);
  assert.equal(JSON.parse(await fs.readFile(paths.updateResultsFile)).entries.demo.update.targetKey, targetKey);
  assert.equal((await checkUpdates({scheduled:true, fetchImpl:null})).updates[0].targetKey, targetKey);
});

test('unreadable local metadata reports a validation error and blocks cached offers', async t => {
  const {paths, manifest} = await pluginProfile(t, '0.8.0');
  const scheduler = createUpdateScheduler();
  await scheduler.checkUpdates({fetchImpl:null});
  await fs.writeFile(manifest, '{broken');
  const status = await scheduler.getStatus();
  assert.equal(status.lastResult.failedChecks[0].stage, 'validation');
  assert.equal(status.notifications.length, 0);
  assert.deepEqual(status.lastResult.batchPlan.safeIds, []);
  const result = await scheduler.checkUpdates({fetchImpl:null});
  assert.equal(result.failedChecks[0].retainedUpdate, false);
  assert.equal(JSON.parse(await fs.readFile(paths.updateResultsFile)).entries.demo, undefined);
});

for (const change of ['version', 'repository']) {
  test('external plugin ' + change + ' change invalidates scheduled and retained updates', async t => {
    const {paths, manifest, repoUrl} = await pluginProfile(t, '0.8.0');
    const scheduler = createUpdateScheduler();
    const before = await scheduler.checkUpdates({fetchImpl:null});
    assert.deepEqual(before.batchPlan.safeIds, ['demo']);
    await atomicWriteJson(manifest, {name:'demo', version:change === 'version' ? '2.0.0' : '0.8.0',
      repository:change === 'repository' ? 'https://github.com/other/demo' : repoUrl});
    const changed = await createUpdateScheduler().getStatus();
    assert.deepEqual(changed.lastResult.batchPlan.safeIds, []);
    assert.equal(changed.notifications.length, 0);
    assert.equal(changed.lastResult.updates.length, 0);
    await assert.rejects(installPrepare({source:'demo', expectedUpdateTarget:before.updates[0].targetKey,
      archiveBuffer:Buffer.alloc(0)}), /AGY_UPDATE_TARGET_CHANGED/);
    const fresh = await scheduler.checkUpdates({fetchImpl:null});
    assert.equal(fresh.coverage[0].status, change === 'version' ? 'local-newer' : 'unavailable');
    const saved = JSON.parse(await fs.readFile(paths.updateResultsFile));
    assert.ok(!saved.entries.demo?.update);
  });
}

test('a recorded commit cannot mask a new local version or a different repository', async t => {
  const {manifest} = await pluginProfile(t, '2.0.0', 'a'.repeat(40));
  assert.equal((await checkUpdates({fetchImpl:null})).coverage[0].status, 'local-newer');
  await atomicWriteJson(manifest, {name:'demo', version:'1.0.0', repository:'https://github.com/other/demo'});
  assert.equal((await checkUpdates({fetchImpl:null})).coverage[0].reason, 'source-mismatch');
});

test('missing native version uses a matching package version then a recorded version', async t => {
  const {demo, repoUrl} = await pluginProfile(t);
  const pkg = path.join(demo.targetPath, 'package.json');
  assert.equal((await checkUpdates({fetchImpl:null})).coverage[0].status, 'current');
  await atomicWriteJson(pkg, {version:'1.1.0', repository:{url:repoUrl}});
  assert.equal((await checkUpdates({fetchImpl:null})).coverage[0].status, 'local-newer');
  await atomicWriteJson(pkg, {version:'1.1.0', repository:'https://github.com/other/demo'});
  assert.equal((await checkUpdates({fetchImpl:null})).coverage[0].reason, 'source-mismatch');
});

test('scheduler drops old quota and retry deadline when adding, replacing or clearing a token', async t => {
  const {paths} = await pluginProfile(t, '1.0.0', 'a'.repeat(40));
  const resetAt = new Date(Date.now()+600000).toISOString();
  const scheduler = createUpdateScheduler();
  for (const githubToken of ['profile-one', 'profile-two', '']) {
    await checkUpdates({fetchImpl:null});
    const saved = JSON.parse(await fs.readFile(paths.updateResultsFile));
    await atomicWriteJson(paths.updateResultsFile, {...saved, retryAt:resetAt, quota:{limit:60, remaining:0, resetAt}});
    await scheduler.checkUpdates();
    assert.equal((await scheduler.getStatus()).lastResult.failedChecks[0].retryAt, resetAt);
    await atomicWriteJson(paths.settingsFile, {githubToken});
    for (const status of [await scheduler.getStatus(), await scheduler.refresh(), await createUpdateScheduler().getStatus()]) {
      assert.equal(status.lastResult.githubQuota, undefined);
      assert.equal(status.lastResult.failedChecks[0].retryAt, undefined);
      assert.doesNotMatch(JSON.stringify(status), /profile-one|profile-two|quotaScope/);
    }
  }
});

test('expired GitHub limit retries only affected records after restart and preserves full schedule', async t => {
  const paths = await profile(t);
  const records = { one:record(paths.geminiPluginsDir,'one'), two:record(paths.geminiPluginsDir,'two') };
  for (const r of Object.values(records)) r.source = {type:'catalog',installedVersion:'main'};
  await saveInstalledState({records});
  await atomicWriteJson(paths.settingsFile,{autoCheckUpdates:true,updateCheckIntervalHours:6});
  const scheduler = createUpdateScheduler();
  await scheduler.checkUpdates({fetchImpl:null});
  const file = path.join(paths.root,'update-schedule.json');
  const saved = JSON.parse(await fs.readFile(file));
  const [one,two] = saved.lastResult.coverage;
  one.status = 'failed';
  two.status = 'current';
  saved.lastResult.failedCount = 1;
  const failure = {...one,error:'HTTP 403',stage:'rate-limit',retryAt:new Date(Date.now()+60000).toISOString()};
  saved.lastResult.failedChecks = [failure];
  await atomicWriteJson(file,saved);
  assert.equal((await createUpdateScheduler().runScheduled()).lastResult.failedCount,1);
  failure.retryAt = new Date(Date.now()-5000).toISOString();
  await atomicWriteJson(file,saved);
  const after = await createUpdateScheduler().runScheduled();
  assert.equal(after.lastResult.failedCount,0);
  assert.equal(after.lastResult.coverage.find(r=>r.id==='two').status,'current');
  assert.equal(after.nextCheckAt,saved.nextCheckAt);
  assert.equal(after.lastSuccessAt,saved.lastSuccessAt);
  await atomicWriteJson(paths.settingsFile,{autoCheckUpdates:false,updateCheckIntervalHours:6});
  await atomicWriteJson(file,saved);
  assert.equal((await createUpdateScheduler().runScheduled()).lastResult.failedCount,1);
});

test('GitHub quota uses the server reset timestamp and never guesses missing header values', () => {
  const headers = new Headers({'x-ratelimit-limit':'60','x-ratelimit-remaining':'0','x-ratelimit-reset':'1798509738'});
  assert.deepEqual(githubQuota(headers), {limit:60, remaining:0, resetAt:'2026-12-29T02:02:18.000Z'});
  headers.delete('x-ratelimit-remaining');
  assert.equal(githubQuota(headers), undefined);
});

test('changing GitHub credentials separates limits without exposing credentials in update results', async t => {
  const paths = await profile(t);
  const resetAt = new Date(Date.now()+60000).toISOString();
  await atomicWriteJson(paths.updateResultsFile,{version:1, entries:{}, retryAt:resetAt, quota:{limit:60,remaining:0,resetAt}});
  assert.equal((await checkUpdates({fetchImpl:null})).githubQuota.remaining,0);
  await atomicWriteJson(paths.settingsFile,{githubToken:'isolated-profile-only'});
  assert.equal((await checkUpdates({fetchImpl:null})).githubQuota,undefined);
  const saved = await fs.readFile(paths.updateResultsFile,'utf8');
  assert.doesNotMatch(saved,/isolated-profile-only|retryAt/);
});

test('install list keeps superseded failures in history and preserves failures for different targets', async t => {
  const paths = await profile(t);
  const dir = path.join(paths.root,'install-tasks');
  await fs.mkdir(dir,{recursive:true});
  const statuses = ['failed','installed','interrupted','failed','failed'];
  for (const [i,status] of statuses.entries()) {
    const createdAt = new Date(i*1000).toISOString();
    const options = {source:'example', expectedUpdateTarget:i===4 ? 'a'.repeat(64) : i===0 ? 'b'.repeat(64) : ''};
    await atomicWriteJson(path.join(dir,'task_'+i+'.json'),{format:1,taskId:'task_'+i,jobId:'job_'+i,
      status,options,createdAt,updatedAt:createdAt});
  }
  const { tasks } = await listInstallTasks();
  assert.deepEqual(tasks.filter(r=>r.historicalFailure).map(r=>r.taskId),['task_2','task_0']);
  assert.equal(tasks.length,5);
});
