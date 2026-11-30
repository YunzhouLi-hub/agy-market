import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { proxyAssetAsDataUri } from '../server/network.mjs';
import { createTarGzBuffer, safeExtractTarGz } from '../server/tar.mjs';

test('asset proxy identifies image content independently of untrusted content types', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-image-format-'));
  const previousHome = process.env.AGY_MARKET_HOME_OVERRIDE;
  process.env.AGY_MARKET_HOME_OVERRIDE = home;
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const settings = { routeOrder: ['direct'] };
    const headers = { 'Content-Type': 'image/other' };
    const result = await proxyAssetAsDataUri('https://example.com/image', {
      settings, fetchImpl: async () => new Response(png, { headers })
    });
    assert.equal(result.dataUri, `data:image/png;base64,${png.toString('base64')}`);
    await assert.rejects(proxyAssetAsDataUri('https://example.com/unknown.png', {
      settings, fetchImpl: async () => new Response('non-image data', { headers })
    }), /unsupported image/i);
  } finally {
    if (previousHome === undefined) delete process.env.AGY_MARKET_HOME_OVERRIDE;
    else process.env.AGY_MARKET_HOME_OVERRIDE = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('tar decompression enforces an output cap even outside the selected subdirectory', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-tar-budget-'));
  const destination = path.join(home, 'extracted');
  try {
    const archive = createTarGzBuffer([
      { path: 'repo/other/large.txt', content: ' '.repeat(256 * 1024) },
      { path: 'repo/target/SKILL.md', content: 'Small file' }
    ]);
    await assert.rejects(safeExtractTarGz(archive, destination, {
      maxBytes: 1024, maxFiles: 4, subdir: 'target'
    }), /decompression size limit/i);
    await assert.rejects(fs.access(destination), { code: 'ENOENT' });
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
