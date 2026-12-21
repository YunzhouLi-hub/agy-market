import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await fs.readFile(new URL('../web/src/index.html', import.meta.url), 'utf8');
const start = source.indexOf('      function marketUpdateMessage(');
const end = source.indexOf('      function setMarketUpdateState(', start);
const installed = { status: 'installed', version: '0.1.16', jobId: 'update-1' };
const html = '<meta name="agy-market-version" content="0.1.16">';

function setup({ reply = { version: installed.version, html }, leave = true, updateState = installed } = {}) {
  const calls = [], navigations = [], revoked = [], errors = [];
  const status = { classList: { toggle() {} } };
  let onLeave;
  const context = {
    marketUpdateState: updateState,
    marketViewVersion: '0.1.15',
    marketViewReload: null,
    document: { getElementById: () => status },
    renderMarketDownloadProgress() {},
    t: (key) => key === 'marketUpdateReady' ? 'ready v{version}' : key,
    showToast: (message) => errors.push(message),
    console: { error: (...args) => errors.push(args.at(-1).message) },
    callAppTool: async (name, args) => {
      calls.push([name, args.jobId || args.version]);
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
  const { reload, message } = vm.runInNewContext(
    source.slice(start, end) + '\n({ reload: reloadInstalledMarketView, message: marketUpdateMessage })', context
  );
  return { reload, message, calls, navigations, revoked, errors, status };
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
  assert.equal(status.textContent, 'marketUpdateRefreshFailed');
});

test('reports a blocked page refresh without changing the installed update state', async () => {
  const { reload, navigations, revoked, errors, status } = setup({ leave: false });
  await reload(installed);
  assert.match(errors[0], /navigation timed out/);
  assert.equal(status.textContent, 'marketUpdateRefreshFailed');
  assert.deepEqual(revoked, navigations);
  assert.equal(installed.status, 'installed');
});

test('a cached view reloads the running UI without an installed update record', async () => {
  const updateState = { status: 'idle', uiVersion: '0.1.16' };
  const { reload, message, calls, navigations, errors } = setup({ updateState });
  assert.equal(message(updateState), 'marketUpdateRefreshing');
  await reload(updateState);
  assert.deepEqual(calls, [['market_update_ui', '0.1.16']]);
  assert.deepEqual(navigations, ['blob:updated-ui']);
  assert.deepEqual(errors, []);
});

test('a cached view reports that it is refreshing before claiming installation has taken effect', () => {
  const { message } = setup();
  assert.equal(message(installed), 'marketUpdateRefreshing');
  assert.equal(message({ ...installed, version: '0.1.15', uiVersion: '0.1.15' }), 'ready v0.1.15');
});

test('the shipped MCP bridge initializes on both host and hot-reloaded blob URLs', async () => {
  const page = await fs.readFile(new URL('../web/dist/app.html', import.meta.url), 'utf8');
  const script = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].find(([, js]) => js.includes('var AgyMarketBridge='));
  assert.ok(script, 'missing compiled MCP bridge');
  for (const href of ['https://localhost:8181/ui', 'blob:https://localhost:8181/abc', 'blob:null/abc']) {
    const context = {
      location: new URL(href), URL, URLSearchParams, TextEncoder, TextDecoder, AbortController, AbortSignal,
      console, setTimeout, clearTimeout, Event, EventTarget, MessageChannel, Headers, Request, Response, fetch
    };
    context.self = context;
    vm.runInNewContext(script[1], context, { filename: href });
    assert.equal(typeof context.AgyMarketBridge.initBridge, 'function');
    assert.equal(typeof context.AgyMarketBridge.iconSvg, 'function');
  }
});
