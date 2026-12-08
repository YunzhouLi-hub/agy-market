import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { installPrepare } from '../server/installer.mjs';
import { resolvePackageCommit, tryDownloadPackageFiles } from '../server/github-package.mjs';
import { fetchWhatChanged } from '../server/updater.mjs';
import { createTarGzBuffer } from '../server/tar.mjs';

test('cancelling archive preparation stops the socket and removes staging without a fallback request', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-progress-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  const controller = new AbortController();
  const body = '{"name":"stream-fixture","version":"1.0.0"}';
  const archive = createTarGzBuffer([{ path: 'repo/plugin.json', content: body }]);
  const sha = 'a'.repeat(40);
  const treeSha = 'b'.repeat(40);
  const blobSha = crypto.createHash('sha1').update(`blob ${Buffer.byteLength(body)}\0${body}`).digest('hex');
  let sent = 0;
  let closed = false;
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-length': archive.length });
    const timer = setInterval(() => {
      response.write(archive.subarray(sent, sent + 8));
      sent += 8;
      if (sent >= archive.length) { clearInterval(timer); response.end(); }
    }, 25);
    response.on('close', () => { closed = true; clearInterval(timer); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  let archiveRequests = 0;
  const phases = [];
  await assert.rejects(installPrepare({ source: 'https://github.com/example/stream-fixture/tree/main',
    signal: controller.signal, validateHostCli: false,
    fetchImpl: async (url, { signal }) => {
      if (url.includes('/commits/')) return Response.json({ sha, commit: { tree: { sha: treeSha } } });
      if (url.includes('/git/trees/')) return Response.json({ sha: treeSha, truncated: false,
        tree: [{ path: 'plugin.json', type: 'blob', mode: '100644', size: Buffer.byteLength(body), sha: blobSha }] });
      assert.match(url, /codeload\.github\.com/);
      archiveRequests++;
      return fetch(`http://127.0.0.1:${server.address().port}/fixture`, { signal });
    },
    onProgress: (progress) => {
      phases.push(progress);
      if (progress.phase === 'downloading' && progress.receivedBytes > 0) controller.abort(new Error('user cancelled'));
    }
  }), /user cancelled/);
  const deadline = Date.now() + 1000;
  while (!closed && Date.now() < deadline) await delay(10);
  assert.equal(closed, true);
  assert.ok(sent < archive.length);
  assert.equal(archiveRequests, 1);
  assert.ok(phases.some((progress) => progress.totalBytes === archive.length && progress.receivedBytes > 0));
  assert.equal(phases.some((progress) => progress.phase === 'scanning'), false);
  assert.deepEqual(await fs.readdir(path.join(home, '.agy-market', 'tmp')), []);
});

test('raw download cancellation never falls back to an archive or API blob', async () => {
  const controller = new AbortController();
  let attempts = 0;
  await assert.rejects(tryDownloadPackageFiles(
    { owner: 'example', repoName: 'plugin', subdir: 'skill' }, { sha: 'a'.repeat(40) },
    new Map([['SKILL.md', { size: 10 }]]), null,
    async (_url, { signal }) => {
      attempts++;
      assert.equal(signal.aborted, false);
      controller.abort();
      throw Object.assign(new Error('socket closed'), { code: 'ECONNRESET' });
    }, { signal: controller.signal }
  ), { name: 'AbortError' });
  assert.equal(attempts, 1);
});

test('commit resolution and changelog cancellation preserve abort instead of running fallback lookups', async () => {
  for (const operation of [
    (options) => resolvePackageCommit({ owner: 'example', repoName: 'plugin' }, { ...options, useDefaultBranch: true }),
    (options) => fetchWhatChanged('example', 'plugin', options)
  ]) {
    const controller = new AbortController();
    let attempts = 0;
    await assert.rejects(operation({ signal: controller.signal, fetchImpl: async () => {
      attempts++;
      controller.abort();
      throw new Error('interrupted');
    } }), { name: 'AbortError' });
    assert.equal(attempts, 1);
  }
});
