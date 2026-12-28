import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteJson, getMarketPaths, loadSettings, readJsonSafe } from './state.mjs';

const sections = ['plugins', 'themes', 'skills-mcp'];
const limit = 1024 * 1024;
const ttl = 24 * 3600_000;
const folder = () => path.join(getMarketPaths().cacheDir, 'pages');
const file = id => path.join(folder(), id + '.json');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function listPages() {
  let names;
  try {
    names = await fs.readdir(folder());
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return names.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => path.join(folder(), name));
}

async function trimPages(current) {
  const pages = [];
  for (const target of await listPages()) {
    if (target === current) continue;
    try {
      pages.push({ target, time: (await fs.stat(target)).mtimeMs });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  pages.sort((a, b) => b.time - a.time);
  for (const [index, page] of pages.entries()) {
    if (index >= 31 || Date.now() - page.time > ttl) await fs.rm(page.target, { force: true });
  }
}

export async function pageContext(args, version) {
  if (!args.rememberPage || !sections.includes(args.section) || args.query || args.ids || args.repository ||
      args.installedIds || args.updatableIds || args.category || args.type || args.statusFilter !== 'all' ||
      ![20, 50, 100].includes(args.pageSize)) return;
  const { catalogUrl } = await loadSettings();
  return { scope: hash([version, catalogUrl]), section: args.section, domain: args.domain,
    riskHint: args.riskHint, platform: args.platform, sort: args.sort,
    verifiedOnly: !!args.verifiedOnly, groupByRepo: !!args.groupByRepo };
}

export async function savePage(context, result) {
  if (!context || !result.items.length) return;
  const { items, page, pageSize, filteredCount, totalPages, generatedAt, sectionCounts, domainCounts,
    matchCounts, verifiedCount, pluginDomains } = result;
  const data = { context, items, page, pageSize, filteredCount, totalPages, generatedAt, sectionCounts,
    domainCounts, matchCounts, verifiedCount, pluginDomains };
  const id = hash(data);
  const snapshot = { id, data };
  if (Buffer.byteLength(JSON.stringify(snapshot, null, 2)) + 1 > limit) {
    console.warn('[agy-market:catalog] Page exceeds snapshot limit', context.section, page);
    return;
  }
  const target = file(id);
  await atomicWriteJson(target, snapshot);
  await trimPages(target);
  return id;
}

export async function restorePage(view, version) {
  if (!/^[a-f0-9]{64}$/.test(view?.snapshotId) || !sections.includes(view.page)) return;
  const target = file(view.snapshotId);
  try {
    const stat = await fs.stat(target);
    if (stat.size > limit) throw new Error('Oversized catalog page snapshot');
    if (Date.now() - stat.mtimeMs > ttl) return;
    const { id, data } = await readJsonSafe(target);
    if (id !== view.snapshotId || hash(data) !== id || !Array.isArray(data.items) ||
        data.items.length > view.pageSize) throw new Error('Invalid catalog page snapshot');
    const { catalogUrl } = await loadSettings();
    if (data.context.scope !== hash([version, catalogUrl]) || data.context.section !== view.page ||
        data.context.domain !== view.category || data.page !== view.pageNumber || data.pageSize !== view.pageSize) return;
    return data;
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('[agy-market:catalog] Cannot restore page snapshot', view.page, error.message);
  }
}

export async function clearPages() {
  await Promise.all((await listPages()).map(target => fs.rm(target, { force: true })));
}
