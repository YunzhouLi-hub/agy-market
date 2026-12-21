import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { catalogIntakePresentation, catalogPresentation } from '../server/catalog.mjs';

const source = await fs.readFile(new URL('../web/src/index.html', import.meta.url), 'utf8');
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function uiFunction(name, end, context) {
  return vm.runInNewContext(source.slice(source.indexOf(`      function ${name}(`), source.indexOf(`      ${end}`, source.indexOf(`      function ${name}(`))) + `\n${name}`, context);
}

test('catalog presentation passes preview images through GitHub raster policy', () => {
  const item = { id: 'example', repo: { owner: 'example', name: 'demo' }, readmePreview: { text: 'Description', screenshots: ['https://raw.githubusercontent.com/example/demo/main/p.png', 'https://localhost/private.png'] } };
  const presented = catalogPresentation(item);
  assert.equal(presented.screenshots.length, 1);
  assert.deepEqual(presented.readmePreview.screenshots, presented.screenshots);
});

test('metadata and verification text show stale failures and never assert host loading', () => {
  const metadata = uiFunction('catalogMetadataTime', 'function catalogVerificationBasis(', { lang: 'en' });
  assert.match(metadata({ metadataProvenance: { source: 'github-rest', fetchedAt: '2026-12-01T00:00:00Z', status: 'failed', error: { message: 'Rate limited' } } }), /Refresh failed: Rate limited/);
  const evidence = uiFunction('catalogVerificationBasis', 'const catalogCardLayout', { lang: 'en', t: () => 'Static checks; host loading unconfirmed' });
  assert.match(evidence({ verifiedCommit: 'a'.repeat(40), verifiedInstall: { checkedAt: '2026-12-01T00:00:00Z' } }), /host loading unconfirmed · aaaaaaaaaaaa/);
  assert.match(evidence({}), /No pinned installation verification/);
});

test('candidate report has escaped failure reason, source action and scheduled retry', () => {
  const render = uiFunction('catalogIntakeAttempts', 'function setCatalogRefreshPending(', { lang: 'en', escapeHtml });
  const html = render({ attempts: [
    { url: 'https://github.com/example/demo', status: 'rejected', reason: '<script>alert(1)</script>' },
    { url: 'https://github.com/example/retry', status: 'deferred', reason: 'Rate limited', retryAt: '2026-12-09T00:00:00Z' }
  ], batch: { batchLimit: 64, concurrency: 4, backlog: 100, stopReason: 'rate-limited' } });
  assert.match(html, /data-intake-source="https:\/\/github.com\/example\/demo"/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /resubmit/);
  assert.match(html, /Next retry/);
  assert.match(html, /rate-limited/);
});

test('intake presentation retains bounded actionable attempts but rejects unsafe source', () => {
  const generatedAt = '2026-12-01T00:00:00.000Z';
  const intake = { version: 1, generatedAt, checked: 1, accepted: 0, rejected: 1, reviewRequired: 0, deferred: 0, pending: 0, verifiedTotal: 0,
    attempts: [{ url: 'https://github.com/example/demo', status: 'rejected', reason: 'Unsafe manifest', reasonCode: 'manifest-invalid', elapsedMs: 35 }],
    batch: { batchLimit: 64, concurrency: 4, backlog: 0, stopReason: null } };
  const result = catalogIntakePresentation({ generatedAt, items: [], intake });
  assert.equal(result.intake.attempts[0].reason, 'Unsafe manifest');
  assert.equal(result.intake.batch.concurrency, 4);
  assert.throws(() => catalogIntakePresentation({ generatedAt, items: [], intake: { ...intake, attempts: [{ url: 'javascript:evil', status: 'rejected' }] } }), /Invalid catalog intake/);
});

test('idle publications keep unresolved review and retry details separate from this batch', () => {
  const generatedAt = '2026-12-08T00:00:00.000Z';
  const intake = { version: 1, generatedAt, checked: 0, accepted: 0, rejected: 0, reviewRequired: 0, deferred: 0, pending: 0, verifiedTotal: 0,
    attempts: [], unresolved: { total: 2, reviewRequired: 1, deferred: 1, truncated: false, items: [
      { url: 'https://github.com/example/review', status: 'review-required', reason: 'Host entry unproven', checkedAt: '2026-12-07T00:00:00Z' },
      { url: 'https://github.com/example/retry', status: 'deferred', reason: 'Rate limited', retryAt: '2026-12-09T00:00:00Z' }
    ] } };
  const result = catalogIntakePresentation({ generatedAt, items: [], intake });
  assert.equal(result.intake.checked, 0);
  assert.equal(result.intake.unresolved.items[0].checkedAt, '2026-12-07T00:00:00Z');
  const render = uiFunction('catalogIntakeAttempts', 'function setCatalogRefreshPending(', { lang: 'en', escapeHtml });
  const html = render(result.intake);
  assert.match(html, /Still awaiting review or retry/);
  assert.match(html, /Host entry unproven/);
  assert.match(html, /Next retry/);
  assert.doesNotMatch(html, /This batch:/);
  assert.throws(() => catalogIntakePresentation({ generatedAt, items: [], intake: {
    ...intake, unresolved: { ...intake.unresolved, total: 0 }
  } }), /Invalid unresolved/);
});

test('report source action opens the approved repository and visibly reports bridge failure', async () => {
  const button = { dataset: { intakeSource: 'https://github.com/example/demo' }, textContent: 'demo' };
  const element = () => ({ textContent: '', classList: { toggle() {} }, querySelectorAll: () => [] });
  const elements = new Map(['catalog-intake-status', 'catalog-intake-counts', 'catalog-intake-discovery'].map((id) => [id, element()]));
  elements.set('catalog-intake-attempts', { innerHTML: '', querySelectorAll: () => [button] });
  let opened;
  const context = {
    lang: 'en', escapeHtml, t: String,
    catalogIntakeState: { status: 'available', summary: { generatedAt: '2026-12-01T00:00:00Z', attempts: [] } },
    document: { getElementById: (id) => elements.get(id) },
    Bridge: { async openExternalLink(url) { opened = url; throw new Error('Host disconnected'); } },
    humanizeError: (error) => error.message, console: { error() {} }
  };
  const render = uiFunction('renderCatalogIntake', 'function setCatalogRefreshPending(', context);
  render();
  await button.onclick();
  assert.equal(opened, button.dataset.intakeSource);
  assert.equal(button.textContent, 'Host disconnected');
});

test('catalog screenshot loader never embeds an SVG attachment', async () => {
  const start = source.indexOf('      async function loadCatalogScreenshot(');
  const end = source.indexOf('      function selectItem(', start);
  const load = vm.runInNewContext(source.slice(start, end) + '\nloadCatalogScreenshot', {
    callAppTool: async () => ({ dataUri: 'data:image/svg+xml;base64,PHN2Zz4=' }),
    console: { warn() {} }
  });
  const image = { dataset: { catalogImage: 'https://github.com/user-attachments/assets/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }, remove() { this.removed = true; } };
  await load(image);
  assert.equal(image.src, undefined);
  assert.equal(image.removed, true);
});

test('Chinese intake results separate overdue work, verified growth and evidence', () => {
  const render = uiFunction('catalogIntakeAttempts','function setCatalogRefreshPending(',{lang:'zh-CN',escapeHtml});
  const html = render({checked:130,attempts:[{url:'https://github.com/example/plugin',
    status:'review-required',reasonCode:'compatibility-unproven'}],
    batch:{queues:{first:8,recheck:2,retry:1,review:1},windows:2,reused:10,oldestWaitMs:90000000,
      sections:{plugins:{total:10,net:1,verified:3,verifiedNet:2}},stopReason:'request-budget'}});
  assert.match(html,/最长等待 1 天 1 小时/);
  assert.match(html,/净增 \+2/);
  assert.match(html,/补交材料/);
  assert.match(html,/请求预算/);
  assert.match(html,/130/);
});
