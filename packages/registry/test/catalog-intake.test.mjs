import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createTarGzBuffer } from '../../plugin/server/tar.mjs';
import { discoverCandidates, mergeCatalog, normalizeCandidate, runIntake, verifyCandidate, unresolvedIntakeResults } from '../scripts/catalog-intake.mjs';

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

test('a native manifest containing only metadata requires review instead of proving compatibility', async () => {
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
  assert.equal(result.status, 'review-required', result.reason);
  assert.match(result.reason, /No meaningful supported host entry/);
  assert.equal(result.evidence.hostLoad, 'unconfirmed');
});

async function verifyFiles(files, name = 'proof-tool', author = {}) {
  const candidate = submit(name, { branch: 'main', ...author });
  const contents = Object.entries(files).map(([path, text]) => ({ path, content: Buffer.from(text) }));
  const tree = 'b'.repeat(40);
  const api = `https://api.github.com/repos/example/${name}`;
  return verifyCandidate(candidate, { fetchImpl: async (url) => {
    if (url === api) return Response.json({ private: false, full_name: `example/${name}` });
    if (url.startsWith(api + '/commits/')) return Response.json({ sha: commitSha, commit: { tree: { sha: tree } } });
    if (url === api + '/git/trees/' + tree + '?recursive=1') return Response.json({ sha: tree, truncated: false,
      tree: contents.map(({ path, content }) => ({ path, type: 'blob', mode: '100644', size: content.length,
        sha: createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex') })) });
    const raw = `https://raw.githubusercontent.com/example/${name}/${commitSha}/`;
    if (url.startsWith(raw) && files[url.slice(raw.length)] !== undefined) return new Response(files[url.slice(raw.length)]);
    if (url === `https://codeload.github.com/example/${name}/tar.gz/${commitSha}`) return new Response(createTarGzBuffer(
      contents.map(({ path, content }) => ({ path: `${name}-main/${path}`, content }))));
    throw new Error('Unexpected request ' + url);
  } });
}

test('generic native manifest plus a real host entry is verified without README keywords', async () => {
  const result = await verifyFiles({ 'plugin.json': JSON.stringify({ name: 'proof-tool', displayName: { en: 'Tool' } }),
    'commands/explain.md': 'Explain the selected code clearly.' });
  assert.equal(result.status, 'accepted', result.reason);
  assert.equal(result.item.verifiedInstall.commitSha, commitSha);
  assert.equal(result.evidence.hostLoad, 'unconfirmed');
  assert.deepEqual(result.evidence.capabilities, [{ kind: 'command', path: 'commands/explain.md' }]);
  assert.equal(mergeCatalog({ items: [] }, [result.item]).itemCount, 1);
});

test('convertible plugin uses installer output and reports static capabilities', async () => {
  const result = await verifyFiles({ '.claude-plugin/plugin.json': JSON.stringify({ name: 'proof-tool' }),
    'commands/explain.md': 'Explain the selected code.' });
  assert.equal(result.status, 'accepted', result.reason);
  assert.equal(result.evidence.sourceManifest, '.claude-plugin/plugin.json');
  assert.equal(result.evidence.installedManifest, 'plugin.json');
});

test('unsupported host declarations and missing local entries cannot be accepted', async () => {
  const unsupported = await verifyFiles({ 'plugin.json': JSON.stringify({ name: 'proof-tool', main: 'extension.js' }),
    'commands/explain.md': 'Explain the selected code.', 'extension.js': 'export const version = 1;' });
  assert.equal(unsupported.status, 'review-required', unsupported.reason);
  assert.match(unsupported.reason, /Unsupported host declaration: main/);
  const missing = await verifyFiles({ 'sidecar.json': JSON.stringify({ name: 'proof-tool', command: 'node absent.js' }) });
  assert.equal(missing.status, 'review-required', missing.reason);
  assert.match(missing.reason, /absent.js/);
});

test('rate limit stops dispatch, persists retry time and resumes the untouched queue', async () => {
  const submissions = ['rate', 'queued', 'third'].map((name) => submit(name));
  const retryAt = new Date(now + 3600000).toISOString();
  const first = await runIntake({ submissions, discovered: [], now, concurrency: 1,
    verify: async () => ({ status: 'deferred', reasonCode: 'rate-limited', retryAt, reason: 'HTTP 429' }) });
  assert.equal(first.report.length, 1);
  assert.equal(first.throughput.stopReason, 'rate-limited');
  assert.equal(first.results[0].retryAt, retryAt);
  assert.deepEqual(first.pending, submissions.slice(1));
  const paused = await runIntake({ submissions, discovered: [], previous: first, now: now + 1000,
    verify: async () => assert.fail('No requests during cooldown') });
  assert.equal(paused.report.length, 0);
  const resumed = await runIntake({ submissions, discovered: [], previous: paused, now: Date.parse(retryAt),
    verify: async () => ({ status: 'rejected', reason: 'Unsupported host' }) });
  assert.equal(resumed.report.length, 3);
  assert.equal(resumed.pending.length, 0);
  assert.equal(resumed.throughput.concurrency, 2);
});

test('adaptive capacity uses observed duration and stops dispatch at the bounded budget', async () => {
  const submissions = Array.from({ length: 150 }, (_, index) => submit('item-' + index));
  const previous = { results: [{ candidate: submit('old'), status: 'rejected', checkedAt, elapsedMs: 10000 }] };
  let time = 0;
  const fast = await runIntake({ submissions, discovered: [], previous, now, budgetMs: 10000,
    clock: () => time, verify: async () => { time += 10000; return { status: 'rejected', reason: 'Test' }; } });
  assert.equal(fast.throughput.concurrency, 6);
  assert.equal(fast.throughput.batchLimit, 4);
  assert.equal(fast.throughput.stopReason, 'time-budget');
  assert.equal(fast.report.length, 1);
  assert.equal(fast.report[0].elapsedMs, 10000);
  assert.equal(fast.pending.length, 149);
});

test('author descriptions survive normalization and merge with verified README preview', async () => {
  const author = { functionDescription: { en: 'Explain code', 'zh-CN': '解释代码' },
    compatibilityRequirement: { en: 'Antigravity commands', 'zh-CN': 'Antigravity 命令' } };
  const result = await verifyFiles({ 'plugin.json': '{"name":"proof-tool"}',
    'commands/explain.md': 'Explain code', 'README.md': '# Tool\nUseful commands.\n![Preview](shot.png)\n<script>never render</script>' }, 'proof-tool', author);
  assert.equal(result.status, 'accepted', result.reason);
  const item = mergeCatalog({ items: [] }, [result.item]).items[0];
  assert.deepEqual(item.functionDescription, author.functionDescription);
  assert.deepEqual(item.compatibilityRequirement, author.compatibilityRequirement);
  assert.equal(item.readmePreview.text, 'Tool Useful commands.');
  assert.equal(item.readmePreview.screenshots[0], `https://raw.githubusercontent.com/example/proof-tool/${commitSha}/shot.png`);
  assert.throws(() => submit('bad-author', { functionDescription: { en: 'Missing Chinese' } }), /Invalid author/);
});

test('static capability proof never bypasses install script review', async () => {
  const result = await verifyFiles({ 'plugin.json': '{"name":"proof-tool"}',
    'commands/explain.md': 'Explain code', 'package.json': JSON.stringify({ scripts: { postinstall: 'node install.js' } }),
    'install.js': 'throw new Error("Must never execute");' });
  assert.equal(result.status, 'review-required');
  assert.equal(result.reasonCode, 'safety-review');
  assert.match(result.reason, /build or install scripts/);
});

test('rate limit from immutable commit lookup retains GitHub reset time', async () => {
  const resetSeconds = Math.ceil(Date.now() / 1000) + 7200;
  const result = await verifyCandidate(submit('limited', { branch: 'main' }), { fetchImpl: async (url) => {
    if (url.endsWith('/repos/example/limited')) return Response.json({ private: false, full_name: 'example/limited' });
    return new Response(null, { status: 429, headers: { 'x-ratelimit-reset': String(resetSeconds) } });
  } });
  assert.equal(result.status, 'deferred');
  assert.equal(result.reasonCode, 'rate-limited');
  assert.equal(result.retryAt, new Date(resetSeconds * 1000).toISOString());
});

test('resubmitted presentation updates publish while automatic discovery preserves curated copy', () => {
  const candidate = submit('copy');
  const baseline = { ...entry(candidate), displayName: { en: 'Curated', 'zh-CN': '人工名称' },
    summary: { en: 'Curated description', 'zh-CN': '人工简介' } };
  const updated = { ...entry(candidate), displayName: { en: 'Author title', 'zh-CN': '作者名称' },
    summary: { en: 'Author description', 'zh-CN': '作者简介' } };
  const submitted = mergeCatalog({ items: [baseline] }, [{ ...updated, presentationOrigin: 'submission' }]).items[0];
  assert.deepEqual(submitted.displayName, updated.displayName);
  assert.deepEqual(submitted.summary, updated.summary);
  const discovered = mergeCatalog({ items: [baseline] }, [{ ...updated, presentationOrigin: 'dsh-market' }]).items[0];
  assert.deepEqual(discovered.displayName, baseline.displayName);
  assert.deepEqual(discovered.summary, baseline.summary);
});

test('latest unresolved results remain visible across idle cycles with explicit report truncation', async () => {
  const submissions = Array.from({ length: 101 }, (_, index) => submit('review-' + index));
  const previous = { results: submissions.map((candidate, index) => ({ candidate, checkedAt,
    status: index === 0 ? 'deferred' : 'review-required', reason: 'Awaiting evidence', elapsedMs: 100,
    ...(index === 0 ? { retryAt: new Date(now + 86400000).toISOString() } : {}) })) };
  const idle = await runIntake({ submissions, discovered: [], previous, now: now + 1000,
    verify: () => assert.fail('Recent unresolved entries are not due') });
  assert.equal(idle.report.length, 0);
  assert.equal(idle.unresolved.total, 101);
  assert.equal(idle.unresolved.reviewRequired, 100);
  assert.equal(idle.unresolved.deferred, 1);
  assert.equal(idle.unresolved.items.length, 96);
  assert.equal(idle.unresolved.truncated, true);
  const full = unresolvedIntakeResults(idle.results, Number.MAX_SAFE_INTEGER);
  assert.equal(full.items.length, 101);
  assert.equal(full.truncated, false);
  const later = await runIntake({ submissions, discovered: [], previous: idle, now: now + 30 * 86400000,
    limit: 1, verify: async () => ({ status: 'accepted', item: entry(submissions[0]) }) });
  assert.equal(later.results.length, 101);
  assert.equal(later.unresolved.total, 100);
});
