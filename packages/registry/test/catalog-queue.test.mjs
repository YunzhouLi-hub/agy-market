import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeSnapshot } from '../scripts/catalog-intake-state.mjs';
import { runIntake, normalizeCandidate, restoreIntakeState, verifiedCategory } from '../scripts/catalog-intake.mjs';
import { planDiscovery } from '../scripts/catalog-throughput.mjs';
import * as queue from '../scripts/catalog-intake-queue.mjs';
import * as topics from '../scripts/catalog-discovery.mjs';

const now = Date.parse('2026-12-21T00:00:00Z');
const day = 86400000;
const at = days => new Date(now + days * day).toISOString();
const make = (id, discoveredManifest = 'SKILL.md') =>
  normalizeCandidate({ url: 'https://github.com/example/pkg-' + id, discoveredManifest }, 'dsh-market');

test('discovery pressure and verification share the same due queue including overdue work', async () => {
  const results = ['rejected','review-required','deferred','deferred'].map((status, i) => ({
    status, candidate: make(i), checkedAt: at(-10), ...(i >= 2 ? { retryAt: at(i === 2 ? -1 : 1) } : {})
  }));
  const prior = { version:1, results, pending:[make('new')], throughput:{stopReason:'rate-limited',retryAt:at(1)} };
  const previous = restoreIntakeState(prior);
  const input = { previous, now, submissions:[], discovered:[make('new')] };
  const batch = await runIntake(input);
  assert.equal(batch.report.length, 0);
  assert.equal(queue.prepareQueue(input).due.length, 4);
  assert.equal(batch.throughput.backlog, 4);
  assert.deepEqual(batch.throughput.queues, {first:1, recheck:1, retry:1, review:1});
  assert.equal(batch.throughput.oldestWaitMs, 3 * day);
  const saved = restoreIntakeState({version:1, ...batch});
  assert.equal(saved.waitingSince[make('new').key], at(0));
  assert.ok(encodeSnapshot({version:1,...saved},'a').files);
});

test('plugin quotas, structural coverage and overdue work share a bounded batch', () => {
  const first = Array.from({length:80}, (_,i) => make(i));
  const plugins = [make('native','plugin.json'),make('convert','.claude-plugin/plugin.json')];
  const baseline = queue.baselineCandidates({items:[{type:'plugin',repo:{url:'https://github.com/example/history',defaultBranch:'main'}}]}, [], 1);
  const previous = {pending:first, results:[{candidate:make('retry'), status:'deferred',checkedAt:at(-4)}]};
  const prepared = queue.prepareQueue({submissions:[],discovered:[...plugins,...baseline],previous,now});
  const batch = queue.selectBatch(prepared, 24);
  for (const name of ['pkg-native','pkg-convert','history','pkg-retry','pkg-0']) assert.ok(batch.some(c => c.name === name), name);
  assert.equal(new Set(batch.map(c => c.key)).size,24);
  assert.equal(queue.selectBatch(prepared,96).length,84);
});

test('the published queue mix allows discovery during maintenance and pauses for full incoming work', () => {
  const pending = Array.from({ length: 235 }, (_, i) => make('pending-' + i));
  const results = Array.from({ length: 1114 }, (_, i) => ({
    candidate: make(i), status: i < 819 ? 'rejected' : 'review-required', checkedAt: at(-10)
  }));
  const input = { previous: { pending, results }, submissions: [], discovered: [], now };
  const prepared = queue.prepareQueue(input);
  const plan = planDiscovery({ backlog: prepared.due.length, maintenanceBacklog: prepared.maintenanceBacklog });
  assert.equal(plan.backlog, 1349);
  assert.equal(plan.maintenanceBacklog, 1114);
  assert.equal(plan.candidateLimit, 32);
  assert.equal(plan.topicLimit, 32);
  const first = queue.selectBatch(prepared, 96);
  assert.ok(first.some(candidate => pending.includes(candidate)));
  assert.ok(first.some(candidate => results.slice(819).some(row => row.candidate === candidate)));
  for (const row of results.slice(0,465)) row.status = 'deferred';
  const full = queue.prepareQueue(input);
  const paused = planDiscovery({ backlog: full.due.length, maintenanceBacklog: full.maintenanceBacklog });
  assert.equal(paused.topicLimit + paused.candidateLimit, 0);
  assert.throws(() => planDiscovery({ backlog: 1, maintenanceBacklog: 2 }), /Invalid discovery/);
});

test('baseline sampling covers plugins, themes, skills and MCP without duplicating repositories or selecting patches', () => {
  const item = (name, type, category) => ({ type, category, repo: {url:'https://github.com/example/' + name, defaultBranch:'main'} });
  const items = [item('patch','patch','theme-patch'), item('one','plugin','workflow'), item('two','plugin','workflow'),
    item('theme','plugin','theme-patch'), item('skill','skill','skills-mcp'), item('server','mcp','skills-mcp')];
  const candidates = queue.baselineCandidates({items}, [], 4);
  assert.deepEqual(candidates.map(c => c.name), ['one','theme','skill','server']);
  assert.deepEqual(queue.baselineCandidates({items}, candidates, 4).map(c => c.name), ['two']);
  assert.equal(verifiedCategory(topics.kinds.native, {category:'theme'}, {}), 'theme-patch');
  const repo = {topics:['antigravity-theme']};
  assert.equal(verifiedCategory(topics.kinds.native, {}, repo), 'theme-patch');
  assert.equal(verifiedCategory(topics.kinds.skill, {}, repo), 'skills-mcp');
  assert.equal(verifiedCategory(topics.kinds.mcp, {}, repo), 'skills-mcp');
});

test('cached verdict binds branch, path, commit, submission and rule revision', () => {
  const candidate = make('native','plugin.json');
  const commit = {sha:'a'.repeat(40),branch:'main'};
  const row = {candidate, status:'rejected',reasonCode:'unsupported-manifest',reason:'no manifest',
    commitSha:commit.sha, verifiedBranch:commit.branch, ruleVersion:queue.ruleVersion,checkedAt:at(-8)};
  assert.equal(queue.reusableVerdict(row,candidate,commit)?.reused,true);
  for (const change of [{ruleVersion:'old'},{verifiedBranch:'dev'},{commitSha:'b'.repeat(40)},
    {status:'deferred'},{reasonCode:'verification-error'},{candidate:make('other')}]) {
    assert.equal(queue.reusableVerdict({...row,...change},candidate,commit),null);
  }
  const submission = normalizeCandidate({url:candidate.url,summary:{en:'new'}});
  assert.equal(queue.reusableVerdict(row,submission,commit),null);
});

test('dispatch only expands with measured speed and remaining requests', () => {
  const plan = {batchLimit:96,budgetMs:900000,concurrency:4};
  assert.equal(queue.nextWindow(plan, {remaining:null,elapsedMs:50000,completed:96}),0);
  assert.equal(queue.nextWindow(plan, {remaining:10,elapsedMs:50000,completed:96}),0);
  assert.equal(queue.nextWindow(plan, {remaining:4000,elapsedMs:899990,completed:96}),0);
  assert.equal(queue.nextWindow(plan, {remaining:4000,elapsedMs:50000,completed:96}),96);
});

test('topic cursors page a fixed time window and survive restart and partial pages', () => {
  const initial = topics.topicSearch('agy-plugin',undefined,now);
  const next = topics.advanceTopic(initial.cursor, {total_count:60,items:Array(25)},25);
  const previous = topics.readDiscoveryState({version:1,pending:[],cursor:'',topics:{'agy-plugin':next}});
  const second = topics.topicSearch('agy-plugin',previous.topics['agy-plugin'],now + day);
  assert.equal(new URL(second.url).searchParams.get('page'),'2');
  assert.equal(new URL(second.url).searchParams.get('q'), new URL(initial.url).searchParams.get('q'));
  const partial = topics.advanceTopic(next,{total_count:60,items:Array(25)},3);
  assert.equal(partial.offset,3);
  assert.equal(partial.page,2);
  assert.ok(topics.advanceTopic(next,{total_count:50,items:Array(25)},25).until < next.until);
  assert.throws(() => topics.readDiscoveryState({...previous,topics:{'agy-plugin':{...next,page:-1}}}),/topic/);
});

test('topic rotation shares five searches per run across all sections and persists the next topic', () => {
  const first = topics.topicRound();
  const saved = topics.readDiscoveryState({ version:1, cursor:'', pending:[], nextTopic:first.at(-1).next });
  const second = topics.topicRound(saved.nextTopic);
  assert.equal(first.length,5);
  const names = new Set([...first,...second].map(entry => entry.topic));
  assert.equal(names.size,10);
  for (const topic of ['antigravity-theme','mcp-server','agent-skill','gemini-extension','claude-code-plugin']) {
    assert.ok(names.has(topic));
  }
  assert.equal(second.at(-1).next, first[0].topic);
  assert.throws(() => topics.readDiscoveryState({...saved,nextTopic:'unknown'}), /Invalid next GitHub topic/);
});

test('section coverage measures net entries separately from verified installs and keeps eight rounds', () => {
  const catalog = {generatedAt:at(0),items:[{type:'plugin'},{type:'skill'},{type:'patch'}]};
  const previous = Array.from({length:8},(_,i)=>({generatedAt:at(i-8),sections:{plugins:{total:2,verified:0}}}));
  const throughput = {checked:10, reused:4, history:previous};
  queue.recordRound(catalog, throughput, {failed:1});
  assert.deepEqual(throughput.sections.plugins,{total:1,verified:0,net:-1,verifiedNet:0});
  assert.equal(throughput.history.length,8);
  assert.equal(throughput.history[0].generatedAt,at(-7));
  assert.equal(throughput.history.at(-1).metadataFailed,1);
  assert.equal(throughput.sections['skills-mcp'].net,null);
});

test('a changed manifest remains scheduled across a throttled checkpoint',async () => {
  const previous = {version:1,results:[{candidate:make('edit'),status:'rejected',checkedAt:at(-1)}],
    pending:[],throughput:{stopReason:'rate-limited',retryAt:at(1)}};
  const changed = make('edit','plugin.json');
  const saved = await runIntake({previous,discovered:[changed],submissions:[],now});
  const restored = restoreIntakeState(JSON.parse(JSON.stringify({...saved,version:1})));
  const resumed = queue.prepareQueue({previous:restored,submissions:[],discovered:[],now:now+day});
  assert.deepEqual(resumed.due.map(row => row.candidate),[changed]);
  assert.equal(resumed.due[0].since,now);
});

test('the request reserve scales down for unauthenticated verification',()=>{
  assert.equal(queue.requestReserve(60),6);
  assert.equal(queue.requestReserve(5000),500);
  assert.equal(queue.requestReserve(null),0);
  assert.equal(queue.nextWindow({batchLimit:96,budgetMs:900000,reserve:6},
    {remaining:59,elapsedMs:50000,completed:6}),4);
});

test('a stale alias cannot replace newer verification for the same resolved branch',async()=>{
  const {mergeCatalog} = await import('../scripts/catalog-intake.mjs');
  const item = (hash,age) => {
    const commitSha = hash.repeat(40);
    return {id:'example__demo', name:'demo',displayName:{en:'Demo','zh-CN':'示例'},summary:{en:'Plugin','zh-CN':'插件'},
      category:'workflow',type:'plugin',sourceFormat:'antigravity',riskHint:'low',status:'active',platforms:['windows'],
      repo:{owner:'example',name:'demo',url:'https://github.com/example/demo',defaultBranch:'main'},
      latest:{commitSha},verifiedInstall:{commitSha,checkedAt:at(age)}};
  };
  const old = item('b',-8), recent = item('a',-1);
  for (const category of ['theme-patch','monitor','account-env','skills-mcp']) {
    const updated = mergeCatalog({items:[{...old, category}]},[recent]).items[0];
    assert.equal(updated.category, category);
    assert.equal(updated.latest.commitSha, recent.latest.commitSha);
  }
  for (const entries of [[old,recent],[recent,old]]) {
    const result = mergeCatalog({items:[]},entries);
    assert.equal(result.itemCount,1);
    assert.equal(result.items[0].latest.commitSha,recent.latest.commitSha);
  }
});

test('历史核验优先有清单线索的条目，分散仓库并保留低优先级候选', () => {
  const item = (name, tags, stars, subdir = '') => ({
    type: 'plugin', category: 'workflow', tags, stats: { stars },
    repo: { url: 'https://github.com/example/' + name, defaultBranch: 'main', subdir }
  });
  const base = { items: [
    item('external', ['openvsx'], 999), item('second', ['antigravity-plugin'], 5),
    item('first', ['antigravity-plugin'], 10), item('first', ['antigravity-plugin'], 9, 'tools')
  ] };
  const first = queue.baselineCandidates(base, [], 3);
  assert.deepEqual(first.map(row => row.name), ['first', 'second', 'external']);
  assert.deepEqual(queue.baselineCandidates(base, first, 3).map(row => row.subdir), ['tools']);
});
