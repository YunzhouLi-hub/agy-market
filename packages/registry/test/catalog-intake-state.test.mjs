import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { catalogIntakePresentation, loadBundledSeedCatalog, readBundledCandidates } from '../../plugin/server/catalog.mjs';
import { bundleCatalog } from '../../../scripts/release-catalog.mjs';
import { mergeCatalog, normalizeCandidate, restoreIntakeState, runIntake, writeArtifacts } from '../scripts/catalog-intake.mjs';
import { readSnapshot, resumeSnapshot, saveCheckpoint } from '../scripts/catalog-intake-state.mjs';

const at = '2026-12-01T00:00:00.000Z';
const candidate = (name) => normalizeCandidate({ url: 'https://github.com/example/' + name }, 'github-topic');
const sha = 'b'.repeat(40);
const item = {
  id: 'example__one', name: 'one', displayName: { en: 'One', 'zh-CN': '示例' },
  summary: { en: 'Example', 'zh-CN': '示例' }, type: 'skill', sourceFormat: 'skill-md',
  category: 'skills-mcp', riskHint: 'low', status: 'active', platforms: ['windows'],
  repo: { owner: 'example', name: 'one', url: candidate('one').url, defaultBranch: 'main' },
  latest: { version: 'main', commitSha: sha }, verifiedInstall: { commitSha: sha, checkedAt: at }
};

async function directory(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-state-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function state() {
  return {
    version: 1, discovery: { version: 1, cursor: 'example/one', pending: [] }, pending: [candidate('queued')],
    results: [
      { status: 'rejected', candidate: candidate('old'), checkedAt: at },
      { status: 'accepted', candidate: candidate('one'), checkedAt: at, item },
      { status: 'rejected', candidate: candidate('two'), checkedAt: at },
      { status: 'review-required', candidate: candidate('three'), checkedAt: at }
    ],
    baselineMetadata: { 'example/one': { stars: 20, fetchedAt: at } },
    metadataRefresh: { version: 1, cursor: 'example/one' }
  };
}

async function publish(dir, data, slot) {
  const catalog = mergeCatalog({ items: [] }, [item], at);
  catalog.intake = { version: 1, generatedAt: at, checked: 0, accepted: 0, rejected: 0, deferred: 0,
    reviewRequired: 0, verifiedTotal: 1, pending: data.pending.length, batch: { backlog: data.pending.length } };
  await writeArtifacts(dir, catalog, data, catalog.intake, slot);
  return JSON.parse(await fs.readFile(path.join(dir, 'catalog.json')));
}

test('release packages the published catalog with new verified choices readable offline', async t => {
  const dir = await directory(t);
  const stage = path.join(dir, 'agy-market');
  const baseline = await loadBundledSeedCatalog();
  const generatedAt = new Date(Date.parse(baseline.generatedAt) + 1000).toISOString();
  const catalog = mergeCatalog(baseline, [item], generatedAt);
  catalog.intake = { version: 1, generatedAt, checked: 1, accepted: 1, rejected: 0, deferred: 0,
    reviewRequired: 0, verifiedTotal: 1, pending: 1 };
  await writeArtifacts(dir, catalog, state(), catalog.intake, null);
  const result = await bundleCatalog(dir, stage);
  assert.equal(result.entries, baseline.items.length + 1);
  assert.equal(Object.values(result.sections).reduce((a, b) => a + b), result.entries);
  const offline = await readBundledCandidates([path.join(stage, 'vendor/registry-data/catalog.json')]);
  assert.equal(offline.generatedAt, generatedAt);
  assert.equal(offline.items.find(entry => entry.id === item.id).verifiedInstall.commitSha, sha);
});

test('release rejects an older snapshot, missing checksum or damaged download before staging', async t => {
  const dir = await directory(t);
  const stage = path.join(dir, 'agy-market');
  await publish(dir, state(), null);
  await assert.rejects(bundleCatalog(dir, stage), /Rejected older catalog/);
  await fs.appendFile(path.join(dir, 'catalog.json'), ' ');
  await assert.rejects(bundleCatalog(dir, stage), /SHA-256 mismatch/);
  await fs.writeFile(path.join(dir, 'sha256sums.txt'), '');
  await assert.rejects(bundleCatalog(dir, stage), /exactly one/);
  await assert.rejects(fs.stat(stage), { code: 'ENOENT' });
});

test('v1 migration grows beyond 8 MiB and preserves order, pins, queues, cursors and catalog hashes', async (t) => {
  const dir = await directory(t);
  await fs.writeFile(path.join(dir, 'verified-intake.json'), JSON.stringify(state()));
  const legacy = await readSnapshot(dir);
  assert.equal(legacy.slot, null);
  for (let i = 0; i < 24000; i++) {
    legacy.state.baselineMetadata['example/project-' + i] = { fetchedAt: at, description: 'a'.repeat(340) };
  }
  assert.ok(Buffer.byteLength(JSON.stringify(legacy.state)) > 8 * 1024 * 1024);
  const catalog = await publish(dir, legacy.state, legacy.slot);
  const migrated = await readSnapshot(dir);
  assert.equal(migrated.slot, 'a');
  assert.deepEqual(migrated.state, legacy.state);
  assert.equal(restoreIntakeState(migrated.state).results[1].item.verifiedInstall.commitSha, sha);
  const visible = catalogIntakePresentation(catalog).intake;
  assert.equal(visible.batch.backlog, 1);
  assert.ok(visible.storagePeakPercent > 0 && visible.storagePeakPercent < 80);
  catalog.intake.storagePeakPercent = 101;
  assert.equal(catalogIntakePresentation(catalog).intakeStatus, 'invalid');
  const hashes = await fs.readFile(path.join(dir, 'sha256sums.txt'), 'utf8');
  const entries = hashes.trim().split('\n');
  assert.equal(entries.length, 7);
  for (const line of entries) {
    const [hash, file] = line.split('  ');
    assert.equal(createHash('sha256').update(await fs.readFile(path.join(dir, file))).digest('hex'), hash);
  }
});

test('interrupted index upload uses the recovery index, damaged or missing parts halt the run', async (t) => {
  const dir = await directory(t);
  await assert.rejects(readSnapshot(dir), /ENOENT/);
  const index = path.join(dir, 'verified-intake.json');
  await publish(dir, state(), null);
  const first = await fs.readFile(index);
  const next = state();
  next.discovery.cursor = 'example/two';
  await publish(dir, next, 'a');
  await fs.rename(index, path.join(dir, 'verified-intake-recovery.json'));
  assert.deepEqual((await readSnapshot(dir)).state, next);
  await fs.writeFile(index, first);
  assert.deepEqual((await readSnapshot(dir)).state, state());
  const part = path.join(dir, 'intake-a-active.json.gz');
  const data = await fs.readFile(part);
  data[0] ^= 1;
  await fs.writeFile(part, data);
  await assert.rejects(readSnapshot(dir), /checksum mismatch/);
  await fs.unlink(part);
  await assert.rejects(readSnapshot(dir), /ENOENT/);
  const invalid = JSON.parse(first);
  invalid.parts.active.rawBytes = 64 * 1024 * 1024 + 1;
  await fs.writeFile(index, JSON.stringify(invalid));
  await assert.rejects(readSnapshot(dir), /Invalid intake descriptor/);
});

test('publication rejects unreadable discovery and metadata states before replacing the current index', async (t) => {
  const dir = await directory(t);
  await publish(dir, state(), null);
  const original = await readSnapshot(dir);
  await assert.rejects(publish(dir, { ...state(), discovery: { cursor: 42 } }, 'a'), /Invalid published catalog discovery/);
  await assert.rejects(publish(dir, { ...state(), metadataRefresh: { version: 1, cursor: 'bad' } }, 'a'), /Invalid metadata repository key/);
  await assert.rejects(publish(dir, { ...state(), baselineMetadata: { 'example/one': { fetchedAt: 'bad' } } }, 'a'), /Invalid metadata date/);
  assert.deepEqual(await readSnapshot(dir), original);
});

test('a large compressed part raises the capacity warning before reaching its limit', async (t) => {
  const dir = await directory(t);
  const large = state();
  large.baselineMetadata['example/one'].description = randomBytes(7 * 1024 * 1024).toString('base64');
  const catalog = await publish(dir, large, null);
  const { storage } = JSON.parse(await fs.readFile(path.join(dir, 'catalog-verification.json')));
  assert.ok(storage.peakPercent >= 80 && storage.peakPercent < 100);
  assert.equal(catalogIntakePresentation(catalog).intake.storagePeakPercent, storage.peakPercent);
  large.baselineMetadata['example/one'].description += randomBytes(2 * 1024 * 1024).toString('base64');
  await assert.rejects(publish(dir, large, 'a'), /exceeds capacity: intake-b-metadata/);
  assert.equal((await readSnapshot(dir)).slot, 'a');
});

test('checkpoint resumes verified work only against its original publication and revalidates identities', async (t) => {
  const dir = await directory(t);
  const cache = path.join(dir, 'cache');
  await publish(dir, state(), null);
  const original = await readSnapshot(dir);
  const { baselineMetadata, metadataRefresh, ...progress } = await resumeSnapshot(original, cache);
  progress.results.push({ candidate: progress.pending.pop(), checkedAt: at, status: 'review-required' });
  await saveCheckpoint(cache, original.base, progress);
  const previous = restoreIntakeState(await resumeSnapshot(original, cache));
  assert.deepEqual(previous.baselineMetadata, baselineMetadata);
  assert.deepEqual(previous.metadataRefresh, metadataRefresh);
  const resumed = await runIntake({ submissions: [], discovered: [candidate('queued')], previous, now: Date.parse(at) + 1000 });
  assert.equal(resumed.report.length, 0);
  assert.equal(resumed.results.length, 5);
  assert.equal(resumed.accepted[0].verifiedInstall.commitSha, sha);
  progress.results[0].candidate.key = 'bad';
  await saveCheckpoint(cache, original.base, progress);
  const damaged = await resumeSnapshot(original, cache);
  assert.throws(() => restoreIntakeState(damaged), /identity mismatch/);
  const unpinned = state();
  unpinned.results[1].commitSha = 'c'.repeat(40);
  assert.throws(() => restoreIntakeState(unpinned), /matching accepted commit/);
  await publish(dir, state(), original.slot);
  const changed = await readSnapshot(dir);
  assert.deepEqual(await resumeSnapshot(changed, cache), changed.state);
});

test('worker dispatch failure stops the batch and checkpoints both unprocessed and previously verified items', async (t) => {
  const dir = await directory(t);
  await publish(dir, state(), null);
  const original = await readSnapshot(dir);
  const previous = restoreIntakeState(original.state);
  previous.pending[0].uncloneable = Symbol('worker cannot clone this value');
  await assert.rejects(runIntake({
    previous, submissions: [], discovered: [candidate('later')], concurrency: 1, now: Date.parse(at) + 1000,
    checkpoint: (progress) => saveCheckpoint(dir, original.base, { version: 1, ...progress, discovery: previous.discovery })
  }), /Verification stopped after 0 results/);
  const restored = restoreIntakeState(await resumeSnapshot(original, dir));
  assert.deepEqual(restored.results, previous.results);
  assert.deepEqual(restored.pending, [candidate('queued'), candidate('later')]);
  assert.equal(restored.throughput.backlog, 2);
});
