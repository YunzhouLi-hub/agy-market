import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadBundledSeedCatalog, validateRemoteSnapshot, classifyCatalogSection } from '../packages/plugin/server/catalog.mjs';

export async function bundleCatalog(sourceDir, stageDir) {
  const checksums = await fs.readFile(path.join(sourceDir, 'sha256sums.txt'), 'utf8');
  const matches = checksums.split(/\r?\n/).filter(line => /^[a-f0-9]{64}  catalog\.json$/.test(line));
  if (matches.length !== 1) throw new Error('Expected exactly one catalog.json SHA-256 entry');
  const bytes = await fs.readFile(path.join(sourceDir, 'catalog.json'));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (matches[0] !== sha256 + '  catalog.json') throw new Error('Published catalog.json SHA-256 mismatch');

  const baseline = await loadBundledSeedCatalog();
  const catalog = validateRemoteSnapshot(JSON.parse(bytes.toString('utf8')), { catalog: baseline, source: 'bundled-seed' }, true);
  if (!catalog.intake) throw new Error('Published catalog is missing its verification summary');
  if (catalog.items.length < baseline.items.length) {
    throw new Error(`Published catalog has fewer entries than the baseline: ${catalog.items.length} < ${baseline.items.length}`);
  }
  const sections = { plugins: 0, themes: 0, 'skills-mcp': 0 };
  for (const item of catalog.items) sections[classifyCatalogSection(item)]++;
  const dir = path.join(stageDir, 'vendor', 'registry-data');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'catalog.json'), bytes, { flag: 'wx' });
  return { generatedAt: catalog.generatedAt, entries: catalog.items.length, sections, verified: catalog.intake.verifiedTotal, sha256 };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , sourceDir, stageDir] = process.argv;
  const summary = await bundleCatalog(sourceDir, stageDir);
  const staged = await import(pathToFileURL(path.resolve(stageDir, 'server/catalog.mjs')));
  const { source, catalog } = await staged.getCatalog({ preferLocal: true });
  if (source !== 'bundled-seed' || catalog.generatedAt !== summary.generatedAt || catalog.items.length !== summary.entries) {
    throw new Error('Offline release catalog differs from the published snapshot');
  }
  console.info('[release] Offline catalog verified', JSON.stringify(summary));
}
