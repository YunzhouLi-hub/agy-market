import { createHash } from 'node:crypto';

export const FIXTURE_REPO = 'agy-acceptance/host-fixture';
export const FIXTURE_ID = 'agy-acceptance__host-fixture__fixture';
export const CATALOG_URL = 'https://github.com/YunzhouLi-hub/agy-market/releases/download/catalog-latest/catalog.json';
export const WRAPPER_NAME = 'agy-p5-20261208';
export const INITIAL_VERSION = '0.1.18';
export const TARGET_VERSION = '0.1.19';
const timestamp = '2026-12-08T00:00:00.000Z';
const gitHash = (type, bytes) => createHash('sha1').update(`${type} ${bytes.length}\0`).update(bytes).digest('hex');

function treeFor(files) {
  const children = new Map();
  for (const [name, content] of Object.entries(files)) {
    const [first, ...rest] = name.split('/');
    if (rest.length) {
      if (!children.has(first)) children.set(first, {});
      children.get(first)[rest.join('/')] = content;
    } else children.set(first, Buffer.from(content));
  }
  const entries = [...children].map(([name, value]) => {
    if (Buffer.isBuffer(value)) return { path: name, mode: '100644', type: 'blob', sha: gitHash('blob', value), size: value.length };
    return { path: name, mode: '040000', type: 'tree', child: treeFor(value) };
  }).sort((a, b) => Buffer.compare(Buffer.from(a.path + (a.type === 'tree' ? '/' : '')), Buffer.from(b.path + (b.type === 'tree' ? '/' : ''))));
  const bytes = Buffer.concat(entries.map((entry) => Buffer.concat([
    Buffer.from(`${entry.type === 'tree' ? '40000' : entry.mode} ${entry.path}\0`),
    Buffer.from(entry.sha || entry.child.sha, 'hex')
  ])));
  return { sha: gitHash('tree', bytes), tree: entries.map(({ child, ...entry }) => ({ ...entry, ...(child ? { sha: child.sha } : {}) })),
    recursive: entries.flatMap(({ child, ...entry }) => child
      ? [{ ...entry, sha: child.sha }, ...child.recursive.map((nested) => ({ ...nested, path: entry.path + '/' + nested.path }))]
      : [entry]) };
}

export function extensionFixture(number) {
  if (![1, 2].includes(number)) throw new Error('Fixture extension version must be 1 or 2');
  const version = `${number}.0.0`;
  const files = {
    'plugin.json': JSON.stringify({ name: 'agy-acceptance-static', displayName: '隔离验收静态插件', version, description: 'Local deterministic acceptance fixture; contains no executable code.', repository: `https://github.com/${FIXTURE_REPO}`, logo: 'icon.png' }, null, 2) + '\n',
    'README.md': `# Isolated host acceptance fixture\n\n[中文示例](examples/README.zh-CN.md) · [接口说明](docs/zh.md) · [安装说明](README.zh-CN.md#install)\n\nEnglish · [🇨🇳 简体中文 (zh-CN)](README.zh-CN.md)\n\nVersion ${version}. Static files only.\n`,
    'examples/README.zh-CN.md': '# 中文示例\n',
    'docs/zh.md': '# 接口说明\n',
    'README.zh-CN.md': `# 隔离验收静态插件\n\n<a href="./README.md">English</a> · 简体中文\n\n版本 ${version}。仅包含静态文件。\n\n## Install\n\n[示例](examples/README.md) · [GitHub](https://github.com/${FIXTURE_REPO})\n`,
    'examples/README.md': [
      '# 示例文档', '[第二次安装](#安装-1)', '[打开指南](guide.md#install)', '## 安装',
      '[跳转安装](README.md#%E5%AE%89%E8%A3%85)', '[代码标题](#npm-安装)', '[链接标题](#npm-安装-1)',
      '## `npm` 安装', '## [npm](guide.md) 安装',
      '<details><summary>环境配置</summary>', '<details><summary>详细步骤</summary>',
      '![插件图标](../icon.png)', '配置示例\n\n'.repeat(12), '</details>', '</details>',
      '示例说明\n\n'.repeat(28), '## 安装', '[指南](guide.md#install)', '安装步骤\n\n'.repeat(18)
    ].join('\n\n'),
    'examples/guide.md': '# Guide\n\n' + 'Example\n\n'.repeat(28) + '## Install\n\n[说明](../README.zh-CN.md)\n',
    'program.txt': `Acceptance program payload ${version}\n`,
    'config.json': JSON.stringify({ fixtureDefault: number }) + '\n',
    'data/state.txt': `Factory state ${version}\n`,
    'skills/acceptance-info/SKILL.md': '---\nname: acceptance-info\ndescription: Static fixture identification, no commands to run.\n---\nThis package is an isolated acceptance fixture.\n',
    'icon.png': Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX2kAAAAASUVORK5CYII=', 'base64')
  };
  const tree = treeFor(files);
  const root = treeFor(Object.fromEntries(Object.entries(files).map(([name, content]) => ['fixture/' + name, content])));
  const commitBytes = Buffer.from(`tree ${root.sha}\nauthor Acceptance Fixture <fixture@example.invalid> 1796688000 +0000\ncommitter Acceptance Fixture <fixture@example.invalid> 1796688000 +0000\n\nFixture ${version}\n`);
  const sha = gitHash('commit', commitBytes);
  const commit = { sha, commit: { tree: { sha: root.sha }, message: `Fixture ${version}`, author: { date: timestamp }, committer: { date: timestamp } } };
  const catalog = { schemaVersion: '1.1.0', generatedAt: timestamp, itemCount: 1, items: [{
    id: FIXTURE_ID, name: 'agy-acceptance-static', displayName: { 'zh-CN': '隔离验收静态插件', en: 'Isolated acceptance fixture' },
    summary: { 'zh-CN': '仅用于宿主安装、更新、配置保留和回退验收。', en: 'Static fixture for install, update, preservation and rollback acceptance.' },
    category: 'workflow', type: 'plugin', sourceFormat: 'antigravity', riskHint: 'low', status: 'active',
    platforms: ['windows', 'macos', 'linux'], tags: ['acceptance'], capabilities: ['skills'], featuredWeight: 100,
    repo: { owner: 'agy-acceptance', name: 'host-fixture', url: `https://github.com/${FIXTURE_REPO}`, defaultBranch: 'main', subdir: 'fixture' },
    latest: { version, tag: '', commitSha: sha, publishedAt: timestamp },
    iconUrl: `https://raw.githubusercontent.com/${FIXTURE_REPO}/${sha}/fixture/icon.png`,
    readmeUrl: `https://raw.githubusercontent.com/${FIXTURE_REPO}/${sha}/fixture/README.md`, stats: { stars: 0, forks: 0 }
  }] };
  return { version, files, tree, root, commit, catalog };
}
