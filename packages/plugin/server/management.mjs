import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { listAntigravityExtensions } from './local-extensions.mjs';
import { listInstallTasks } from './install-tasks.mjs';
import { getMarketUpdateStatus } from './market-self-update.mjs';
import { getNetworkDiagnostics } from './network.mjs';
import { atomicWriteJson, ensureMarketDirs } from './state.mjs';
import { assertMarketUpdateDir } from './market-update-worker.mjs';
import { withStateLease } from './state-lease.mjs';

const pendingWrites = new Map();
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = (value) => createHash('sha256').update(value).digest('hex');
const errorData = (error) => ({ code: error?.code || 'MANAGEMENT_ERROR', message: error?.message || String(error) });
const checkedId = (id) => {
  if (typeof id !== 'string' || !id.trim() || id.length > 512 || /[\u0000-\u001f\u007f]/.test(id) || ['__proto__', 'constructor', 'prototype'].includes(id)) {
    throw new Error('无效的扩展 ID');
  }
  return id;
};
const checkedText = (value, max, label) => {
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) throw new Error(`${label}格式无效或超过 ${max} 字符`);
  return value;
};

// Version changes keep personal annotations; a different path or source cannot inherit them.
function annotationIdentity(item) {
  checkedId(item.id);
  if (typeof item.targetPath !== 'string' || !path.isAbsolute(item.targetPath)) throw new Error('扩展安装路径无效');
  const target = path.resolve(item.targetPath);
  // Unmanaged entries expose the manifest-declared origin separately. A catalog
  // suggestion may change independently of the installed files, so never bind it.
  const origin = item.source?.repoUrl || item.detectedRepoUrl || item.referenceSourceFingerprint || '';
  return hash(JSON.stringify([item.id, process.platform === 'win32' ? target.toLowerCase() : target,
    item.type || '', origin, item.source?.subdir || '']));
}

function portableAnnotationSource(item) {
  const origin = item.source?.repoUrl || item.detectedRepoUrl || item.referenceSourceFingerprint;
  return origin ? hash(JSON.stringify([item.type || '', origin, item.source?.subdir || ''])) : null;
}

export function validateBackupOrganization(value) {
  if (!object(value) || value.version !== 1 || !Array.isArray(value.groups) || !Array.isArray(value.annotations) ||
      value.groups.length > 5000 || value.annotations.length > 50000) throw new Error('备份分组备注格式无效');
  const seen = new Set();
  for (const group of value.groups) if (!checkedText(group, 64, '分组').trim() || group !== group.trim()) throw new Error('备份分组格式无效');
  for (const entry of value.annotations) {
    checkedId(entry?.id);
    checkedText(entry.group, 64, '分组');
    if (entry.group !== entry.group.trim()) throw new Error('备份分组格式无效');
    checkedText(entry.note, 2000, '备注');
    if (seen.has(entry.id) || entry.sourceKey !== null && !/^[a-f0-9]{64}$/.test(entry.sourceKey)) throw new Error('备份备注来源或 ID 无效');
    seen.add(entry.id);
  }
  return value;
}

function validateInventory(items) {
  if (!Array.isArray(items)) throw new Error('扩展盘点结果无效');
  const seen = new Set();
  for (const item of items) {
    annotationIdentity(item);
    if (seen.has(item.id)) throw new Error('扩展盘点包含重复 ID');
    seen.add(item.id);
  }
  return items;
}

function validateAnnotations(state) {
  if (!object(state) || state.version !== 1 || !object(state.entries)) throw new Error('扩展分组备注记录损坏');
  if (state.groups !== undefined && (!Array.isArray(state.groups) ||
      state.groups.some((group) => typeof group !== 'string' || !group.trim() || checkedText(group, 64, '分组') !== group.trim()) ||
      new Set(state.groups).size !== state.groups.length)) throw new Error('扩展分组记录损坏');
  for (const [identity, entry] of Object.entries(state.entries)) {
    if (!/^[a-f0-9]{64}$/.test(identity) || !object(entry) || entry.identity !== identity ||
        !Number.isFinite(Date.parse(entry.updatedAt))) throw new Error('扩展分组备注记录损坏');
    checkedId(entry.id);
    checkedText(entry.group, 64, '分组');
    checkedText(entry.note, 2000, '备注');
  }
  return state;
}

function annotationGroups(state) {
  return new Set([...(state.groups || []), ...Object.values(state.entries).map((entry) => entry.group).filter(Boolean)]);
}

export function getHostManagementCapabilities() {
  return { supported: false, reason: '当前连接未提供经过验证的扩展启停接口',
    manualPath: 'Antigravity → 自定义扩展 → 已安装', hostLoad: { status: 'unconfirmed' } };
}

const STATUSES = new Set(['idle', 'unsupported', 'preparing', 'awaiting-confirmation', 'installing', 'installed',
  'completed', 'cancelled', 'failed', 'interrupted', 'queued', 'applying', 'release-changed', 'recovery-required', 'unavailable']);
const PHASES = new Set(['preparing', 'downloading', 'scanning', 'awaiting-confirmation', 'installing', 'installed',
  'completed', 'queued', 'verifying', 'backing-up', 'replacing', 'rolling-back', 'failed', 'cancelled', 'interrupted',
  'resolving', 'reading-tree', 'extracting', 'converting', 'validating', 'comparing', 'prepared', 'applying', 'release-changed']);
const ERROR_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'EINVAL', 'EIO', 'ENOSPC', 'EBUSY', 'ETIMEDOUT', 'ECONNRESET',
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ABORT_ERR', 'INVENTORY_INCOMPLETE', 'AGY_INSTALL_STATE_BUSY', 'AGY_INSTALL_TASK_BUSY',
  'AGY_UPDATE_CHECK_BUSY', 'AGY_UPDATE_SCHEDULE_BUSY', 'AGY_ANNOTATIONS_BUSY', 'AGY_INSTALL_INTERRUPTED',
  'AGY_INSTALL_OWNER_UNRESPONSIVE', 'AGY_INSTALL_STAGING_MISSING', 'AGY_INSTALL_CANCELLED', 'AGY_INSTALL_TARGET_BUSY',
  'AGY_INSTALL_RETRY_STAGING_INVALID', 'AGY_INSTALL_TASK_STATE_WRITE_FAILED', 'AGY_EXTENSION_UPDATE_RECOVERY_REQUIRED']);
const ACTIVATION_STATUSES = new Set(['package-invalid', 'installed-on-disk', 'unconfirmed', 'inspection-failed']);
const VALIDATION_STATUSES = new Set(['passed', 'failed', 'unavailable']);
const VALIDATION_ISSUES = new Set(['MISSING_ENTRY', 'INVALID_ENTRY', 'INVALID_CONFIG', 'MISSING_INSTALLATION', 'INVALID_MANIFEST', 'CLI_VALIDATION_FAILED']);
const HOST_LOAD_STATUSES = new Set(['unconfirmed', 'loaded', 'failed']);
const HOST_LOAD_REASONS = new Set(['no-host-receipt', 'recovered-install-record']);
const ROUTE_SOURCES = new Set(['direct', 'proxy', 'mirror', 'jsdelivr']);
const enumValue = (value, values) => values.has(value) ? value : 'unknown';
const versionValue = (value) => typeof value === 'string' && /^v?\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value) ? value : null;
const dateValue = (value) => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) && Number.isFinite(Date.parse(value)) ? value : null;
const countValue = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;

// Error messages are arbitrary third-party text. Export only known codes, never
// regex-redact a message and assume its remaining words contain no credentials.
function diagnosticError(error, depth = 0) {
  if (!error) return null;
  return { code: ERROR_CODES.has(error.code) ? error.code : 'UNCLASSIFIED_ERROR',
    message: '错误详情已省略，以保护凭据和本地路径',
    ...(depth < 3 && error.cause ? { cause: diagnosticError(error.cause, depth + 1) } : {}) };
}

function diagnosticTask(task) {
  return { source: enumValue(task.source, new Set(['extension-install', 'market-self-update', 'extension-update', 'extension-rollback'])),
    reference: hash(String(task.id || '')).slice(0, 16), status: enumValue(task.status, STATUSES), phase: enumValue(task.phase, PHASES),
    createdAt: dateValue(task.createdAt), updatedAt: dateValue(task.updatedAt), version: versionValue(task.version),
    error: diagnosticError(task.error), completionWarning: diagnosticError(task.completionWarning),
    activationGuide: diagnosticActivation(task.activationGuide) };
}

function diagnosticActivation(guide) {
  if (!object(guide)) return null;
  const validation = guide.packageValidation;
  return { status: enumValue(guide.status, ACTIVATION_STATUSES),
    installedOnDisk: typeof guide.installedOnDisk === 'boolean' ? guide.installedOnDisk : null,
    packageValidation: object(validation) ? {
      status: enumValue(validation.status, VALIDATION_STATUSES),
      issues: Array.isArray(validation.issues) ? validation.issues.map((issue) => ({ code: enumValue(issue?.code, VALIDATION_ISSUES) })) : null,
      cli: object(validation.cli) ? { ran: typeof validation.cli.ran === 'boolean' ? validation.cli.ran : null,
        valid: typeof validation.cli.valid === 'boolean' ? validation.cli.valid : null } : null
    } : null,
    hostLoad: object(guide.hostLoad) ? { status: enumValue(guide.hostLoad.status, HOST_LOAD_STATUSES),
      reason: enumValue(guide.hostLoad.reason, HOST_LOAD_REASONS) } : { status: 'unconfirmed', reason: 'no-host-receipt' },
    error: diagnosticError(guide.error) };
}

async function managementInventory() {
  const result = await listAntigravityExtensions();
  if (result.warnings.length) {
    const error = new Error(`扩展盘点未完成，分组与备注未修改：${result.warnings.join('；')}`);
    error.code = 'INVENTORY_INCOMPLETE';
    console.error('[agy-market:management] Inventory incomplete', { warnings: result.warnings });
    throw error;
  }
  return result.items;
}

export function createManagementService({
  paths = ensureMarketDirs, inventory = managementInventory, installTasks = listInstallTasks,
  selfUpdate = getMarketUpdateStatus, network = getNetworkDiagnostics,
  history = async () => (await import('./extension-history.mjs')).listExtensionHistory(),
  version = async () => JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8')).version,
  writeJson = atomicWriteJson, now = () => new Date().toISOString()
} = {}) {
  async function annotationStore() {
    const p = await paths();
    const root = path.join(await fs.realpath(path.dirname(p.root)), path.basename(p.root));
    await assertMarketUpdateDir(root);
    const file = path.join(root, 'extension-annotations.json');
    return { ...p, root, file };
  }

  async function readAnnotations(file) {
    let stat;
    try { stat = await fs.lstat(file); }
    catch (error) {
      if (error.code === 'ENOENT') return { version: 1, entries: {} };
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('扩展分组备注文件必须是普通文件');
    return validateAnnotations(JSON.parse(await fs.readFile(file, 'utf8')));
  }

  function annotationResult(state, items) {
    const annotations = items.flatMap((item) => {
      const entry = state.entries[annotationIdentity(item)];
      return entry ? [{ id: item.id, group: entry.group, note: entry.note, updatedAt: entry.updatedAt }] : [];
    });
    return { annotations, groups: [...annotationGroups(state)].sort() };
  }

  async function getExtensionAnnotations() {
    const store = await annotationStore();
    const [state, items] = await Promise.all([readAnnotations(store.file), inventory()]);
    return annotationResult(state, validateInventory(items));
  }

  async function exportBackupOrganization() {
    const store = await annotationStore();
    const [state, items] = await Promise.all([readAnnotations(store.file), inventory()]);
    validateInventory(items);
    return { version: 1, groups: [...annotationGroups(state)].sort(), annotations: items.flatMap((item) => {
      const entry = state.entries[annotationIdentity(item)];
      return entry ? [{ id: item.id, sourceKey: portableAnnotationSource(item), group: entry.group, note: entry.note }] : [];
    }) };
  }

  async function importBackupOrganization(value) {
    validateBackupOrganization(value);
    const result = { applied: [], unchanged: [], unresolved: [] };
    await updateAnnotations((state, items, groups) => {
      for (const group of value.groups) groups.add(group.trim());
      for (const entry of value.annotations) {
        const matches = entry.sourceKey ? items.filter((item) => item.existsOnDisk !== false && portableAnnotationSource(item) === entry.sourceKey) : [];
        const item = matches.find((item) => item.id === entry.id) || (matches.length === 1 ? matches[0] : null);
        if (!item) {
          result.unresolved.push({ id: entry.id, reason: '扩展未安装或无法唯一确认相同来源，备注未绑定' });
          continue;
        }
        const identity = annotationIdentity(item);
        const current = state.entries[identity];
        if (current) {
          if (current.group === entry.group && current.note === entry.note) result.unchanged.push(entry.id);
          else result.unresolved.push({ id: entry.id, reason: '本机已有不同分组或备注，已保留本机内容' });
          continue;
        }
        if (entry.group || entry.note) state.entries[identity] = { identity, id: item.id, group: entry.group, note: entry.note, updatedAt: now() };
        if (entry.group) groups.add(entry.group);
        result.applied.push(entry.id);
      }
      return { action: 'restore-organization', applied: result.applied.length, unresolved: result.unresolved.length };
    });
    return result;
  }

  async function updateAnnotations(change) {
    const store = await annotationStore();
    const write = () => withStateLease('extension-annotations', async () => {
      const [state, items] = await Promise.all([readAnnotations(store.file), inventory()]);
      validateInventory(items);
      const groups = annotationGroups(state);
      const audit = change(state, items, groups);
      state.groups = [...groups].sort();
      validateAnnotations(state);
      await writeJson(store.file, state);
      console.error('[agy-market:management] Personal organization saved', audit);
      return annotationResult(state, items);
    }, { root: store.root });
    const previous = pendingWrites.get(store.file);
    const pending = previous ? previous.then(write, write) : write();
    pendingWrites.set(store.file, pending);
    try { return await pending; }
    finally { if (pendingWrites.get(store.file) === pending) pendingWrites.delete(store.file); }
  }

  async function setExtensionAnnotation({ id, group = '', note = '', requireExistingGroup = false } = {}) {
    checkedId(id);
    group = checkedText(group, 64, '分组').trim();
    note = checkedText(note, 2000, '备注');
    return updateAnnotations((state, items, groups) => {
      if (group && requireExistingGroup && !groups.has(group)) throw new Error('分组已不存在，请刷新分组列表');
      const item = items.find((entry) => entry.id === id && entry.existsOnDisk !== false);
      if (!item) throw new Error('扩展不存在或已卸载，请刷新已安装列表');
      const identity = annotationIdentity(item);
      const current = new Set(items.filter((entry) => entry.existsOnDisk !== false).map(annotationIdentity));
      for (const key of Object.keys(state.entries)) if (!current.has(key)) delete state.entries[key];
      if (!group && !note) delete state.entries[identity];
      else state.entries[identity] = { identity, id, group, note, updatedAt: now() };
      if (group) groups.add(group);
      return { action: 'annotate', identity, hasGroup: Boolean(group), hasNote: Boolean(note) };
    });
  }

  async function changeExtensionGroup({ action, name, newName } = {}) {
    if (!['create', 'rename', 'delete'].includes(action)) throw new Error('无效的分组操作');
    name = checkedText(name, 64, '分组').trim();
    const destination = action === 'rename' ? checkedText(newName, 64, '分组').trim() : '';
    if (!name || (action === 'rename' && !destination)) throw new Error('请输入分组名称');
    return updateAnnotations((state, _items, groups) => {
      if (action === 'create') {
        if (groups.has(name)) throw new Error('分组已存在');
        groups.add(name);
        return { action };
      }
      if (!groups.has(name)) throw new Error('分组已不存在，请刷新分组列表');
      if (destination === name) return { action, changed: 0 };
      if (destination && groups.has(destination)) throw new Error('分组已存在');
      groups.delete(name);
      if (destination) groups.add(destination);
      let changed = 0;
      for (const [identity, entry] of Object.entries(state.entries)) {
        if (entry.group !== name) continue;
        if (destination || entry.note) state.entries[identity] = { ...entry, group: destination, updatedAt: now() };
        else delete state.entries[identity];
        changed += 1;
      }
      return { action, changed };
    });
  }

  async function getManagementOverview() {
    const components = {};
    async function component(name, read, validate) {
      try {
        const value = await read();
        validate(value);
        components[name] = { status: 'ok' };
        return value;
      } catch (error) {
        components[name] = { status: 'error', error: errorData(error) };
        console.error('[agy-market:management] Component failed', { component: name, code: diagnosticError(error).code });
        return null;
      }
    }
    const [installs, update, installed, retained] = await Promise.all([
      component('installTasks', installTasks, (v) => { if (!Array.isArray(v?.tasks) || v.tasks.some((task) => !object(task) || typeof task.taskId !== 'string' || typeof task.status !== 'string')) throw new Error('安装任务列表无效'); }),
      component('selfUpdate', selfUpdate, (v) => { if (!object(v) || typeof v.status !== 'string') throw new Error('市场更新状态无效'); }),
      component('installed', inventory, validateInventory),
      component('history', history, (v) => { if (!Array.isArray(v?.entries) || v.entries.some((entry) => !object(entry) || typeof entry.backupId !== 'string') || (v.errors !== undefined && !Array.isArray(v.errors))) throw new Error('扩展历史记录无效'); })
    ]);
    if (retained?.errors?.length) components.history = { status: 'error', errors: retained.errors, error: { code: 'HISTORY_PARTIAL', message: '部分扩展历史读取失败' } };
    const tasks = (installs?.tasks || []).map((task) => ({ source: 'extension-install', id: task.taskId,
      sourceLabel: /^(?:https:\/\/github\.com\/)?([\w.-]+(?:\/[\w.-]+)?)(?:[/?#]|$)/i.exec(task.options?.source || '')?.[1],
      status: task.status, phase: task.progress?.phase || task.status, createdAt: task.createdAt, updatedAt: task.updatedAt,
      error: task.error, completionWarning: task.completionWarning, activationGuide: task.activationGuide,
      canCancel: ['preparing', 'awaiting-confirmation'].includes(task.status),
      canRetry: ['failed', 'interrupted', 'cancelled'].includes(task.status), canConfirm: task.status === 'awaiting-confirmation' }));
    if (update && !['idle', 'unsupported'].includes(update.status)) tasks.push({ source: 'market-self-update', id: update.jobId || 'market-self-update',
      status: update.status, phase: update.progress?.phase || update.status, version: update.version,
      createdAt: update.createdAt, updatedAt: update.updatedAt, error: update.error, canCancel: update.canCancel === true });
    const entries = retained?.entries || [];
    for (const entry of entries) tasks.push({ source: entry.operation === 'rollback' ? 'extension-rollback' : 'extension-update',
      id: entry.backupId, extensionId: entry.extensionId, status: entry.status, phase: entry.status,
      createdAt: entry.createdAt, version: entry.version, error: entry.error || (entry.unavailableReason ? { message: entry.unavailableReason } : undefined) });
    tasks.sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
    return { generatedAt: now(), tasks, selfUpdate: update, history: entries, historyTotal: retained?.total ?? entries.length, historyScope: 'retained-backups', components,
      installedCount: installed?.length ?? null, hostManagement: getHostManagementCapabilities() };
  }

  async function buildDiagnosticReport() {
    const readNetwork = async () => {
      const value = await network();
      if (!object(value?.network) || !Array.isArray(value.network.workingRoutes) || !Array.isArray(value.network.cooldowns)) throw new Error('网络诊断结果无效');
      return value;
    };
    const [overviewResult, routesResult, versionResult] = await Promise.allSettled([getManagementOverview(), readNetwork(), version()]);
    const overview = overviewResult.status === 'fulfilled' ? overviewResult.value : null;
    const components = {};
    for (const [name, result] of Object.entries(overview?.components || {})) components[name] = {
      status: result.status, ...(result.status === 'error' ? { error: diagnosticError(result.error), failureCount: result.errors?.length || 1 } : {}) };
    if (!overview) components.overview = { status: 'error', error: diagnosticError(overviewResult.reason) };
    components.network = { status: routesResult.status === 'fulfilled' ? 'ok' : 'error',
      ...(routesResult.status === 'rejected' ? { error: diagnosticError(routesResult.reason) } : {}) };
    components.version = { status: versionResult.status === 'fulfilled' && versionValue(versionResult.value) ? 'ok' : 'error' };
    const routes = routesResult.status === 'fulfilled' ? routesResult.value?.network : null;
    const route = (entry) => ({ source: enumValue(typeof entry?.source === 'string' ? entry.source.split('@', 1)[0] : '', ROUTE_SOURCES),
      failures: countValue(entry?.failures), remainingSec: countValue(entry?.remainingSec) });
    const generatedAt = now();
    const report = { schemaVersion: 1, generatedAt,
      privacy: { policy: 'allowlist-v1', notesIncluded: false, configurationIncluded: false, pathsIncluded: false, rawErrorsIncluded: false },
      runtime: { marketVersion: versionResult.status === 'fulfilled' ? versionValue(versionResult.value) : null,
        nodeVersion: versionValue(process.version), platform: process.platform, architecture: process.arch, osRelease: /^\d+(?:\.\d+){1,3}$/.test(os.release()) ? os.release() : null },
      components, installedCount: countValue(overview?.installedCount), tasks: (overview?.tasks || []).map(diagnosticTask),
      network: { workingRoutes: (routes?.workingRoutes || []).map(route), cooldowns: (routes?.cooldowns || []).map(route) },
      hostActivation: { status: 'unconfirmed', reason: 'No verified host runtime receipt is available' } };
    return { filename: `agy-market-diagnostics-${generatedAt.replace(/[:.]/g, '-')}.json`, report };
  }

  return { getManagementOverview, getExtensionAnnotations, setExtensionAnnotation, changeExtensionGroup, buildDiagnosticReport,
    exportBackupOrganization, importBackupOrganization };
}

export const { getManagementOverview, getExtensionAnnotations, setExtensionAnnotation, changeExtensionGroup, buildDiagnosticReport,
  exportBackupOrganization, importBackupOrganization } = createManagementService();
