import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createMediaCache } from '../web/src/media-cache.mjs';

const source = new URL('../assets/logo.svg', import.meta.url);
const read = () => readFile(source, 'utf8');
const readLines = async () => (await read()).split('\n');

test('媒体并发读取只取一次，失败可以重试，清空后旧请求不回填', async () => {
  const cache = createMediaCache({ maxEntries: 2, maxChars: 8192, retryMs: 30000, ttlMs: 60000 });
  const first = cache.read('preview', readLines);
  assert.equal(first, cache.read('preview', readLines));
  cache.clear();
  const next = cache.read('preview', readLines);
  assert.notEqual(first, next);
  const [oldLines, newLines] = await Promise.all([first, next]);
  assert.notEqual(oldLines, newLines);
  assert.equal(await cache.read('preview', readLines), newLines);
  await assert.rejects(cache.read('image', () => readFile(new URL('./missing.png', source))), { code: 'ENOENT' });
  await assert.rejects(cache.read('image', read), { code: 'ENOENT' });
  cache.clear();
  assert.equal(await cache.read('image', read), await read());
  const retry = createMediaCache({ maxEntries: 1, maxChars: 8192, retryMs: 5, ttlMs: 60000 });
  await assert.rejects(retry.read('image', () => readFile(new URL('./missing.png', source))), { code: 'ENOENT' });
  await delay(15);
  assert.equal(await retry.read('image', read), await read());
});

test('主动刷新跳过旧请求，同一轮刷新和普通读取共享新结果', async () => {
  const cache = createMediaCache({ maxEntries: 2, maxChars: 8192, retryMs: 30000, ttlMs: 60000 });
  const initial = cache.read('icon', readLines);
  const refresh = cache.read('icon', readLines, true);
  assert.notEqual(refresh, initial);
  assert.equal(cache.read('icon', readLines, true), refresh);
  assert.equal(cache.read('icon', readLines), refresh);
  const [old, current] = await Promise.all([initial, refresh]);
  assert.notEqual(old, current);
  assert.equal(await cache.read('icon', readLines), current);
  assert.notEqual(await cache.read('icon', readLines, true), current);
});

test('页面缓存遵守临时图标的重试时间和容量限制', async () => {
  const cache = createMediaCache({ maxEntries: 2, maxChars: 8192, retryMs: 30000, ttlMs: 60000 });
  const readIcon = async () => ({ dataUri: await read(), retryAt: Date.now() + 30000 });
  const icon = await cache.read('icon', readIcon);
  assert.equal(await cache.read('icon', readIcon), icon);
  const expired = await cache.read('icon', async () => ({ ...icon, retryAt: Date.now() - 1 }), true);
  assert.notEqual(await cache.read('icon', readIcon), expired);
  const small = createMediaCache({ maxEntries: 1, maxChars: 1, retryMs: 30000, ttlMs: 60000 });
  assert.notEqual(await small.read('icon', readIcon), await small.read('icon', readIcon));
});

test('媒体缓存按最近使用顺序淘汰，超出容量或有效期时重新读取', async () => {
  const cache = createMediaCache({ maxEntries: 2, maxChars: 8192, retryMs: 30000, ttlMs: 60000 });
  const a = await cache.read('a', readLines);
  const b = await cache.read('b', readLines);
  assert.equal(await cache.read('a', readLines), a);
  await cache.read('c', readLines);
  assert.equal(await cache.read('a', readLines), a);
  assert.notEqual(await cache.read('b', readLines), b);
  const small = createMediaCache({ maxEntries: 3, maxChars: 1, retryMs: 30000, ttlMs: 60000 });
  assert.notEqual(await small.read('a', readLines), await small.read('a', readLines));
  const short = createMediaCache({ maxEntries: 3, maxChars: 8192, retryMs: 30000, ttlMs: 5 });
  const before = await short.read('a', readLines);
  await delay(15);
  assert.notEqual(await short.read('a', readLines), before);
});
