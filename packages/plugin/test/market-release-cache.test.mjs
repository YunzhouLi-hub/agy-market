import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { checkOfficialMarketRelease } from '../server/market-release.mjs';
import { startReleaseService } from './release-http.mjs';
import { generateManifest, preparePublication } from '../../../scripts/release-channels.mjs';

const feed = 'https://github.com/YunzhouLi-hub/agy-market/releases/latest/download/latest.json';
const api = 'https://api.github.com/repos/YunzhouLi-hub/agy-market/releases?per_page=20';
const checksum = feed.replace('latest.json', 'sha256sums.txt');
const raw = 'https://raw.githubusercontent.com/YunzhouLi-hub/agy-market/release-channel/latest.json';

async function setup(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-release-check-'));
  const old = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    if (old === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = old;
    await fs.rm(home, { recursive: true, force: true });
  });
  const manifestPath = path.join(home, 'plugin.json');
  await fs.writeFile(manifestPath, JSON.stringify({ version: '1.0.0' }));
  const service = await startReleaseService(t);
  const check = (automatic, requireAvailable = false) =>
    checkOfficialMarketRelease({ automatic, requireAvailable, manifestPath, fetchImpl: service.fetchImpl });
  const publish = version => service.routes.set(feed, {
    body: JSON.stringify(generateManifest({}, version, Buffer.from(version), '', ''))
  });
  return { ...service, home, check, publish, cache: path.join(home, '.agy-market', 'market-release.json') };
}

async function packagedMarket(t) {
  const service = await setup(t);
  const root = path.join(service.home, 'agy-market');
  await fs.cp(new URL('../../shared/src/', import.meta.url), path.join(service.home, 'shared', 'src'), { recursive: true });
  await fs.cp(new URL('../server/', import.meta.url), path.join(root, 'server'), { recursive: true });
  await fs.copyFile(path.join(service.home, 'plugin.json'), path.join(root, 'plugin.json'));
  await preparePublication(service.home, 'v1.0.0', {}, 'configure');
  const moduleUrl = pathToFileURL(path.join(root, 'server', 'market-release.mjs')).href;
  const market = await import(moduleUrl);
  const check = automatic => market.checkOfficialMarketRelease({ automatic, fetchImpl: service.fetchImpl });
  return { ...service, check };
}

test('a stale Raw manifest with a rate-limited release checks the official API and checksum', async t => {
  const { routes, requests, check } = await packagedMarket(t);
  routes.set(raw, { body: JSON.stringify(generateManifest({}, '1.0.0', Buffer.from('old'), '', '')) });
  routes.set(feed, { status: 429, headers: { 'retry-after': '90' } });
  routes.set(api, { body: JSON.stringify([{ tag_name: 'v1.1.0', draft: false, prerelease: false,
    assets: [{ name: 'agy-market-v1.1.0.zip' }, { name: 'sha256sums.txt' }] }]) });
  const result = await check(false);
  assert.equal(result.latestVersion, '1.1.0');
  assert.equal(result.status, 'update-available');
  assert.equal(result.manifest, undefined);
  assert.ok(requests.includes(api));
  assert.equal(result.issues[0].code, 'rate-limit');
  assert.equal(result.nextCheckAt, Date.parse(result.issues[0].retryAt) + 1000);
  routes.set(checksum, { body: 'a'.repeat(64) + '  agy-market-v1.2.0.zip' });
  routes.set(api, { status: 403 });
  const newer = await check(false);
  assert.equal(newer.latestVersion, '1.2.0');
  assert.equal(newer.source, 'release-checksum');
  assert.equal(newer.apiIssue.code, 'HTTP 403');
  routes.delete(checksum);
  const unavailable = await check(false);
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.lastKnownUpdate, '1.2.0');
  assert.equal(unavailable.issues[0].code, 'release-regression');
  assert.equal(unavailable.issues[0].observedVersion, '1.0.0');
});

test('a partial stale manifest cannot claim up-to-date when both official checks fail', async t => {
  const { routes, check } = await packagedMarket(t);
  routes.set(raw, { body: JSON.stringify(generateManifest({}, '1.0.0', Buffer.from('old'), '', '')) });
  const result = await check(true);
  assert.equal(result.status, 'unavailable');
  assert.equal(result.apiIssue.code, 'HTTP 404');
  assert.equal(result.assetIssue.code, 'HTTP 404');
  assert.ok(result.nextCheckAt - result.checkedAt <= 300000);
});

test('install revalidation persists newer releases and failed regressions before returning', async t => {
  const { check, publish, requests } = await setup(t);
  publish('1.1.0');
  await check(false);
  publish('1.2.0');
  const fresh = await check(undefined, true);
  assert.equal(fresh.latestVersion, '1.2.0');
  assert.equal((await check(true)).latestVersion, '1.2.0');
  publish('1.1.0');
  await assert.rejects(check(undefined, true), /release-regression/);
  const failed = await check(true);
  assert.equal(failed.status, 'unavailable');
  assert.equal(failed.lastKnownUpdate, '1.2.0');
  assert.equal(failed.issues[0].code, 'release-regression');
  assert.deepEqual(requests, [feed, feed, feed]);
});

test('install revalidation waits for an ongoing check and independently confirms its target', async t => {
  const { check, routes, requests, publish } = await setup(t);
  let started;
  const firstRequest = new Promise(resolve => { started = resolve; });
  routes.set(feed, response => started(response));
  const manual = check(false);
  const response = await Promise.race([firstRequest, manual]);
  publish('1.2.0');
  const install = check(undefined, true);
  response.end(JSON.stringify(generateManifest({}, '1.1.0', Buffer.from('earlier'), '', '')));
  const [original, confirmed] = await Promise.all([manual, install]);
  assert.equal(original.latestVersion, '1.1.0');
  assert.equal(confirmed.latestVersion, '1.2.0');
  assert.deepEqual(await check(true), confirmed);
  assert.deepEqual(requests, [feed, feed]);
});

test('automatic retry skips each still limited endpoint and keeps its original deadline', async t => {
  const { routes, requests, check } = await packagedMarket(t);
  for (const [url, seconds] of [[feed, 1], [raw, 90], [api, 120], [checksum, 60]]) {
    routes.set(url, { status: 429, headers: { 'retry-after': String(seconds) } });
  }
  const first = await check(true);
  routes.set(feed, { status: 404 });
  await delay(first.nextCheckAt - Date.now() + 30);
  requests.length = 0;
  const second = await check(true);
  assert.deepEqual(requests, [feed]);
  assert.equal(second.issues.find(i => i.source === 'GitHub Raw').retryAt, first.issues.find(i => i.source === 'GitHub Raw').retryAt);
  assert.deepEqual(second.apiIssue, first.apiIssue);
  assert.deepEqual(second.assetIssue, first.assetIssue);
  assert.equal(second.nextCheckAt, Date.parse(first.assetIssue.retryAt) + 1000);
});

test('manual checks never reuse a concurrent cache hit, and simultaneous checks share a network request', async t => {
  const { check, publish, requests } = await setup(t);
  publish('1.0.0');
  await check(true);
  publish('1.1.0');
  assert.equal((await check(true)).latestVersion, '1.0.0');
  const [, manual, another] = await Promise.all([check(true), check(false), check(false)]);
  assert.equal(manual.latestVersion, '1.1.0');
  assert.deepEqual(manual, another);
  assert.deepEqual(requests, [feed, feed]);
});

test('an older channel result cannot clear a known update or authorize installation', async t => {
  const { check, publish } = await setup(t);
  publish('1.10.0');
  await check(false);
  for (const version of ['1.0.0', '1.9.0']) {
    publish(version);
    const stale = await check(false);
    assert.equal(stale.status, 'unavailable');
    assert.equal(stale.lastKnownUpdate, '1.10.0');
    assert.equal(stale.issues[0].code, 'release-regression');
    assert.equal(stale.issues[0].observedVersion, version);
    assert.ok(stale.nextCheckAt <= Date.now() + 300000);
    assert.deepEqual(await check(true), stale);
    await assert.rejects(check(undefined, true), /release-regression/);
  }
  publish('1.10.0');
  assert.equal((await check(false)).status, 'update-available');
});

test('bad JSON and malformed cache entries are reported and replaced, filesystem errors propagate', async t => {
  const { check, publish, cache } = await setup(t);
  publish('1.0.1');
  await check(false);
  const saved = JSON.parse(await fs.readFile(cache, 'utf8'));
  for (const [automatic, broken] of [[true, '{"bad":'], [false, JSON.stringify({ ...saved, result: { ...saved.result, latestVersion: 'broken' } })]]) {
    await fs.writeFile(cache, broken);
    const result = await check(automatic);
    assert.equal(result.latestVersion, '1.0.1');
    assert.equal(result.cacheIssue.code, 'invalid-release-cache');
    assert.deepEqual(await check(true), result);
    assert.equal((await check(false)).cacheIssue, undefined);
    assert.equal(JSON.parse(await fs.readFile(cache, 'utf8')).result.latestVersion, '1.0.1');
  }
  await fs.unlink(cache);
  await fs.mkdir(cache);
  await assert.rejects(check(false), { code: 'EISDIR' });
});

test('rate limits preserve the earliest manifest or checksum retry time', async t => {
  const { routes, check } = await setup(t);
  for (const [url, seconds] of [[feed, 30], [api, 120], [checksum, 60]]) {
    routes.set(url, { status: 429, headers: { 'retry-after': String(seconds) } });
  }
  const result = await check(false);
  assert.equal(result.status, 'unavailable');
  assert.equal(result.issues[0].code, 'rate-limit');
  assert.equal(result.nextCheckAt, Date.parse(result.issues[0].retryAt) + 1000);
  assert.ok(result.nextCheckAt < Date.parse(result.assetIssue.retryAt));
});
