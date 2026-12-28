import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { buildHostFixture } from '../../../scripts/acceptance/build-host-fixture.mjs';
import { channelConfig, generateManifest, preparePublication } from '../../../scripts/release-channels.mjs';
import { readReleaseManifest, releaseChannels, selectRelease, verifyReleaseZip } from '../server/release-channels.mjs';
import { createZipBuffer, createTarGzBuffer } from '../server/tar.mjs';
import { startReleaseService } from './release-http.mjs';

function keys() {
  const pair = generateKeyPairSync('ed25519');
  return {
    AGY_RELEASE_PUBLIC_KEY: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    AGY_RELEASE_PRIVATE_KEY: pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')
  };
}

test('release stage publishes the same signed archive for GitHub, npm and CDN and rejects mismatches', async t => {
  const dist = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-channels-'));
  t.after(() => fs.rm(dist, { recursive: true, force: true }));
  const env = { ...keys(), AGY_CDN_ORIGIN: 'https://updates.example.com', AGY_NPM_PACKAGE: '@owner/market' };
  const config = channelConfig(env);
  const stage = path.join(dist, 'agy-market');
  await fs.mkdir(path.join(stage, 'server'), { recursive: true });
  const plugin = JSON.stringify({ version: '1.2.3' });
  await fs.writeFile(path.join(stage, 'plugin.json'), plugin);
  await assert.rejects(preparePublication(dist, 'v1.2.4', env, 'configure'), /tag/);
  await preparePublication(dist, 'v1.2.3', env, 'configure');
  const module = await fs.readFile(path.join(stage, 'server', 'release-config.mjs'), 'utf8');
  assert.ok(module.includes(config.publicKey) && !module.includes(env.AGY_RELEASE_PRIVATE_KEY));
  const zip = createZipBuffer([{ path: 'agy-market/plugin.json', content: plugin }, { path: 'agy-market/server/release-config.mjs', content: module }]);
  const file = 'agy-market-v1.2.3.zip';
  await fs.writeFile(path.join(dist, file), zip);
  await fs.writeFile(path.join(dist, 'sha256sums.txt'), createHash('sha256').update(zip).digest('hex') + '  ' + file + '\n');
  await preparePublication(dist, 'v1.2.3', env, 'manifest');
  const latest = JSON.parse(await fs.readFile(path.join(dist, 'latest.json')));
  const npm = JSON.parse(await fs.readFile(path.join(dist, 'npm', 'package.json')));
  assert.deepEqual(npm.agyMarketRelease, readReleaseManifest(latest, config.publicKey));
  assert.deepEqual(verifyReleaseZip(await fs.readFile(path.join(dist, 'npm', file)), latest), zip);
  assert.throws(() => verifyReleaseZip(Buffer.alloc(zip.length), latest), /invalid-zip/);
  for (const change of [{ sha256: '0'.repeat(64) }, { signature: '' }, { notes: 'changed' }, { size: 1 }]) {
    assert.throws(() => readReleaseManifest({ ...latest, ...change }, config.publicKey), /invalid-signature/);
  }
  assert.throws(() => readReleaseManifest({ ...latest, filename: '../bundle.zip' }, config.publicKey), /invalid-manifest/);
  assert.throws(() => channelConfig({ AGY_NPM_PACKAGE: '@owner/market' }), /missing-release-key/);
  assert.throws(() => releaseChannels({ ...config, cdn: 'https://example.org/path' }), /invalid-cdn/);
  assert.throws(() => generateManifest(config, '1.2.3', zip, '', keys().AGY_RELEASE_PRIVATE_KEY), /mismatch/);
  const channels = releaseChannels(config);
  assert.equal(channels.find(c => c.id === 'npmmirror').file(latest), 'https://registry.npmmirror.com/@owner/market/-/market-1.2.3.tgz');
  assert.equal(channels.find(c => c.id === 'CDN').file(latest), env.AGY_CDN_ORIGIN + '/' + file);
  const newer = generateManifest(config, '1.10.0', zip, '', env.AGY_RELEASE_PRIVATE_KEY);
  assert.equal(selectRelease([{ manifest: latest }, { manifest: newer }]).latestVersion, '1.10.0');
  assert.throws(() => selectRelease([{ manifest: latest }, { manifest: { ...latest, sha256: '0'.repeat(64) } }]), /conflicting/);
  await fs.rename(path.join(dist, 'npm'), path.join(dist, 'first-publish'));
  await preparePublication(dist, 'v1.2.3', { ...env, AGY_RELEASE_PRIVATE_KEY: '' }, 'resume');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dist, 'npm', 'latest.json'))), latest);
  await fs.writeFile(path.join(dist, file), Buffer.alloc(zip.length));
  await assert.rejects(preparePublication(dist, 'v1.2.3', env, 'resume'), /invalid-zip-sha256/);
  const defaults = channelConfig({});
  assert.deepEqual(releaseChannels(defaults).map(route => route.id), ['GitHub Raw', 'GitHub']);
  assert.equal(generateManifest(defaults, '1.2.3', zip, '').signature, undefined);
});

for (const legacy of [false, true]) {
  test('signed background activation without an open page under ' + (legacy ? 'legacy' : 'current') + ' supervisor arguments',
    { timeout: 80000 }, t => verifyActivation(t, legacy));
}

async function verifyActivation(t, legacy) {
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-background-'));
  let stop;
  t.after(async () => {
    await stop?.();
    await fs.rm(output, { recursive: true, force: true });
  });
  const env = keys();
  const fixture = await buildHostFixture(output, { releasePublicKey: env.AGY_RELEASE_PUBLIC_KEY, npmPackage: '@agy-market/fixture' });
  const zip = await fs.readFile(path.join(output, 'release', 'agy-market-v0.1.19.zip'));
  const manifest = generateManifest(channelConfig(env), fixture.targetVersion, zip, 'release', env.AGY_RELEASE_PRIVATE_KEY);
  const settings = path.join(fixture.home, '.agy-market', 'settings.json');
  await fs.writeFile(settings, JSON.stringify({ ...JSON.parse(await fs.readFile(settings)), autoInstallMarketUpdates: true }));
  const control = path.join(output, 'control.json');
  const releaseModule = pathToFileURL(path.join(fixture.runningRoot, 'server', 'market-release.mjs')).href;
  if (!legacy) {
    const { routes, requests, origin } = await startReleaseService(t);
    const channels = releaseChannels({ publicKey: env.AGY_RELEASE_PUBLIC_KEY, npmPackage: '@agy-market/fixture' });
    for (const route of channels) {
      routes.set(route.url, { status: 429, headers: { 'retry-after': route.id === 'npm' ? '20' : '90' } });
    }
    const transport = new URL('./release-http.mjs', import.meta.url).href;
    const limitedProbe = () => promisify(execFile)(process.execPath, ['--input-type=module', '-e',
      `import {checkOfficialMarketRelease} from '${releaseModule}';
       import {releaseTransport} from '${transport}';
       console.log(JSON.stringify(await checkOfficialMarketRelease({automatic:false,fetchImpl:releaseTransport('${origin}')})))`
    ], { env: { ...process.env, AGY_MARKET_HOME_OVERRIDE: path.join(output, 'limited-home') }, windowsHide: true });
    const { stdout } = await limitedProbe();
    const limited = JSON.parse(stdout.trim().split('\n').at(-1));
    assert.equal(limited.status, 'unavailable');
    assert.deepEqual(requests.sort(), channels.map(route => route.url).sort());
    assert.ok(limited.issues.every(i => i.code === 'rate-limit'));
    assert.equal(limited.nextCheckAt, Date.parse(limited.issues.find(i => i.source === 'npm').retryAt) + 1000);
    requests.length = 0;
    const restarted = JSON.parse((await limitedProbe()).stdout.trim().split('\n').at(-1));
    assert.deepEqual(restarted.issues, limited.issues);
    assert.deepEqual(requests, []);
  }
  const probe = async automatic => {
    const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e',
      'import {checkOfficialMarketRelease} from ' + JSON.stringify(releaseModule) +
      '; console.log(JSON.stringify(await checkOfficialMarketRelease({ automatic: ' + automatic + ' })))'
    ], { env: { ...process.env, ...fixture.env }, windowsHide: true });
    return JSON.parse(result.stdout.trim().split('\n').at(-1));
  };
  const invalid = { ...manifest, signature: '' };
  await fs.writeFile(control, JSON.stringify({ extensionVersion: 1, releaseManifest: invalid, npmRelease: invalid }));
  const failed = await probe(false);
  assert.equal(failed.status, 'unavailable');
  assert.deepEqual(failed.issues.map(i => i.code), Array(3).fill('invalid-signature'));
  await fs.writeFile(control, JSON.stringify({ extensionVersion: 1, releaseManifest: invalid, npmRelease: manifest }));
  assert.deepEqual(await probe(true), failed);
  const refreshed = await probe(false);
  assert.equal(refreshed.source, 'npm');
  assert.equal(refreshed.latestVersion, fixture.targetVersion);
  assert.deepEqual(await probe(true), refreshed);
  if (!legacy) {
    const cacheFile = path.join(fixture.home, '.agy-market', 'market-release.json');
    const cache = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
    cache.result.manifest.notes = 'modified after signature verification';
    await fs.writeFile(cacheFile, JSON.stringify(cache));
    const repaired = await probe(true);
    assert.equal(repaired.cacheIssue.code, 'invalid-release-cache');
    assert.deepEqual(repaired.manifest, manifest);
    assert.deepEqual(await probe(true), repaired);
  }
  for (const host of ['registry.npmjs.org', 'registry.npmmirror.com']) {
    const content = host === 'registry.npmjs.org' ? Buffer.alloc(zip.length) : zip;
    const tar = createTarGzBuffer([{ path: 'package/' + manifest.filename, content }]);
    await fs.writeFile(path.join(output, 'release', host + '.tgz'), tar);
  }
  const args = legacy ? [...fixture.args, '--agy-market-runtime'] : fixture.args;
  const child = spawn(fixture.command, args, { env: { ...process.env, ...fixture.env }, windowsHide: true });
  const closed = once(child, 'close');
  let log = '', wire = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stdout.setEncoding('utf8').on('data', chunk => { wire += chunk; });
  stop = async () => {
    child.stdin.end();
    await closed;
  };
  const deadline = Date.now() + 60000;
  while (!wire.includes('notifications/resources/list_changed') && child.exitCode === null && Date.now() < deadline) {
    await delay(200);
  }
  assert.match(wire, /notifications\/resources\/list_changed/, log);
  assert.ok(!wire.includes('agy-market/activate'));
  assert.equal(JSON.parse(await fs.readFile(path.join(fixture.runningRoot, 'plugin.json'))).version, fixture.targetVersion);
  const trace = (await fs.readFile(path.join(output, 'trace.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(trace.filter(e => e.url?.endsWith('/latest.json')).length, legacy ? 3 : 4);
  assert.equal(trace.filter(e => e.url?.endsWith('.tgz')).length, 2);
  assert.match(log, /invalid-zip-sha256/);
  assert.match(log, /Verified signed release npmmirror/);
  assert.ok(!trace.some(e => e.authenticated || e.url?.includes('api.github.com') || e.event === 'blocked-network'));
  const saved = JSON.parse(await fs.readFile(path.join(fixture.home, '.agy-market', 'market-release.json')));
  assert.equal(saved.result.manifest.signature, manifest.signature);
}
