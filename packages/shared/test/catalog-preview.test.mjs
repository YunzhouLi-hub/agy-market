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

test('核验预览解析引用图片和 picture，过滤装饰图、脚本、跨仓库和代码示例', () => {
  const preview = extractCatalogReadmePreview([
    '![logo](logo.png)', '<img width="24" src="small.png">', '<script>![s](bad.png)</script>',
    '~~~md', '![code](bad.png)', '~~~',
    '![screen][ui]', '[ui]: ../preview.png',
    '<picture><source srcset="./dark.webp 1x, ./large.webp 2x"><img src="/light.jpg?raw=true"></picture>',
    '![unsafe](https://raw.githubusercontent.com/other/demo/main/ui.png)'
  ].join('\n'), repo);
  assert.deepEqual(preview.screenshots, [safe, safe.replace('preview.png', 'plugin/dark.webp'), safe.replace('preview.png', 'light.jpg')]);
  assert.doesNotMatch(preview.text, /\[ui\]|preview.png/);
});
