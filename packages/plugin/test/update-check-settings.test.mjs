import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { handleToolCall } from '../server/index.mjs';
import { ensureMarketDirs } from '../server/state.mjs';

test('older settings default to six hours and saves reject unsupported check intervals', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-update-settings-'));
  const previousHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  });

  const paths = await ensureMarketDirs();
  assert.equal((await handleToolCall('settings_get')).autoCheckUpdates, false);
  await fs.writeFile(paths.settingsFile, JSON.stringify({ autoCheckUpdates: true, language: 'en' }));
  const old = await handleToolCall('settings_get');
  assert.equal(old.autoCheckUpdates, true);
  assert.equal(old.updateCheckIntervalHours, 6);

  await handleToolCall('settings_set', { updateCheckIntervalHours: 12 });
  const saved = await handleToolCall('settings_get');
  assert.equal(saved.updateCheckIntervalHours, 12);
  assert.equal(saved.autoCheckUpdates, true);
  assert.equal(saved.language, 'en');
  for (const value of [0, 2, '6', null]) {
    await assert.rejects(handleToolCall('settings_set', { updateCheckIntervalHours: value }), /updateCheckIntervalHours/);
  }
  assert.equal((await handleToolCall('settings_get')).updateCheckIntervalHours, 12);
  await Promise.all([
    handleToolCall('settings_set', { updateCheckIntervalHours: 3 }),
    handleToolCall('settings_set', { language: 'zh-CN' })
  ]);
  const concurrent = await handleToolCall('settings_get');
  assert.equal(concurrent.updateCheckIntervalHours, 3);
  assert.equal(concurrent.language, 'zh-CN');
});

test('changing the extension cadence reschedules its timer without touching the market timer', async () => {
  const html = await fs.readFile(new URL('../web/src/index.html', import.meta.url), 'utf8');
  const start = html.indexOf('      function scheduleExtensionUpdateCheck(');
  const end = html.indexOf('      function runUpdatesCheck(', start);
  assert.ok(start >= 0 && end > start, 'extension and market timer functions exist');

  const timers = new Map();
  const checks = [];
  let nextTimer = 0;
  const context = vm.createContext({
    automaticExtensionCheck: false, automaticMarketInstall: false,
    extensionUpdateTimer: null, marketUpdateTimer: null, updateCheckIntervalHours: 6,
    updateCheckSettingsLoaded: false, managedIds: new Set(['extension']),
    updateCheckSettingsError: '',
    lang: 'en', console: { error() {} },
    document: { getElementById: () => ({ options: ['1', '3', '6', '12', '24'].map((value) => ({ value })) }) },
    batchUpdateRunning: false, skipUpdatePending: false,
    checkAutomaticMarketUpdate() {},
    renderInstalledUpdateCheck() {},
    runUpdatesCheck(options) { checks.push(options); },
    setTimeout(callback, delay) {
      timers.set(++nextTimer, { callback, delay });
      return nextTimer;
    },
    clearTimeout(timer) { timers.delete(timer); }
  });
  const schedule = vm.runInContext(html.slice(start, end) + '\nscheduleAutomaticUpdates', context);
  schedule({ autoCheckUpdates: true, updateCheckIntervalHours: 6, autoInstallMarketUpdates: true });
  const firstExtension = context.extensionUpdateTimer;
  const market = context.marketUpdateTimer;
  assert.notEqual(firstExtension, market);

  schedule({ autoCheckUpdates: true, updateCheckIntervalHours: 12, autoInstallMarketUpdates: true });
  const nextExtension = context.extensionUpdateTimer;
  assert.equal(timers.has(firstExtension), false);
  assert.equal(timers.get(nextExtension).delay, 12 * 60 * 60 * 1000);
  assert.equal(context.marketUpdateTimer, market);

  timers.get(nextExtension).callback();
  assert.equal(checks.length, 1);
  assert.equal(checks[0].notify, true);

  schedule({ autoCheckUpdates: false, updateCheckIntervalHours: 12, autoInstallMarketUpdates: true });
  assert.equal(context.extensionUpdateTimer, null);
  assert.equal(context.marketUpdateTimer, market);

  schedule({ autoCheckUpdates: true, updateCheckIntervalHours: 12, autoInstallMarketUpdates: true });
  assert.equal(timers.get(context.extensionUpdateTimer).delay, 30 * 1000);
  schedule({ autoCheckUpdates: true, updateCheckIntervalHours: 'bad', autoInstallMarketUpdates: true });
  assert.equal(context.extensionUpdateTimer, null);
  assert.equal(context.marketUpdateTimer, market);
  assert.match(context.updateCheckSettingsError, /valid check interval/);
});
