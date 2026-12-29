import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteJson, DEFAULT_SETTINGS, getMarketPaths, readJsonSafe, UPDATE_CHECK_INTERVAL_HOURS } from './state.mjs';
import { withStateLease } from './state-lease.mjs';
import { installationFingerprint, quotaScope } from './update-results.mjs';
import { localManifest, matchesManifest } from './update-manifest.mjs';
import { checkUpdatesScoped, planBatchUpdates } from './updater.mjs';
import { isUpdateRecord, isUpdateSkipped, updateDirection } from './update-policy.mjs';

const HOUR = 60 * 60 * 1000;
const INITIAL_DELAY = 30 * 1000;
const RETRY_DELAY = 30 * 1000;
const SETTINGS_POLL_DELAY = 60 * 1000;
const pendingOperations = new Map();
const schedulers = new Map();

async function readScheduleInput(file, fallback, kind, validate) {
  try {
    const data = await readJsonSafe(file, fallback);
    if (data === fallback) return fallback;
    return validate(data);
  } catch (error) {
    const code = error.code ? `${kind}_READ_FAILED` : `INVALID_${kind}`;
    const ErrorType = error instanceof SyntaxError ? SyntaxError : Error;
    throw Object.assign(new ErrorType(`${path.basename(file)} · ${error.message}`, { cause: error }), { code });
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function emptyState() {
  return {
    version: 1, enabled: false, intervalHours: 6,
    lastAttemptAt: '', lastSuccessAt: '', nextCheckAt: '', lastError: '',
    attempt: null, lastResult: null, notifications: [], notificationReceipts: []
  };
}

function validateResult(result) {
  if (!result || !Array.isArray(result.updates) || !Array.isArray(result.skippedUpdates) ||
      !Array.isArray(result.failedChecks) || !Number.isSafeInteger(result.failedCount) || result.failedCount < 0 ||
      result.failedCount !== result.failedChecks.length || !Number.isSafeInteger(result.checkedCount) || result.checkedCount < 0 ||
      typeof result.checkedAt !== 'string' || !Number.isFinite(Date.parse(result.checkedAt))) {
    throw new Error('扩展更新检查结果格式无效');
  }
  if (result.coverage !== undefined && (!Array.isArray(result.coverage) || result.coverage.some(row =>
      !['current', 'update', 'failed', 'local-newer', 'unavailable', 'unconfirmed'].includes(row?.status)))) {
    throw new Error('扩展检查范围记录格式无效');
  }
  for (const item of [...result.updates, ...result.skippedUpdates, ...result.failedChecks, ...(result.coverage || [])]) {
    if (!item || typeof item.id !== 'string' || !item.id || typeof item.installationFingerprint !== 'string' ||
        !item.installationFingerprint) throw new Error('扩展更新检查结果缺少安装指纹');
  }
  for (const item of [...result.updates, ...result.skippedUpdates]) {
    if (typeof item.targetKey !== 'string' || !item.targetKey) throw new Error('扩展更新检查结果缺少目标版本');
  }
}

function validateState(state) {
  const date = (value) => typeof value === 'string' && (!value || Number.isFinite(Date.parse(value)));
  if (!state || state.version !== 1 || typeof state.enabled !== 'boolean' ||
      (state.settingsRevision !== undefined && (!Number.isSafeInteger(state.settingsRevision) || state.settingsRevision < 0)) ||
      !UPDATE_CHECK_INTERVAL_HOURS.includes(state.intervalHours) ||
      !['lastAttemptAt', 'lastSuccessAt', 'nextCheckAt'].every((field) => date(state[field])) ||
      typeof state.lastError !== 'string' || !Array.isArray(state.notifications) ||
      (state.attempt !== null && (!state.attempt || typeof state.attempt.id !== 'string' ||
        !state.attempt.id || state.attempt.ids !== undefined && (!Array.isArray(state.attempt.ids) ||
          state.attempt.ids.some(id => typeof id !== 'string' || !id)) || !date(state.attempt.startedAt) || !state.attempt.startedAt))) {
    throw new Error('更新调度记录格式无效，请检查 update-schedule.json');
  }
  if (state.lastResult !== null) validateResult(state.lastResult);
  for (const notification of state.notifications) {
    if (!notification || typeof notification.key !== 'string' || !notification.key ||
        notification.key !== notificationKey(notification) ||
        !date(notification.acknowledgedAt) || !date(notification.firstSeenAt) || !notification.firstSeenAt) {
      throw new Error('更新提醒记录格式无效，请检查 update-schedule.json');
    }
  }
  if (state.notificationReceipts === undefined) {
    state.notificationReceipts = state.notifications.map(({ key, firstSeenAt, acknowledgedAt }) => ({ key, firstSeenAt, acknowledgedAt }));
  }
  if (!Array.isArray(state.notificationReceipts) || state.notificationReceipts.some((receipt) =>
    !receipt || typeof receipt.key !== 'string' || !receipt.key || !date(receipt.firstSeenAt) ||
    !receipt.firstSeenAt || !date(receipt.acknowledgedAt))) {
    throw new Error('更新提醒已读记录格式无效，请检查 update-schedule.json');
  }
  if (state.lastResult) {
    for (const item of [...state.lastResult.updates, ...state.lastResult.skippedUpdates]) {
      if (item.directionReview !== undefined) continue;
      item.direction = updateDirection(item.currentVersion, item.latestVersion);
      item.directionReview = item.direction !== 'upgrade';
    }
  }
  return state;
}

function notificationKey(item) {
  return JSON.stringify([item.id, item.installationFingerprint, item.targetKey]);
}

function summarizeResult(result) {
  const { concurrencyLimit, safeQueue, pausedForReview } = planBatchUpdates(result.updates);
  return {
    ...result, updateCount: result.updates.length, failedCount: result.failedChecks.length,
    checkedCount: result.coverage?.filter(row => row.status !== 'unconfirmed').length ?? result.checkedCount,
    batchPlan: { concurrencyLimit, safeIds: safeQueue.map((item) => item.id), pausedCount: pausedForReview.length }
  };
}

function updateNotifications(state, now) {
  const previous = new Map([...state.notificationReceipts, ...state.notifications].map((item) => [item.key, item]));
  // Skipping changes visibility, not whether this exact installation/target was already read.
  state.notificationReceipts = [...(state.lastResult?.updates || []), ...(state.lastResult?.skippedUpdates || [])].map((item) => {
    const key = notificationKey(item);
    return {
      key, firstSeenAt: previous.get(key)?.firstSeenAt || now,
      acknowledgedAt: previous.get(key)?.acknowledgedAt || ''
    };
  });
  const receipts = new Map(state.notificationReceipts.map((item) => [item.key, item]));
  state.notifications = (state.lastResult?.updates || []).map((item) => ({ ...item, ...receipts.get(notificationKey(item)) }));
}

function failureSummary(failures) {
  return failures.map((item) => `${item.id}: ${item.error}`).join('; ');
}

function reconcileQuota(state, scope) {
  if ((state.quotaScope || 'anonymous') !== scope && state.lastResult) {
    delete state.lastResult.githubQuota;
    for (const failure of state.lastResult.failedChecks) {
      if (failure.stage === 'rate-limit') delete failure.retryAt;
    }
  }
  state.quotaScope = scope;
}

async function pruneResults(state, records, now, paths, log) {
  if (!state.lastResult) return;
  const previousFailures = state.lastResult.failedChecks;
  const stale = new Set();
  const current = (item) => !stale.has(item.id) && isUpdateRecord(records[item.id], paths) &&
    item.installationFingerprint === installationFingerprint(records[item.id]);
  const rows = new Map([...(state.lastResult.coverage || []), ...state.lastResult.updates,
    ...state.lastResult.skippedUpdates].map(item => [item.id, item]));
  const invalid = [];
  await Promise.all([...rows.values()].map(async row => {
    if (!current(row) || row.status === 'unconfirmed') return;
    const record = records[row.id];
    if (!row.manifestFingerprint && (!record.source?.repoUrl || row.status === 'failed' && !row.currentVersion)) return;
    try {
      const local = await localManifest(record, paths);
      if (matchesManifest(row, local, record)) return;
      log('Discarding update after plugin manifest change', { id:row.id });
    } catch (error) {
      log('Cannot validate installed plugin manifest', { id:row.id, error:error.message });
      invalid.push({ id:row.id, name:record.installDirName || row.id, installationFingerprint:row.installationFingerprint,
        error:error.message, stage:'validation', retainedUpdate:false });
    }
    stale.add(row.id);
  }));
  state.lastResult = summarizeResult({
    ...state.lastResult,
    coverage: state.lastResult.coverage?.filter(current).concat(invalid.map(({ id, installationFingerprint }) =>
      ({ id, installationFingerprint, status:'failed' }))),
    updates: state.lastResult.updates.filter(current),
    skippedUpdates: state.lastResult.skippedUpdates.filter(current),
    failedChecks: previousFailures.filter(current).concat(invalid)
  });
  if ((invalid.length || previousFailures.length !== state.lastResult.failedCount) && state.lastError === failureSummary(previousFailures)) {
    state.lastError = failureSummary(state.lastResult.failedChecks);
  }
  updateNotifications(state, now);
}

function markResultFailed(state, message, now, ids = null) {
  if (!state.lastResult) return;
  const result = state.lastResult;
  const failures = new Map(result.failedChecks.map((item) => [item.id,
    !ids || ids.has(item.id) ? { ...item, error: message, stage: undefined, retryAt: undefined } : item
  ]));
  for (const row of result.coverage || []) {
    if (row.status === 'unconfirmed' || failures.has(row.id) || (ids && !ids.has(row.id))) continue;
    failures.set(row.id, {
      id: row.id, name: row.id, installationFingerprint: row.installationFingerprint, manifestFingerprint:row.manifestFingerprint,
      error: message, lastSuccessAt: row.lastSuccessAt || '', retainedUpdate: false
    });
  }
  const retain = (item) => {
    if (ids && !ids.has(item.id)) return item;
    const lastConfirmedAt = item.lastConfirmedAt || result.checkedAt || state.lastSuccessAt;
    failures.set(item.id, {
      id: item.id, name: item.name, installationFingerprint: item.installationFingerprint, manifestFingerprint:item.manifestFingerprint,
      error: message, lastSuccessAt: lastConfirmedAt, retainedUpdate: true
    });
    return { ...item, checkFailed: true, lastConfirmedAt };
  };
  state.lastResult = summarizeResult({
    ...result, updates: result.updates.map(retain), skippedUpdates: result.skippedUpdates.map(retain),
    coverage: result.coverage?.map(row => row.status !== 'unconfirmed' && (!ids || ids.has(row.id))
      ? { ...row, status: 'failed' } : row),
    failedChecks: [...failures.values()]
  });
  updateNotifications(state, now);
}

async function serialize(file, operation) {
  const previous = pendingOperations.get(file);
  let release;
  const turn = new Promise((resolve) => { release = resolve; });
  pendingOperations.set(file, turn);
  try {
    if (previous) await previous;
    return await operation();
  } finally {
    release();
    if (pendingOperations.get(file) === turn) pendingOperations.delete(file);
  }
}

/** No timers or filesystem work occur until a method is called. Dependencies stay bound to one profile. */
export function createUpdateScheduler(dependencies = {}) {
  const paths = { ...(dependencies.paths || getMarketPaths()) };
  const stateFile = path.join(paths.root, 'update-schedule.json');
  const now = dependencies.now || Date.now;
  const setTimer = dependencies.setTimeout || setTimeout;
  const clearTimer = dependencies.clearTimeout || clearTimeout;
  const log = dependencies.log || ((message, detail) => console.error('[agy-market:update-scheduler]', message, detail));
  const readSettings = dependencies.loadSettings || (() => readScheduleInput(paths.settingsFile, DEFAULT_SETTINGS, 'SETTINGS', value => {
    if (!isRecord(value)) throw new Error('设置格式无效');
    return { ...DEFAULT_SETTINGS, ...value };
  }));
  const readInstalled = dependencies.loadInstalledState || (() => readScheduleInput(paths.installedFile, { records: {} }, 'INSTALLED_STATE', value => {
    if (!isRecord(value?.records)) throw new Error('安装记录格式无效');
    return value;
  }));
  const readSkipped = dependencies.isUpdateSkipped || ((id, targetKey) => isUpdateSkipped(id, targetKey, { root: paths.root }));
  const check = async (options, scheduled) => {
    if (dependencies.checkUpdates) return { result:await dependencies.checkUpdates(options, scheduled) };
    if (getMarketPaths().root !== paths.root) throw new Error('更新检查配置目录发生变化，请重新创建调度器');
    return checkUpdatesScoped({ ...options, scheduled });
  };
  const lease = dependencies.withStateLease || ((operation) => withStateLease('update-schedule', operation, { root: paths.root }));
  let started = false;
  let timer = null;

  const timestamp = () => new Date(now()).toISOString();
  const readState = async () => {
    const missing = Symbol('missing schedule state');
    const saved = await readScheduleInput(stateFile, missing, 'UPDATE_SCHEDULE', validateState);
    if (saved !== missing) return saved;
    const value = await settings();
    return { ...emptyState(), enabled: value.autoCheckUpdates, intervalHours: value.updateCheckIntervalHours };
  };
  const writeState = async (state) => {
    await reconcileResults(state);
    return atomicWriteJson(stateFile, state);
  };

  async function reconcileResults(state) {
    if (!state.lastResult) return;
    await pruneResults(state, (await readInstalled()).records || {}, timestamp(), paths, log);
    const known = [...state.lastResult.updates, ...state.lastResult.skippedUpdates];
    const skipped = await Promise.all(known.map((item) => readSkipped(item.id, item.targetKey)));
    state.lastResult = summarizeResult({
      ...state.lastResult,
      updates: known.filter((_, index) => !skipped[index]),
      skippedUpdates: known.filter((_, index) => skipped[index])
    });
    updateNotifications(state, timestamp());
  }

  async function settings() {
    const value = await readSettings();
    if (typeof value.autoCheckUpdates !== 'boolean' || !UPDATE_CHECK_INTERVAL_HOURS.includes(value.updateCheckIntervalHours)) {
      throw Object.assign(new Error('settings.json · 自动更新检查设置无效，开关必须为布尔值，间隔必须为 1、3、6、12 或 24 小时'), { code: 'INVALID_SETTINGS' });
    }
    if (value.settingsRevision !== undefined && (!Number.isSafeInteger(value.settingsRevision) || value.settingsRevision < 0)) {
      throw Object.assign(new Error('settings.json · 设置修订号无效'), { code: 'INVALID_SETTINGS' });
    }
    return value;
  }

  function synchronize(state, value) {
    reconcileQuota(state, quotaScope(value));
    const changedInterval = state.intervalHours !== value.updateCheckIntervalHours;
    const newlyEnabled = !state.enabled && value.autoCheckUpdates;
    const interrupted = state.attempt !== null;
    const interruptedIds = state.attempt?.ids ? new Set(state.attempt.ids) : null;
    state.enabled = value.autoCheckUpdates;
    state.intervalHours = value.updateCheckIntervalHours;
    state.settingsRevision = value.settingsRevision ?? 0;
    if (interrupted) {
      state.lastError = `上次扩展更新检查中断（${state.attempt.startedAt}），等待重新检查`;
      log('Recovering interrupted check', { attempt: state.attempt.id, startedAt: state.attempt.startedAt });
      state.attempt = null;
      markResultFailed(state, state.lastError, timestamp(), interruptedIds);
    }
    if (!state.enabled) state.nextCheckAt = '';
    else if (changedInterval) state.nextCheckAt = new Date(now() + state.intervalHours * HOUR).toISOString();
    else if (newlyEnabled || !state.nextCheckAt) state.nextCheckAt = new Date(now() + INITIAL_DELAY).toISOString();
    else if (interrupted && !interruptedIds) state.nextCheckAt = timestamp();
  }

  async function status(state = null) {
    const value = state || await readState();
    await reconcileResults(value);
    reconcileQuota(value, quotaScope(await settings()));
    const { quotaScope: internalScope, ...visible } = value;
    return { ...visible, running: value.attempt !== null, unreadCount: value.notifications.filter((item) => !item.acknowledgedAt).length };
  }

  function limitedChecks(state) {
    return (state.lastResult?.failedChecks || []).filter(item =>
      item.stage === 'rate-limit' && Number.isFinite(Date.parse(item.retryAt)));
  }

  function arm(value, retry = false) {
    if (timer !== null) clearTimer(timer);
    timer = null;
    if (!started) return;
    const due = value?.enabled && value.nextCheckAt
      ? Math.max(0, Math.min(Date.parse(value.nextCheckAt), ...limitedChecks(value).map(item => Date.parse(item.retryAt))) - now())
      : SETTINGS_POLL_DELAY;
    timer = setTimer(() => {
      timer = null;
      return runScheduled().catch((error) => {
        // Background errors have no RPC caller; logging and a future retry are mandatory.
        log('Background check failed; will retry', { error: error.message, code: error.code || '', retryAfterMs: RETRY_DELAY });
      });
    }, retry ? RETRY_DELAY : Math.min(due, SETTINGS_POLL_DELAY));
    timer?.unref?.();
  }

  async function mutate(operation) {
    try {
      const result = await serialize(stateFile, () => lease(operation));
      arm(result.status);
      return result;
    } catch (error) {
      arm(null, true);
      log('Scheduler operation failed', { error: error.message, code: error.code || '' });
      throw error;
    }
  }

  async function prepare() {
    const state = await readState();
    synchronize(state, await settings());
    await reconcileResults(state);
    return state;
  }

  async function refresh() {
    return (await mutate(async () => {
      const state = await prepare();
      await writeState(state);
      return { status: await status(state) };
    })).status;
  }

  async function performCheck(options, automatic) {
    return mutate(async () => {
      const state = await prepare();
      if (automatic && (!state.enabled || Date.parse(state.nextCheckAt) > now())) {
        const due = limitedChecks(state).filter(item => Date.parse(item.retryAt) <= now());
        if (!state.enabled || !due.length) {
          await writeState(state);
          return { status: await status(state) };
        }
        options = { ids: due.map(item => item.id) };
        log('Retrying rate-limited extension checks', { count: due.length, nextCheckAt: state.nextCheckAt });
      }
      state.lastAttemptAt = timestamp();
      state.attempt = { id: randomUUID(), startedAt: state.lastAttemptAt, source: automatic ? 'automatic' : 'manual',
        ...(Array.isArray(options.ids) ? { ids: options.ids } : {}) };
      await writeState(state);
      log('Checking extension updates', { attempt: state.attempt.id, source: state.attempt.source });
      let result;
      const ids = Array.isArray(options.ids) ? new Set(options.ids) : null;
      try {
        const checked = await check(options, automatic);
        result = checked.result;
        if (checked.scope) reconcileQuota(state, checked.scope);
        validateResult(result);
        const previous = ids ? state.lastResult : null;
        const merge = (field) => [
          ...(previous?.[field] || []).filter((item) => !ids.has(item.id)),
          ...result[field].map((item) => field !== 'failedChecks' && !item.checkFailed
            ? { ...item, lastConfirmedAt: result.checkedAt } : item)
        ];
        state.lastResult = summarizeResult({
          ...result,
          checkedCount: previous ? Math.max(previous.checkedCount, result.checkedCount) : result.checkedCount,
          coverage: result.coverage && (!previous || previous.coverage)
            ? [...(previous?.coverage || []).filter(row => !ids.has(row.id)), ...result.coverage] : undefined,
          updates: merge('updates'), skippedUpdates: merge('skippedUpdates'), failedChecks: merge('failedChecks')
        });
        await reconcileResults(state);
        state.lastError = failureSummary(state.lastResult.failedChecks);
        if (!ids && !state.lastResult.failedCount) state.lastSuccessAt = timestamp();
      } catch (error) {
        state.lastError = error.message || String(error);
        markResultFailed(state, state.lastError, timestamp(), Array.isArray(options.ids) ? new Set(options.ids) : null);
        state.attempt = null;
        if (!ids) state.nextCheckAt = state.enabled ? new Date(now() + (error.code === 'AGY_UPDATE_CHECK_BUSY' ? RETRY_DELAY : state.intervalHours * HOUR)).toISOString() : '';
        try { await writeState(state); }
        catch (writeError) { throw new AggregateError([error, writeError], `更新检查失败，且无法保存失败记录：${writeError.message}`); }
        throw error;
      }
      state.attempt = null;
      if (!ids) state.nextCheckAt = state.enabled ? new Date(now() + state.intervalHours * HOUR).toISOString() : '';
      updateNotifications(state, timestamp());
      await writeState(state);
      log('Extension update check completed', { failedCount: state.lastResult.failedCount, updateCount: state.lastResult.updateCount, nextCheckAt: state.nextCheckAt });
      const visible = await status(state);
      return { result: ids ? result : visible.lastResult, status: visible };
    });
  }

  const runScheduled = async () => (await performCheck({ refreshCatalog: true }, true)).status;

  return {
    async start() { started = true; return refresh(); },
    stop() { started = false; if (timer !== null) clearTimer(timer); timer = null; },
    refresh,
    getStatus: () => status(),
    runScheduled,
    async checkUpdates(options = {}) { return (await performCheck(options, false)).result; },
    async acknowledge(keys) {
      if (!Array.isArray(keys) || keys.length > 1000 || keys.some((key) => typeof key !== 'string' || !key || key.length > 2000)) {
        throw new Error('更新提醒 keys 必须是有效提醒键的数组');
      }
      return (await mutate(async () => {
        const state = await prepare();
        const selected = new Set(keys);
        for (const notification of state.notifications) {
          if (selected.has(notification.key) && !notification.acknowledgedAt) notification.acknowledgedAt = timestamp();
        }
        await writeState(state);
        return { status: await status(state) };
      })).status;
    }
  };
}

function currentScheduler() {
  const paths = getMarketPaths();
  if (!schedulers.has(paths.root)) schedulers.set(paths.root, createUpdateScheduler({ paths }));
  return schedulers.get(paths.root);
}

export const startUpdateScheduler = () => currentScheduler().start();
export const stopUpdateScheduler = () => currentScheduler().stop();
export const refreshUpdateSchedule = () => currentScheduler().refresh();
export const checkUpdatesWithSchedule = (options) => currentScheduler().checkUpdates(options);
export const getUpdateScheduleStatus = () => currentScheduler().getStatus();
export const acknowledgeUpdateNotifications = (keys) => currentScheduler().acknowledge(keys);
