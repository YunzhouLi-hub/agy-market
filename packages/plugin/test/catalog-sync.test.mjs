import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as market from '../server/catalog.mjs';
import { ensureMarketDirs, loadSettings, atomicWriteJson } from '../server/state.mjs';
import { withStateLease } from '../server/state-lease.mjs';

async function setup(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(),'agy-sync-'));
  const before = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    market.invalidateCatalogMemoryCache();
    if (before === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = before;
    await fs.rm(home,{recursive:true,force:true});
  });
  const paths = await ensureMarketDirs();
  const seed = await market.loadBundledSeedCatalog();
  async function cache(generatedAt) {
    const catalog = {...seed,generatedAt,itemCount:1,items:seed.items.slice(0,1)};
    await atomicWriteJson(paths.catalogCacheFile,catalog);
    await atomicWriteJson(paths.catalogMetaFile,{catalogUrl:(await loadSettings()).catalogUrl,
      syncedAt:new Date().toISOString(),sha256:createHash('sha256').update(JSON.stringify(catalog)).digest('hex')});
    return catalog;
  }
  return {paths, seed, cache};
}

test('a recent download cannot outrank a newer seed or replace a newer local snapshot', async t => {
  const {seed,cache} = await setup(t);
  const older = await cache(new Date(Date.parse(seed.generatedAt)-1000).toISOString());
  const local = await market.getCatalog({preferLocal:true});
  assert.equal(local.source,'bundled-seed');
  assert.throws(()=>market.validateRemoteSnapshot(older,local,true),/older/);
  assert.equal(market.validateRemoteSnapshot(older,local,false).itemCount,1);
  assert.throws(()=>market.validateRemoteSnapshot(older,{...local,source:'cache'},false),/older/);
});

test('并发读取复用同一份已校验目录，切换快照和清除缓存后重新读取', async t => {
  const {seed, cache} = await setup(t);
  const stamp = Date.parse(seed.generatedAt) + 1000;
  await cache(new Date(stamp).toISOString());
  const read = () => market.getCatalog({preferLocal:true});
  const [a, b, c] = await Promise.all([read(), read(), read()]);
  assert.equal(a.source, 'cache');
  assert.equal(a.catalog, b.catalog);
  assert.equal(a.catalog, c.catalog);
  await cache(new Date(stamp + 1000).toISOString());
  const next = await read();
  assert.notEqual(next.catalog, a.catalog);
  assert.equal(next.catalog.generatedAt, new Date(stamp + 1000).toISOString());
  market.invalidateCatalogMemoryCache();
  assert.notEqual((await read()).catalog, next.catalog);
});

test('a second window sees a newly committed cache without starting a new sync', async t => {
  const {cache} = await setup(t);
  await market.getCatalog({preferLocal:true});
  const newer = await cache(new Date().toISOString());
  const refreshed = await market.getCatalog({refreshIfStale:true});
  assert.equal(refreshed.catalog.generatedAt,newer.generatedAt);
  assert.equal(refreshed.source,'cache');
});

test('seed and cache damage report distinct errors and keep the usable snapshot', async t => {
  const {paths,cache} = await setup(t);
  await cache(new Date().toISOString());
  const file = paths.catalogCacheFile;
  await fs.writeFile(file,'{oops');
  const result = await market.getCatalog({preferLocal:true});
  assert.equal(result.source,'bundled-seed');
  assert.match(result.staleWarning,/JSON/);
  await assert.rejects(market.readBundledCandidates([file+'.missing',file]),/ENOENT.*JSON/);
  await fs.writeFile(file,'{}');
  await assert.rejects(market.readBundledCandidates([file]),/schema/);
});

test('an offline sync is shared, cooldown survives restart and manual retry is available', async t => {
  const {paths} = await setup(t);
  await atomicWriteJson(paths.settingsFile,{catalogUrl:'file:///no-catalog.json'});
  const [a,b] = await Promise.all([market.getCatalog({forceRefresh:true}),market.getCatalog({forceRefresh:true})]);
  assert.equal(a.refreshStatus,'failed');
  assert.equal(a.lastAttemptAt,b.lastAttemptAt);
  assert.ok(Date.parse(a.retryAt)>Date.now());
  market.invalidateCatalogMemoryCache();
  const next = await market.getCatalog({refreshIfStale:true});
  assert.equal(next.refreshStatus,'reused');
  assert.equal(next.lastAttemptAt,a.lastAttemptAt);
  assert.equal(next.staleWarning,a.staleWarning);
  assert.equal((await market.getCatalog({forceRefresh:true})).refreshStatus,'failed');
});

test('another process completing a sync while waiting for the lease prevents a second transfer', async t => {
  const {paths,cache} = await setup(t);
  await atomicWriteJson(paths.settingsFile,{catalogUrl:'file:///offline-only.json'});
  const moduleURL = new URL('../server/catalog.mjs',import.meta.url).href;
  const source = 'import { getCatalog } from ' + JSON.stringify(moduleURL) +
    '; const {source,refreshStatus}=await getCatalog({forceRefresh:true}); console.log(JSON.stringify({source,refreshStatus}));';
  let reading;
  await withStateLease('catalog-refresh',async () => {
    const events = fs.watch(paths.root,{signal:AbortSignal.timeout(10000)});
    reading = promisify(execFile)(process.execPath,['--input-type=module','--eval',source],{timeout:15000});
    for await (const event of events) {
      if (event.filename?.startsWith('.catalog-refresh-claim-')) break;
    }
    await cache(new Date().toISOString());
  },{root:paths.root});
  const res = JSON.parse((await reading).stdout);
  assert.equal(res.source,'cache');
  assert.equal(res.refreshStatus,'synced');
});

test('MCP exposes section coverage and queue counts without full verification history',async t=>{
  const {seed} = await setup(t);
  const catalog = {...seed,items:seed.items.slice(0,1),itemCount:1};
  const batch = {queues:{first:2,recheck:1,retry:1,review:0},backlog:4,reused:1,windows:2,oldestWaitMs:6000,
    history:[{private:'unused'}],sections:{plugins:{total:1,verified:0,net:0,verifiedNet:0}}};
  catalog.intake = {version:1,generatedAt:catalog.generatedAt,checked:1,accepted:0,rejected:1,reviewRequired:0,
    pending:2,deferred:0,verifiedTotal:0,batch};
  const presented = market.catalogIntakePresentation(catalog).intake.batch;
  assert.deepEqual(presented.queues,batch.queues);
  assert.deepEqual(presented.sections,batch.sections);
  assert.equal(presented.reused,1);
  assert.equal(presented.history,undefined);
});

test('invalid queue data is rejected before replacing a good catalog',async t=>{
  const {seed} = await setup(t);
  const intake = {version:1,generatedAt:seed.generatedAt,checked:0,accepted:0,rejected:0,reviewRequired:0,
    pending:2,deferred:0,verifiedTotal:0,batch:{queues:{first:2,recheck:1,retry:1,review:0},backlog:3}};
  const catalog = {...seed,items:seed.items.slice(0,1),itemCount:1,intake};
  assert.throws(()=>market.validateRemoteSnapshot(catalog,null,true),/Invalid intake queue counts/);
});

test('failed sync on another source preserves the previous verified cache and per-source cooldown', async t => {
  const {paths, seed, cache} = await setup(t);
  const original = (await loadSettings()).catalogUrl;
  const generatedAt = new Date(Date.parse(seed.generatedAt) + 60000).toISOString();
  await cache(generatedAt);
  const switchTo = async catalogUrl => {
    await atomicWriteJson(paths.settingsFile, {catalogUrl});
    market.invalidateCatalogMemoryCache();
  };
  await switchTo('file:///offline-source-b.json');
  const failure = await market.getCatalog({forceRefresh:true});
  assert.equal(failure.source, 'bundled-seed');
  assert.equal(failure.refreshStatus, 'failed');
  await switchTo('file:///offline-source-c.json');
  await market.getCatalog({forceRefresh:true});
  await switchTo(original);
  const restored = await market.getCatalog({preferLocal:true});
  assert.equal(restored.source, 'cache');
  assert.equal(restored.catalog.generatedAt, generatedAt);
  assert.equal(restored.staleWarning, '');
  assert.throws(() => market.validateRemoteSnapshot(seed, restored, true), /older/);
  await switchTo('file:///offline-source-b.json');
  const next = await market.getCatalog({refreshIfStale:true});
  assert.equal(next.refreshStatus, 'reused');
  assert.equal(next.retryAt, failure.retryAt);
  assert.equal(next.staleWarning, failure.staleWarning);
});
