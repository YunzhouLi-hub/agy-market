import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeCatalogAuthorMetadata, extractCatalogReadmePreview } from '../src/index.mjs';

const repo = { owner: 'example', name: 'demo', defaultBranch: 'a'.repeat(40), subdir: 'plugin' };
const safe = `https://raw.githubusercontent.com/example/demo/${repo.defaultBranch}/preview.png`;

test('author fields preserve localized function/requirements and reject unsafe screenshots explicitly', () => {
  const metadata = { functionDescription: { 'zh-CN': '功能', en: 'Function' }, compatibilityRequirement: { 'zh-CN': '需要 Node', en: 'Requires Node' }, screenshots: [safe] };
  assert.deepEqual(normalizeCatalogAuthorMetadata(metadata, repo), metadata);
  for (const url of ['http://localhost/a.png', 'https://127.0.0.1/a.png', 'javascript:alert(1)', 'https://raw.githubusercontent.com/other/demo/main/a.png', safe + '?token=secret', safe.replace('.png', '.svg'), 'https://github.com.evil.test/a.png']) {
    assert.throws(() => normalizeCatalogAuthorMetadata({ screenshots: [url] }, repo), /Invalid author screenshots/);
  }
  assert.throws(() => normalizeCatalogAuthorMetadata({ screenshots: [safe, safe, safe, safe] }, repo));
  assert.throws(() => normalizeCatalogAuthorMetadata({ functionDescription: { en: 'Missing locale' } }, repo));
});

test('README preview removes active content and resolves only bounded safe raster images at pinned source', () => {
  const preview = extractCatalogReadmePreview(`# Demo\nUseful **function**. [Guide](javascript:alert)\n<script>malicious(); ![bad](secret.png)</script><svg>hidden</svg>\n![shot](./screen.png)\n<img src="../second.jpg"><img src="https://127.0.0.1/private.png">\n![vector](a.svg) ![third](third.webp) ![fourth](fourth.gif)\n${'x'.repeat(1400)}`, repo);
  assert.equal(preview.text.length, 1200);
  assert.match(preview.text, /Useful function/);
  assert.doesNotMatch(preview.text, /malicious|hidden|<|javascript/);
  assert.deepEqual(preview.screenshots, [
    `https://raw.githubusercontent.com/example/demo/${repo.defaultBranch}/plugin/screen.png`,
    `https://raw.githubusercontent.com/example/demo/${repo.defaultBranch}/second.jpg`,
    `https://raw.githubusercontent.com/example/demo/${repo.defaultBranch}/plugin/third.webp`
  ]);
  assert.deepEqual(extractCatalogReadmePreview('<script>unterminated <img src="bad.png">', repo), { text: '', screenshots: [] });
});
