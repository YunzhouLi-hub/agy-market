import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { withStateLease } from '../server/state-lease.mjs';

test('a released Windows lease is reacquired, while persistent permission errors remain visible', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-lease-handoff-'));
  const rename = fs.rename;
  t.after(async () => { fs.rename = rename; await fs.rm(root, { recursive: true, force: true }); });
  let attempts = 0;
  let permanent = false;
  fs.rename = async (source, destination) => {
    if (path.basename(destination) === '.install-task') {
      attempts++;
      // Model a rename blocked by an owner that releases before the next stat.
      if (permanent || attempts === 1) throw Object.assign(new Error('rename blocked'), { code: 'EPERM' });
    }
    return rename(source, destination);
  };
  assert.equal(await withStateLease('install-task', async () => 'acquired', { root }), 'acquired');
  assert.equal(attempts, 2);
  assert.deepEqual(await fs.readdir(root), []);
  permanent = true;
  await assert.rejects(withStateLease('install-task', async () => assert.fail('must not run'), { root }), { code: 'EPERM' });
  assert.deepEqual(await fs.readdir(root), []);
});
