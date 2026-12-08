import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const html = await fs.readFile(new URL('../web/src/index.html', import.meta.url), 'utf8');
const start = html.indexOf('      function renderLatestInstalledVersion(');
const end = html.indexOf('      function showActivationModal(', start);

test('the latest installed version opens a close-only dialog without rendering a scan', async () => {
  const elements = new Map();
  const getElementById = (id) => {
    if (!elements.has(id)) {
      const classes = new Set();
      elements.set(id, { style: {}, classList: { add: (value) => classes.add(value),
        toggle: (value, force) => force ? classes.add(value) : classes.delete(value),
        remove: (value) => classes.delete(value), contains: (value) => classes.has(value) }, focus() {} });
    }
    return elements.get(id);
  };
  const states = [];
  const calls = [];
  const context = {
    lang: 'zh-CN', prepareSeq: 0, activeJob: null, activeInstallTaskId: null, activeInstallTaskStatus: null, pendingInstallTaskStart: null,
    officialMarketUrl: 'https://github.com/YunzhouLi-hub/agy-market',
    linkedIds: new Set(), catalogItems: [], recommendPoolCache: [],
    document: { getElementById }, t: (key) => key === 'btnClose' ? '关闭' : key,
    setScanModalState: (state) => states.push(state),
    openModal: (id) => { getElementById(id).open = true; },
    humanizeError: (error) => { throw error; },
    refreshInstallTaskList() {},
    prepareInstallTask: async (args) => { calls.push(args); return { latestInstalledVersion: 'v1.0.9-beta.2', taskId: 'task_test' }; }
  };
  const prepare = vm.runInNewContext(html.slice(start, end) + '\nstartInstallPrepare', context);
  await prepare('obsidian-prism', undefined, { checkForUpdate: true });

  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ source: 'obsidian-prism', checkForUpdate: true }]);
  assert.equal(states.length, 2);
  assert.equal(states.at(-1).loading, false);
  assert.equal(states.at(-1).allowConfirm, false);
  assert.equal(context.activeJob, null);
  assert.equal(getElementById('scan-title').textContent, '版本检查');
  assert.equal(getElementById('scan-version-card').textContent, '已是最新版 · v1.0.9-beta.2');
  assert.equal(getElementById('scan-badge').classList.contains('hidden'), true);
  assert.equal(getElementById('btn-scan-confirm').classList.contains('hidden'), true);
  assert.equal(getElementById('btn-scan-cancel').textContent, '关闭');
});
