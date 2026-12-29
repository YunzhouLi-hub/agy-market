import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { buildHostFixture } from './build-host-fixture.mjs';
import { startFixtureClient } from './fixture-client.mjs';
import { installationFingerprint } from '../../packages/plugin/server/update-results.mjs';
import { createUpdateScheduler } from '../../packages/plugin/server/update-scheduler.mjs';

const host = `<!doctype html><meta charset="utf-8">
<iframe id="market" style="width:100%;height:95vh;border:none"></iframe>
<script>
const frame = document.querySelector('#market');
window.addEventListener('message', async ({ source, origin, data }) => {
  if (source !== frame.contentWindow || origin !== location.origin || data?.id == null) return;
  const { id, method, params } = data;
  const reply = message => source.postMessage({ jsonrpc: '2.0', id, ...message }, origin);
  if (method === 'ui/initialize') {
    return reply({ result: { protocolVersion: params.protocolVersion, hostInfo: { name: 'acceptance', version: '1' },
      hostCapabilities: { serverTools: {} }, hostContext: { theme: 'light', displayMode: 'fullscreen', locale: 'zh-CN' } } });
  }
  try {
    const response = await fetch('rpc', { method: 'POST', body: JSON.stringify({ method, params }) });
    reply(await response.json());
  } catch (error) {
    reply({ error: { code: -32000, message: error.message } });
  }
});
frame.src = 'ui';
</script>`;

const allowed = new Set([
  'catalog_list', 'catalog_preview_images', 'catalog_readme', 'market_view_state', 'market_update_status',
  'market_update_check', 'host_env_info', 'installed_list', 'management_overview', 'host_management_capabilities',
  'extension_annotations', 'install_task_list', 'updates_schedule_status', 'settings_get', 'diagnostics_info',
  'snapshots_list', 'item_icon_proxy', 'asset_proxy', 'item_metadata', 'item_detail', 'extension_backups',
  'repo_metadata', 'repository_metadata', 'settings_set', 'install_task_dismiss'
]);

async function serve(client) {
  const { resources } = await client.rpc('resources/list');
  const { contents } = await client.rpc('resources/read', { uri: resources[0].uri });
  const base = '/' + randomUUID() + '/';
  const server = createServer(async (req, res) => {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const reject = () => res.writeHead(403).end();
    if ('http://' + req.headers.host !== origin) return reject();
    if (req.method === 'GET' && [base, base + 'ui'].includes(req.url)) {
      res.writeHead(200, { 'content-type': 'text/html;charset=utf-8', 'referrer-policy': 'no-referrer' });
      return res.end(req.url === base ? host : contents[0].text);
    }
    if (req.url !== base + 'rpc' || req.method !== 'POST' || req.headers.origin !== origin ||
        !(Number(req.headers['content-length']) <= 65536)) return reject();
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) body += chunk;
      const { method, params } = JSON.parse(body);
      const backupSummary = params.name === 'backup_export' && params.arguments?.summaryOnly === true;
      const restoreStatus = params.name === 'backup_restore' && params.arguments?.action === 'status';
      if (method !== 'tools/call' || !(allowed.has(params.name) || backupSummary || restoreStatus)) {
        throw new Error('Unexpected request: ' + method + '/' + params.name);
      }
      const result = await client.rpc(method, params);
      res.end(JSON.stringify({ result }));
    } catch (error) {
      console.error(error);
      res.end(JSON.stringify({ error: { code: -32000, message: error.message } }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: 'http://127.0.0.1:' + server.address().port + base };
}

async function openMarket(t, prepare, viewport) {
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-readme-'));
  const session = 'agy-readme-' + randomUUID();
  const executable = process.env.AGENT_BROWSER_BIN || (process.platform === 'win32'
    ? path.join(process.env.APPDATA, 'npm', 'node_modules', 'agent-browser', 'bin', 'agent-browser-win32-' + process.arch + '.exe')
    : 'agent-browser');
  const browser = async (...args) => {
    try {
      const { stdout } = await promisify(execFile)(executable, ['--session', session, ...args], { windowsHide: true, timeout: 25000 });
      return stdout.trim();
    } catch (error) {
      const action = args[0] === 'wait' || args[0] === 'click' ? args.slice(0, 2).join(' ') : args[0];
      throw new Error('agent-browser ' + action + ' failed: ' + (error.stderr || error.stdout || error.message));
    }
  };
  let client, preview;
  t.after(async () => {
    if (preview) await browser('close');
  });
  t.after(async () => {
    if (preview) {
      preview.server.close();
      preview.server.closeAllConnections();
    }
    await client?.close();
  });
  t.after(() => fs.rm(output, { recursive: true, force: true }));
  const fixture = await buildHostFixture(output);
  if (prepare) await prepare(fixture);
  client = startFixtureClient(fixture);
  await client.rpc('initialize');
  preview = await serve(client);
  if (viewport) await browser('set', 'viewport', ...viewport);
  await browser('open', preview.url);
  await browser('frame', '#market');
  await browser('wait', '[data-detail]');
  return browser;
}

test('README language, formatted headings, history and navigation during an active request', { timeout: 120000 }, async t => {
  const browser = await openMarket(t);
  await browser('click', '[data-detail]');
  await browser('wait', '#detail-readme a[data-doc-href="examples/README.md"]');
  assert.equal(await browser('get', 'text', '#detail-readme-title'), '简体中文 · README.zh-CN.md');
  await browser('click', '#detail-readme a[data-doc-href="examples/README.md"]');
  await browser('wait', '#readme-h-示例文档');
  const script = await fs.readFile(new URL('./readme-navigation.js', import.meta.url));
  const result = await browser('eval', '-b', script.toString('base64'));
  assert.equal(JSON.parse(result), 'README navigation passed');
});

async function seedQuota(home, delay) {
  const root = path.join(home,'.agy-market');
  const paths = {root,installedFile:path.join(root,'installed.json'),settingsFile:path.join(root,'settings.json')};
  const targetPath = path.join(home,'.gemini','config','plugins','demo');
  await fs.mkdir(targetPath,{recursive:true});
  await fs.writeFile(path.join(targetPath,'plugin.json'),JSON.stringify({name:'demo',version:'1.0.0'}));
  const demo = {id:'demo',type:'plugin',installDirName:'demo',targetPath,source:{type:'catalog',installedVersion:'1.0.0'}};
  await fs.writeFile(paths.installedFile,JSON.stringify({records:{demo}}));
  const state = await createUpdateScheduler({paths}).getStatus();
  const now = Date.now();
  const retryAt = new Date(now+delay).toISOString();
  const row = {id:'demo',installationFingerprint:installationFingerprint(demo),status:'failed'};
  state.lastResult = {checkedAt:new Date(now).toISOString(),checkedCount:1,updates:[],skippedUpdates:[],
    failedCount:1,coverage:[row],githubQuota:{remaining:0,limit:60,resetAt:retryAt},
    failedChecks:[{...row,name:'demo',error:'HTTP 403',stage:'rate-limit',retryAt}]};
  await fs.writeFile(path.join(root,'update-schedule.json'),JSON.stringify(state));
}

test('update center shows quota, unlocks retry at reset and folds previous failures', { timeout: 120000 }, async t => {
  const browser = await openMarket(t, async ({home}) => {
    await seedQuota(home, 16000);
    const root = path.join(home, '.agy-market');
    const now = Date.now();
    const dir = path.join(root,'install-tasks');
    await fs.mkdir(dir,{recursive:true});
    for (const id of [1,2]) {
      const createdAt = new Date(now-id*1000).toISOString();
      await fs.writeFile(path.join(dir,'task_'+id+'.json'),JSON.stringify({
        format:1,taskId:'task_'+id,jobId:'job_'+id,status:'failed',options:{source:'demo'},
        createdAt,updatedAt:createdAt,error:{message:'HTTP 403'}
      }));
    }
  });
  await browser('click','.rail-item[data-page="updates"]');
  await browser('wait','[data-check-quota]');
  assert.match(await browser('get','text','[data-check-quota]'), /0 \/ 60.*\d+:\d\d/);
  await browser('click','[data-check-failures] summary');
  assert.equal(await browser('is','enabled','#btn-retry-update-checks'),'false');
  await browser('wait','#install-retries details');
  assert.equal(await browser('get','text','#install-retries strong'),'安装失败或中断 · 1');
  assert.equal(await browser('get','text','#install-retries details summary'),'历史失败记录 · 1');
  await browser('wait','#btn-retry-update-checks:enabled');
  assert.equal(await browser('get','text','[data-check-quota]'),'已到可重试时间');
});

test('clear current and earlier notifications separately from filtered installation history', { timeout: 120000 }, async t => {
  const browser = await openMarket(t, async ({ home }) => {
    const dir = path.join(home, '.agy-market', 'install-tasks');
    await fs.mkdir(dir, { recursive: true });
    for (const [i, source] of ['demo', 'demo', 'other'].entries()) {
      const createdAt = new Date(1000 * i).toISOString();
      await fs.writeFile(path.join(dir, 'task_' + i + '.json'), JSON.stringify({
        format: 1, taskId: 'task_' + i, jobId: 'job_' + i, status: 'failed', options: { source },
        createdAt, updatedAt: createdAt, error: { message: 'HTTP 422' }
      }));
    }
  }, ['1720', '1350']);
  await browser('click', '.rail-item[data-page="updates"]');
  const activate = async selector => {
    await browser('wait', selector);
    await browser('focus', selector);
    await browser('press', 'Enter');
  };
  await activate('#install-retries details summary');
  await browser('wait', '#install-retries details[open] [data-dismiss-install="task_0"]');
  await browser('click', '[data-dismiss-install="task_0"]');
  await browser('wait', '#install-retries:not(:has(details)) [data-dismiss-install="all"]:enabled');
  await browser('click', '[data-dismiss-install="all"]');
  await browser('click', '#btn-confirm-cancel');
  await browser('wait', '[data-dismiss-install="task_1"]:enabled');
  await browser('click', '[data-dismiss-install="all"]');
  await browser('click', '#btn-confirm-ok');
  await activate('#install-retries[hidden] ~ #management-center #btn-toggle-management[aria-expanded="false"]');
  await browser('wait', '#btn-toggle-management[aria-expanded="true"]');
  assert.match(await browser('get', 'text', '#management-counts'), /3 项任务/);
  await browser('wait', '#history-tasks[aria-pressed="true"]');
  await browser('wait', '[data-dismiss-history="task_0"]:enabled');
  assert.equal(await browser('get', 'text', '#clear-install-history'), '清除当前安装记录 · 3');
  await browser('fill', '#history-search', 'demo');
  await browser('click', '#clear-install-history');
  assert.match(await browser('get', 'text', '#confirm-message'), /2 条/);
  await browser('click', '#btn-confirm-ok');
  await browser('wait', '#management-history .management-empty');
  await browser('fill', '#history-search', '');
  await browser('click', '#btn-refresh-management');
  await browser('wait', '[data-dismiss-history="task_2"]:enabled');
  assert.equal(await browser('get', 'text', '#clear-install-history'), '清除当前安装记录 · 1');
  await browser('click', '[data-dismiss-history="task_2"]');
  await browser('click', '#btn-confirm-ok');
  await browser('wait', '#management-content:has(#clear-install-history[hidden]) .management-empty');
});

test('changing credentials releases a pending retry in the open market', { timeout:120000 }, async t => {
  const browser = await openMarket(t, ({home}) => seedQuota(home, 300000));
  await browser('click','.rail-item[data-page="updates"]');
  await browser('wait','[data-check-quota]');
  await browser('click','[data-check-failures] summary');
  assert.equal(await browser('is','enabled','#btn-retry-update-checks'),'false');
  await browser('click','.rail-item[data-page="settings"]');
  await browser('click','[aria-controls="settings-network"]');
  assert.equal(await browser('get', 'attr', '#create-github-token', 'href'), 'https://github.com/settings/personal-access-tokens/new');
  await browser('fill','#setting-token','isolated-test-profile');
  await browser('click','#btn-save-settings');
  await browser('wait','#btn-clear-token');
  await browser('click','.rail-item[data-page="updates"]');
  await browser('wait','#btn-retry-update-checks:enabled');
  assert.equal(await browser('get','count','[data-check-quota]'),'0');
});
