import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { getMarketUpdateStatus } from '../server/market-self-update.mjs';
import { marketUpdateWorkerPath, writeMarketUpdateJson } from '../server/market-update-worker.mjs';

for (const sameJob of [true, false]) {
  test(`status during worker retirement ${sameJob ? 'uses matching completion' : 'rejects unrelated completion'}`, async (t) => {
    const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agy-retirement-')));
    const lstat = fs.lstat;
    t.after(async () => { fs.lstat = lstat; await fs.rm(home, { recursive: true, force: true }); });
    const pluginsDir = path.join(home, '.gemini', 'config', 'plugins');
    const runningRoot = path.join(pluginsDir, 'agy-market');
    const jobDir = path.join(pluginsDir, '.agy-market-self-update', 'pending');
    await fs.mkdir(runningRoot, { recursive: true });
    await fs.mkdir(jobDir, { recursive: true });
    await fs.writeFile(path.join(runningRoot, 'plugin.json'), JSON.stringify({ name: 'agy-market', version: '1.2.3' }));
    const queued = { status: 'queued', jobId: randomUUID(), version: '1.2.4', ready: true, ownerPid: process.pid };
    await writeMarketUpdateJson(path.join(jobDir, 'state.json'), queued);
    const workerFile = marketUpdateWorkerPath(jobDir, queued.jobId);
    await writeMarketUpdateJson(workerFile, { pid: process.pid });
    let retired = false;
    fs.lstat = async (file, ...args) => {
      if (path.resolve(file) === workerFile && !retired) {
        retired = true;
        // The reader has already captured queued state. Complete the worker's
        // result publication and directory retirement before its next read.
        await writeMarketUpdateJson(path.join(path.dirname(jobDir), 'result.json'), {
          status: 'cancelled', version: queued.version, jobId: sameJob ? queued.jobId : 'different-job'
        });
        await fs.rename(jobDir, jobDir + '-retired');
      }
      return lstat(file, ...args);
    };
    const state = await getMarketUpdateStatus({ runningRoot, pluginsDir });
    assert.equal(retired, true);
    assert.equal(state.status, sameJob ? 'cancelled' : 'interrupted');
    assert.equal(state.jobId, queued.jobId);
    assert.equal(JSON.parse(await fs.readFile(path.join(runningRoot, 'plugin.json'))).version, '1.2.3');
  });
}
