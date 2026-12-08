import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await fs.readFile(new URL('../web/src/bridge.mjs', import.meta.url), 'utf8');
function bridge({ capabilities = { downloadFile: {} }, download, preview = false } = {}) {
  const requests = [];
  const logs = [];
  class App {
    async connect() {}
    getHostContext() { return {}; }
    getHostCapabilities() { return capabilities; }
    async downloadFile(params) { requests.push(params); return download ? download(params) : {}; }
  }
  const window = { parent: {} };
  if (preview) window.parent = window;
  const context = vm.createContext({ App, window, console: { info: (...args) => logs.push(args) } });
  const downloadJsonFile = vm.runInContext(source
    .replace(/^import\b[^;]+;\r?\n/gm, '')
    .replace(/^export\s*\{[^;]+\bfrom\b[^;]+;\r?\n/gm, '')
    .replace(/^export /gm, '')
    .replace(/const ICON_MAP = \{[^}]+\};/, 'const ICON_MAP = {};') + '\ndownloadJsonFile', context);
  return { downloadJsonFile, requests, logs };
}

test('host download waits for acknowledgement and sends only inline JSON resource content', async () => {
  let acknowledge;
  const receipt = new Promise((resolve) => { acknowledge = resolve; });
  const { downloadJsonFile, requests, logs } = bridge({ download: () => receipt });
  let completed = false;
  const pending = downloadJsonFile({ redacted: true }, 'diagnostics.json').then(() => { completed = true; });
  await new Promise(setImmediate);
  assert.equal(completed, false);
  assert.equal(logs.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(requests)), [{ contents: [{ type: 'resource', resource: {
    uri: 'file:///diagnostics.json', mimeType: 'application/json', text: '{\n  "redacted": true\n}'
  } }] }]);
  acknowledge({});
  await pending;
  assert.equal(completed, true);
  assert.equal(logs.length, 2);
});

test('unsupported hosts and standalone previews cannot fall back to browser downloads', async () => {
  for (const options of [{ capabilities: {} }, { capabilities: { downloadFile: null } }, { preview: true }]) {
    const { downloadJsonFile, requests } = bridge(options);
    await assert.rejects(downloadJsonFile({}, 'diagnostics.json'), { code: 'AGY_HOST_DOWNLOAD_UNSUPPORTED' });
    assert.equal(requests.length, 0);
  }
});

test('host download denial, malformed receipts, and async transport failures propagate', async () => {
  const denied = bridge({ download: async () => ({ isError: true }) });
  await assert.rejects(denied.downloadJsonFile({}, 'diagnostics.json'), { code: 'AGY_HOST_DOWNLOAD_DECLINED' });
  assert.equal(denied.logs.length, 1);
  const malformed = bridge({ download: async () => undefined });
  await assert.rejects(malformed.downloadJsonFile({}, 'diagnostics.json'), /Invalid host download response/);
  const failure = new Error('Host download request timed out');
  const timedOut = bridge({ download: async () => { await Promise.resolve(); throw failure; } });
  await assert.rejects(timedOut.downloadJsonFile({}, 'diagnostics.json'), (error) => error === failure);
  assert.equal(timedOut.logs.length, 1);
});

test('download rejects unsafe filenames and non-JSON content before contacting host', async () => {
  const { downloadJsonFile, requests } = bridge();
  for (const filename of ['../report.json', 'report.json#other', 'report.txt', '']) {
    await assert.rejects(downloadJsonFile({}, filename), /Invalid JSON download filename/);
  }
  await assert.rejects(downloadJsonFile(undefined, 'report.json'), /Invalid JSON download content/);
  assert.equal(requests.length, 0);
});
