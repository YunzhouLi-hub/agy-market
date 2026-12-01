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

test('discovery queues matching DSH and Antigravity candidates without sending GitHub tokens to DSH', async () => {
  let dshRequests = 0;
  const { candidates, warnings } = await discoverCandidates({
    token: 'fixture-token',
    fetchImpl: async (url, options) => {
      if (url.startsWith('https://api.github.com/')) {
        assert.equal(new Headers(options.headers).get('authorization'), 'Bearer fixture-token');
        return Response.json({ items: [{ html_url: 'https://github.com/example/tool', description: 'Antigravity plugin' }] });
      }
      assert.equal(url, 'https://awesome-dsh-plugin.com/plugins.json');
      assert.equal(new Headers(options.headers).has('authorization'), false);
      dshRequests++;
      return Response.json({ plugins: [
        { url: 'https://github.com/example/collection/tree/main/skills/writing', category: 'skill' },
        { url: 'https://github.com/example/dsh-ui', category: 'ui', description: { en: 'DSH-only sidebar' } }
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
