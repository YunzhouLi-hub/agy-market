import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { handleToolCall, TOOL_DEFINITIONS } from '../server/index.mjs';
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
  const schedule = await handleToolCall('updates_schedule_status');
  assert.equal(schedule.enabled, true);
  assert.equal(schedule.intervalHours, 3);
  assert.ok(Date.parse(schedule.nextCheckAt) > Date.now());
});

test('另一窗口应用新修订后清除旧调度告警，延迟返回的旧状态不能覆盖新设置', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-schedule-revision-'));
  const previous = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  const { root } = await ensureMarketDirs();
  await handleToolCall('settings_set', { autoCheckUpdates: true });
  const old = await handleToolCall('updates_schedule_status');
  const file = path.join(root, 'update-schedule.json');
  const original = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, '{');
  const first = await handleToolCall('settings_set', { updateCheckIntervalHours: 12 });
  assert.equal(first.scheduleWarning.code, 'INVALID_UPDATE_SCHEDULE');
  await fs.writeFile(file, original);
  const second = await handleToolCall('settings_set', { updateCheckIntervalHours: 3 });
  const latest = await handleToolCall('updates_schedule_status');
  assert.equal(latest.settingsRevision, second.settingsRevision);
  const html = await fs.readFile(new URL('../web/src/index.html', import.meta.url), 'utf8');
  const start = html.indexOf('      function syncScheduleControls(');
  const end = html.indexOf('      function refreshUpdateScheduleUI(', start);
  assert.ok(start >= 0 && end > start);
  const windowState = {
    scheduleSettingsRevision: first.settingsRevision, scheduleSaveWarning: first.scheduleWarning,
    automaticExtensionCheck: first.autoCheckUpdates, updateCheckIntervalHours: first.updateCheckIntervalHours,
    updateCheckSettingsSaving: false
  };
  const sync = vm.runInNewContext(html.slice(start, end) + '\nsyncScheduleControls', windowState);
  sync(old);
  assert.equal(windowState.updateCheckIntervalHours, 12);
  assert.equal(windowState.scheduleSaveWarning.code, 'INVALID_UPDATE_SCHEDULE');
  sync(latest);
  assert.equal(windowState.scheduleSaveWarning, null);
  assert.equal(windowState.updateCheckIntervalHours, 3);
  sync(old);
  assert.equal(windowState.updateCheckIntervalHours, 3);
});

test('runtime exposes app-only status and acknowledgement tools and persists manual checks', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-scheduler-runtime-'));
  const previousHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  });
  for (const name of ['updates_schedule_status', 'updates_acknowledge']) {
    assert.deepEqual(TOOL_DEFINITIONS.find((tool) => tool.name === name)._meta.ui.visibility, ['app']);
  }
  assert.deepEqual(TOOL_DEFINITIONS.find((tool) => tool.name === 'updates_acknowledge').inputSchema.required, ['keys']);
  const checked = await handleToolCall('updates_check');
  assert.equal(checked.checkedCount, 0);
  const status = await handleToolCall('updates_schedule_status');
  assert.deepEqual(status.lastResult, checked);
  assert.ok(status.lastSuccessAt);
  assert.equal(status.nextCheckAt, '');
  assert.equal(status.running, false);
  assert.equal((await handleToolCall('updates_acknowledge', { keys: [] })).unreadCount, 0);
  await assert.rejects(handleToolCall('updates_acknowledge', { keys: [null] }), /keys/);
  const paths = await ensureMarketDirs();
  await fs.writeFile(paths.settingsFile, JSON.stringify({ autoCheckUpdates: true, updateCheckIntervalHours: 12 }));
  await handleToolCall('backup_apply_preferences', { manifest: { preferences: { savedIds: ['demo'] } } });
  assert.equal((await handleToolCall('updates_schedule_status')).intervalHours, 12);
  assert.equal((await handleToolCall('updates_schedule_status')).enabled, true);
});

test('extension settings never schedule browser checks and retain the independent market timer', async () => {
  const html = await fs.readFile(new URL('../web/src/index.html', import.meta.url), 'utf8');
  const start = html.indexOf('      function scheduleAutomaticUpdates(');
  const end = html.indexOf('      function applyUpdateScheduleStatus(', start);
  assert.ok(start >= 0 && end > start);
  assert.equal(html.includes('scheduleExtensionUpdateCheck'), false);
  assert.equal(html.includes('extensionUpdateTimer'), false);

  const timers = new Map();
  const checks = [];
  let nextTimer = 0;
  const context = vm.createContext({
    automaticExtensionCheck: false, automaticMarketInstall: false, scheduleSettingsRevision: 0,
    marketUpdateTimer: null, updateCheckIntervalHours: 6,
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
  const market = context.marketUpdateTimer;
  assert.equal(timers.size, 1);

  schedule({ autoCheckUpdates: true, updateCheckIntervalHours: 12, autoInstallMarketUpdates: true });
  assert.equal(context.updateCheckIntervalHours, 12);
  assert.equal(context.marketUpdateTimer, market);
  assert.equal(timers.size, 1);
  assert.equal(checks.length, 0);

  schedule({ autoCheckUpdates: false, updateCheckIntervalHours: 12, autoInstallMarketUpdates: true });
  assert.equal(context.marketUpdateTimer, market);

  schedule({ autoCheckUpdates: true, updateCheckIntervalHours: 12, autoInstallMarketUpdates: true });
  schedule({ autoCheckUpdates: true, updateCheckIntervalHours: 'bad', autoInstallMarketUpdates: true });
  assert.equal(context.marketUpdateTimer, market);
  assert.match(context.updateCheckSettingsError, /valid check interval/);
  schedule({ autoCheckUpdates: false, updateCheckIntervalHours: 6, autoInstallMarketUpdates: false });
  assert.equal(context.marketUpdateTimer, market);
  assert.equal(timers.size, 1);
  assert.equal(timers.get(market).delay, 1000);
  assert.equal(timers.get(market).callback, context.checkAutomaticMarketUpdate);
});

async function scheduleUI(state, overrides = {}) {
  const html = await fs.readFile(new URL('../web/src/index.html', import.meta.url), 'utf8');
  const start = html.indexOf('      function applyUpdateScheduleStatus(');
  const end = html.indexOf('      function runUpdatesCheck(', start);
  const elements = new Map();
  const timers = new Map();
  const calls = [];
  const toasts = [];
  const handlers = {};
  let nextTimer = 0;
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, { textContent: '', hidden: false, disabled: false,
      classList: { toggle(name, hidden) { elements.get(id)[name] = hidden; } } });
    return elements.get(id);
  };
  const context = vm.createContext({
    updateSchedulePending: null, updateScheduleState: null, updateScheduleError: '', updateScheduleUIStarted: false,
    updateSchedulePollTimer: null, updateCheckError: '', updateCheckSettingsSaving: false, updateCheckPending: null,
    batchUpdateRunning: false, skipUpdatePending: false, lastUpdateResults: null,
    automaticExtensionCheck: false, updateCheckIntervalHours: 6,
    shownUpdateNotifications: new Set(), currentPage: 'installed', lang: 'en',
    console: { error() {} }, humanizeError: (error) => error.message, t: (key) => key,
    document: { getElementById: element }, window: { addEventListener: (name, fn) => { handlers[name] = fn; } },
    renderInstalledUpdateCheck() {}, renderInstalledGrid() {}, renderUpdateResults() {},
    showToast: (message) => toasts.push(message),
    setTimeout(callback, delay) { timers.set(++nextTimer, { callback, delay }); return nextTimer; },
    clearTimeout: (id) => timers.delete(id),
    async callAppTool(name, args) {
      calls.push({ name, args });
      if (name === 'updates_acknowledge') {
        state.notifications = state.notifications.map((item) => args.keys.includes(item.key) ? { ...item, acknowledgedAt: '2026-12-07T00:00:00Z' } : item);
        state.unreadCount = state.notifications.filter((item) => !item.acknowledgedAt).length;
      }
      return structuredClone(state);
    },
    ...overrides
  });
  const api = vm.runInContext(html.slice(start, end) + '\n({initializeUpdateScheduleUI, refreshUpdateScheduleUI})', context);
  return { api, context, calls, timers, toasts, handlers, element };
}

test('page reopen restores persisted results and unread reminders; viewing acknowledges only returned exact keys', async () => {
  const state = {
    enabled: true, intervalHours: 6, running: false, unreadCount: 1, lastError: '',
    lastResult: { updates: [{ id: 'one', targetKey: 'target-one' }] },
    notifications: [{ key: 'exact-installation-target-one', acknowledgedAt: '' }]
  };
  const first = await scheduleUI(state);
  await first.api.initializeUpdateScheduleUI();
  assert.deepEqual(first.calls.map((item) => item.name), ['updates_schedule_status']);
  assert.equal(first.context.lastUpdateResults.updates[0].id, 'one');
  assert.equal(first.element('updates-bell-dot').hidden, false);
  assert.equal(first.toasts.length, 1);
  assert.equal([...first.timers.values()][0].delay, 15000);
  await first.api.refreshUpdateScheduleUI();
  assert.equal(first.toasts.length, 1);
  first.context.currentPage = 'updates';
  await first.api.refreshUpdateScheduleUI({ acknowledge: true });
  assert.equal(first.calls.at(-1).name, 'updates_acknowledge');
  assert.deepEqual(Array.from(first.calls.at(-1).args.keys), ['exact-installation-target-one']);
  assert.equal(first.element('updates-bell-dot').hidden, true);
  first.handlers.pagehide();
  assert.equal(first.timers.size, 0);
  const reopened = await scheduleUI(state);
  await reopened.api.initializeUpdateScheduleUI();
  assert.equal(reopened.toasts.length, 0);
  assert.equal(reopened.element('updates-bell-dot').hidden, true);
  state.notifications = [{ key: 'exact-installation-target-two', acknowledgedAt: '' }];
  state.unreadCount = 1;
  await reopened.api.refreshUpdateScheduleUI();
  assert.equal(reopened.toasts.length, 1);
  assert.equal(reopened.calls.every((call) => call.name === 'updates_schedule_status'), true);
});

test('status polling failures stay visible, retain previous results and schedule a read-only retry', async () => {
  const previous = { updates: [{ id: 'known' }] };
  const ui = await scheduleUI(null, {
    lastUpdateResults: previous,
    callAppTool: async (name) => { assert.equal(name, 'updates_schedule_status'); throw new Error('backend unavailable'); }
  });
  await ui.api.initializeUpdateScheduleUI();
  assert.equal(ui.context.lastUpdateResults, previous);
  assert.equal(ui.context.updateScheduleError, 'backend unavailable');
  assert.match(ui.element('updates-status').textContent, /backend unavailable/);
  assert.equal(ui.timers.size, 1);
});

test('busy acknowledgement still shows readable cached results and preserves the unread indicator', async () => {
  const state = {
    enabled: true, intervalHours: 6, running: true, unreadCount: 1, lastError: 'one: offline',
    lastResult: { updates: [{ id: 'one', checkFailed: true }, { id: 'two' }] },
    notifications: [{ key: 'target-one', acknowledgedAt: '' }]
  };
  const ui = await scheduleUI(state, {
    currentPage: 'updates',
    async callAppTool(name) {
      if (name === 'updates_acknowledge') throw new Error('AGY_UPDATE_SCHEDULE_BUSY');
      return structuredClone(state);
    }
  });
  await assert.rejects(ui.api.refreshUpdateScheduleUI({ acknowledge: true }), /AGY_UPDATE_SCHEDULE_BUSY/);
  assert.equal(ui.context.lastUpdateResults.updates.length, 2);
  assert.equal(ui.element('updates-bell-dot').hidden, false);
  assert.equal(ui.element('btn-check-updates').disabled, true);
  assert.equal(ui.context.updateCheckError, '', 'per-item failures must not disable successfully checked peers');
  assert.match(ui.element('updates-status').textContent, /AGY_UPDATE_SCHEDULE_BUSY/);
});
