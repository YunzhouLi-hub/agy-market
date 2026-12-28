import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { checkOfficialMarketRelease } from '../server/market-release.mjs';
import { startReleaseService } from './release-http.mjs';
import { generateManifest } from '../../../scripts/release-channels.mjs';

const feed = 'https://github.com/YunzhouLi-hub/agy-market/releases/latest/download/latest.json';
const api = 'https://api.github.com/repos/YunzhouLi-hub/agy-market/releases?per_page=20';
const checksum = feed.replace('latest.json', 'sha256sums.txt');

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
  return { ...service, check, publish, cache: path.join(home, '.agy-market', 'market-release.json') };
}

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
