import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchWhatChanged } from '../server/updater.mjs';

const base = 'a'.repeat(40);
const target = 'b'.repeat(40);
const api = 'https://api.github.com/repos/example/tool';
const commit = (sha, message) => ({ sha, commit: { message } });

test('update notes compare immutable installed and target commits instead of latest stable release', async () => {
  const urls = [];
  const result = await fetchWhatChanged('example', 'tool', {
    currentCommitSha: base, targetCommitSha: target,
    fetchImpl: async (url) => {
      urls.push(url);
      assert.equal(url, `${api}/compare/${base}...${target}?per_page=10`);
      return Response.json({ base_commit: { sha: base }, status: 'ahead', total_commits: 20,
        commits: [commit(target, 'New prerelease functionality\nDetails')] });
    }
  });
  assert.equal(urls.length, 1);
  assert.equal(result.source, 'compare');
  assert.equal(result.truncated, true);
  assert.equal(result.targetCommitSha, target);
  assert.match(result.summary, /New prerelease functionality/);
  assert.doesNotMatch(result.summary, /Details/);
});

test('release notes require both an exact tag and matching resolved commit', async () => {
  const result = await fetchWhatChanged('example', 'tool', {
    targetCommitSha: target, targetTag: 'v2.0.0-beta.1',
    fetchImpl: async (url) => {
      if (url === `${api}/releases/tags/v2.0.0-beta.1`) return Response.json({
        tag_name: 'v2.0.0-beta.1', draft: false, name: 'Beta', body: 'Beta fixes'
      });
      assert.equal(url, `${api}/commits/v2.0.0-beta.1`);
      return Response.json({ sha: target });
    }
  });
  assert.equal(result.source, 'release');
  assert.equal(result.summary, 'Beta fixes');
  assert.equal(result.targetCommitSha, target);
});

test('moved tag is reported and falls back only to the pinned target range', async () => {
  const result = await fetchWhatChanged('example', 'tool', {
    currentCommitSha: base, targetCommitSha: target, targetTag: 'v2.0.0',
    fetchImpl: async (url) => {
      if (url.includes('/releases/tags/')) return Response.json({ tag_name: 'v2.0.0', draft: false, body: 'Unrelated notes' });
      if (url.endsWith('/commits/v2.0.0')) return Response.json({ sha: 'c'.repeat(40) });
      assert.equal(url, `${api}/compare/${base}...${target}?per_page=10`);
      return Response.json({ base_commit: { sha: base }, status: 'ahead', total_commits: 1, commits: [commit(target, 'Correct change')] });
    }
  });
  assert.equal(result.source, 'compare');
  assert.match(result.warning, /does not point/);
  assert.match(result.summary, /Correct change/);
  assert.doesNotMatch(result.summary, /Unrelated/);
});

test('unknown installed commit shows history ending at target, while same commit needs no request', async () => {
  const result = await fetchWhatChanged('example', 'tool', { targetCommitSha: target,
    fetchImpl: async (url) => {
      assert.equal(url, `${api}/commits?sha=${target}&per_page=10`);
      return Response.json([commit(target, 'Target change'), commit(base, 'Old change')]);
    }
  });
  assert.equal(result.source, 'commits');
  assert.match(result.title, /bbbbbbb/);
  const unchanged = await fetchWhatChanged('example', 'tool', { targetCommitSha: target, currentCommitSha: target,
    fetchImpl: () => assert.fail('Unchanged package must not load unrelated notes') });
  assert.equal(unchanged.summary, '');
});

test('failed or mismatched history is visible and cancellation propagates', async () => {
  const invalid = await fetchWhatChanged('example', 'tool', { targetCommitSha: target,
    fetchImpl: async () => Response.json([commit(base, 'Wrong target')]) });
  assert.equal(invalid.source, 'unavailable');
  assert.match(invalid.error, /Unexpected target/);
  const controller = new AbortController();
  await assert.rejects(fetchWhatChanged('example', 'tool', { targetCommitSha: target, signal: controller.signal,
    fetchImpl: async () => { controller.abort(); throw new Error('Cancelled'); } }), { name: 'AbortError' });
});
