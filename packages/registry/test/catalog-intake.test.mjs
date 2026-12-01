import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createTarGzBuffer } from '../../plugin/server/tar.mjs';
import { discoverCandidates, mergeCatalog, normalizeCandidate, runIntake, verifyCandidate } from '../scripts/catalog-intake.mjs';

const submit = (name, extra = {}) => normalizeCandidate({
  url: 'https://github.com/example/' + name, summary: { en: 'Example extension' }, ...extra
});
const now = Date.parse('2026-12-01T08:00:00Z');
const commitSha = 'a'.repeat(40);
const checkedAt = new Date(now).toISOString();
function entry(candidate) {
  return {
    id: 'example__' + candidate.name, name: candidate.name,
    displayName: { en: candidate.name, 'zh-CN': candidate.name },
    summary: { en: 'Example', 'zh-CN': '示例' },
    repo: { owner: candidate.owner, name: candidate.name, url: candidate.url, defaultBranch: 'main' },
    type: 'skill', sourceFormat: 'skill-md', category: 'skills-mcp', riskHint: 'low', status: 'active',
    platforms: ['windows'], latest: { version: 'main', commitSha },
    verifiedInstall: { commitSha, checkedAt }
  };
}

test('community submissions bind exact GitHub repository, branch and child path', () => {
  assert.deepEqual(JSON.parse(submit('tool', { branch: 'release/stable', subdir: 'packages/one' }).key),
    ['https://github.com/example/tool', 'release/stable', 'packages/one']);
  for (const input of [
    { url: 'https://github.com.example.com/example/tool' },
    { url: 'https://github.com/example/tool?other=x' },
    { subdir: 'packages/../anything' },
    { branch: 'a\nother' },
    { summary: {} }
  ]) assert.throws(() => submit('tool', input));
});

test('discovery queues structural DSH and GitHub topic candidates without sending GitHub tokens to DSH', async () => {
  let dshRequests = 0;
  const { candidates, warnings } = await discoverCandidates({
    token: 'fixture-token',
    fetchImpl: async (url, options) => {
      if (url.startsWith('https://api.github.com/')) {
        assert.equal(new Headers(options.headers).get('authorization'), 'Bearer fixture-token');
        if (url.includes('/search/repositories')) {
          return Response.json({ items: [{ html_url: 'https://github.com/example/tool', description: 'Antigravity plugin' }] });
        }
        if (url.endsWith('/dsh-ui')) return Response.json({ private: false, full_name: 'example/dsh-ui', default_branch: 'main' });
        if (url.endsWith('/collection')) return Response.json({ private: false, full_name: 'example/collection', default_branch: 'main' });
        const tree = 'b'.repeat(40);
        if (url.includes('/collection/git/trees/main')) return Response.json({ sha: tree, truncated: false, tree: [
          { path: 'skills/writing/SKILL.md', type: 'blob', mode: '100644' }
        ] });
        if (url.includes('/dsh-ui/git/trees/main')) return Response.json({ sha: tree, truncated: false, tree: [
          { path: 'package.json', type: 'blob', mode: '100644' }
        ] });
        throw new Error('Unexpected GitHub request ' + url);
      }
      assert.equal(url, 'https://awesome-dsh-plugin.com/plugins.json');
      assert.equal(new Headers(options.headers).has('authorization'), false);
      dshRequests++;
      return Response.json({ plugins: [
        { url: 'https://github.com/example/collection/tree/main/skills/writing', category: 'ui' },
        { url: 'https://github.com/example/dsh-ui', category: 'skill', description: { en: 'DSH-only sidebar' } }
      ] });
    }
  });
  assert.equal(dshRequests, 1);
  assert.deepEqual(warnings, []);
  assert.deepEqual(candidates.map((item) => [item.origin, item.name, item.subdir]), [
    ['github-topic', 'tool', ''], ['dsh-market', 'collection', 'skills/writing']
  ]);
});

test('batch persists its pending queue and never publishes unverified or rejected candidates', async () => {
  const first = submit('first');
  const second = submit('second');
  const verified = entry(first);
  const run = await runIntake({
    submissions: [first, second], discovered: [], now, limit: 1,
    verify: async (candidate) => {
      assert.equal(candidate.key, first.key);
      return { status: 'accepted', item: verified };
    }
  });
  assert.deepEqual(run.accepted, [verified]);
  assert.deepEqual(run.pending, [second]);
  const later = await runIntake({
    submissions: [first, second], discovered: [], previous: run, now: now + 8 * 86400000,
    verify: async (candidate) => candidate.key === first.key
      ? { status: 'deferred', reason: 'HTTP 429' }
      : { status: 'review-required', reason: 'Coverage review' }
  });
  assert.deepEqual(later.accepted, [verified]);
  assert.deepEqual(later.pending, []);
  assert.equal(later.report.length, 2);
  const afterRemoval = await runIntake({ submissions: [second], discovered: [], previous: later, now: now + 8 * 86400000 });
  assert.deepEqual(afterRemoval.accepted, []);
  assert.throws(() => mergeCatalog({ items: [] }, [{ ...verified, verifiedInstall: undefined }]), /lacks a verified install/);
  const baseline = { ...verified, id: 'legacy-id', verifiedInstall: undefined };
  const row = mergeCatalog({ items: [baseline] }, later.accepted, checkedAt).items[0];
  assert.equal(row.id, 'legacy-id');
  assert.equal(row.verifiedInstall.commitSha, commitSha);
});

test('intake checks a bounded number in parallel and reports them in queue order', async () => {
  const submissions = ['first', 'second', 'third', 'fourth', 'fifth'].map((name) => submit(name));
  const started = [];
  const completions = new Map();
  let open = 0;
  let peak = 0;
  const batch = runIntake({
    submissions, discovered: [], now, limit: 4, concurrency: 2,
    verify: async (candidate) => {
      started.push(candidate.name);
      peak = Math.max(peak, ++open);
      await new Promise((resolve) => completions.set(candidate.name, resolve));
      open -= 1;
      return { status: 'rejected', reason: 'Test candidate' };
    }
  });
  assert.deepEqual(started, ['first', 'second']);
  completions.get('second')();
  await new Promise(setImmediate);
  assert.deepEqual(started, ['first', 'second', 'third']);
  completions.get('third')();
  await new Promise(setImmediate);
  assert.deepEqual(started, ['first', 'second', 'third', 'fourth']);
  completions.get('fourth')();
  completions.get('first')();
  const result = await batch;
  assert.equal(peak, 2);
  assert.deepEqual(result.report.map((row) => row.url), submissions.slice(0, 4).map((candidate) => candidate.url));
  assert.deepEqual(result.pending, [submissions[4]]);
  assert.deepEqual(result.accepted, []);
});

test('the scheduler gives untested candidates capacity before rechecking permanent failures', async () => {
  const failed = submit('failure');
  const untested = submit('untested');
  const previous = {
    results: [{ candidate: failed, status: 'rejected', checkedAt: new Date(now - 86400000).toISOString() }]
  };
  const batch = await runIntake({
    submissions: [failed, untested], discovered: [], previous, now,
    verify: async (candidate) => ({ status: 'accepted', item: entry(candidate) })
  });
  assert.deepEqual(batch.report.map((row) => row.url), [untested.url]);
});

test('DSH candidates with a discovered manifest get a verification slot ahead of legacy guesses', async () => {
  const dsh = (name, discoveredManifest) => normalizeCandidate({
    url: `https://github.com/example/${name}`, discoveredManifest
  }, 'dsh-market');
  const legacy = dsh('legacy');
  const structural = dsh('structural', 'SKILL.md');
  const batch = await runIntake({
    submissions: [], discovered: [structural],
    previous: { pending: [legacy] }, now, limit: 4,
    verify: async () => ({ status: 'rejected', reason: 'Test candidate' })
  });
  assert.deepEqual(batch.report.map((row) => row.url), [structural.url, legacy.url]);
  assert.equal(batch.report[0].discoveredManifest, 'SKILL.md');
});

test('batch uses the installer on a commit-verified package and rejects a DSH-only package', async () => {
  const skill = Buffer.from('---\nname: test-skill\ndescription: Test skill\n---\n');
  const blob = createHash('sha1').update(`blob ${skill.length}\0`).update(skill).digest('hex');
  const tree = 'b'.repeat(40);
  const candidate = submit('test-skill', { branch: 'main' });
  const api = 'https://api.github.com/repos/example/test-skill';
  const requested = [];
  const result = await verifyCandidate(candidate, { fetchImpl: async (url) => {
    requested.push(url);
    if (url === api) return Response.json({ private: false, full_name: 'example/test-skill' });
    if (url === api + '/commits/main' || url === api + '/commits/' + commitSha) return Response.json({ sha: commitSha, commit: { tree: { sha: tree } } });
    if (url === api + '/git/trees/' + tree + '?recursive=1') return Response.json({ sha: tree, truncated: false, tree: [
      { path: 'SKILL.md', type: 'blob', mode: '100644', size: skill.length, sha: blob }
    ] });
    if (url === `https://raw.githubusercontent.com/example/test-skill/${commitSha}/SKILL.md`) return new Response(skill);
    if (url === `https://codeload.github.com/example/test-skill/tar.gz/${commitSha}`) {
      return new Response(createTarGzBuffer([{ path: 'test-skill-main/SKILL.md', content: skill }]));
    }
    throw new Error('Unexpected request: ' + url);
  } });
  assert.equal(result.status, 'accepted', result.reason);
  assert.equal(result.item.verifiedInstall.commitSha, commitSha);
  assert.equal(result.item.repo.defaultBranch, 'main');
  assert.ok(requested.includes(api + '/commits/' + commitSha));
  const rejected = await verifyCandidate(submit('dsh-only', { branch: 'main' }), {
    fetchImpl: async (url) => {
      if (url === 'https://api.github.com/repos/example/dsh-only') return Response.json({ private: false, full_name: 'example/dsh-only' });
      if (url.endsWith('/commits/main')) return Response.json({ sha: commitSha, commit: { tree: { sha: tree } } });
      return Response.json({ sha: tree, truncated: false, tree: [{ path: 'package.json', type: 'blob', mode: '100644', size: skill.length, sha: blob }] });
    }
  });
  assert.equal(rejected.status, 'rejected');
  assert.match(rejected.reason, /No supported/);
});

test('a valid native manifest with a non-string display name cannot break publication', async () => {
  const manifestPath = '.antigravity-plugin/plugin.json';
  const manifest = Buffer.from(JSON.stringify({ name: 'native-tool', version: '1.0.0', displayName: { en: 'Native Tool' } }));
  const blob = createHash('sha1').update(`blob ${manifest.length}\0`).update(manifest).digest('hex');
  const tree = 'b'.repeat(40);
  const api = 'https://api.github.com/repos/example/native-tool';
  const candidate = submit('native-tool', { branch: 'main' });
  const result = await verifyCandidate(candidate, { fetchImpl: async (url) => {
    if (url === api) return Response.json({ private: false, full_name: 'example/native-tool' });
    if (url === api + '/commits/main' || url === api + '/commits/' + commitSha) {
      return Response.json({ sha: commitSha, commit: { tree: { sha: tree } } });
    }
    if (url === api + '/git/trees/' + tree + '?recursive=1') return Response.json({ sha: tree, truncated: false, tree: [
      { path: manifestPath, type: 'blob', mode: '100644', size: manifest.length, sha: blob }
    ] });
    if (url === `https://raw.githubusercontent.com/example/native-tool/${commitSha}/${manifestPath}`) return new Response(manifest);
    if (url === `https://codeload.github.com/example/native-tool/tar.gz/${commitSha}`) {
      return new Response(createTarGzBuffer([{ path: 'native-tool-main/' + manifestPath, content: manifest }]));
    }
    throw new Error('Unexpected request: ' + url);
  } });
  assert.equal(result.status, 'accepted', result.reason);
  assert.deepEqual(result.item.displayName, { en: 'native-tool', 'zh-CN': 'native-tool' });
  assert.equal(mergeCatalog({ items: [] }, [result.item]).itemCount, 1);
});
