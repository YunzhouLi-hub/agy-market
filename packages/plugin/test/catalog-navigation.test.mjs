import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const bridgeSource = await fs.readFile(new URL('../web/src/bridge.mjs', import.meta.url), 'utf8');
const appSource = await fs.readFile(new URL('../web/src/index.html', import.meta.url), 'utf8');

test('catalog navigation runs while background icon requests are waiting on the network', async () => {
  const started = [];
  let releaseIcons;
  const imagesPending = new Promise((resolve) => { releaseIcons = resolve; });
  class App {
    async connect() {}
    getHostContext() { return {}; }
    getHostCapabilities() { return {}; }
    async callServerTool({ name }) {
      started.push(name);
      if (name === 'item_icon_proxy') await imagesPending;
      return { structuredContent: {} };
    }
  }
  const context = vm.createContext({ App, window: { parent: {} } });
  const callTool = vm.runInContext(
    bridgeSource.replace(/^import\b[^;]+;\r?\n/gm, '').replace(/^export\s*\{[^;]+\bfrom\b[^;]+;\r?\n/gm, '').replace(/^export /gm, '')
      .replace(/const ICON_MAP = \{[^}]+\};/, 'const ICON_MAP = {};') + '\ncallTool',
    context
  );
  const icons = Array.from({ length: 6 }, () => callTool('item_icon_proxy', {}, { background: true }));
  const catalog = callTool('catalog_list', { section: 'themes', domain: 'theme' });
  try {
    await new Promise(setImmediate);
    assert.deepEqual([...started], ['item_icon_proxy', 'item_icon_proxy', 'catalog_list']);
  } finally {
    releaseIcons();
    await Promise.all([...icons, catalog]);
  }
});

test('theme tabs update results and pagination together and report failures without stale cards', async () => {
  const start = appSource.indexOf('      function renderCatalogGrid()');
  const end = appSource.indexOf('      function renderCatalogSyncStatus(', start);
  const makeElement = (value = '') => ({
    value,
    checked: false,
    innerHTML: '',
    classList: {
      values: new Set(),
      add(value) { this.values.add(value); },
      remove(value) { this.values.delete(value); },
      toggle(value, on) { if (on) this.add(value); else this.remove(value); },
      contains(value) { return this.values.has(value); }
    },
    querySelector() {
      return { addEventListener: (_event, handler) => { this.retry = handler; } };
    },
    setAttribute() {}
  });
  const elements = new Map([
    ['catalog-grid', makeElement()],
    ['catalog-list-status', makeElement()],
    ['pagination-bar', makeElement()],
    ['right-inspector', makeElement()],
    ['search-input', makeElement()],
    ['verified-filter', makeElement()],
    ...['status-filter', 'risk-filter', 'platform-filter', 'sort-select'].map((id) => [id, makeElement('all')])
  ]);
  const requests = [];
  let pagination;
  const context = vm.createContext({
    document: { getElementById: (id) => elements.get(id) },
    currentPage: 'themes', currentSubCat: 'theme', catalogLoadSeq: 0, catalogLoadNotice: null,
    catalogPageCache: new Map(), rememberMarketPosition() {},
    catalogIntakeState: { status: 'loading' }, renderCatalogIntake() {},
    currentCatalogPage: 4, currentPageSize: 20, installedIds: new Set(), updatableIds: new Set(),
    catalogItems: [{ id: 'old-patch' }], lang: 'en', performance,
    catalogFilteredTotal: 16, catalogTotalPages: 1, recommendPoolCache: [{}],
    selectedItem: null, sectionCounts: {}, domainCounts: {}, pluginCategories: [],
    cardHtml: (item) => item.id, bindCardActions() {}, async hydrateVisibleIcons() {},
    observeCatalogLayout() {}, screenshotObserver: { disconnect() {} },
    renderPaginationBar: (data) => {
      pagination = data;
      elements.get('pagination-bar').classList.remove('hidden');
    },
    renderCatalogSyncStatus() {}, updateCounters() {}, renderCatPills() {}, renderPrismDeck() {}, selectItem() {},
    t: (key) => key, escapeHtml: String, humanizeError: (error) => error.message,
    callAppTool(_name, args) {
      return new Promise((resolve, reject) => requests.push({ args, resolve, reject }));
    },
    console: { error() {} }
  });
  const loadCatalog = vm.runInContext(appSource.slice(start, end) + '\nloadCatalog', context);
  elements.set('stale-banner', makeElement());
  const grid = elements.get('catalog-grid');
  const pageBar = elements.get('pagination-bar');
  const inspector = elements.get('right-inspector');
  grid.innerHTML = 'old-patch';
  const pending = loadCatalog();
  assert.equal(requests[0].args.domain, 'theme');
  assert.equal(context.currentCatalogPage, 1);
  assert.match(grid.innerHTML, /catalogLoading/);
  assert.equal(elements.get('catalog-list-status').textContent, 'catalogLoading');
  assert.equal(pageBar.classList.contains('hidden'), true);
  assert.equal(inspector.classList.contains('catalog-inspector-hidden'), true);
  requests[0].reject(new Error('MCP request timed out'));
  await pending;
  assert.match(grid.innerHTML, /MCP request timed out/);
  assert.doesNotMatch(grid.innerHTML, /old-patch/);

  const themeRetry = grid.retry();
  assert.equal(requests[1].args.domain, 'theme');
  assert.equal(requests[1].args.page, 1);
  context.currentSubCat = 'patch';
  const patches = loadCatalog();
  assert.equal(requests[2].args.domain, 'patch');
  requests[2].resolve({ items: [{ id: 'patch-card' }], sectionCounts: {}, filteredCount: 16, totalPages: 1 });
  await patches;
  requests[1].resolve({ items: [{ id: 'theme-card' }], sectionCounts: {}, filteredCount: 713, totalPages: 36 });
  await themeRetry;
  assert.equal(grid.innerHTML, 'patch-card');
  assert.equal(pagination.totalCount, 16);
  assert.equal(pageBar.classList.contains('hidden'), false);
  assert.equal(inspector.classList.contains('catalog-inspector-hidden'), false);

  const beforeThemeReturn = requests.length;
  context.currentSubCat = 'theme';
  await loadCatalog();
  assert.equal(requests.length, beforeThemeReturn);
  assert.equal(grid.innerHTML, 'theme-card');
  assert.equal(pagination.totalCount, 713);
  assert.equal(pagination.totalPages, 36);

  context.currentSubCat = 'all';
  const all = loadCatalog();
  assert.equal(requests.at(-1).args.domain, 'all');
  requests.at(-1).resolve({ items: [{ id: 'all-card' }], sectionCounts: {}, filteredCount: 729, totalPages: 37 });
  await all;
  assert.equal(grid.innerHTML, 'all-card');
  assert.equal(pagination.totalCount, 729);

  elements.get('stale-banner').classList.remove('hidden');
  const beforeReturning = requests.length;
  context.currentSubCat = 'patch';
  const returning = loadCatalog();
  assert.equal(requests.length, beforeReturning, 'returning to a recently viewed filter uses its cached page');
  await returning;
  assert.equal(elements.get('stale-banner').classList.contains('hidden'), false, 'cached cards must preserve the latest sync warning');
  assert.equal(grid.innerHTML, 'patch-card');
  assert.equal(pagination.totalCount, 16);

  elements.get('verified-filter').checked = true;
  const verified = loadCatalog();
  assert.equal(requests.at(-1).args.verifiedOnly, true);
  requests.at(-1).resolve({ items: [{ id: 'legacy-card' }], sectionCounts: {}, filteredCount: 1, totalPages: 1 });
  await verified;
  assert.match(grid.innerHTML, /catalogVerifiedUnsupported/);
  assert.doesNotMatch(grid.innerHTML, /legacy-card/);
});

test('intake status renders discovery counts only when the catalog includes them', () => {
  const start = appSource.indexOf('      function renderCatalogIntake()');
  const end = appSource.indexOf('      function setCatalogRefreshPending(', start);
  const verifiedTotal = { dataset: { intakeField: 'verifiedTotal' } };
  const element = () => ({
    textContent: '',
    classList: { toggle(_className, hidden) { this.hidden = hidden; } }
  });
  const status = element();
  const counts = { ...element(), querySelectorAll: () => [verifiedTotal] };
  const discovery = element();
  const elements = new Map([
    ['catalog-intake-status', status], ['catalog-intake-counts', counts], ['catalog-intake-discovery', discovery]
  ]);
  const context = vm.createContext({
    document: { getElementById: (id) => elements.get(id) },
    catalogIntakeState: { status: 'unavailable' },
    lang: 'en',
    t: (key) => key
  });
  const render = vm.runInContext(appSource.slice(start, end) + '\nrenderCatalogIntake', context);
  render();
  assert.equal(status.textContent, 'catalogIntakeUnavailable');
  assert.equal(counts.classList.hidden, true);
  assert.equal(discovery.classList.hidden, true);

  context.catalogIntakeState = {
    status: 'available', stale: true,
    summary: { generatedAt: '2026-12-01T04:00:00.000Z', verifiedTotal: 12, dshProbes: 8, dshCandidates: 0, discoveryWarnings: 2 }
  };
  render();
  assert.match(status.textContent, /^catalogIntakeLatest .+ catalogIntakeStale$/);
  assert.equal(counts.classList.hidden, false);
  assert.equal(verifiedTotal.textContent, '12');
  assert.equal(discovery.classList.hidden, false);
  assert.equal(discovery.textContent, 'catalogIntakeDshProbes 8 · catalogIntakeDshCandidates 0 · catalogIntakeDiscoveryWarnings 2');
});
