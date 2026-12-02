import assert from 'node:assert/strict';
import test from 'node:test';
import { tryDownloadPackageFiles } from '../server/github-package.mjs';
import { fetchWithFallback, resetCircuitBreakers } from '../server/network.mjs';

const rawReadme = 'https://raw.githubusercontent.com/example/plugin/main/README.md';
const rawMetadata = 'https://raw.githubusercontent.com/example/plugin/main/plugin.json';
const api = 'https://api.github.com/repos/example/plugin';
const mirror = 'https://mirror.example/';
const settings = { routeOrder: ['direct', 'mirror'], mirrors: [mirror] };
const connectionReset = () => Object.assign(new Error('socket disconnected'), { code: 'ECONNRESET' });

test('remembers a verified README route independently from other request types', async () => {
  resetCircuitBreakers();
  const attempts = [];
  const fetchImpl = async (url) => {
    attempts.push(url);
    if (url === rawReadme) return new Response('<html>Mirror error</html>', { headers: { 'Content-Type': 'text/html' } });
    if (url === rawMetadata) return Response.json({ ok: true });
    return new Response('# Plugin');
  };
  const first = await fetchWithFallback(rawReadme, { settings, fetchImpl });
  assert.equal(first.data, '# Plugin');
  assert.equal(first.sourceKey, 'mirror:' + mirror);
  attempts.length = 0;
  assert.equal((await fetchWithFallback(rawReadme, { settings, fetchImpl })).data, '# Plugin');
  assert.deepEqual(attempts, [mirror + rawReadme]);
  await fetchWithFallback(rawMetadata, { expect: 'json', settings, fetchImpl });
  assert.equal(attempts.at(-1), rawMetadata);
});

test('recovers a route when every candidate was cooling down', async () => {
  resetCircuitBreakers();
  const url = 'https://github.com/example/plugin';
  let online = false;
  const fetchImpl = async () => {
    if (!online) throw connectionReset();
    return new Response('online');
  };
  for (let i = 0; i < 3; i++) {
    await assert.rejects(fetchWithFallback(url, { settings, fetchImpl }), /socket disconnected/);
  }
  online = true;
  assert.equal((await fetchWithFallback(url, { settings, fetchImpl })).data, 'online');
});

test('retries a transient authenticated request on the official origin only', async () => {
  resetCircuitBreakers();
  const attempts = [];
  const result = await fetchWithFallback(api, {
    expect: 'json', settings, headers: { Authorization: 'Bearer fixture' },
    fetchImpl: async (url) => {
      attempts.push(url);
      if (attempts.length === 1) throw connectionReset();
      return Response.json({ ok: true });
    }
  });
  assert.deepEqual(result.data, { ok: true });
  assert.deepEqual(attempts, [api, api]);
});

test('does not retry a terminal HTTP response or cancellation on a direct route', async () => {
  for (const status of [403, 404, 429]) {
    let calls = 0;
    await assert.rejects(fetchWithFallback(api, {
      expect: 'json', directOnly: true, fetchImpl: async () => {
        calls++;
        return new Response(null, { status });
      }
    }), new RegExp('HTTP ' + status));
    assert.equal(calls, 1);
  }
  const aborter = new AbortController();
  let calls = 0;
  await assert.rejects(fetchWithFallback(api, {
    expect: 'json', directOnly: true, signal: aborter.signal, fetchImpl: async () => {
      calls++;
      aborter.abort(new Error('cancelled by user'));
      throw connectionReset();
    }
  }), /cancelled by user/);
  assert.equal(calls, 1);
});

test('rejects an invalid image before selecting a working mirror', async () => {
  resetCircuitBreakers();
  const imageUrl = 'https://avatars.githubusercontent.com/u/123';
  const valid = Buffer.from('89504e470d0a1a0a', 'hex');
  const result = await fetchWithFallback(imageUrl, {
    expect: 'image', settings,
    fetchImpl: async (url) => url === imageUrl ? new Response('not an image') : new Response(valid)
  });
  assert.equal(result.sourceKey, 'mirror:' + mirror);
  assert.deepEqual(result.buffer, valid);
});

test('restarts a verified archive download from zero after its stream disconnects', async () => {
  const url = 'https://codeload.github.com/example/plugin/tar.gz/' + 'a'.repeat(40);
  const archive = Buffer.from('504b03040102', 'hex');
  const progress = [];
  let calls = 0;
  const result = await fetchWithFallback(url, {
    expect: 'archive', directOnly: true,
    onProgress: ({ receivedBytes }) => progress.push(receivedBytes),
    fetchImpl: async (target) => {
      assert.equal(target, url);
      if (++calls === 2) return new Response(archive);
      return {
        ok: true,
        body: (async function* () {
          yield archive.subarray(0, 4);
          throw connectionReset();
        })()
      };
    }
  });
  assert.deepEqual(progress, [0, 4, 0, 6]);
  assert.deepEqual(result.buffer, archive);
});

test('retries a stalled archive before the overall timeout expires', { timeout: 12000 }, async () => {
  const url = 'https://codeload.github.com/example/plugin/tar.gz/' + 'a'.repeat(40);
  const archive = Buffer.from('504b03040102', 'hex');
  let calls = 0;
  let interrupted;
  const result = await fetchWithFallback(url, {
    expect: 'archive', directOnly: true, timeoutMs: 9000,
    fetchImpl: async (_url, { signal }) => {
      if (++calls === 2) return new Response(archive);
      return {
        ok: true,
        body: (async function* () {
          yield archive.subarray(0, 4);
          await new Promise((_, reject) => signal.addEventListener('abort', () => {
            interrupted = signal.reason.code;
            reject(signal.reason);
          }, { once: true }));
        })()
      };
    }
  });
  assert.equal(interrupted, 'AGY_RESPONSE_IDLE_TIMEOUT');
  assert.equal(calls, 2);
  assert.deepEqual(result.buffer, archive);
});

test('two raw connection failures return control to the pinned archive path', async () => {
  const sha = 'a'.repeat(40);
  let calls = 0;
  const downloaded = await tryDownloadPackageFiles(
    { owner: 'example', repoName: 'plugin', subdir: 'skill' },
    { sha },
    new Map([['SKILL.md', { size: 10 }]]),
    null,
    async (url) => {
      assert.equal(url, `https://raw.githubusercontent.com/example/plugin/${sha}/skill/SKILL.md`);
      calls++;
      throw connectionReset();
    }
  );
  assert.equal(downloaded, false);
  assert.equal(calls, 2);
});
