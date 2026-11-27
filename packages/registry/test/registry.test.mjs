import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildCatalog } from '../scripts/build-catalog.mjs';
import { validateCatalog } from '../../shared/src/index.mjs';

test('buildCatalog offline produces valid catalog.json, catalog.min.json, and sha256sums.txt', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-registry-test-'));
  try {
    const { fullCatalog, minCatalog, checksums } = await buildCatalog({
      offline: true,
      outDir: tmpDir
    });

    const validation = validateCatalog(fullCatalog);
    assert.equal(validation.valid, true, validation.errors.join('; '));
    assert.ok(fullCatalog.itemCount >= 6);
    assert.equal(minCatalog.itemCount, fullCatalog.itemCount);

    // Override applied
    const hud = fullCatalog.items.find((i) => i.id === 'community__context-quota-hud');
    assert.ok(hud);
    assert.equal(hud.featuredWeight, 110);
    assert.match(hud.displayName['zh-CN'], /精选/);

    assert.match(checksums, /catalog\.json/);
    assert.match(checksums, /catalog\.min\.json/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
