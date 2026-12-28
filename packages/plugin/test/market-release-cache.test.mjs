import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { checkOfficialMarketRelease } from '../server/market-release.mjs';
import { createZipBuffer } from '../server/tar.mjs';
import { startReleaseService } from './release-http.mjs';
import { generateManifest, preparePublication } from '../../../scripts/release-channels.mjs';
import { buildHostFixture } from '../../../scripts/acceptance/build-host-fixture.mjs';

const feed = 'https://github.com/YunzhouLi-hub/agy-market/releases/latest/download/latest.json';
const api = 'https://api.github.com/repos/YunzhouLi-hub/agy-market/releases?per_page=20';
const checksum = feed.replace('latest.json', 'sha256sums.txt');
const raw = 'https://raw.githubusercontent.com/YunzhouLi-hub/agy-market/release-channel/latest.json';

async function setup(t) {
  const service = await startReleaseService(t);
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-release-check-'));
  const old = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    if (old === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = old;
    await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const manifestPath = path.join(home, 'plugin.json');
  await fs.writeFile(manifestPath, JSON.stringify({ version: '1.0.0' }));
  const check = (automatic, requireAvailable = false) =>
    checkOfficialMarketRelease({ automatic, requireAvailable, manifestPath, fetchImpl: service.fetchImpl });
  const publish = version => service.routes.set(feed, {
    body: JSON.stringify(generateManifest({}, version, Buffer.from(version), '', ''))
  });
  return { ...service, home, check, publish, cache: path.join(home, '.agy-market', 'market-release.json') };
}

async function packagedMarket(t) {
  const service = await setup(t);
  const dist = path.join(service.home, '.gemini', 'config', 'plugins');
  const root = path.join(dist, 'agy-market');
  await fs.cp(new URL('../../shared/src/', import.meta.url), path.join(dist, 'shared', 'src'), { recursive: true });
  await fs.cp(new URL('../server/', import.meta.url), path.join(root, 'server'), { recursive: true });
  await fs.writeFile(path.join(root, 'plugin.json'), JSON.stringify({
    name: 'agy-market', version: '1.0.0', repository: 'https://github.com/YunzhouLi-hub/agy-market'
  }));
  await preparePublication(dist, 'v1.0.0', {}, 'configure');
  const moduleUrl = pathToFileURL(path.join(root, 'server', 'market-release.mjs')).href;
  const market = await import(moduleUrl);
  const check = (automatic, requireAvailable = false, signal) =>
    market.checkOfficialMarketRelease({ automatic, requireAvailable, signal, fetchImpl: service.fetchImpl });
  const publishApi = version => service.routes.set(api, { body: JSON.stringify([{
    tag_name: 'v' + version, draft: false, prerelease: false,
    assets: [{ name: 'agy-market-v' + version + '.zip' }, { name: 'sha256sums.txt' }]
  }]) });
  return { ...service, check, publishApi, updater: () => import(new URL('./market-self-update.mjs', moduleUrl)) };
}

test('recovered but stale manifests cannot hide an already confirmed newer release', async t => {
  const { check, publish, routes, publishApi, requests } = await packagedMarket(t);
  publish('1.1.0');
  publishApi('1.2.0');
  routes.set(checksum, { body: 'a'.repeat(64) + '  agy-market-v1.2.0.zip' });
  assert.equal((await check(false)).latestVersion, '1.2.0');
  routes.set(raw, routes.get(feed));
  requests.length = 0;
  assert.equal((await check(undefined, true)).latestVersion, '1.2.0');
  assert.ok(requests.includes(api) && requests.includes(checksum));
});

test('only a strictly newer official release supersedes conflicting unsigned manifests', async t => {
  const { check, publish, routes, publishApi } = await packagedMarket(t);
  publish('1.1.0');
  routes.set(raw, { body: JSON.stringify(generateManifest({}, '1.1.0', Buffer.from('different'), '', '')) });
  publishApi('1.1.0');
  assert.equal((await check(false)).issues[0].code, 'conflicting-manifests');
  publishApi('1.2.0');
  assert.equal((await check(undefined, true)).latestVersion, '1.2.0');
});

for (const source of ['manifest', 'latest checksum', 'API and latest checksum']) {
  test('a tagged checksum conflicting with ' + source + ' blocks download and persists until reverified', async t => {
    const { routes, requests, publish, check, updater, fetchImpl, publishApi } = await packagedMarket(t);
    const { stageMarketSelfUpdate } = await updater();
    const tagged = checksum.replace('latest/download', 'download/v1.1.0');
    const filename = '  agy-market-v1.1.0.zip';
    const digest = 'a'.repeat(64);
    if (source === 'manifest') {
      publish('1.1.0');
      routes.set(raw, routes.get(feed));
    } else {
      if (source.startsWith('API')) publishApi('1.1.0');
      routes.set(checksum, { body: digest + filename });
    }
    const selected = await check(false);
    assert.equal(selected.latestVersion, '1.1.0');
    routes.set(tagged, { body: 'b'.repeat(64) + filename });
    await assert.rejects(stageMarketSelfUpdate({ expectedVersion: '1.1.0' }, { fetchImpl }), { code: 'conflicting-manifests' });
    assert.ok(!requests.some(url => url.endsWith('.zip')));
    requests.length = 0;
    const failed = await check(true);
    assert.deepEqual(requests, []);
    assert.equal(failed.status, 'unavailable');
    assert.equal(failed.lastKnownUpdate, '1.1.0');
    assert.equal(failed.issues[0].code, 'conflicting-manifests');
    assert.ok(failed.nextCheckAt - failed.checkedAt <= 300000);
    routes.delete(tagged);
    assert.equal((await check(false)).status, 'unavailable');
    routes.set(tagged, { body: (selected.manifest?.sha256 || digest) + filename });
    assert.equal((await check(false)).status, 'update-available');
  });
}

for (const source of ['API', 'latest checksum']) {
  test('tag conflict probes the official ' + source + ' even when both manifests still agree', async t => {
    const { routes, requests, publish, publishApi, check, updater, fetchImpl } = await packagedMarket(t);
    const { stageMarketSelfUpdate } = await updater();
    const tagged = checksum.replace('latest/download', 'download/v1.1.0');
    publish('1.1.0');
    routes.set(raw, routes.get(feed));
    routes.set(tagged, { body: 'b'.repeat(64) + '  agy-market-v1.1.0.zip' });
    await check(false);
    await assert.rejects(stageMarketSelfUpdate({ expectedVersion: '1.1.0' }, { fetchImpl }), { code: 'conflicting-manifests' });
    publishApi('1.1.0');
    assert.equal((await check(false)).issues[0].code, 'conflicting-manifests');
    if (source === 'API') publishApi('1.2.0');
    else routes.set(checksum, { body: 'c'.repeat(64) + '  agy-market-v1.2.0.zip' });
    requests.length = 0;
    const recovered = await check(false);
    assert.equal(recovered.latestVersion, '1.2.0');
    assert.equal(recovered.status, 'update-available');
    assert.ok(requests.includes(api) && requests.includes(checksum));
    assert.ok(!requests.includes(tagged));
    assert.deepEqual(await check(true), recovered);
  });
}

test('tag cooldown survives an outage of all release sources and only blocks the affected version', async t => {
  const { routes, requests, publish, check, updater, fetchImpl } = await packagedMarket(t);
  const { stageMarketSelfUpdate } = await updater();
  const tagged = checksum.replace('latest/download', 'download/v1.1.0');
  const stage = () => stageMarketSelfUpdate({ expectedVersion: '1.1.0' }, { fetchImpl });
  publish('1.1.0');
  routes.set(raw, routes.get(feed));
  routes.set(tagged, { status: 429, headers: { 'retry-after': '90' } });
  await check(false);
  await assert.rejects(stage, /rate-limit/);
  const initial = await check(true);
  routes.delete(feed);
  routes.delete(raw);
  const outage = await check(false);
  assert.equal(outage.status, 'unavailable');
  assert.deepEqual(outage.issues?.find(i => i.source === 'GitHub (tag)'), initial.issues[0]);
  assert.equal(outage.nextCheckAt, initial.nextCheckAt);
  publish('1.1.0');
  routes.set(raw, routes.get(feed));
  assert.equal((await check(false)).status, 'unavailable');
  await assert.rejects(stage, /rate-limit/);
  assert.equal(requests.filter(url => url === tagged).length, 1);
  publish('1.2.0');
  routes.set(raw, routes.get(feed));
  const newer = await check(false);
  assert.equal(newer.latestVersion, '1.2.0');
  assert.deepEqual(newer.issues, []);
});

test('a rate-limited tagged checksum stays unavailable through manual rechecks until its retry deadline', async t => {
  const { routes, requests, publish, check, updater, fetchImpl } = await packagedMarket(t);
  const { stageMarketSelfUpdate } = await updater();
  const tagged = checksum.replace('latest/download', 'download/v1.1.0');
  publish('1.1.0');
  routes.set(raw, routes.get(feed));
  routes.set(tagged, { status: 429, headers: { 'retry-after': '90' } });
  await check(false);
  await assert.rejects(stageMarketSelfUpdate({ expectedVersion: '1.1.0' }, { fetchImpl }), /rate-limit/);
  const initial = await check(true);
  assert.equal(initial.status, 'unavailable');
  const retry = await check(false);
  assert.equal(retry.status, 'unavailable');
  assert.equal(retry.issues[0].retryAt, initial.issues[0].retryAt);
  assert.equal(requests.filter(url => url === tagged).length, 1);
  assert.ok(!requests.some(url => url.endsWith('.zip')));
});

test('failed checks retain the confirmed digest when only the API and tag recover', async t => {
  const { routes, requests, check, publishApi, updater, fetchImpl } = await packagedMarket(t);
  const { stageMarketSelfUpdate } = await updater();
  const tagged = checksum.replace('latest/download', 'download/v1.1.0');
  const filename = '  agy-market-v1.1.0.zip';
  const stage = () => stageMarketSelfUpdate({ expectedVersion: '1.1.0' }, { fetchImpl });
  publishApi('1.1.0');
  routes.set(checksum, { body: 'a'.repeat(64) + filename });
  assert.equal((await check(false)).sha256, 'a'.repeat(64));
  routes.set(tagged, { status: 503 });
  await assert.rejects(stage, /503/);
  routes.delete(checksum);
  assert.equal((await check(false)).status, 'unavailable');
  routes.set(tagged, { body: 'b'.repeat(64) + filename });
  await assert.rejects(stage, { code: 'conflicting-manifests' });
  assert.ok(!requests.some(url => url.endsWith('.zip')));
  assert.equal((await check(true)).issues[0].code, 'conflicting-manifests');
  routes.set(tagged, { body: 'a'.repeat(64) + filename });
  assert.equal((await check(false)).status, 'unavailable');
  routes.set(checksum, routes.get(tagged));
  assert.equal((await check(false)).status, 'update-available');
});

test('a failed ZIP check preserves the tagged digest through API-only retries', async t => {
  const { routes, requests, check, publishApi, updater, fetchImpl } = await packagedMarket(t);
  const { stageMarketSelfUpdate } = await updater();
  const tagged = checksum.replace('latest/download', 'download/v1.1.0');
  const file = 'agy-market-v1.1.0.zip';
  const archive = tagged.replace('sha256sums.txt', file);
  const stage = () => stageMarketSelfUpdate({ expectedVersion: '1.1.0' }, { fetchImpl });
  publishApi('1.1.0');
  routes.set(tagged, { body: 'a'.repeat(64) + '  ' + file });
  routes.set(archive, { body: createZipBuffer([{ path: 'agy-market/plugin.json', content: '{}' }]) });
  await assert.rejects(stage, { code: 'invalid-zip-sha256' });
  assert.equal((await check(true)).status, 'unavailable');
  assert.equal((await check(false)).sha256, 'a'.repeat(64));
  routes.set(tagged, { body: 'b'.repeat(64) + '  ' + file });
  await assert.rejects(stage, { code: 'conflicting-manifests' });
  assert.equal((await check(true)).issues[0].code, 'conflicting-manifests');
  assert.equal(requests.filter(url => url === archive).length, 1);
  routes.set(tagged, { body: 'a'.repeat(64) + '  ' + file });
  assert.equal((await check(false)).status, 'update-available');
});

for (const change of ['conflict', 'different digest', 'new version', 'unavailable', 'same digest']) {
  test('recheck during ZIP download before queuing: ' + change, async t => {
    const { home, routes, fetchImpl } = await setup(t);
    const fixture = await buildHostFixture(path.join(home, 'host'));
    process.env.AGY_MARKET_HOME_OVERRIDE = fixture.home;
    await preparePublication(path.dirname(fixture.runningRoot), 'v' + fixture.initialVersion, {}, 'configure');
    const server = pathToFileURL(path.join(fixture.runningRoot, 'server', 'market-release.mjs'));
    const { checkOfficialMarketRelease: check } = await import(server);
    const { stageMarketSelfUpdate, cancelMarketSelfUpdate, getMarketUpdateStatus } =
      await import(new URL('./market-self-update.mjs', server));
    const expectedVersion = fixture.targetVersion;
    const file = 'agy-market-v' + expectedVersion + '.zip';
    const zip = await fs.readFile(path.join(fixture.output, 'release', file));
    const manifest = generateManifest({}, expectedVersion, zip, '', '');
    const tagged = checksum.replace('latest/download', 'download/v' + expectedVersion);
    routes.set(tagged, { body: manifest.sha256 + '  ' + file });
    routes.set(feed, { body: JSON.stringify(manifest) });
    routes.set(raw, routes.get(feed));
    let started;
    const downloading = new Promise(resolve => { started = resolve; });
    routes.set(tagged.replace('sha256sums.txt', file), response => started(response));
    const job = stageMarketSelfUpdate({ expectedVersion }, { fetchImpl });
    const response = await Promise.race([downloading, job]);
    if (change === 'conflict' || change === 'different digest') {
      routes.set(raw, { body: JSON.stringify({ ...manifest, sha256: 'b'.repeat(64) }) });
    }
    if (change === 'different digest') routes.set(feed, routes.get(raw));
    if (change === 'new version') {
      routes.set(feed, { body: JSON.stringify(generateManifest({}, '99.0.0', zip, '', '')) });
      routes.set(raw, routes.get(feed));
    }
    if (change === 'unavailable') {
      routes.delete(feed);
      routes.delete(raw);
    }
    const checked = await check({ fetchImpl });
    response.end(zip);
    const result = await job.catch(error => ({ status: 'rejected', error }));
    if (result.status === 'queued') await cancelMarketSelfUpdate({ jobId: result.jobId });
    if (change === 'same digest') {
      assert.equal(result.status, 'queued');
      return;
    }
    assert.equal(result.status, 'rejected');
    assert.equal((await getMarketUpdateStatus()).status, 'failed');
    if (change === 'conflict') {
      assert.equal(checked.issues[0].code, 'conflicting-manifests');
      assert.equal(result.error.code, 'conflicting-manifests');
    } else {
      assert.equal(result.error.code, 'release-changed');
    }
    assert.deepEqual(await check({ automatic: true, fetchImpl }), checked);
  });
}

test('install cannot discard the last confirmed checksum when latest goes offline', async t => {
  const { routes, requests, publishApi, check, updater, fetchImpl } = await packagedMarket(t);
  const { stageMarketSelfUpdate } = await updater();
  const filename = '  agy-market-v1.1.0.zip';
  publishApi('1.1.0');
  routes.set(checksum, { body: 'a'.repeat(64) + filename });
  assert.equal((await check(false)).sha256, 'a'.repeat(64));
  routes.delete(checksum);
  routes.set(checksum.replace('latest/download', 'download/v1.1.0'), { body: 'b'.repeat(64) + filename });
  await assert.rejects(stageMarketSelfUpdate({ expectedVersion: '1.1.0' }, { fetchImpl }), { code: 'conflicting-manifests' });
  assert.ok(!requests.some(url => url.endsWith('.zip')));
  assert.equal((await check(true)).status, 'unavailable');
});

test('a partial manifest ahead of the installed version still checks for a newer official release', async t => {
  const { routes, requests, check, publishApi } = await packagedMarket(t);
  routes.set(raw, { body: JSON.stringify(generateManifest({}, '1.1.0', Buffer.from('raw'), '', '')) });
  routes.set(feed, { status: 429, headers: { 'retry-after': '90' } });
  publishApi('1.3.0');
  routes.set(checksum, { body: 'a'.repeat(64) + '  agy-market-v1.2.0.zip' });
  const result = await check(false);
  assert.equal(result.latestVersion, '1.3.0');
  assert.equal(result.manifest, undefined);
  assert.equal((await check(undefined, true)).latestVersion, '1.3.0');
  assert.equal(requests.filter(url => url === feed).length, 1);
  assert.equal(requests.filter(url => url === checksum).length, 2);
});

test('without manifests an older API response cannot hide a newer official checksum', async t => {
  const { routes, check, publishApi } = await packagedMarket(t);
  publishApi('1.0.0');
  routes.set(checksum, { body: 'b'.repeat(64) + '  agy-market-v1.2.0.zip' });
  const result = await check(true);
  assert.equal(result.status, 'update-available');
  assert.equal(result.latestVersion, '1.2.0');
  assert.equal(result.source, 'release-checksum');
});

test('different manifest versions trigger verification even when both endpoints respond', async t => {
  const { routes, publish, check, publishApi } = await packagedMarket(t);
  publish('1.1.0');
  routes.set(raw, routes.get(feed));
  publish('1.2.0');
  publishApi('1.3.0');
  assert.equal((await check(false)).latestVersion, '1.3.0');
});

test('a conflicting checksum must agree before the same release can be installed', async t => {
  const { routes, publish, check } = await packagedMarket(t);
  publish('1.1.0');
  const filename = '  agy-market-v1.1.0.zip';
  routes.set(checksum, { body: 'a'.repeat(64) + filename });
  const failed = await check(false);
  assert.equal(failed.status, 'unavailable');
  assert.ok(failed.issues[0].sources.includes('release-checksum'));
  routes.set(raw, routes.get(feed));
  routes.delete(checksum);
  await assert.rejects(check(undefined, true), { code: 'conflicting-manifests' });
  routes.set(checksum, { body: JSON.parse(routes.get(feed).body).sha256 + filename });
  assert.equal((await check(undefined, true)).latestVersion, '1.1.0');
});

test('installation conflicts replace cached success until matching manifests are verified', async t => {
  const { routes, requests, publish, check, updater, fetchImpl } = await packagedMarket(t);
  const { stageMarketSelfUpdate } = await updater();
  publish('1.1.0');
  routes.set(raw, routes.get(feed));
  assert.equal((await check(false)).status, 'update-available');
  assert.deepEqual(requests.sort(), [feed, raw].sort());
  routes.set(raw, { body: JSON.stringify(generateManifest({}, '1.1.0', Buffer.from('different'), '', '')) });
  await assert.rejects(stageMarketSelfUpdate({ expectedVersion: '1.1.0' }, { fetchImpl }), /conflicting-manifests/);
  assert.ok(!requests.some(url => url.endsWith('.zip')));
  requests.length = 0;
  const failed = await check(true);
  assert.equal(failed.status, 'unavailable');
  assert.equal(failed.lastKnownUpdate, '1.1.0');
  assert.equal(failed.issues[0].code, 'conflicting-manifests');
  assert.ok(failed.nextCheckAt - failed.checkedAt <= 300000);
  assert.deepEqual(requests, []);
  routes.delete(raw);
  await assert.rejects(check(undefined, true), /conflicting-manifests/);
  routes.set(raw, routes.get(feed));
  const recovered = await check(false);
  assert.equal(recovered.status, 'update-available');
  assert.deepEqual(recovered.issues, []);
  assert.deepEqual(await check(true), recovered);
});

test('cancelling a real installation does not cancel concurrent version checks', async t => {
  const { check, routes, publish, updater, fetchImpl } = await packagedMarket(t);
  const { stageMarketSelfUpdate, getMarketUpdateStatus, cancelMarketSelfUpdate } = await updater();
  publish('1.1.0');
  routes.set(raw, routes.get(feed));
  let started;
  const waiting = new Promise(resolve => { started = resolve; });
  routes.set(feed, () => started());
  const job = stageMarketSelfUpdate({ expectedVersion: '1.1.0' }, { fetchImpl });
  await Promise.race([waiting, job]);
  const { jobId } = await getMarketUpdateStatus();
  routes.set(feed, routes.get(raw));
  const checks = Promise.allSettled([check(false), check(true)]);
  await delay(60);
  const [cancelled, results] = await Promise.all([cancelMarketSelfUpdate({ jobId }), checks]);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal((await job).status, 'cancelled');
  for (const result of results) {
    assert.equal(result.status, 'fulfilled', result.reason?.message);
    assert.equal(result.value.latestVersion, '1.1.0');
  }
});

test('an installation waiting on a manual check can cancel before the response arrives', async t => {
  const { check, routes, publish, requests } = await packagedMarket(t);
  publish('1.1.0');
  const manifest = routes.get(feed);
  routes.set(raw, manifest);
  let started;
  const waiting = new Promise(resolve => { started = resolve; });
  routes.set(feed, response => started(response));
  const owner = check(false);
  const response = await waiting;
  const controller = new AbortController();
  const waiter = check(false, true, controller.signal).catch(error => error);
  await delay(60);
  controller.abort(new Error('cancel installation'));
  const result = await Promise.race([waiter, delay(1000, null, { ref: false })]);
  response.end(manifest.body);
  assert.equal((await owner).latestVersion, '1.1.0');
  assert.equal(result, controller.signal.reason);
  assert.equal(requests.filter(url => url === feed).length, 1);
});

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
  assert.deepEqual(requests.slice(0, 3), [feed, feed, feed]);
  assert.deepEqual(requests.slice(3).sort(), [api, checksum].sort());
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
