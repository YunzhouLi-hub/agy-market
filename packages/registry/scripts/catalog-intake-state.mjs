import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { fetchWithFallback } from '../../plugin/server/network.mjs';

const release = 'https://github.com/YunzhouLi-hub/agy-market/releases/download/catalog-latest';
const compressedLimit = 8 * 1024 * 1024;
const rawLimit = 64 * 1024 * 1024;
const kinds = ['active', 'history', 'metadata'];
const digest = (data) => createHash('sha256').update(data).digest('hex');
const partName = (slot, kind) => `intake-${slot}-${kind}.json.gz`;

async function readAsset(dir, name, limit) {
  if (dir) {
    const file = path.join(dir, name);
    if ((await fs.stat(file)).size > limit) throw new Error(`${name} exceeds ${limit} bytes`);
    return fs.readFile(file);
  }
  const { buffer } = await fetchWithFallback(`${release}/${name}`, {
    expect: 'binary', directOnly: true, timeoutMs: 60000, maxBytes: limit,
    redirectOrigins: ['https://release-assets.githubusercontent.com']
  });
  return buffer;
}

export function encodeSnapshot(state, previousSlot) {
  const slot = previousSlot === 'a' ? 'b' : 'a';
  const { results, baselineMetadata, metadataRefresh, ...rest } = state;
  const active = { ...rest, results: [] };
  const history = [];
  results.forEach((row, index) => {
    if (row.status === 'rejected') history.push([index, row]);
    else active.results.push(row);
  });
  const parts = {};
  const files = {};
  let peakPercent = 0;
  for (const [kind, data] of Object.entries({ active, history, metadata: { baselineMetadata, metadataRefresh } })) {
    const raw = Buffer.from(JSON.stringify(data));
    const name = partName(slot, kind);
    const bytes = gzipSync(raw);
    const usage = Math.max(raw.length / rawLimit, bytes.length / compressedLimit);
    const sizes = `${name} raw=${raw.length}/${rawLimit} gzip=${bytes.length}/${compressedLimit}`;
    if (usage >= 0.8) console.warn(`::warning::Catalog state capacity ${sizes}`);
    if (usage > 1) throw new Error(`Catalog state exceeds capacity: ${sizes}`);
    console.info('[catalog] State', sizes);
    peakPercent = Math.max(peakPercent, Math.floor(usage * 100));
    parts[kind] = { bytes: bytes.length, rawBytes: raw.length, sha256: digest(bytes) };
    files[name] = bytes;
  }
  files['verified-intake.json'] = JSON.stringify({ version: 2, slot, parts }) + '\n';
  return { files, storage: { peakPercent, compressedLimit, rawLimit, parts } };
}

async function readIndex(dir) {
  try {
    return await readAsset(dir, 'verified-intake.json', compressedLimit);
  } catch (error) {
    if (error.httpStatus !== 404 && error.code !== 'ENOENT') throw error;
    console.warn('::warning::Missing intake index, checking the staged recovery index');
    return readAsset(dir, 'verified-intake-recovery.json', compressedLimit);
  }
}

export async function readSnapshot(dir) {
  const source = await readIndex(dir);
  const index = JSON.parse(source);
  const base = digest(source);
  if (index?.version === 1) {
    console.info('[catalog] Migrating v1 published state', source.length, 'bytes');
    return { state: index, base, slot: null };
  }
  if (index?.version !== 2 || !['a', 'b'].includes(index.slot)) throw new Error('Invalid intake index');
  const [active, history, metadata] = await Promise.all(kinds.map(async (kind) => {
    const name = partName(index.slot, kind);
    const part = index.parts?.[kind];
    if (!Number.isSafeInteger(part?.bytes) || part.bytes < 1 || part.bytes > compressedLimit ||
        !Number.isSafeInteger(part.rawBytes) || part.rawBytes < 1 || part.rawBytes > rawLimit ||
        !/^[a-f0-9]{64}$/.test(part.sha256)) throw new Error(`Invalid intake descriptor for ${name}`);
    const data = await readAsset(dir, name, part.bytes);
    if (data.length !== part.bytes || digest(data) !== part.sha256) throw new Error(`Intake checksum mismatch for ${name}`);
    const raw = gunzipSync(data, { maxOutputLength: part.rawBytes });
    if (raw.length !== part.rawBytes) throw new Error(`Invalid uncompressed length for ${name}`);
    return JSON.parse(raw);
  }));
  if (!Array.isArray(active?.results) || !Array.isArray(active.pending) || !Array.isArray(history) ||
      !metadata?.baselineMetadata || !metadata.metadataRefresh) {
    throw new Error('Incomplete intake snapshot');
  }
  const results = new Array(active.results.length + history.length);
  for (const [index, row] of history) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= results.length || results[index] || row?.status !== 'rejected') {
      throw new Error('Invalid intake history');
    }
    results[index] = row;
  }
  let next = 0;
  for (let i = 0; i < results.length; i++) results[i] ??= active.results[next++];
  return { base, slot: index.slot, state: { ...active, results,
    baselineMetadata: metadata.baselineMetadata, metadataRefresh: metadata.metadataRefresh } };
}

const checkpointName = 'progress.json.gz';

export async function saveCheckpoint(dir, base, progress) {
  const raw = Buffer.from(JSON.stringify({ base, progress }));
  if (raw.length > rawLimit * 2) throw new Error('Verification checkpoint exceeds capacity');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, checkpointName);
  await fs.writeFile(file + '.tmp', gzipSync(raw));
  await fs.rename(file + '.tmp', file);
  console.info('[catalog] Saved verification checkpoint', base, progress.results.length, 'results');
}

export async function resumeSnapshot({ state, base }, dir) {
  if (!dir) return state;
  let data;
  try {
    data = await readAsset(dir, checkpointName, rawLimit * 2);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    console.info('[catalog] No cached checkpoint');
    return state;
  }
  const checkpoint = JSON.parse(gunzipSync(data, { maxOutputLength: rawLimit * 2 }));
  if (!/^[a-f0-9]{64}$/.test(checkpoint?.base)) throw new Error('Invalid verification checkpoint base');
  if (checkpoint.base !== base) {
    console.info('[catalog] Published state changed, ignoring checkpoint', checkpoint.base, base);
    return state;
  }
  const { progress } = checkpoint;
  if (!Array.isArray(progress?.results) || !Array.isArray(progress.pending)) throw new Error('Incomplete verification checkpoint');
  console.info('[catalog] Resuming verification checkpoint', base, progress.results.length, 'results');
  return { ...progress, baselineMetadata: state.baselineMetadata, metadataRefresh: state.metadataRefresh };
}
