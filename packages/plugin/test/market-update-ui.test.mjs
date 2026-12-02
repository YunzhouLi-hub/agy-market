import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await fs.readFile(new URL('../web/src/index.html', import.meta.url), 'utf8');
const start = source.indexOf('      async function reloadInstalledMarketView(');
const end = source.indexOf('      function setMarketUpdateState(', start);
const installed = { status: 'installed', version: '0.1.16', jobId: 'update-1' };
const html = '<meta name="agy-market-version" content="0.1.16">';

function setup({ reply = { version: installed.version, html }, leave = true } = {}) {
  const calls = [], navigations = [], revoked = [], errors = [];
  const status = {};
  let onLeave;
  const context = {
    marketUpdateState: installed,
    marketViewVersion: '0.1.15',
    marketViewReload: null,
    document: { getElementById: () => status },
    renderMarketDownloadProgress() {},
    marketUpdateMessage: () => context.marketViewReload.failed ? 'refresh failed' : 'refreshing',
    showToast: (message) => errors.push(message),
    console: { error: (...args) => errors.push(args.at(-1).message) },
    callAppTool: async (name, args) => {
      calls.push([name, args.jobId]);
      return reply;
    },
    DOMParser: class {
      parseFromString(text) {
        return { querySelector: () => ({ content: /content="([^"]+)"/.exec(text)?.[1] }) };
      }
    },
    Blob,
    URL: {
      createObjectURL: () => 'blob:updated-ui',
      revokeObjectURL: (url) => revoked.push(url)
    },
    window: {
      addEventListener: (_, fn) => { onLeave = fn; },
      removeEventListener: () => { onLeave = null; },
      location: { replace: (url) => { navigations.push(url); if (leave) onLeave(); } }
    },
    setTimeout: (fn) => { if (!leave) queueMicrotask(fn); },
    clearTimeout() {}
  };
  const reload = vm.runInNewContext(source.slice(start, end) + '\nreloadInstalledMarketView', context);
  return { reload, calls, navigations, revoked, errors, status };
}

test('automatically navigates to the installed market UI once for the same job', async () => {
  const { reload, calls, navigations, revoked, errors } = setup();
  await reload({ ...installed, status: 'queued' });
  await reload({ ...installed, version: '0.1.15' });
  await Promise.all([reload(installed), reload(installed)]);
  assert.deepEqual(calls, [['market_update_ui', 'update-1']]);
  assert.deepEqual(navigations, ['blob:updated-ui']);
  assert.deepEqual(revoked, navigations);
  assert.deepEqual(errors, []);
});

test('reports a version mismatch without navigating to the returned HTML', async () => {
  const { reload, navigations, errors, status } = setup({
    reply: { version: installed.version, html: html.replace('0.1.16', '0.1.15') }
  });
  await reload(installed);
  assert.deepEqual(navigations, []);
  assert.match(errors[0], /missing its expected version marker/);
  assert.equal(status.textContent, 'refresh failed');
});

test('reports a blocked page refresh without changing the installed update state', async () => {
  const { reload, navigations, revoked, errors, status } = setup({ leave: false });
  await reload(installed);
  assert.match(errors[0], /navigation timed out/);
  assert.equal(status.textContent, 'refresh failed');
  assert.deepEqual(revoked, navigations);
  assert.equal(installed.status, 'installed');
});
