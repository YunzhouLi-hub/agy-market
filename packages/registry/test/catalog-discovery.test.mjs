import assert from 'node:assert/strict';
import test from 'node:test';
import { discoverCandidates } from '../scripts/catalog-discovery.mjs';

const dshCatalog = 'https://awesome-dsh-plugin.com/plugins.json';
const github = 'https://api.github.com';
const sha = 'a'.repeat(40);
const blob = (path, mode = '100644') => ({ type: 'blob', mode, path });
const directory = (path, sha) => ({ type: 'tree', mode: '040000', path, sha });
const tree = (paths, treeSha = sha, truncated = false) => Response.json({ sha: treeSha, truncated, tree: paths });
const source = (repo, path = '', attributes = {}) => ({
  url: `https://github.com/example/${repo}${path}`, category: 'ui', ...attributes
});

function fixture(plugins, readRepo) {
  return async (url) => {
    if (url === dshCatalog) return Response.json({ plugins, count: plugins.length });
    if (url.startsWith(github + '/search/repositories')) return Response.json({ items: [] });
    const match = /\/repos\/(example\/[^/?]+)(.*)/.exec(url);
    assert.ok(match, url);
    return readRepo(match[1], match[2]);
  };
}

const publicRepo = (name) => Response.json({ private: false, full_name: name, default_branch: 'main' });

test('rotates coverage past 100 unlabeled DSH sources with capped parallel probes', async () => {
  const plugins = Array.from({ length: 105 }, (_, i) => source(`a-${String(i).padStart(3, '0')}`));
  plugins.push(source('z-compatible', '', { description: { en: 'Editing tools' }, added: '2020-01-01' }));
  let active = 0;
  let peak = 0;
  const fetchImpl = fixture(plugins, async (name, suffix) => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setImmediate(resolve));
    active -= 1;
    if (!suffix) return publicRepo(name);
    assert.equal(suffix, '/git/trees/main?recursive=1');
    return tree(name.endsWith('/z-compatible') ? [blob('mcp_config.json')] : [blob('package.json')]);
  });
  const first = await discoverCandidates({ fetchImpl, maxDshRepositories: 60 });
  assert.equal(first.metrics.dshSources, 106);
  assert.equal(first.metrics.dshProbes, 60);
  assert.equal(first.metrics.dshCompleted, 60);
  assert.deepEqual(first.candidates, []);
  const second = await discoverCandidates({ fetchImpl, maxDshRepositories: 60, previous: first.state });
  assert.deepEqual(second.warnings, []);
  assert.deepEqual(second.candidates.map(({ name, subdir }) => [name, subdir]), [['z-compatible', '']]);
  assert.equal(peak, 4);
});

test('discovers scoped and inferred monorepo packages without treating fixtures or symlinks as installable', async () => {
  let repositoryRequests = 0;
  let treeRequests = 0;
  const plugins = [source('collection'), source('collection', '/tree/main/fixtures/explicit', {
    description: { en: 'An intentionally listed test tool' }
  }), source('collection', '/tree/release%2Fstable/packages/other/')];
  const fetchImpl = fixture(plugins, (name, suffix) => {
    if (!suffix) {
      repositoryRequests += 1;
      return publicRepo(name);
    }
    treeRequests += 1;
    if (suffix === '/git/trees/release%2Fstable?recursive=1') return tree([
      blob('packages/other/gemini-extension.json'), blob('unlisted/SKILL.md')
    ]);
    assert.equal(suffix, '/git/trees/main?recursive=1');
    return tree([
      blob('packages/tool/.claude-plugin/plugin.json'), blob('packages/cursor/.cursor-plugin/plugin.json'),
      blob('fixtures/explicit/SKILL.md'),
      blob('tests/fixture/SKILL.md'), blob('packages/vendor/copied/SKILL.md'), blob('links/SKILL.md', '120000'),
      blob('dsh-only/plugin.json'), blob('dsh-only/package.json')
    ]);
  });
  const { candidates, warnings, metrics } = await discoverCandidates({ fetchImpl });
  assert.deepEqual(warnings, []);
  assert.equal(metrics.dshAliases, 1);
  assert.equal(repositoryRequests, 1);
  assert.equal(treeRequests, 2);
  assert.deepEqual(candidates.map(({ ref, subdir, summary }) => [ref, subdir, summary.en]), [
    ['', 'fixtures/explicit', 'An intentionally listed test tool'], ['', 'packages/cursor', ''], ['', 'packages/tool', ''],
    ['release/stable', 'packages/other', '']
  ]);
});

test('resumes a capped or truncated tree and preserves progress while discovery is paused', async () => {
  const firstChild = 'b'.repeat(40);
  const secondChild = 'c'.repeat(40);
  const fetchImpl = fixture([source('collection')], (name, suffix) => {
    if (!suffix) return publicRepo(name);
    if (suffix === '/git/trees/main?recursive=1') return tree([blob('not-complete/SKILL.md')], sha, true);
    if (suffix === '/git/trees/' + sha) return tree([directory('a', firstChild), directory('z', secondChild)]);
    if (suffix === `/git/trees/${firstChild}?recursive=1`) return tree([
      blob('SKILL.md'), blob('second/.antigravity-plugin/plugin.json')
    ], firstChild);
    assert.equal(suffix, `/git/trees/${secondChild}?recursive=1`);
    return tree([blob('mcp_config.json')], secondChild);
  });
  const first = await discoverCandidates({ fetchImpl, maxDshCandidates: 1 });
  assert.deepEqual(first.warnings, []);
  assert.deepEqual(first.candidates.map(({ subdir }) => subdir), ['a']);
  assert.equal(first.metrics.dshPending, 1);
  const paused = await discoverCandidates({ fetchImpl, maxDshCandidates: 0, previous: first.state });
  assert.deepEqual(paused.state, first.state);
  assert.equal(paused.metrics.dshProbes, 0);
  const second = await discoverCandidates({ fetchImpl, maxDshCandidates: 1, previous: paused.state });
  assert.deepEqual(second.warnings, []);
  assert.deepEqual(second.candidates.map(({ subdir }) => subdir), ['a/second']);
  const third = await discoverCandidates({ fetchImpl, maxDshCandidates: 1, previous: second.state });
  assert.deepEqual(third.warnings, []);
  assert.deepEqual(third.candidates.map(({ subdir }) => subdir), ['z']);
  const complete = await discoverCandidates({ fetchImpl, maxDshCandidates: 1, previous: third.state });
  assert.deepEqual(complete.warnings, []);
  assert.equal(complete.metrics.dshPending, 0);
});

test('logs deferred scans and retries them across runs alongside fresh sources', async () => {
  let available = false;
  const fetchImpl = fixture([source('a-retry'), source('z-fresh')], (name, suffix) => {
    if (!suffix) return publicRepo(name);
    if (name.endsWith('/a-retry') && !available) return new Response(null, { status: 429 });
    return tree([blob('SKILL.md')]);
  });
  const first = await discoverCandidates({ fetchImpl, maxDshRepositories: 1 });
  assert.equal(first.metrics.dshDeferred, 1);
  assert.equal(first.metrics.dshPending, 1);
  assert.match(first.warnings[0], /a-retry.*HTTP 429/);
  available = true;
  const second = await discoverCandidates({ fetchImpl, previous: first.state, maxDshRepositories: 2 });
  assert.deepEqual(second.warnings, []);
  assert.deepEqual(second.candidates.map(({ name }) => name), ['a-retry', 'z-fresh']);
  assert.equal(second.metrics.dshPending, 0);
});

test('alternates resumed and fresh work when headroom allows only one candidate', async () => {
  const fetchImpl = fixture([source('a-many'), source('z-fresh')], (name, suffix) => {
    if (!suffix) return publicRepo(name);
    return tree(name.endsWith('/a-many') ? [blob('a/SKILL.md'), blob('b/SKILL.md'), blob('c/SKILL.md')] : [blob('SKILL.md')]);
  });
  const options = { fetchImpl, maxDshCandidates: 1, maxDshRepositories: 1 };
  const first = await discoverCandidates(options);
  const second = await discoverCandidates({ ...options, previous: first.state });
  const third = await discoverCandidates({ ...options, previous: second.state });
  const fourth = await discoverCandidates({ ...options, previous: third.state });
  assert.deepEqual([first, second, third, fourth].map((run) => run.candidates.map(({ name, subdir }) => [name, subdir])), [
    [['a-many', 'a']], [['a-many', 'b']], [['z-fresh', '']], [['a-many', 'c']]
  ]);
});

test('retains discovered roots when a child tree fails and eventually continues with its siblings', async () => {
  const first = 'b'.repeat(40);
  const failing = 'c'.repeat(40);
  const last = 'd'.repeat(40);
  const fetchImpl = fixture([source('collection')], (name, suffix) => {
    if (!suffix) return publicRepo(name);
    if (suffix === '/git/trees/main?recursive=1') return tree([], sha, true);
    if (suffix === '/git/trees/' + sha) return tree([directory('a', first), directory('b', failing), directory('z', last)]);
    if (suffix === `/git/trees/${first}?recursive=1`) return tree([blob('SKILL.md')], first);
    if (suffix === `/git/trees/${failing}?recursive=1`) return new Response(null, { status: 503 });
    assert.equal(suffix, `/git/trees/${last}?recursive=1`);
    return tree([blob('mcp_config.json')], last);
  });
  let run = await discoverCandidates({ fetchImpl });
  assert.deepEqual(run.candidates.map(({ subdir }) => subdir), ['a']);
  assert.equal(run.metrics.dshPending, 1);
  assert.match(run.warnings[0], /at b: HTTP 503/);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    run = await discoverCandidates({ fetchImpl, previous: run.state });
    assert.deepEqual(run.candidates, []);
    assert.equal(run.metrics.dshPending, 1);
  }
  assert.match(run.warnings[1], /revisit b on the next repository rotation/);
  run = await discoverCandidates({ fetchImpl, previous: run.state });
  assert.deepEqual(run.warnings, []);
  assert.deepEqual(run.candidates.map(({ subdir }) => subdir), ['z']);
  assert.equal(run.metrics.dshPending, 0);
});

test('discovers no structure in private repositories, including explicitly listed refs', async () => {
  const fetched = [];
  const fetchImpl = fixture([source('private-repo', '/tree/main/private-path')], (name, suffix) => {
    fetched.push(suffix);
    return Response.json({ private: true, full_name: name, default_branch: 'main' });
  });
  const result = await discoverCandidates({ token: 'fixture-token', fetchImpl });
  assert.deepEqual(fetched, ['']);
  assert.equal(result.metrics.dshUnavailable, 1);
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.state.pending, []);
  assert.match(result.warnings[0], /private, inactive or noncanonical/);
  assert.doesNotMatch(result.warnings[0], /private-repo|private-path/);
});
