import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { withStateLease } from '../server/state-lease.mjs';

test('lease cleanup cannot delete or block the next owner during directory removal', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agy-lease-release-')));
  const remove = fs.rm;
  t.after(async () => { fs.rm = remove; await remove(root, { recursive: true, force: true }); });
  const lock = path.join(root, '.install-task');
  let intercepted = false;
  let nextOwnerRan = false;
  fs.rm = async (target, options) => {
    if (intercepted || path.dirname(target) !== root || !path.basename(target).startsWith('.install-task')) {
      return remove(target, options);
    }
    intercepted = true;
    // Pause recursive deletion after removing owner.json but before rmdir.
    // POSIX rename can replace that empty directory with the next owner's claim.
    await remove(path.join(target, 'owner.json'));
    await withStateLease('install-task', async () => {
      nextOwnerRan = true;
      const owner = JSON.parse(await fs.readFile(path.join(lock, 'owner.json'), 'utf8'));
      await remove(target, options);
      const retained = JSON.parse(await fs.readFile(path.join(lock, 'owner.json'), 'utf8'));
      assert.equal(retained.token, owner.token, 'old cleanup must not remove the next owner');
    }, { root });
  };
  await withStateLease('install-task', async () => 'first owner', { root });
  assert.equal(intercepted, true);
  assert.equal(nextOwnerRan, true);
  assert.deepEqual(await fs.readdir(root), []);
});

test('operation and release failures both remain observable', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-lease-errors-'));
  const rename = fs.rename;
  t.after(async () => { fs.rename = rename; await fs.rm(root, { recursive: true, force: true }); });
  const operationError = new Error('installation failed');
  const releaseError = Object.assign(new Error('release permission denied'), { code: 'EPERM' });
  fs.rename = async (source, destination) => {
    if (path.basename(destination).startsWith('.install-task-released-')) throw releaseError;
    return rename(source, destination);
  };
  await assert.rejects(withStateLease('install-task', async () => { throw operationError; }, { root }), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [operationError, releaseError]);
    assert.equal(error.cause, operationError);
    return true;
  });
  assert.ok((await fs.readdir(root)).includes('.install-task'), 'failed release must retain its lock for diagnosis');
});

test('lease validation tolerates an observed directory moving during realpath', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agy-lease-moving-')));
  const rename = fs.rename;
  const realpath = fs.realpath;
  t.after(async () => { fs.rename = rename; fs.realpath = realpath; await fs.rm(root, { recursive: true, force: true }); });
  const lock = path.join(root, '.install-task');
  const released = path.join(root, 'retired');
  await fs.mkdir(lock);
  let moved = false;
  fs.realpath = async (target, ...args) => {
    if (target === lock && !moved) {
      moved = true;
      await rename(lock, released);
      return realpath(released, ...args);
    }
    return realpath(target, ...args);
  };
  fs.rename = async (source, destination) => {
    if (destination === lock && !moved) throw Object.assign(new Error('busy'), { code: 'EPERM' });
    return rename(source, destination);
  };
  assert.equal(await withStateLease('install-task', async () => 'acquired', { root }), 'acquired');
  assert.equal(moved, true);
});

test('Windows release waits for transient reader handles without rerunning the operation', { skip: process.platform !== 'win32' }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-lease-readers-'));
  const rename = fs.rename;
  t.after(async () => { fs.rename = rename; await fs.rm(root, { recursive: true, force: true }); });
  let attempts = 0;
  let operations = 0;
  fs.rename = async (source, destination) => {
    if (path.basename(destination).startsWith('.install-task-released-') && ++attempts < 3) {
      throw Object.assign(new Error('reader handle open'), { code: 'EPERM' });
    }
    return rename(source, destination);
  };
  assert.equal(await withStateLease('install-task', async () => ++operations, { root }), 1);
  assert.equal(operations, 1);
  assert.equal(attempts, 3);
  assert.deepEqual(await fs.readdir(root), []);
});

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
