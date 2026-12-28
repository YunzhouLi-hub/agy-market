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

test('调度记录损坏时仍返回设置修订号，清理分页并单独报告后续操作错误', async t => {
  const { root, cacheDir } = await isolatedMarket(t);
  const schedule = path.join(root, 'update-schedule.json');
  const pages = path.join(cacheDir, 'pages');
  const initial = await handleToolCall('settings_set', { catalogUrl: 'https://example.org/catalog.json' });
  await fs.mkdir(pages, { recursive: true });
  await fs.writeFile(path.join(pages, 'a'.repeat(64) + '.json'), '{}');
  await fs.writeFile(schedule, '{');
  const reset = await handleToolCall('settings_set', { resetDefaults: true, expectedRevision: initial.settingsRevision });
  assert.equal(reset.settingsRevision, initial.settingsRevision + 1);
  assert.notEqual(reset.catalogUrl, initial.catalogUrl);
  assert.equal(reset.scheduleWarning.code, 'INVALID_UPDATE_SCHEDULE');
  assert.deepEqual(await fs.readdir(pages), []);
  assert.equal(reset.cacheWarnings, undefined);
  await fs.rmdir(pages);
  await fs.writeFile(pages, 'not a directory');
  const saved = await handleToolCall('settings_set', {
    expectedRevision: reset.settingsRevision, catalogUrl: initial.catalogUrl, autoCheckUpdates: true
  });
  assert.equal(saved.scheduleWarning.code, 'INVALID_UPDATE_SCHEDULE');
  assert.equal(saved.cacheWarnings[0].cache, 'pages');
  const current = await handleToolCall('settings_get');
  assert.equal(current.autoCheckUpdates, true);
  assert.equal(current.settingsRevision, saved.settingsRevision);
  assert.equal(current.scheduleWarning, undefined);
  assert.equal(await fs.readFile(schedule, 'utf8'), '{');
  await fs.unlink(schedule);
  const recovered = await handleToolCall('settings_set', {
    updateCheckIntervalHours: 12, expectedRevision: saved.settingsRevision
  });
  assert.equal(recovered.scheduleWarning, undefined);
  assert.equal((await handleToolCall('updates_schedule_status')).intervalHours, 12);
});

test('调度刷新区分安装记录、设置和调度文件损坏，保留已保存的设置', async t => {
  const { root, installedFile, settingsFile } = await isolatedMarket(t);
  await handleToolCall('updates_check');
  const schedule = path.join(root, 'update-schedule.json');
  const original = await fs.readFile(schedule, 'utf8');
  await fs.writeFile(installedFile, '{');
  const saved = await handleToolCall('settings_set', { autoCheckUpdates: true });
  assert.equal(saved.scheduleWarning.code, 'INVALID_INSTALLED_STATE');
  assert.equal((await handleToolCall('settings_get')).autoCheckUpdates, true);
  assert.equal(await fs.readFile(schedule, 'utf8'), original);
  await fs.writeFile(installedFile, '{"records":{}}');
  await fs.writeFile(settingsFile, '{');
  const { refreshUpdateSchedule } = await import('../server/update-scheduler.mjs');
  await assert.rejects(refreshUpdateSchedule(), { code: 'INVALID_SETTINGS' });
  await fs.writeFile(schedule, 'null');
  await assert.rejects(refreshUpdateSchedule(), { code: 'INVALID_UPDATE_SCHEDULE' });
});

test('仓库未声明图标时缓存一天，手动刷新仍能发现新图标', async t => {
  await isolatedMarket(t);
  const { routes, requests, fetchImpl } = await startReleaseService(t);
  const opts = { fetchImpl, settings: { routeOrder: ['direct'] } };
  const item = { id: 'demo', repoOwner: 'acme', repoName: 'demo' };
  const base = 'https://raw.githubusercontent.com/acme/demo/main/';
  const avatar = 'https://github.com/acme.png?size=96';
  const image = { headers: { 'content-type': 'image/gif' },
    body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64') };
  routes.set(avatar, image);
  routes.set(base + 'package.json', { body: '{"name":"demo"}' });
  routes.set(base + 'README.md', { body: 'No logo' });
  const start = Date.now();
  const first = await resolveItemIconDataUri(item, opts);
  assert.equal(first.sourceUrl, avatar);
  assert.ok(first.retryAt >= start + 86_400_000 && first.retryAt <= Date.now() + 86_400_000);
  const count = requests.length;
  const disk = await import('../server/network.mjs?no-logo');
  assert.deepEqual(await disk.resolveItemIconDataUri(item, opts), first);
  assert.equal(requests.length, count);
  routes.set(base + 'package.json', { body: '{"icon":"logo.gif"}' });
  routes.set(base + 'logo.gif', image);
  const refreshed = await disk.resolveItemIconDataUri(item, { ...opts, forceRefresh: true });
  assert.equal(refreshed.sourceUrl, base + 'logo.gif');
  assert.equal(refreshed.retryAt, undefined);
});

test('仓库没有图标且头像下载失败时，短期到期只重试头像，不延长仓库探测期限', async t => {
  const { assetsCacheDir } = await isolatedMarket(t);
  const { routes, requests, fetchImpl } = await startReleaseService(t);
  const opts = { fetchImpl, directOnly: true };
  const item = { id: 'demo', repoOwner: 'acme', repoName: 'demo' };
  const avatar = 'https://github.com/acme.png?size=96';
  const first = await resolveItemIconDataUri(item, opts);
  assert.equal(first.dataUri, '');
  assert.ok(first.retryAt <= Date.now() + 30_000 && first.noLogoUntil > first.retryAt);
  const file = path.join(assetsCacheDir, (await fs.readdir(assetsCacheDir)).find(name => name.startsWith('icon_')));
  await fs.writeFile(file, JSON.stringify({ ...first, retryAt: Date.now() - 1 }));
  routes.set(avatar, { headers: { 'content-type': 'image/gif' },
    body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64') });
  const count = requests.length;
  const reopened = await import('../server/network.mjs?retry-avatar-only');
  const second = await reopened.resolveItemIconDataUri(item, opts);
  assert.deepEqual(requests.slice(count), [avatar]);
  assert.equal(second.retryAt, first.noLogoUntil);
  assert.equal(second.sourceUrl, avatar);
});

test('仓库探测失败只短期复用头像，不将网络错误缓存一天', async t => {
  await isolatedMarket(t);
  const { routes, fetchImpl } = await startReleaseService(t);
  routes.set('https://raw.githubusercontent.com/acme/demo/main/plugin.json', { status: 503 });
  routes.set('https://github.com/acme.png?size=96', { headers: { 'content-type': 'image/gif' },
    body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64') });
  const result = await resolveItemIconDataUri({ repoOwner: 'acme', repoName: 'demo' },
    { fetchImpl, settings: { routeOrder: ['direct'] } });
  assert.ok(result.dataUri && result.retryAt > Date.now() && result.retryAt <= Date.now() + 30_000);
});

test('图标与头像全部失败时跨页面和服务重启复用空结果，到期后重试', async t => {
  const { assetsCacheDir } = await isolatedMarket(t);
  const { routes, requests, fetchImpl } = await startReleaseService(t);
  const opts = { fetchImpl, directOnly: true };
  const item = { id: 'demo', repoOwner: 'acme', iconUrl: 'https://raw.githubusercontent.com/acme/demo/main/icon.gif' };
  const first = await resolveItemIconDataUri(item, opts);
  assert.equal(first.dataUri, '');
  assert.ok(first.retryAt > Date.now() && first.retryAt <= Date.now() + 30_000);
  assert.deepEqual(await resolveItemIconDataUri(item, opts), first);
  const disk = await import('../server/network.mjs?empty-icon');
  assert.deepEqual(await disk.resolveItemIconDataUri(item, opts), first);
  assert.equal(requests.length, 2);
  const file = path.join(assetsCacheDir, (await fs.readdir(assetsCacheDir)).find(name => name.startsWith('icon_')));
  await fs.writeFile(file, JSON.stringify({ ...first, retryAt: Date.now() - 1 }));
  routes.set(item.iconUrl, { headers: { 'content-type': 'image/gif' },
    body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64') });
  const reopened = await import('../server/network.mjs?empty-icon-expired');
  assert.equal((await reopened.resolveItemIconDataUri(item, opts)).sourceUrl, item.iconUrl);
  assert.equal(requests.length, 3);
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

for (const warm of [true, false]) {
  test(`原图标返回 503 时${warm ? '保留已缓存的真实图标' : '短期使用作者头像'}，到期后重新获取原图`, async t => {
    const { assetsCacheDir } = await isolatedMarket(t);
    const { routes, requests, fetchImpl } = await startReleaseService(t);
    const opts = { fetchImpl, directOnly: true };
    const item = { id: 'demo', repoOwner: 'acme', iconUrl: 'https://raw.githubusercontent.com/acme/demo/main/icon.gif' };
    const avatar = 'https://github.com/acme.png?size=96';
    const pixel = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
    const headers = { 'content-type': 'image/gif' };
    routes.set(item.iconUrl, { headers, body: pixel });
    const initial = warm && await resolveItemIconDataUri(item, opts);
    routes.set(avatar, { headers, body: pixel });
    routes.set(item.iconUrl, { status: 503 });
    const fallback = await resolveItemIconDataUri(item, { ...opts, forceRefresh: true });
    assert.equal(fallback.sourceUrl, warm ? item.iconUrl : avatar);
    assert.equal(requests.includes(avatar), !warm);
    if (warm) assert.equal(fallback.dataUri, initial.dataUri);
    assert.ok(fallback.retryAt > Date.now() && fallback.retryAt <= Date.now() + 30_000);
    const count = requests.length;
    assert.deepEqual(await resolveItemIconDataUri(item, opts), fallback);
    const disk = await import('../server/network.mjs?before-icon-retry');
    assert.deepEqual(await disk.resolveItemIconDataUri(item, opts), fallback);
    assert.equal(requests.length, count);
    const file = path.join(assetsCacheDir, (await fs.readdir(assetsCacheDir)).find(name => name.startsWith('icon_')));
    await fs.writeFile(file, JSON.stringify({ ...fallback, retryAt: Date.now() - 1 }));
    pixel[16] = 0;
    routes.set(item.iconUrl, { headers, body: pixel });
    const reopened = await import('../server/network.mjs?after-icon-retry');
    const recovered = await reopened.resolveItemIconDataUri(item, opts);
    assert.equal(recovered.sourceUrl, item.iconUrl);
    assert.notEqual(recovered.dataUri, fallback.dataUri);
    assert.equal(recovered.retryAt, undefined);
    assert.deepEqual(requests.slice(count), [item.iconUrl]);
    assert.deepEqual(await reopened.resolveItemIconDataUri(item, opts), recovered);
    assert.equal(requests.length, count + 1);
  });
}

test('旧版无期限作者头像立即复查，图标缓存 JSON 损坏后仍可手动刷新', async t => {
  const { assetsCacheDir } = await isolatedMarket(t);
  const { routes, requests, fetchImpl } = await startReleaseService(t);
  const item = { id: 'demo', repoOwner: 'acme', iconUrl: 'https://raw.githubusercontent.com/acme/demo/main/icon.gif' };
  const opts = { fetchImpl, directOnly: true };
  routes.set(item.iconUrl, { headers: { 'content-type': 'image/gif' },
    body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64') });
  const icon = await resolveItemIconDataUri(item, opts);
  const file = path.join(assetsCacheDir, (await fs.readdir(assetsCacheDir)).find(name => name.startsWith('icon_')));
  await fs.writeFile(file, JSON.stringify({ ...icon, sourceUrl: 'https://github.com/acme.png?size=96' }));
  const legacy = await import('../server/network.mjs?legacy-avatar');
  assert.deepEqual(await legacy.resolveItemIconDataUri(item, opts), icon);
  await fs.writeFile(file, '{');
  const damaged = await import('../server/network.mjs?damaged-icon');
  assert.deepEqual(await damaged.resolveItemIconDataUri(item, { ...opts, forceRefresh: true }), icon);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), icon);
  assert.deepEqual(requests, [item.iconUrl, item.iconUrl, item.iconUrl]);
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
