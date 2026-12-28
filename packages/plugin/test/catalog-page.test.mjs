import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { handleToolCall } from '../server/runtime.mjs';
import { ensureMarketDirs } from '../server/state.mjs';
import { getNetworkDiagnostics, proxyAssetAsDataUri, resolveItemIconDataUri } from '../server/network.mjs';
import { cachedCatalogPreviews } from '../server/catalog.mjs';
import { startReleaseService } from './release-http.mjs';

async function isolatedMarket(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-page-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  return ensureMarketDirs();
}

const args = {
  section: 'plugins', domain: 'all', page: 2, pageSize: 20, rememberPage: true,
  statusFilter: 'all', riskHint: 'all', platform: 'all', sort: 'featured', verifiedOnly: false
};

test('reopening a catalog restores a bounded public page, its scroll and card sizes', async t => {
  const { cacheDir, assetsCacheDir } = await isolatedMarket(t);
  const result = await handleToolCall('catalog_list', args);
  assert.match(result.snapshotId, /^[a-f0-9]{64}$/);
  const view = { page: 'plugins', category: 'all', pageNumber: 2, pageSize: 20, scrollTop: 756, gridOffset: 240,
    snapshotId: result.snapshotId, layout: result.items.map(() => [480, 310, 105]) };
  await handleToolCall('market_view_state', { view });
  const { handleToolCall: reopened } = await import('../server/runtime.mjs?reopen');
  const read = () => reopened('market_view_state', { restorePage: true });
  await reopened('catalog_list', { ...args, page: 1 });
  for (const filter of [{ query: 'private search' }, { ids: [result.items[0].id] }, { statusFilter: 'installed' }]) {
    assert.equal((await reopened('catalog_list', { ...args, ...filter })).snapshotId, undefined);
  }
  const restored = await read();
  assert.deepEqual(restored.view, view);
  assert.deepEqual(restored.snapshot.items, JSON.parse(JSON.stringify(result.items)));
  await fs.rmdir(assetsCacheDir);
  await fs.writeFile(assetsCacheDir, 'not a directory');
  await assert.rejects(reopened('catalog_list', args), { code: 'EEXIST' });
  await fs.unlink(assetsCacheDir);
  assert.deepEqual(await read(), restored);
  const retry = await reopened('catalog_list', args);
  assert.equal(retry.snapshotId, result.snapshotId);
  await assert.rejects(reopened('market_view_state', { view: { ...view, layout: [[0, -1, 1]] } }), /layout/);
  const file = path.join(cacheDir, 'pages', result.snapshotId + '.json');
  const past = new Date(Date.now() - 25 * 3600_000);
  await fs.utimes(file, past, past);
  assert.equal((await read()).snapshot, undefined);
  await reopened('catalog_list', args);
  assert.ok((await read()).snapshot);
  await reopened('cache_clear', { catalog: true, assets: false });
  assert.equal((await read()).snapshot, undefined);
  await reopened('catalog_list', args);
  await reopened('settings_set', { catalogUrl: 'https://example.org/catalog.json' });
  assert.equal((await read()).snapshot, undefined);
});

test('offline README preview links are reused across restarts and removed with images', async t => {
  const { assetsCacheDir } = await isolatedMarket(t);
  const { items, generatedAt } = await handleToolCall('catalog_list', { ...args, page: 1 });
  const item = items.find(entry => entry.readmeUrl && entry.repo?.owner && entry.repo.name);
  assert.ok(item);
  const identity = [generatedAt, item.id, item.readmeUrl, item.verifiedCommit, item.latest?.commitSha];
  const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const urls = [`https://raw.githubusercontent.com/${item.repo.owner}/${item.repo.name}/main/preview.png`];
  const file = path.join(assetsCacheDir, 'preview_' + key + '.json');
  const savedAt = Date.now() - 60_000;
  await fs.writeFile(file, JSON.stringify({ savedAt, urls }));
  await fs.utimes(file, 1, 1);
  const other = path.join(assetsCacheDir, 'preview_other.json');
  await fs.writeFile(other, '');
  await fs.truncate(other, 50 * 1024 * 1024);
  await fs.utimes(other, 2, 2);
  const { handleToolCall: reopened } = await import('../server/runtime.mjs?preview');
  assert.deepEqual(await reopened('catalog_preview_images', { id: item.id }), { screenshots: urls });
  await reopened('settings_set', { assetCacheMiB: 50 });
  assert.deepEqual(await fs.readdir(assetsCacheDir), [path.basename(file)]);
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).savedAt, savedAt);
  await reopened('cache_clear', { assets: true, catalog: false });
  assert.deepEqual(await fs.readdir(assetsCacheDir), []);
});

test('清理快照失败时设置已提交，返回新修订号和独立告警', async t => {
  const { cacheDir } = await isolatedMarket(t);
  await fs.writeFile(path.join(cacheDir, 'pages'), 'not a directory');
  const catalogUrl = 'https://example.org/catalog.json';
  const saved = await handleToolCall('settings_set', { catalogUrl, assetCacheMiB: 512, expectedRevision: 0 });
  assert.equal(saved.settingsRevision, 1);
  assert.equal(saved.cacheWarnings.length, 1);
  assert.equal(saved.cacheWarnings[0].cache, 'pages');
  assert.ok(saved.cacheWarnings[0].code);
  const current = await handleToolCall('settings_get');
  assert.equal(current.catalogUrl, catalogUrl);
  assert.equal(current.settingsRevision, saved.settingsRevision);
  assert.equal(current.cacheWarnings, undefined);
  await assert.rejects(handleToolCall('settings_set', { assetCacheMiB: 600, expectedRevision: 0 }), { code: 'AGY_SETTINGS_CONFLICT' });
  const next = await handleToolCall('settings_set', {
    assetCacheMiB: 600, expectedRevision: 0, expectedFieldRevisions: { assetCacheMiB: saved.settingsRevision }
  });
  assert.equal(next.assetCacheMiB, 600);
  assert.equal(next.cacheWarnings, undefined);
  const reset = await handleToolCall('settings_set', { resetDefaults: true, expectedRevision: next.settingsRevision });
  assert.equal(reset.cacheWarnings[0].cache, 'pages');
  assert.notEqual(reset.catalogUrl, catalogUrl);
});

test('手动刷新重新读取同地址图标、图片和 README，普通访问复用更新结果', async t => {
  await isolatedMarket(t);
  const { routes, requests, fetchImpl } = await startReleaseService(t);
  const opts = { fetchImpl, directOnly: true };
  const fresh = { ...opts, forceRefresh: true };
  const base = 'https://raw.githubusercontent.com/acme/demo/main/';
  const item = { id: 'demo', iconUrl: base + 'icon.gif', readmeUrl: base + 'README.md',
    repo: { owner: 'acme', name: 'demo', defaultBranch: 'main' } };
  const pixel = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  routes.set(item.iconUrl, { body: pixel, headers: { 'content-type': 'image/gif' } });
  routes.set(item.readmeUrl, { body: '![Window](./first.png)' });
  const initial = await resolveItemIconDataUri(item, opts);
  assert.equal(initial.dataUri, 'data:image/gif;base64,' + pixel.toString('base64'));
  assert.deepEqual(await cachedCatalogPreviews(item, 'same', opts), [base + 'first.png']);
  pixel[16] = 0;
  routes.set(item.readmeUrl, { body: '![Window](./second.png)' });
  assert.deepEqual(await resolveItemIconDataUri(item, opts), initial);
  assert.deepEqual(await cachedCatalogPreviews(item, 'same', opts), [base + 'first.png']);
  assert.equal(requests.length, 2);
  const updated = await resolveItemIconDataUri(item, fresh);
  assert.notEqual(updated.dataUri, initial.dataUri);
  assert.equal(updated.dataUri, 'data:image/gif;base64,' + pixel.toString('base64'));
  assert.deepEqual(await cachedCatalogPreviews(item, 'same', fresh), [base + 'second.png']);
  assert.equal((await proxyAssetAsDataUri(item.iconUrl, opts)).dataUri, updated.dataUri);
  assert.deepEqual(await resolveItemIconDataUri(item, opts), updated);
  assert.deepEqual(await cachedCatalogPreviews(item, 'same', opts), [base + 'second.png']);
  assert.deepEqual(requests, [item.iconUrl, item.readmeUrl, item.iconUrl, item.readmeUrl]);
});

async function holdResponse(routes, url, load) {
  const pending = new Promise(resolve => routes.set(url, resolve));
  const request = load();
  const response = await Promise.race([pending, request.then(() => assert.fail('旧请求未访问测试服务'))]);
  return (headers, body) => {
    response.writeHead(200, headers).end(body);
    return request;
  };
}

for (const firstForced of [false, true]) {
  test(`晚返回的${firstForced ? '手动刷新' : '普通请求'}不会覆盖新图标、图片和 README 补图`, { timeout: 15000 }, async t => {
    await isolatedMarket(t);
    const { routes, requests, fetchImpl } = await startReleaseService(t);
    const opts = { fetchImpl, directOnly: true };
    const base = 'https://raw.githubusercontent.com/acme/demo/main/';
    const item = { id: 'demo', iconUrl: base + 'icon.gif', readmeUrl: base + 'README.md',
      repo: { owner: 'acme', name: 'demo', defaultBranch: 'main' } };
    const first = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
    const second = Buffer.from(first);
    second[16] = 0;

    async function overlap(url, type, load, oldBody, newBody) {
      const headers = { 'content-type': type };
      const release = await holdResponse(routes, url, () => load({ ...opts, forceRefresh: firstForced }));
      routes.set(url, { body: newBody, headers });
      try {
        return await load({ ...opts, forceRefresh: true });
      } finally {
        await release(headers, oldBody);
      }
    }

    const icon = await overlap(item.iconUrl, 'image/gif', options => resolveItemIconDataUri(item, options), first, second);
    const urls = await overlap(item.readmeUrl, 'text/plain', options => cachedCatalogPreviews(item, 'same', options),
      '![Window](./old.png)', '![Window](./new.png)');
    assert.equal(icon.dataUri, 'data:image/gif;base64,' + second.toString('base64'));
    assert.deepEqual(urls, [base + 'new.png']);
    assert.equal((await proxyAssetAsDataUri(item.iconUrl, opts)).dataUri, icon.dataUri);
    assert.deepEqual(await resolveItemIconDataUri(item, opts), icon);
    const reopened = await import('../server/network.mjs?check-saved-icon');
    assert.deepEqual(await reopened.resolveItemIconDataUri(item, opts), icon);
    assert.deepEqual(await cachedCatalogPreviews(item, 'same', opts), urls);
    assert.deepEqual(requests, [item.iconUrl, item.iconUrl, item.readmeUrl, item.readmeUrl]);
  });
}

test('清空媒体缓存后，延迟响应不回填，后续读取重新下载', { timeout: 15000 }, async t => {
  const { assetsCacheDir } = await isolatedMarket(t);
  const { routes, requests, fetchImpl } = await startReleaseService(t);
  const opts = { fetchImpl, directOnly: true };
  const base = 'https://raw.githubusercontent.com/acme/demo/main/';
  const item = { id: 'demo', iconUrl: base + 'icon.gif', readmeUrl: base + 'README.md',
    repo: { owner: 'acme', name: 'demo', defaultBranch: 'main' } };
  const pixel = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  const releaseIcon = await holdResponse(routes, item.iconUrl, () => resolveItemIconDataUri(item, opts));
  const releaseReadme = await holdResponse(routes, item.readmeUrl, () => cachedCatalogPreviews(item, 'same', opts));
  await handleToolCall('cache_clear', { assets: true, catalog: false });
  await releaseIcon({ 'content-type': 'image/gif' }, pixel);
  await releaseReadme({ 'content-type': 'text/plain' }, '![Window](./old.png)');
  assert.deepEqual(await fs.readdir(assetsCacheDir), []);
  routes.set(item.iconUrl, { body: pixel, headers: { 'content-type': 'image/gif' } });
  routes.set(item.readmeUrl, { body: '![Window](./new.png)' });
  assert.equal((await resolveItemIconDataUri(item, opts)).sourceUrl, item.iconUrl);
  assert.deepEqual(await cachedCatalogPreviews(item, 'same', opts), [base + 'new.png']);
  assert.deepEqual(requests, [item.iconUrl, item.readmeUrl, item.iconUrl, item.readmeUrl]);
});

test('reducing the shared media budget immediately trims the oldest files', async t => {
  const { assetsCacheDir } = await isolatedMarket(t);
  const mib = 1024 * 1024;
  assert.equal((await getNetworkDiagnostics()).cache.maxAssetBytes, 300 * mib);
  for (const assetCacheMiB of [49, 2049, 200.5]) {
    await assert.rejects(handleToolCall('settings_set', { assetCacheMiB }), /assetCacheMiB/);
  }
  const old = path.join(assetsCacheDir, 'icon_old.json');
  const recent = path.join(assetsCacheDir, 'recent.json');
  await fs.writeFile(old, '{}');
  await fs.utimes(old, 1, 1);
  await fs.writeFile(recent, '');
  await fs.truncate(recent, 50 * mib);
  const saved = await handleToolCall('settings_set', { assetCacheMiB: 50 });
  assert.equal(saved.assetCacheMiB, 50);
  assert.deepEqual(await fs.readdir(assetsCacheDir), ['recent.json']);
  assert.equal((await getNetworkDiagnostics()).cache.maxAssetBytes, 50 * mib);
});
