import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const html = await fs.readFile(new URL('../web/src/index.html', import.meta.url), 'utf8');
function element() {
  return { value: '', hidden: false, textContent: '', innerHTML: '', disabled: false, listeners: {},
    closest() { return this; },
    querySelectorAll() { return []; }, setAttribute(name, value) { this[name] = value; },
    addEventListener(name, fn) { this.listeners[name] = fn; } };
}
function harness(extra = {}) {
  const elements = new Map();
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const context = {
    lang: 'en', managementBusy: false, managementOpenSequence: 0, managementExtensionId: 'demo', currentPage: 'installed', openModal() {},
    extensionAnnotations: {}, personalGroups: [], installedItems: [], installedViews: { plugins: {} }, currentInstalledGroup: 'plugins',
    t: (key) => key, Bridge: { iconSvg() { return '<svg></svg>'; } },
    document: { getElementById: get }, console: { error() {} }, humanizeError: (error) => error.message,
    escapeHtml: (value) => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
    renderInstalledGrid() {}, renderCurrentView() {}, showToast() {}, loadInstalled: async () => {}, ...extra
  };
  vm.createContext(context);
  const start = html.indexOf('      function filterPersonalAnnotations(');
  const end = html.indexOf('      async function loadDiagnostics()', start);
  vm.runInContext(html.slice(start, end), context);
  return { context, get };
}

test('personal group filtering uses persisted annotations without changing extension types', () => {
  const { context } = harness();
  context.acceptExtensionAnnotations({ groups: ['Work', 'Empty'], annotations: [{ id: 'plugin', group: 'Work', note: 'notes' }, { id: 'skill', group: 'Work' }] });
  const plugins = [{ id: 'plugin', type: 'plugin' }, { id: 'other', type: 'plugin' }];
  assert.deepEqual(context.filterPersonalAnnotations(plugins, 'Work'), [plugins[0]]);
  assert.deepEqual(context.filterPersonalAnnotations(plugins, null), [plugins[1]]);
  assert.equal(context.filterPersonalAnnotations(plugins, ''), plugins);
  assert.throws(() => context.acceptExtensionAnnotations({}), /Invalid/);
});

test('task and backup history escape failure text and only enable verified rollback choices', () => {
  const { context, get } = harness();
  context.renderManagementCenter({ tasks: [{ id: '<task>', source: 'extension-install', status: 'failed', error: '<secret>' }],
    history: [{ extensionId: '<id>', version: '<version>', unavailableReason: '<missing>' }], components: {} });
  assert.match(get('management-history').innerHTML, /&lt;secret>/);
  assert.doesNotMatch(get('management-history').innerHTML, /<secret>/);
  context.renderExtensionBackups({ backups: [{ backupId: 'old', canRollback: false, unavailableReason: '<no receipt>' }] }, 'demo');
  assert.match(get('extension-backups').innerHTML, /disabled/);
  assert.match(get('extension-backups').innerHTML, /&lt;no receipt>/);
});

test('partial management errors are visible while successful history remains visible', () => {
  const { context, get } = harness();
  context.renderManagementCenter({ tasks: [], history: [{ extensionId: 'demo', version: '1' }], components: {
    installTasks: { status: 'error', error: 'cannot read tasks' },
    history: { status: 'error', error: { message: 'Partial history' },
      errors: [{ extensionId: 'broken-plugin', backupId: 'backup-one', error: 'Invalid receipt <details>' }] }
  } });
  assert.equal(get('management-error').hidden, false);
  assert.match(get('management-error').textContent, /cannot read tasks/);
  assert.match(get('management-error').textContent, /broken-plugin · backup-one: Invalid receipt <details>/);
  assert.match(get('management-history').innerHTML, /demo/);
});

test('backup controls require deletion confirmation and distinguish archive from rollback', async () => {
  const calls = [];
  let confirmed = false;
  const { context, get } = harness({ showConfirm: async () => confirmed, callAppTool: async (name, args) => {
    calls.push([name, args]);
    if (name === 'extension_backup_delete') return { ...args, status: 'deleted' };
    if (name === 'extension_backup_reconcile') return { ...args, status: 'reconciled' };
    if (name === 'extension_backups') return { backups: [] };
    if (name === 'management_overview') return { tasks: [], history: [] };
    throw new Error(name);
  } });
  const archive = { backupId: 'archive', backupPath: '/backup/archive', canDelete: true };
  const pending = { backupId: 'pending', canReconcile: true };
  const button = element();
  context.renderExtensionBackups({ backups: [archive, pending] }, 'demo');
  assert.match(get('extension-backups').innerHTML, /data-delete-backup="archive"/);
  assert.doesNotMatch(get('extension-backups').innerHTML, /data-delete-backup="pending"/);
  assert.match(get('extension-backups').innerHTML, /data-reconcile-backup="pending"/);
  await context.manageExtensionBackup('demo', archive, true, button);
  assert.equal(calls.length, 0);
  confirmed = true;
  await context.manageExtensionBackup('demo', archive, true, button);
  assert.equal(calls[0][0], 'extension_backup_delete');
  assert.equal(calls[0][1].confirmDelete, true);
  assert.match(get('extension-management-receipt').textContent, /Backup deleted/);
  await context.manageExtensionBackup('demo', pending, false, button);
  assert.ok(calls.some(([name]) => name === 'extension_backup_reconcile'));
  assert.match(get('extension-management-receipt').textContent, /previous transaction is closed/);
});

test('unsupported host management shows reason and manual path without an invented toggle', async () => {
  const { context, get } = harness({ callAppTool: async (name) => {
    if (name === 'extension_backups') return { backups: [] };
    if (name === 'extension_annotations') return { groups: ['Work'], annotations: [{ id: 'demo', group: 'Work', note: '<note>' }] };
    return { supported: false, reason: 'Read-only API', manualPath: 'Customizations > Installed' };
  } });
  await context.openExtensionManagement('demo');
  assert.match(get('extension-host-control').textContent, /Read-only API/);
  assert.match(get('extension-host-control').textContent, /Customizations > Installed/);
  assert.equal(get('extension-host-control').innerHTML, '');
  assert.equal(get('extension-personal-note').value, '<note>');
  assert.equal(get('btn-save-annotation').disabled, false);
});

test('unreadable annotations keep editing disabled rather than overwriting unknown saved notes', async () => {
  const { context, get } = harness({ callAppTool: async (name) => {
    if (name === 'extension_backups') return { backups: [] };
    if (name === 'extension_annotations') throw new Error('annotations unreadable');
    return { supported: false, reason: 'Read-only API' };
  } });
  await context.openExtensionManagement('demo');
  assert.equal(get('btn-save-annotation').disabled, true);
  assert.equal(get('extension-personal-note').disabled, true);
  assert.match(get('extension-management-error').textContent, /annotations unreadable/);
});

test('rollback cancellation never commits and preview exposes local file preservation', async () => {
  const calls = [];
  const { context } = harness({ callAppTool: async (name) => {
    calls.push(name);
    return { rollbackId: 'review', id: 'demo', backupId: 'old', currentVersion: '2', previousVersion: '1',
      risk: { requiresConfirmation: true }, localFiles: { preserved: [{ path: 'data/local.json' }], legacy: true }, expiresAt: 'tomorrow' };
  }, showConfirm: async (message) => { assert.match(message, /data\/local.json/); assert.match(message, /Legacy receipt/); return false; } });
  await context.reviewExtensionRollback('demo', 'old');
  assert.deepEqual(calls, ['extension_rollback_prepare']);
  assert.equal(context.managementBusy, false);
});

test('rollback commits only explicit review receipt and refreshes installed state', async () => {
  const calls = [];
  let refreshed = 0;
  const { context, get } = harness({ showConfirm: async () => true, loadInstalled: async () => { refreshed++; },
    callAppTool: async (name, args) => {
      calls.push([name, args]);
      if (name === 'extension_rollback_prepare') return { rollbackId: 'review', id: 'demo', backupId: 'old', risk: { requiresConfirmation: true } };
      if (name === 'extension_rollback_commit') return { id: 'demo', status: 'rolled-back', version: '1', targetPath: '/plugin', backupExistingPath: '/backup' };
      if (name === 'extension_backups') return { backups: [] };
      if (name === 'management_overview') return { tasks: [], history: [] };
      throw new Error(name);
    } });
  await context.reviewExtensionRollback('demo', 'old');
  const commit = calls.find(([name]) => name === 'extension_rollback_commit');
  assert.equal(commit[1].rollbackId, 'review');
  assert.equal(commit[1].acceptRollbackReview, true);
  assert.equal(refreshed, 1);
  assert.equal(get('extension-management-receipt').hidden, false);
  assert.match(get('extension-management-receipt').textContent, /\/backup/);
});

test('rollback backend failure remains visible and cannot appear as success', async () => {
  const { context, get } = harness({ callAppTool: async () => { throw new Error('backup changed'); } });
  get('extension-management-receipt').hidden = true;
  await context.reviewExtensionRollback('demo', 'old');
  assert.equal(get('extension-management-error').hidden, false);
  assert.match(get('extension-management-error').textContent, /backup changed/);
  assert.equal(get('extension-management-receipt').hidden, true);
});

function bindManagementControls(context) {
  const start = html.indexOf("      document.getElementById('installed-personal-group').addEventListener");
  const end = html.indexOf("      document.getElementById('btn-refresh-diag').addEventListener", start);
  vm.runInContext(html.slice(start, end), context);
}

test('retention control rejects invalid values before writing and confirms backend receipt', async () => {
  const writes = [];
  const { context, get } = harness({ callAppTool: async (name, args) => { writes.push([name, args]); return args; } });
  bindManagementControls(context);
  const button = get('btn-save-backup-retention');
  for (const value of ['', '0', '21', '1.5']) {
    get('setting-backup-retention').value = value;
    await button.listeners.click({ currentTarget: button });
    assert.equal(get('backup-retention-status').role, 'alert');
  }
  assert.equal(writes.length, 0);
  get('setting-backup-retention').value = '3';
  await button.listeners.click({ currentTarget: button });
  assert.equal(writes[0][0], 'settings_set');
  assert.equal(writes[0][1].backupRetentionCount, 3);
  assert.match(get('backup-retention-status').textContent, /retain 3/);
});

test('diagnostics downloads only backend redacted report and preserves failures', async () => {
  let fail = false;
  const { context, get } = harness({ callAppTool: async (name) => {
    assert.equal(name, 'diagnostics_export');
    if (fail) throw new Error('redaction failed');
    return { filename: 'diagnostics.json', report: { redacted: true } };
  } });
  const downloads = [];
  context.downloadManagementJson = (...args) => downloads.push(args);
  bindManagementControls(context);
  const button = get('btn-export-diagnostics');
  await button.listeners.click({ currentTarget: button });
  assert.equal(downloads[0][0].redacted, true);
  fail = true;
  await button.listeners.click({ currentTarget: button });
  assert.equal(downloads.length, 1);
  assert.equal(get('diagnostics-error').hidden, false);
  assert.match(get('diagnostics-error').textContent, /redaction failed/);
});

function bindBackupDownload(context) {
  const start = html.indexOf("      document.getElementById('btn-download-backup').addEventListener");
  const end = html.indexOf("      document.getElementById('btn-upload-backup').addEventListener", start);
  vm.runInContext(html.slice(start, end), context);
}

for (const [kind, buttonId, errorId, bind] of [
  ['diagnostics', 'btn-export-diagnostics', 'diagnostics-error', bindManagementControls],
  ['backup', 'btn-download-backup', 'backup-download-error', bindBackupDownload]
]) {
  test(`${kind} download waits for host acknowledgement before displaying request acceptance`, async () => {
    let acknowledge;
    const receipt = new Promise((resolve) => { acknowledge = resolve; });
    const notices = [];
    const downloads = [];
    const { context, get } = harness({
      callAppTool: async () => kind === 'diagnostics' ? { filename: 'diagnostics.json', report: { redacted: true } } : { items: [] },
      Bridge: { downloadJsonFile: async (...args) => { downloads.push(args); await receipt; } },
      showToast: (message) => notices.push(message)
    });
    bind(context);
    const button = get(buttonId);
    const pending = button.listeners.click({ currentTarget: button });
    await new Promise(setImmediate);
    assert.equal(button.disabled, true);
    assert.deepEqual(notices, []);
    assert.equal(downloads.length, 1);
    if (kind === 'diagnostics') assert.equal(downloads[0][0].redacted, true);
    acknowledge({});
    await pending;
    assert.equal(button.disabled, false);
    assert.match(notices[0], /host accepted.*download request/i);
    assert.doesNotMatch(notices[0], /downloaded|saved/i);
    assert.equal(get(errorId).hidden, true);
  });

  test(`${kind} download reports unsupported, denied, and asynchronous failures without a success toast`, async () => {
    for (const message of ['Host does not support file downloads', 'Download denied or cancelled', 'Host download request timed out']) {
      const notices = [];
      const { context, get } = harness({
        callAppTool: async () => kind === 'diagnostics' ? { filename: 'diagnostics.json', report: { redacted: true } } : { items: [] },
        Bridge: { downloadJsonFile: async () => { await Promise.resolve(); throw new Error(message); } },
        showToast: (notice) => notices.push(notice)
      });
      bind(context);
      const button = get(buttonId);
      await button.listeners.click({ currentTarget: button });
      assert.equal(button.disabled, false);
      assert.equal(get(errorId).hidden, false);
      assert.equal(get(errorId).textContent, message);
      assert.deepEqual(notices, []);
    }
  });
}
