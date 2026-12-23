import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const html = await fs.readFile(new URL('../web/src/index.html', import.meta.url), 'utf8');
const escapeHtml = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
function element() {
  return { innerHTML: '', textContent: '', hidden: false, listeners: {},
    classList: { add() {}, remove() {}, toggle() {} }, removeAttribute() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    addEventListener(name, fn) { this.listeners[name] = fn; } };
}

test('local file review shows escaped filenames and resets the confirmation on a new scan', () => {
  const box = element();
  const start = html.indexOf('      function renderLocalFilePlan(');
  const end = html.indexOf('      async function startInstallPrepare(', start);
  const render = vm.runInNewContext(html.slice(start, end) + '\nrenderLocalFilePlan', {
    document: { getElementById: () => box }, lang: 'zh-CN', escapeHtml
  });
  render({ legacy: true, requiresReview: true, preserved: [{ path: '<private>.txt' }] });
  assert.match(box.innerHTML, /旧安装没有包文件归属记录/);
  assert.match(box.innerHTML, /&lt;private>.txt/);
  assert.match(box.innerHTML, /id="local-files-ack"/);
  assert.doesNotMatch(box.innerHTML, /checked/);
  render(null);
  assert.equal(box.innerHTML, '');
});

test('update center retains stale cards, shows failure details and provides a working retry', () => {
  const elements = new Map();
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  let retries = 0;
  const context = {
    document: { getElementById: get }, lang: 'zh-CN', escapeHtml, updateCheckError: '',
    manualReviewTargets: new Set(), notifiedUpdateTargets: new Set(), currentPage: 'updates', batchUpdateRunning: false,
    friendlyRiskWord: (v) => v, friendlyCapLabel: (v) => v, runUpdatesCheck() { retries++; }
  };
  const start = html.indexOf('      function renderUpdateResults(');
  const end = html.indexOf('      async function changeSkippedUpdate(', start);
  const render = vm.runInNewContext(html.slice(start, end) + '\nrenderUpdateResults', context);
  const result = {
    checkedCount: 1, failedCount: 1, updates: [{ id: 'demo', name: 'Demo', currentVersion: '1', latestVersion: '2',
      targetKey: 'target', checkFailed: true }],
    failedChecks: [{ id: 'demo', name: 'Demo', error: '<offline>', lastSuccessAt: '2026-12-07T00:00:00Z' }],
    batchPlan: { safeIds: ['demo'], pausedCount: 0, concurrencyLimit: 2 }
  };
  render(result);
  const markup = get('updates-list').innerHTML;
  assert.match(markup, /<details class="scan-box" data-check-failures>/);
  assert.doesNotMatch(markup, /scan-box warn/);
  render(result, { expandFailures: true });
  assert.match(get('updates-list').innerHTML, /data-check-failures open>/);
  assert.match(markup, /上次结果 · 待重新核验/);
  assert.match(markup, /&lt;offline>/);
  assert.match(markup, /上次成功检查/);
  assert.match(markup, /data-update-id="demo" disabled/);
  assert.doesNotMatch(markup, /id="btn-run-safe-updates"/);
  get('btn-retry-update-checks').listeners.click();
  assert.equal(retries, 1);
  result.updates[0].checkFailed = false;
  result.failedChecks = [];
  result.failedCount = 0;
  render(result);
  assert.doesNotMatch(get('updates-list').innerHTML, /data-check-failures|btn-retry-update-checks/);
  assert.match(get('updates-list').innerHTML, /id="btn-run-safe-updates"/);
  assert.doesNotMatch(get('updates-list').innerHTML, /data-update-id="demo" disabled/);
  context.updateCheckError = 'request failed';
  render(result);
  assert.doesNotMatch(get('updates-list').innerHTML, /id="btn-run-safe-updates"/);
});

test('refreshing installed entries removes uninstalled and changed-source offers immediately', () => {
  const updates = ['keep', 'removed', 'changed'].map((id) => ({ id, installationFingerprint: id + '-old' }));
  const context = {
    lastUpdateResults: { updates, skippedUpdates: [...updates], failedChecks: [...updates],
      coverage: updates.map(row => ({ ...row, status: 'failed' })), checkedCount: 3,
      batchPlan: { safeIds: updates.map((item) => item.id), concurrencyLimit: 2, pausedCount: 0 } },
    renderUpdateResults(result) { context.rendered = result; }
  };
  const start = html.indexOf('      function invalidateChangedUpdateResults(');
  const end = html.indexOf('      async function loadInstalled(', start);
  const invalidate = vm.runInNewContext(html.slice(start, end) + '\ninvalidateChangedUpdateResults', context);
  invalidate([
    { id: 'keep', managed: true, installationFingerprint: 'keep-old' },
    { id: 'changed', managed: true, installationFingerprint: 'changed-new' }
  ]);
  assert.deepEqual(Array.from(context.rendered.updates, (item) => item.id), ['keep']);
  assert.deepEqual(Array.from(context.rendered.batchPlan.safeIds), ['keep']);
  assert.equal(context.rendered.skippedUpdates.length, 1);
  assert.equal(context.rendered.failedChecks.length, 1);
  assert.equal(context.rendered.failedCount, 1);
  assert.equal(context.rendered.checkedCount, 1);
});
