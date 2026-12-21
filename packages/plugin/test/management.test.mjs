import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createManagementService, getHostManagementCapabilities } from '../server/management.mjs';
import { withStateLease } from '../server/state-lease.mjs';

const timestamp = '2026-12-08T08:00:00.000Z';
async function fixture(t, overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-management-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const items = [{ id: 'one', type: 'plugin', targetPath: path.join(root, 'one'), existsOnDisk: true, source: { repoUrl: 'https://github.com/example/one' } },
    { id: 'external__skill__local', type: 'skill', targetPath: path.join(root, 'local'), existsOnDisk: true, managed: false }];
  const options = { paths: async () => ({ root }), inventory: async () => items,
    installTasks: async () => ({ tasks: [] }), selfUpdate: async () => ({ status: 'idle' }),
    history: async () => ({ entries: [], errors: [], scope: 'retained-backups' }),
    network: async () => ({ network: { workingRoutes: [], cooldowns: [] } }),
    version: async () => '0.1.18', now: () => timestamp, ...overrides };
  return { root, items, options, service: createManagementService(options) };
}

test('annotations support local items, serialize concurrent writes, and persist only market metadata', async (t) => {
  const { root, service, options } = await fixture(t);
  await Promise.all([service.setExtensionAnnotation({ id: 'one', group: 'Work', note: 'personal' }),
    createManagementService(options).setExtensionAnnotation({ id: 'external__skill__local', group: 'Writing', note: 'local note' })]);
  const result = await service.getExtensionAnnotations();
  assert.equal(result.annotations.length, 2);
  assert.deepEqual(result.groups, ['Work', 'Writing']);
  const stored = await fs.readFile(path.join(root, 'extension-annotations.json'), 'utf8');
  assert.equal(stored.includes('github.com'), false);
  assert.equal(stored.includes(root), false);
  assert.deepEqual(await fs.readdir(root), ['extension-annotations.json']);
  const { version, entries } = JSON.parse(stored);
  await fs.writeFile(path.join(root, 'extension-annotations.json'), JSON.stringify({ version, entries }));
  assert.deepEqual((await service.getExtensionAnnotations()).groups, ['Work', 'Writing']);
  await service.setExtensionAnnotation({ id: 'one', group: '', note: '' });
  assert.equal((await service.getExtensionAnnotations()).annotations.length, 1);
});

test('backup restores empty groups and source-bound notes across paths without replacing local notes', async (t) => {
  const original = await fixture(t);
  await original.service.changeExtensionGroup({ action: 'create', name: 'Empty' });
  await original.service.setExtensionAnnotation({ id: 'one', group: 'Work', note: 'portable note' });
  await original.service.setExtensionAnnotation({ id: 'external__skill__local', note: 'unconfirmed local source' });
  const backup = await original.service.exportBackupOrganization();
  assert.equal(JSON.stringify(backup).includes(original.root), false);
  const restored = await fixture(t);
  restored.items[0].id = 'same-source-different-path-id';
  const receipt = await restored.service.importBackupOrganization(backup);
  assert.deepEqual(receipt.applied, ['one']);
  assert.equal(receipt.unresolved.length, 1);
  assert.ok((await restored.service.getExtensionAnnotations()).groups.includes('Empty'));
  await restored.service.setExtensionAnnotation({ id: restored.items[0].id, note: 'keep local' });
  assert.equal((await restored.service.importBackupOrganization(backup)).unresolved.length, 2);
  assert.equal((await restored.service.getExtensionAnnotations()).annotations[0].note, 'keep local');
  restored.items[0].source.repoUrl = 'https://github.com/other/repo';
  assert.equal((await restored.service.importBackupOrganization(backup)).applied.length, 0);
  await assert.rejects(restored.service.importBackupOrganization({ ...backup, annotations: [...backup.annotations, backup.annotations[0]] }), /无效/);
  await assert.rejects(restored.service.importBackupOrganization({ ...backup, annotations: [{ ...backup.annotations[0], group: ' bad ' }] }), /无效/);
  await restored.service.getExtensionAnnotations();
});

test('empty groups persist and renaming or deleting them updates members without losing notes', async (t) => {
  const { service } = await fixture(t);
  const items = await service.getExtensionAnnotations();
  assert.deepEqual(items.groups, []);
  assert.deepEqual((await service.changeExtensionGroup({ action: 'create', name: 'Work' })).groups, ['Work']);
  assert.deepEqual((await service.getExtensionAnnotations()).groups, ['Work']);
  await service.setExtensionAnnotation({ id: 'one', group: 'Work', note: 'Keep this note' });
  await assert.rejects(service.changeExtensionGroup({ action: 'create', name: 'Work' }), /已存在/);
  const renamed = await service.changeExtensionGroup({ action: 'rename', name: 'Work', newName: 'Team' });
  assert.deepEqual(renamed.groups, ['Team']);
  assert.equal(renamed.annotations[0].group, 'Team');
  const deleted = await service.changeExtensionGroup({ action: 'delete', name: 'Team' });
  assert.deepEqual(deleted.groups, []);
  assert.equal(deleted.annotations[0].group, '');
  assert.equal(deleted.annotations[0].note, 'Keep this note');
  await assert.rejects(service.setExtensionAnnotation({ id: 'one', group: 'Team', note: '', requireExistingGroup: true }), /已不存在/);
  assert.deepEqual(await service.getExtensionAnnotations(), deleted);
});

test('annotations survive updates but cannot attach to a replaced source or path', async (t) => {
  const { service, items, root } = await fixture(t);
  await service.setExtensionAnnotation({ id: 'one', group: 'Tools', note: 'keep' });
  Object.assign(items[0], { updatedAt: timestamp, installationFingerprint: 'changed' });
  Object.assign(items[0].source, { installedVersion: '2.0.0', commit: 'new' });
  assert.equal((await service.getExtensionAnnotations()).annotations[0].note, 'keep');
  items[0].source.repoUrl = 'https://github.com/another/source';
  assert.equal((await service.getExtensionAnnotations()).annotations.length, 0);
  items[0].source.repoUrl = 'https://github.com/example/one';
  items[0].targetPath = path.join(root, 'other');
  assert.equal((await service.getExtensionAnnotations()).annotations.length, 0);
});

test('unmanaged annotation identity follows declared origin and ignores catalog suggestions', async (t) => {
  const { service, items } = await fixture(t);
  const local = items[1];
  Object.assign(local, { detectedRepoUrl: 'https://github.com/example/local', matchedRepoUrl: 'https://github.com/example/local' });
  await service.setExtensionAnnotation({ id: local.id, group: 'Local', note: 'original manifest' });
  local.matchedRepoUrl = 'https://github.com/catalog/new-suggestion';
  local.matchedSubdir = 'new/suggestion';
  assert.equal((await service.getExtensionAnnotations()).annotations[0].note, 'original manifest');
  local.detectedRepoUrl = 'https://github.com/different/replacement';
  assert.deepEqual((await service.getExtensionAnnotations()).annotations, []);
  delete local.detectedRepoUrl;
  assert.deepEqual((await service.getExtensionAnnotations()).annotations, []);
});

test('invalid annotation input and corrupt saved records fail without overwriting', async (t) => {
  const { service, root, items } = await fixture(t);
  for (const input of [{ id: 'missing' }, { id: '__proto__' }, { id: 'one', group: 'x'.repeat(65) },
    { id: 'one', note: 'x'.repeat(2001) }, { id: 'one', note: '\u0000' }]) {
    await assert.rejects(service.setExtensionAnnotation(input));
  }
  items[0].existsOnDisk = false;
  await assert.rejects(service.setExtensionAnnotation({ id: 'one', group: 'missing' }), /已卸载/);
  const filename = path.join(root, 'extension-annotations.json');
  const corrupt = JSON.stringify({ version: 1, entries: { bad: { note: 'original' } } });
  await fs.writeFile(filename, corrupt);
  await assert.rejects(service.getExtensionAnnotations(), /损坏/);
  await assert.rejects(service.setExtensionAnnotation({ id: items[1].id }), /损坏/);
  assert.equal(await fs.readFile(filename, 'utf8'), corrupt);
  await fs.writeFile(filename, 'null');
  await assert.rejects(service.getExtensionAnnotations(), /损坏/);
  await assert.rejects(service.setExtensionAnnotation({ id: items[1].id }), /损坏/);
  assert.equal(await fs.readFile(filename, 'utf8'), 'null');
});

test('annotation cross-process lease conflicts are explicit and later writes recover', async (t) => {
  const { root, service } = await fixture(t);
  await withStateLease('extension-annotations', async () => {
    await assert.rejects(service.setExtensionAnnotation({ id: 'one', group: 'busy' }), { code: 'AGY_ANNOTATIONS_BUSY' });
  }, { root });
  assert.equal((await service.setExtensionAnnotation({ id: 'one', group: 'ok' })).groups[0], 'ok');
});

test('overview distinguishes sources and exposes component and partial history failures', async (t) => {
  const { service } = await fixture(t, {
    installTasks: async () => ({ tasks: [{ taskId: 'task_1', status: 'awaiting-confirmation', progress: { phase: 'scanning' }, createdAt: timestamp }] }),
    selfUpdate: async () => ({ jobId: 'self_1', status: 'queued', version: '0.1.19' }),
    inventory: async () => { throw Object.assign(new Error('inventory unavailable'), { code: 'EACCES' }); },
    history: async () => ({ entries: [{ extensionId: 'one', backupId: 'b1', operation: 'rollback', status: 'completed', createdAt: timestamp }], errors: [{ extensionId: 'two', error: 'broken journal' }] })
  });
  const result = await service.getManagementOverview();
  assert.deepEqual(new Set(result.tasks.map((task) => task.source)), new Set(['extension-install', 'market-self-update', 'extension-rollback']));
  assert.equal(result.tasks.find((task) => task.id === 'task_1').canConfirm, true);
  assert.equal(result.installedCount, null);
  assert.equal(result.components.installed.error.code, 'EACCES');
  assert.equal(result.components.history.status, 'error');
  assert.equal(result.components.history.errors[0].extensionId, 'two');
  assert.equal(result.hostManagement.supported, false);
});

test('diagnostic allowlist excludes nested secrets, paths, credentials, tokens, source data and notes', async (t) => {
  const secrets = ['PRIVATE_MARKER', 'C:\\Users\\Alice\\private', '/home/alice/private', 'password-abc', 'token-abc', 'ghp_secret', 'note-secret'];
  const payload = secrets.join(' ') + ' https://bob:password-abc@example.com/path?token=token-abc#ghp_secret';
  const cause = Object.assign(new Error(payload), { code: 'ECONNRESET', path: payload, authorization: payload });
  const error = Object.assign(new Error(payload, { cause }), { code: payload, config: payload });
  const { service } = await fixture(t, {
    installTasks: async () => ({ tasks: [{ taskId: payload, status: 'failed', createdAt: timestamp,
      progress: { phase: payload }, error, options: { source: payload }, config: payload, note: 'note-secret' }] }),
    selfUpdate: async () => ({ status: 'failed', jobId: payload, version: payload, error: payload, backupPath: payload }),
    history: async () => ({ entries: [{ backupId: payload, extensionId: payload, status: payload, operation: payload, createdAt: payload, version: payload, source: payload, targetPath: payload }], errors: [{ error: payload }] }),
    inventory: async () => { throw error; },
    network: async () => ({ network: { workingRoutes: [{ scope: payload, source: payload, credentials: payload }],
      cooldowns: [{ source: 'direct', failures: 2, remainingSec: 30, token: payload }] }, raw: payload })
  });
  const { filename, report } = await service.buildDiagnosticReport();
  const serialized = JSON.stringify(report);
  for (const secret of secrets) assert.equal(serialized.includes(secret), false, secret);
  assert.equal(serialized.includes('example.com'), false);
  assert.equal(report.tasks.find((task) => task.source === 'extension-install').error.cause.code, 'ECONNRESET');
  assert.equal(report.components.installed.status, 'error');
  assert.equal(report.network.cooldowns[0].source, 'direct');
  assert.equal(report.hostActivation.status, 'unconfirmed');
  assert.match(filename, /^agy-market-diagnostics-.*\.json$/);
});

test('diagnostics report failed readers instead of successful empty components', async (t) => {
  const unavailable = async () => { throw Object.assign(new Error('private failure'), { code: 'EIO' }); };
  const { service } = await fixture(t, { installTasks: unavailable, selfUpdate: unavailable, history: unavailable, network: unavailable, version: unavailable });
  const { report } = await service.buildDiagnosticReport();
  for (const component of ['installTasks', 'selfUpdate', 'history', 'network', 'version']) assert.equal(report.components[component].status, 'error');
  assert.equal(JSON.stringify(report).includes('private failure'), false);
  assert.deepEqual(getHostManagementCapabilities().hostLoad, { status: 'unconfirmed' });
});

test('malformed reader results remain visible as component errors', async (t) => {
  const { service } = await fixture(t, { installTasks: async () => ({ tasks: [null] }), history: async () => ({ entries: [null] }), network: async () => ({ network: { cooldowns: {} } }) });
  const { report } = await service.buildDiagnosticReport();
  for (const name of ['installTasks', 'history', 'network']) assert.equal(report.components[name].status, 'error');
});

test('diagnostics preserve installer progress phases and the self-update applying state', async (t) => {
  const phases = ['resolving', 'reading-tree', 'downloading', 'extracting', 'verifying', 'scanning',
    'converting', 'validating', 'comparing', 'prepared'];
  const { service } = await fixture(t, {
    installTasks: async () => ({ tasks: phases.map((phase) => ({ taskId: phase, status: 'preparing', progress: { phase } })) }),
    selfUpdate: async () => ({ status: 'applying', jobId: 'update' })
  });
  const { report } = await service.buildDiagnosticReport();
  assert.deepEqual(report.tasks.filter((task) => task.source === 'extension-install').map((task) => task.phase), phases);
  assert.equal(report.tasks.find((task) => task.source === 'market-self-update').status, 'applying');
  assert.equal(report.tasks.find((task) => task.source === 'market-self-update').phase, 'applying');
});

test('diagnostics preserve actual static validation and route kinds without raw activation details', async (t) => {
  const secret = 'PRIVATE_ACTIVATION_MARKER /home/alice/key https://user:password@example.com/?token=private';
  const issueCodes = ['MISSING_ENTRY', 'INVALID_ENTRY', 'INVALID_CONFIG', 'MISSING_INSTALLATION', 'INVALID_MANIFEST', 'CLI_VALIDATION_FAILED'];
  const guide = { status: 'package-invalid', installedOnDisk: true, message: secret, backupPath: secret,
    validationOutput: secret, customizationUri: secret,
    hostLoad: { status: 'unconfirmed', reason: 'no-host-receipt', output: secret },
    packageValidation: { status: 'failed', issues: [...issueCodes.map((code) => ({ code, file: secret, message: secret })), { code: secret }],
      cli: { ran: true, valid: false, output: secret, command: secret } } };
  const { service } = await fixture(t, {
    installTasks: async () => ({ tasks: [
      { taskId: 'installed', status: 'installed', activationGuide: guide,
        completionWarning: { code: 'AGY_INSTALL_TASK_STATE_WRITE_FAILED', message: secret } },
      { taskId: 'failed', status: 'failed', error: { code: 'AGY_INSTALL_TARGET_BUSY', message: secret } },
      { taskId: 'recovered', status: 'installed', activationGuide: { status: 'unconfirmed',
        hostLoad: { status: 'unconfirmed', reason: 'recovered-install-record' }, packageValidation: { status: 'unavailable', issues: [], cli: { ran: false, valid: null, output: '' } } } },
      { taskId: 'inspection-failed', status: 'installed', activationGuide: { status: 'inspection-failed', error: secret } }
    ] }),
    network: async () => ({ network: { workingRoutes: [{ source: 'jsdelivr@cdn.jsdelivr.net', scope: secret }, { source: 'proxy@private.internal', scope: secret }], cooldowns: [] } })
  });
  const overview = await service.getManagementOverview();
  assert.deepEqual(overview.tasks.find((task) => task.id === 'installed').activationGuide, guide);
  const { report } = await service.buildDiagnosticReport();
  const installed = report.tasks.find((task) => task.activationGuide?.status === 'package-invalid');
  assert.deepEqual(installed.activationGuide.packageValidation.issues, [...issueCodes, 'unknown'].map((code) => ({ code })));
  assert.deepEqual(installed.activationGuide.hostLoad, { status: 'unconfirmed', reason: 'no-host-receipt' });
  assert.equal(installed.activationGuide.installedOnDisk, true);
  assert.equal(installed.activationGuide.packageValidation.cli.valid, false);
  assert.equal(installed.completionWarning.code, 'AGY_INSTALL_TASK_STATE_WRITE_FAILED');
  assert.equal(report.tasks.find((task) => task.status === 'failed').error.code, 'AGY_INSTALL_TARGET_BUSY');
  const recovered = report.tasks.find((task) => task.activationGuide?.hostLoad.reason === 'recovered-install-record');
  assert.equal(recovered.activationGuide.installedOnDisk, null);
  assert.equal(recovered.activationGuide.packageValidation.status, 'unavailable');
  assert.equal(report.tasks.find((task) => task.activationGuide?.status === 'inspection-failed').activationGuide.hostLoad.status, 'unconfirmed');
  assert.deepEqual(report.network.workingRoutes.map((route) => route.source), ['jsdelivr', 'proxy']);
  for (const marker of ['PRIVATE_ACTIVATION_MARKER', '/home/alice', 'password', 'token=private', 'private.internal']) assert.equal(JSON.stringify(report).includes(marker), false);
});
