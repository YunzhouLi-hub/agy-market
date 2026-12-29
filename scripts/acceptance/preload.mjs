// Test-only transport boundary. No production module is replaced or patched.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { syncBuiltinESMExports } from 'node:module';
import { CATALOG_URL, FIXTURE_REPO, TARGET_VERSION, extensionFixture } from './fixture-data.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const descriptorBytes = fs.readFileSync(path.join(root, 'fixture.json'));
const marker = fs.readFileSync(path.join(root, 'READY.sha256'), 'utf8').trim();
if (!/^[a-f0-9]{64}$/.test(marker) || createHash('sha256').update(descriptorBytes).digest('hex') !== marker) {
  throw new Error('Acceptance fixture is incomplete or its descriptor checksum changed');
}
const descriptor = JSON.parse(descriptorBytes);
if (descriptor.kind !== 'agy-isolated-host-acceptance-v1' || path.resolve(descriptor.output) !== root ||
    process.env.AGY_MARKET_HOME_OVERRIDE !== descriptor.home) throw new Error('Acceptance preload isolation descriptor mismatch');
const tracePath = path.join(root, 'trace.jsonl');
function trace(event, fields = {}) {
  const record = JSON.stringify({ at: new Date().toISOString(), event, pid: process.pid, ppid: process.ppid, ...fields }) + '\n';
  fs.appendFileSync(tracePath, record, { mode: 0o600 });
  process.stderr.write('[agy-acceptance] ' + record);
}
function blocked(kind, input) {
  const digest = createHash('sha256').update(String(input)).digest('hex');
  trace('blocked-network', { kind, inputSha256: digest });
  const error = new Error(`Acceptance fixture rejected unexpected ${kind} (sha256:${digest})`);
  error.code = 'AGY_ACCEPTANCE_NETWORK_BLOCKED';
  return error;
}
const version = JSON.parse(fs.readFileSync(path.join(descriptor.runningRoot, 'plugin.json'), 'utf8')).version;
const entryName = path.basename(process.argv[1] || 'evaluation');
const role = entryName === 'market-update-worker.mjs' ? 'worker' : process.argv.includes('--agy-market-runtime') ? 'runtime' : entryName === 'index.mjs' ? 'supervisor' : 'probe';
trace('process-start', { role, version });
process.on('exit', (code) => trace('process-exit', { role, version, code }));
const versions = [extensionFixture(1), extensionFixture(2)];
const official = 'https://github.com/YunzhouLi-hub/agy-market/releases/download/v' + TARGET_VERSION;
const assetName = `agy-market-v${TARGET_VERSION}.zip`;
const json = (value) => ({ bytes: Buffer.from(JSON.stringify(value)), type: 'application/json' });
function responseFor(input, method = 'GET', headers = {}) {
  const url = String(input);
  if (method !== 'GET') throw blocked('method', method);
  const control = JSON.parse(fs.readFileSync(path.join(root, 'control.json'), 'utf8'));
  if (![1, 2].includes(control.extensionVersion)) throw new Error('Invalid acceptance control.extensionVersion');
  const current = versions[control.extensionVersion - 1];
  const routes = new Map([
    [CATALOG_URL, () => json(current.catalog)],
    ['https://github.com/YunzhouLi-hub/agy-market/releases/latest/download/latest.json', () => control.releaseManifest
      ? json(control.releaseManifest) : { ...json({}), status: 404 }],
    [`https://api.github.com/repos/${FIXTURE_REPO}`, () => json({ default_branch: 'main', stargazers_count: 0, forks_count: 0, description: 'Isolated acceptance fixture', updated_at: '2026-12-08T00:00:00Z' })],
    [`https://api.github.com/repos/${FIXTURE_REPO}/commits/main`, () => json(current.commit)],
    ['https://api.github.com/repos/YunzhouLi-hub/agy-market/releases?per_page=20', () => json([{ tag_name: 'v' + TARGET_VERSION, draft: false, prerelease: false, assets: [{ name: assetName }, { name: 'sha256sums.txt' }] }])],
    [official + '/' + assetName, () => ({ bytes: fs.readFileSync(path.join(root, 'release', assetName)), type: 'application/zip' })],
    [official + '/sha256sums.txt', () => ({ bytes: fs.readFileSync(path.join(root, 'release', 'sha256sums.txt')), type: 'text/plain' })]
  ]);
  for (const fixture of versions) {
    const api = `https://api.github.com/repos/${FIXTURE_REPO}`;
    const sha = fixture.commit.sha;
    routes.set(`${api}/commits/${sha}`, () => json(fixture.commit));
    routes.set(`${api}/commits?sha=${sha}&per_page=10`, () => json([fixture.commit]));
    for (const tree of [fixture.root, fixture.tree]) {
      routes.set(`${api}/git/trees/${tree.sha}`, () => json({ sha: tree.sha, truncated: false, tree: tree.tree }));
      routes.set(`${api}/git/trees/${tree.sha}?recursive=1`, () => json({ sha: tree.sha, truncated: false, tree: tree.recursive }));
    }
    for (const [name, content] of Object.entries(fixture.files)) {
      if (control.unavailableDocument === `https://raw.githubusercontent.com/${FIXTURE_REPO}/${sha}/fixture/${name}`) {
        routes.set(`https://cdn.jsdelivr.net/gh/${FIXTURE_REPO}@${sha}/fixture/${name}`, () => ({ ...json({}), status: 404 }));
      }
      routes.set(`https://raw.githubusercontent.com/${FIXTURE_REPO}/${sha}/fixture/${name}`, () => ({ bytes: Buffer.from(content), type: name.endsWith('.png') ? 'image/png' : 'text/plain' }));
    }
  }
  for (const [name, content] of Object.entries(current.files)) routes.set(`https://raw.githubusercontent.com/${FIXTURE_REPO}/main/fixture/${name}`, () => ({ bytes: Buffer.from(content), type: name.endsWith('.png') ? 'image/png' : 'text/plain' }));
  for (const base of versions) for (const target of versions) {
    routes.set(`https://api.github.com/repos/${FIXTURE_REPO}/compare/${base.commit.sha}...${target.commit.sha}?per_page=10`, () => json({ base_commit: base.commit, status: base === target ? 'identical' : 'ahead', total_commits: base === target ? 0 : 1, commits: base === target ? [] : [target.commit] }));
  }
  routes.set('https://github.com/YunzhouLi-hub/agy-market/releases/latest/download/sha256sums.txt', () => ({
    type: 'text/plain', bytes: Buffer.from(''), status: 302, headers: { location: official + '/sha256sums.txt' }
  }));
  if (control.releaseMetadataEmpty) {
    routes.set('https://api.github.com/repos/YunzhouLi-hub/agy-market/releases?per_page=20', () => json([]));
  }
  if (control.releaseRateLimitSeconds) {
    routes.set('https://api.github.com/repos/YunzhouLi-hub/agy-market/releases?per_page=20', () => ({
      ...json({ message: 'API rate limit exceeded' }), status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.ceil(Date.now() / 1000) + control.releaseRateLimitSeconds) }
    }));
    if (control.invalidReleaseChecksum) {
      routes.set(official + '/sha256sums.txt', () => ({ type: 'text/plain', bytes: Buffer.from('invalid') }));
    }
  }
  if (control.npmRelease) {
    const name = '@agy-market/fixture';
    const manifest = control.npmRelease;
    for (const host of ['registry.npmjs.org', 'registry.npmmirror.com']) {
      routes.set('https://' + host + '/@agy-market%2ffixture/latest', () => json({
        name, version: TARGET_VERSION, agyMarketRelease: manifest
      }));
      routes.set('https://' + host + '/' + name + '/-/fixture-' + TARGET_VERSION + '.tgz', () => ({
        type: 'application/gzip', bytes: fs.readFileSync(path.join(root, 'release', host + '.tgz'))
      }));
    }
  }
  const route = routes.get(url);
  if (!route) throw blocked('URL', url);
  const response = control.unavailableDocument === url ? { ...json({}), status: 404 } : route();
  const authenticated = new Headers(headers).has('authorization');
  if (authenticated && new URL(url).origin !== 'https://api.github.com') throw blocked('credential destination', url);
  trace('fixture-request', { url, authenticated, extensionVersion: control.extensionVersion, status: response.status || 200, bytes: response.bytes.length });
  return response;
}

globalThis.fetch = async (input, options = {}) => {
  options.signal?.throwIfAborted();
  const result = responseFor(input instanceof Request ? input.url : input, options.method || (input instanceof Request ? input.method : 'GET'), options.headers);
  return new Response(result.bytes, { status: result.status || 200, headers: { 'content-type': result.type, 'content-length': String(result.bytes.length), ...result.headers } });
};
const allowedHosts = new Set(['api.github.com', 'github.com', 'raw.githubusercontent.com', 'cdn.jsdelivr.net', 'registry.npmjs.org', 'registry.npmmirror.com']);
dns.lookup = async (host, options = {}) => {
  if (!allowedHosts.has(host)) throw blocked('DNS host', host);
  return options.all ? [{ address: '140.82.112.3', family: 4 }] : { address: '140.82.112.3', family: 4 };
};
function request(input, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  options ||= {};
  const req = new EventEmitter();
  let ended = false;
  let destroyed = false;
  let body;
  req.destroy = (error) => { destroyed = true; body?.destroy(error); if (error) queueMicrotask(() => req.emit('error', error)); return req; };
  req.end = () => {
    if (ended) return req;
    ended = true;
    queueMicrotask(() => {
      if (destroyed) return;
      try {
        options.signal?.throwIfAborted();
        if (!(typeof input === 'string' || input instanceof URL)) throw blocked('request options', 'object form');
        const result = responseFor(input, options.method || 'GET', options.headers);
        body = Readable.from([result.bytes]);
        body.statusCode = result.status || 200;
        body.headers = { 'content-type': result.type, 'content-length': String(result.bytes.length), ...result.headers };
        callback?.(body);
        req.emit('response', body);
      } catch (error) { req.emit('error', error); }
    });
    return req;
  };
  options.signal?.addEventListener('abort', () => req.destroy(options.signal.reason), { once: true });
  return req;
}
http.request = https.request = request;
http.get = https.get = (...args) => request(...args).end();
net.connect = net.createConnection = tls.connect = () => { throw blocked('socket', 'direct socket'); };
net.Socket.prototype.connect = () => { throw blocked('socket', 'Socket.prototype.connect'); };
syncBuiltinESMExports();
