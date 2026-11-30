import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fetchWithFallback } from '../server/network.mjs';

const direct = { routeOrder: ['direct'] };
const mirrors = { routeOrder: ['mirror', 'direct'], mirrors: ['https://mirror.example/'] };

test('authenticated GitHub requests use the official HTTPS origin regardless of route preferences', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return new Response('{}');
  };
  const headers = { authorization: 'Bearer test-only' };
  const url = 'https://api.github.com/repos/example/project';
  await fetchWithFallback(url, { expect: 'json', headers, settings: mirrors, fetchImpl });
  assert.deepEqual(calls.map(({ url }) => url), [url]);
  assert.equal(calls[0].options.redirect, 'manual');
  await assert.rejects(
    fetchWithFallback('https://mirror.example/metadata', { headers, settings: mirrors, fetchImpl }),
    { code: 'UNSAFE_OUTBOUND_URL' }
  );
  assert.equal(calls.length, 1);
});

test('public transport rejects non-public destinations before reading a response', async () => {
  let requests = 0;
  const fetchImpl = async () => {
    requests += 1;
    return new Response('fixture');
  };
  for (const host of ['localhost', '10.0.0.7', '[::1]', '[::ffff:127.0.0.1]']) {
    await assert.rejects(
      fetchWithFallback(`https://${host}/`, { settings: mirrors, fetchImpl }),
      { code: 'UNSAFE_OUTBOUND_URL' }
    );
  }
  assert.equal(requests, 0);
});

test('the native transport blocks non-public DNS answers before opening a socket', async (t) => {
  t.mock.method(dns, 'lookup', async () => [{ address: '192.168.0.12', family: 4 }]);
  const get = t.mock.method(https, 'get', () => assert.fail('blocked DNS answer must not reach HTTPS'));
  await assert.rejects(
    fetchWithFallback('https://assets.example/icon.png', { directOnly: true, fetchImpl: globalThis.fetch }),
    { code: 'UNSAFE_OUTBOUND_URL' }
  );
  assert.equal(get.mock.callCount(), 0);
});

test('the native transport pins the prevalidated DNS answers and retains the TLS hostname', async (t) => {
  const addresses = [{ address: '93.184.216.34', family: 4 }, { address: '2606:4700::1111', family: 6 }];
  const lookup = t.mock.method(dns, 'lookup', async () => addresses);
  t.mock.method(https, 'get', (url, options, callback) => {
    assert.equal(url.hostname, 'assets.example');
    assert.equal(options.agent, false);
    options.lookup(url.hostname, { all: true }, (error, pinned) => {
      assert.ifError(error);
      assert.deepEqual(pinned, addresses);
    });
    const response = Readable.from([Buffer.from('fixture')]);
    response.statusCode = 200;
    response.headers = {};
    callback(response);
    return new EventEmitter();
  });
  const response = await fetchWithFallback('https://assets.example/icon.png', { directOnly: true });
  assert.equal(response.data, 'fixture');
  assert.equal(lookup.mock.callCount(), 1);
});

test('direct requests preserve HTTP status and follow only explicitly permitted HTTPS redirects', async () => {
  const origin = 'https://catalog.example';
  const release = 'https://release.example';
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url === `${origin}/index`) return Response.redirect(`${release}/catalog`);
    if (url === `${release}/catalog`) return new Response('{}');
    return new Response(null, { status: 404 });
  };
  const options = { directOnly: true, settings: mirrors, fetchImpl };
  await assert.rejects(fetchWithFallback(`${origin}/index`, options), { code: 'UNSAFE_OUTBOUND_URL' });
  assert.deepEqual(calls, [`${origin}/index`]);
  await fetchWithFallback(`${origin}/index`, { ...options, redirectOrigins: [release] });
  assert.deepEqual(calls.slice(1), [`${origin}/index`, `${release}/catalog`]);
  await assert.rejects(fetchWithFallback(`${origin}/missing`, options), { httpStatus: 404 });
});

test('fallback routes block a redirect to a non-public destination', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return Response.redirect('http://localhost/');
  };
  const url = 'https://assets.example/icon.png';
  await assert.rejects(fetchWithFallback(url, { settings: direct, fetchImpl }), { code: 'UNSAFE_OUTBOUND_URL' });
  assert.deepEqual(calls, [url]);
});

test('public transport stops reading when the streamed body exceeds its limit', async () => {
  let aborted = false;
  let pullCount = 0;
  const stream = new ReadableStream({
    pull(controller) {
      pullCount += 1;
      controller.enqueue(new Uint8Array(4));
      if (pullCount === 8) controller.close();
    },
    cancel() { aborted = true; }
  });
  await assert.rejects(
    fetchWithFallback('https://assets.example/icon.png', {
      settings: direct,
      fetchImpl: async () => new Response(stream),
      directOnly: true,
      maxBytes: 5
    }),
    /Response exceeds maximum size/
  );
  assert.equal(aborted, true);
  assert.ok(pullCount < 5);
});
