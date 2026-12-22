import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { parseTopicId, parseTopicName } from './records.ts';
const { foldTopics: referenceFold, topicList: referenceList, firstTopic: referenceFirst } = await import('./testdata/reference-topics.ts');
import { setWorkTopics, topicListing, watchTopics, type TopicChange, MESSAGE, TOPIC, BASH, AGENT, JOB, noTopics, foldTopics, stepTopics, topicList, allTopics, messageTopic, resolveTopicRef, topicLabel, nameTopic, parseTopicAnswer, topicSnapshot, firstTopic, hasTopic, resolveTopic, pairedBashTopic, nameable } from './koa-topics.ts';

const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'), C = parseTopicId('cccccccc');
assert.ok(A && B && C);
let id = 0;
const entry = (customType: string, data: unknown): SessionEntry => ({ type: 'custom', id: String(++id).padStart(8, '0'), parentId: null, timestamp: new Date(id).toISOString(), customType, data });
const made = (topic: string) => entry(TOPIC, { topic, change: { type: 'made' } });
const named = (topic: string, name: string) => entry(TOPIC, { topic, change: { type: 'name', name, by: 'model' } });

test('messages with the same timestamp have independent topics and moves', () => {
  const one = entry(MESSAGE, { type: 'user', topic: A, at: 7, index: 0 }), two = entry(MESSAGE, { type: 'user', topic: B, at: 7, index: 1 });
  const branch = [made(A), made(B), one, two], topics = foldTopics(branch);
  assert.deepEqual([messageTopic(topics, { type: 'user', at: 7, index: 0 }), messageTopic(topics, { type: 'user', at: 7, index: 1 })], [A, B]);
  const move = entry(MESSAGE, { type: 'user', topic: B, at: 7, index: 0 });
  stepTopics(topics, move);
  assert.deepEqual([messageTopic(topics, { type: 'user', at: 7, index: 0 }), messageTopic(topics, { type: 'user', at: 7, index: 1 })], [B, B]);
  assert.deepEqual(topicList(topics).map(row => row.id), [B]);
  assert.deepEqual(topicList(foldTopics([...branch, move])), topicList(topics));
});
test('delivery ownership lists its topic, and the newest entry wins without moving a user at the same timestamp', () => {
  const user = entry(MESSAGE, { type: 'user', topic: A, at: 7, index: 0 });
  const delivery = entry(MESSAGE, { type: 'delivery', topic: B, at: 7, index: 0 });
  const move = entry(MESSAGE, { type: 'delivery', topic: C, at: 7, index: 0 });
  const branch = [made(A), made(B), made(C), user, delivery], topics = foldTopics(branch);
  assert.deepEqual(topicList(topics).map(row => row.id), [A, B]);
  stepTopics(topics, move);
  assert.deepEqual(topicList(topics).map(row => row.id), [A, C]);
  assert.deepEqual(topicList(foldTopics([...branch, move])), topicList(topics));
  assert.equal(messageTopic(topics, { type: 'user', at: 7, index: 0 }), A);
});
test('the state activity includes queued sends without changing stored message times', () => {
  const topics = foldTopics([made(A), made(B), entry(MESSAGE, { type: 'user', topic: A, at: 100, index: 0 })]);
  assert.deepEqual(topicSnapshot(topics, new Map([[A, 50], [B, 200]])).topics.map(row => [row.id, row.at]), [[A, 100], [B, 200]]);
  assert.deepEqual(topicSnapshot(topics).topics.map(row => [row.id, row.at]), [[A, 100]]);
  assert.deepEqual(topicSnapshot(topics, new Map([[B, 0]])).topics.map(row => [row.id, row.at]), [[A, 100], [B, 0]]);
});
test('live work lists an otherwise empty topic and removing it clears the listing', () => {
  const topics = foldTopics([made(A)]), changes: TopicChange[] = [];
  watchTopics(topics, batch => changes.push(...batch));
  assert.equal(topicListing(topics, A), 'unlisted');
  setWorkTopics(topics, [A]);
  assert.equal(topicListing(topics, A), 'live');
  assert.deepEqual(topicSnapshot(topics).topics.map(row => row.id), [A]);
  setWorkTopics(topics, [A]);
  setWorkTopics(topics, []);
  assert.equal(topicListing(topics, A), 'unlisted');
  assert.deepEqual(changes, [{ type: 'listing', topic: A }, { type: 'listing', topic: A }]);
});
test('ambiguous fallback names prefer live activity and then making order', async () => {
  const { fallbackTopic } = await import('./koa-topics.ts');
  const topics = foldTopics([made(B), made(A), named(B, '@builder'), named(A, '@builder')]);
  assert.deepEqual(resolveTopicRef(topics, '@builder'), { type: 'ambiguous', topics: [B, A] });
  assert.deepEqual(fallbackTopic(topics, '@builder'), { type: 'known', topic: B });
  stepTopics(topics, entry(MESSAGE, { type: 'user', topic: A, at: 10, index: 0 }));
  assert.deepEqual(fallbackTopic(topics, '@builder'), { type: 'known', topic: A });
  stepTopics(topics, entry(TOPIC, { topic: A, change: { type: 'archive', archived: true } }));
  assert.deepEqual(fallbackTopic(topics, '@builder'), { type: 'known', topic: B });
});
test('work topics stay empty and a name finds them without restoring their archive', () => {
  const topics = foldTopics([made(A), named(A, 'Build work'), entry(TOPIC, { topic: A, change: { type: 'archive', archived: true } })]);
  assert.deepEqual(topicList(topics), []);
  assert.deepEqual(resolveTopicRef(topics, ' build   WORK '), { type: 'known', topic: A });
  assert.equal(allTopics(topics)[0].archived, true);
  assert.equal(topicLabel(topics, A), 'topic aaaaaaaa: Build work (archived)');
  assert.deepEqual(resolveTopicRef(topics, 'New work'), { type: 'new', name: parseTopicName('New work') });
  assert.deepEqual(resolveTopicRef(topics, B), { type: 'unknown' });
  stepTopics(topics, named(A, 'Earlier work'));
  assert.deepEqual(resolveTopicRef(topics, ' build   WORK '), { type: 'known', topic: A });
  stepTopics(topics, named(A, 'Build work'));
  stepTopics(topics, made(B)); stepTopics(topics, named(B, 'Build work'));
  assert.deepEqual(resolveTopicRef(topics, 'Build work'), { type: 'ambiguous', topics: [A, B] });
  stepTopics(topics, named(A, 'Renamed work'));
  assert.deepEqual(resolveTopicRef(topics, 'Renamed work'), { type: 'known', topic: A });
  stepTopics(topics, named(B, 'Target work'));
  assert.deepEqual(resolveTopicRef(topics, ' build   WORK '), { type: 'known', topic: B });
  stepTopics(topics, entry(TOPIC, { topic: A, change: { type: 'merge', into: B } }));
  assert.deepEqual(resolveTopicRef(topics, A), { type: 'known', topic: B });
  assert.deepEqual(resolveTopicRef(topics, 'Renamed work'), { type: 'known', topic: B });
  assert.deepEqual(resolveTopicRef(topics, 'Earlier work'), { type: 'known', topic: B });
  assert.deepEqual(resolveTopicRef(topics, 'Build work'), { type: 'known', topic: B });
  stepTopics(topics, made(C)); stepTopics(topics, named(C, 'Build work'));
  assert.deepEqual(resolveTopicRef(topics, 'Build work'), { type: 'known', topic: C });
});
test('named lookups and the kept-topic snapshot do not repeat row scans', t => {
  const branch = [made(B), named(B, 'Source work'), made(A), named(A, 'Build work'), made(C), named(C, 'Other work'), entry(TOPIC, { topic: B, change: { type: 'merge', into: A } })];
  const topics = foldTopics(branch);
  const rows: unknown = Reflect.get(topics, Object.getOwnPropertySymbols(topics)[0]).rows;
  assert.ok(rows instanceof Map);
  const values = t.mock.method(rows, 'values'), keys = t.mock.method(rows, 'keys');
  const lookups = [' build   WORK ', 'Source work', 'Other work', 'Missing work'].map(name => resolveTopicRef(topics, name));
  assert.deepEqual(lookups, [{ type: 'known', topic: A }, { type: 'known', topic: A }, { type: 'known', topic: C }, { type: 'new', name: 'Missing work' }]);
  assert.deepEqual([values.mock.callCount(), keys.mock.callCount()], [0, 0]);
  const keep = new Set([A, C]);
  setWorkTopics(topics, keep);
  const snapshot = topicSnapshot(topics);
  const reference = referenceFold(branch);
  assert.deepEqual(snapshot.topics, referenceList(reference, keep));
  assert.equal(snapshot.first, referenceFirst(reference, keep));
  assert.deepEqual(snapshot.merged, [[B, A]]);
  assert.deepEqual([values.mock.callCount(), keys.mock.callCount()], [0, 1]);
});
test('bash pairs occupy topics but an unpaired command does not', () => {
  const topics = noTopics(); stepTopics(topics, made(A));
  stepTopics(topics, entry(BASH, { topic: A }));
  assert.deepEqual(topicList(topics).map(row => row.id), [A]);
});
test('the naming model has a deadline and returns a normalized name', async () => {
  assert.equal(parseTopicAnswer('"Short subject."'), 'Short subject');
  let content: unknown;
  assert.equal(await nameTopic({ complete: async context => { content = context.messages[0]?.content; return 'A useful subject'; } }, 'input', new AbortController().signal, 1000), 'A useful subject');
  assert.match(String(content), /^<text>\ninput\n<\/text>\n\nAnswer with a topic name[^\n]*nothing else\.$/);
  await assert.rejects(nameTopic({ complete: async () => new Promise(() => {}) }, 'input', new AbortController().signal, 1), /timed out/);
});

const edit = (topic: string, change: object) => entry(TOPIC, { topic, change });
const owned = (topic: string, at = 7) => entry(MESSAGE, { type: 'user', topic, at, index: 0 });
const user = (text: string, at = 7): SessionEntry => ({ type: 'message', id: '12345678', parentId: null, timestamp: new Date(at).toISOString(), message: { role: 'user', content: text, timestamp: at } });

test('first topic follows making order through merges and drops with queued prompts', () => {
  const queued = new Map([[A, 0], [B, 0]]);
  assert.equal(firstTopic(noTopics()), undefined);
  assert.equal(topicSnapshot(foldTopics([made(B), made(A)]), queued).first, B);
  assert.equal(topicSnapshot(foldTopics([made(B), made(A), edit(B, { type: 'merge', into: A })]), queued).first, A);
  assert.equal(topicSnapshot(foldTopics([made(B), made(A), edit(B, { type: 'dropped' })]), queued).first, A);
});
test('primary uses merged positions and known contributors even when ownership precedes creation', () => {
  const topics = foldTopics([made(A), made(B), owned(C, 7), owned(B, 8)]);
  assert.equal(firstTopic(topics), B);
  stepTopics(topics, edit(A, { type: 'merge', into: C }));
  assert.equal(resolveTopic(topics, A), A, 'a topic cannot merge into a row that was not made');
  stepTopics(topics, made(C));
  stepTopics(topics, edit(A, { type: 'merge', into: C }));
  assert.equal(firstTopic(topics), C, 'the source gives its earlier position to the occupied target');
  stepTopics(topics, owned(B, 7));
  assert.equal(firstTopic(topics), B);
  stepTopics(topics, edit(C, { type: 'dropped' }));
  stepTopics(topics, owned(A, 7));
  assert.equal(firstTopic(topics), B);
  stepTopics(topics, made(C));
  assert.equal(firstTopic(topics), C);
  assert.deepEqual(topicList(topics).map(row => [row.id, row.at]), [[B, 8], [C, 7]]);
});
test('empty move aliases chain and moving back preserves name archive and colour', () => {
  const topics = foldTopics([made(A), made(B), made(C), named(A, 'Alpha'), edit(A, { type: 'archive', archived: true }), owned(A), owned(B), owned(C)]);
  assert.deepEqual(topicSnapshot(topics).merged, [[A, C], [B, C]]);
  assert.deepEqual(topicList(topics).map(row => row.id), [C]);
  setWorkTopics(topics, [A]);
  assert.deepEqual(topicList(topics).map(row => row.id), [A, C]);
  stepTopics(topics, owned(A));
  const row = topicList(topics)[0];
  assert.deepEqual([row.id, row.name, row.archived, row.colour], [A, 'Alpha', true, 0]);
  assert.equal(topicSnapshot(topics).merged.some(([from]) => from === A), false);
});
test('made is idempotent and restores a dropped identity without changing its slot', () => {
  const topics = foldTopics([made(A), named(A, 'Named'), edit(A, { type: 'archive', archived: true }), made(A), edit(A, { type: 'dropped' }), made(B), made(A)]);
  assert.deepEqual(allTopics(topics).map(row => [row.id, row.colour, row.name, row.archived]), [[A, 0, 'Named', true], [B, 1, undefined, false]]);
});
test('merge chains reject cycles and unknown targets and retain the target archive', () => {
  const topics = foldTopics([made(A), made(B), made(C), edit(C, { type: 'archive', archived: true }), owned(A), edit(A, { type: 'merge', into: B }), edit(B, { type: 'merge', into: C }), edit(C, { type: 'merge', into: A }), edit(C, { type: 'merge', into: 'dddddddd' })]);
  assert.equal(resolveTopic(topics, A), C); assert.equal(resolveTopic(topics, B), C);
  assert.equal(allTopics(topics).find(row => row.id === C)?.archived, true);
  assert.deepEqual(topicSnapshot(topics).merged, [[A, C], [B, C]]);
});
test('the first topic uses the first entry id and first user line unless the session has a name', () => {
  const message = user('  **First** line\nSecond line');
  const first: SessionEntry = { type: 'session_info', id: '00000001', parentId: null, timestamp: new Date(0).toISOString(), name: 'koa' };
  const topics = foldTopics([first, { ...message, parentId: first.id }]);
  assert.deepEqual(topicList(topics).map(row => [row.id, row.name]), [[first.id, '**First** line']]);
  const info: SessionEntry = { type: 'session_info', id: '22222222', parentId: null, timestamp: new Date(8).toISOString(), name: 'Session title' };
  stepTopics(topics, info); const before = topicSnapshot(topics); stepTopics(topics, info);
  assert.deepEqual(topicSnapshot(topics), before);
  assert.equal(topicList(topics)[0].name, 'Session title');
  stepTopics(topics, { ...info, name: 'koa' }); assert.equal(topicList(topics)[0].name, '**First** line');
});
test('colours wrap and a dropped slot is not reused', () => {
  const ids = Array.from({ length: 8 }, (_, index) => String(index + 10).padStart(8, '0'));
  const topics = foldTopics(ids.map(made));
  assert.deepEqual(allTopics(topics).map(row => row.colour), [0, 1, 2, 3, 4, 5, 0, 1]);
  stepTopics(topics, edit(ids[0], { type: 'dropped' })); stepTopics(topics, made('99999999'));
  assert.equal(allTopics(topics).find(row => row.id === '99999999')?.colour, 2);
});
test('an empty made topic accepts name archive and merge edits', () => {
  const topics = foldTopics([made(A), made(B), named(A, 'Alpha'), edit(A, { type: 'archive', archived: true })]);
  assert.deepEqual(topicList(topics), []);
  assert.deepEqual(allTopics(topics).map(row => [row.name, row.archived]), [['Alpha', true], [undefined, false]]);
  stepTopics(topics, edit(A, { type: 'merge', into: B })); assert.equal(resolveTopic(topics, A), B);
});
test('dropping requires no owned message or paired command', () => {
  for (const protection of [owned(A), entry(BASH, { topic: A })]) {
    const topics = foldTopics([made(A), protection, edit(A, { type: 'dropped' })]);
    assert.equal(hasTopic(topics, A), true);
  }
  assert.equal(hasTopic(foldTopics([made(A), edit(A, { type: 'dropped' })]), A), false);
});
test('a command pair protects its topic before and after the execution message', () => {
  const execution = { type: 'message', id: '12345678', parentId: null, timestamp: new Date(8).toISOString(), message: { role: 'bashExecution', timestamp: 8, command: 'true', output: '', exitCode: 0, cancelled: false, truncated: false } } satisfies SessionEntry;
  const sendId = 'c68885a6-1fe6-47ff-8177-a43f4099bfba', pair = { ...entry(BASH, { topic: A, sendId }), timestamp: new Date(9).toISOString() };
  for (const records of [[pair, execution], [execution, pair]]) {
    const topics = foldTopics([made(A), ...records, edit(A, { type: 'dropped' })]);
    assert.equal(hasTopic(topics, A), true); assert.deepEqual(pairedBashTopic(topics, execution.message), { topic: A, sendId });
  }
  assert.equal(pairedBashTopic(foldTopics([execution]), execution.message), undefined);
});
test('a made edit for the first entry id does not duplicate the first topic', () => {
  const topics = foldTopics([user('First'), made('12345678')]);
  assert.equal(allTopics(topics).length, 1); assert.equal(topicList(topics)[0].id, '12345678');
});
test('naming eligibility excludes user names and accepts command names on composer topics', () => {
  const topics = foldTopics([made(A), owned(A)]);
  assert.equal(nameable(topics, A), true);
  stepTopics(topics, edit(A, { type: 'name', name: 'Command', by: 'command' })); assert.equal(nameable(topics, A), true);
  stepTopics(topics, named(A, 'Model')); assert.equal(nameable(topics, A), false);
  stepTopics(topics, edit(A, { type: 'name', name: 'User', by: 'user' })); assert.equal(nameable(topics, A), false);
});
test('activity follows message timestamps through moves and merges', () => {
  const topics = foldTopics([made(A), made(B), owned(A, 7), owned(B, 9), owned(B, 7)]);
  assert.deepEqual(topicList(topics).map(row => [row.id, row.at]), [[B, 9]]);
  stepTopics(topics, owned(A, 7)); stepTopics(topics, edit(B, { type: 'merge', into: A }));
  assert.deepEqual(topicList(topics).map(row => [row.id, row.at]), [[A, 9]]);
});
test('bash markers follow completion times even when executions are saved out of order', () => {
  const execution = (timestamp: number, excludeFromContext: boolean) => ({
    ...entry(BASH, {}), type: 'message' as const,
    message: { role: 'bashExecution' as const, timestamp, command: String(timestamp), output: '', exitCode: 0, cancelled: false, truncated: false, excludeFromContext },
  });
  const old = execution(10, false), slow = execution(50, true), fast = execution(30, false), unpaired = execution(40, false);
  const first = { ...entry(BASH, { topic: B, sendId: 'fast' }), timestamp: new Date(30).toISOString() };
  const second = { ...entry(BASH, { topic: A, sendId: 'slow' }), timestamp: new Date(51).toISOString() };
  const duplicate = { ...entry(BASH, { topic: C }), timestamp: new Date(52).toISOString() };
  const topics = foldTopics([made(A), made(B), made(C), old, first, fast, second]);
  assert.deepEqual([old, fast].map(({ message }) => pairedBashTopic(topics, message)), [undefined, { topic: B, sendId: 'fast' }]);
  assert.equal(topicList(topics).find(row => row.id === A)?.at, undefined);
  for (const record of [slow, unpaired, duplicate, edit(A, { type: 'merge', into: B })]) stepTopics(topics, record);
  assert.deepEqual([old, slow, fast, unpaired].map(({ message }) => pairedBashTopic(topics, message)),
    [undefined, { topic: B, sendId: 'slow' }, { topic: B, sendId: 'fast' }, undefined]);
  assert.deepEqual(topicList(topics).find(row => row.id === B)?.at, 50);

  const deferred = foldTopics([old, made(A), made(B), first, second, slow, fast]);
  assert.deepEqual([old, slow, fast].map(({ message }) => pairedBashTopic(deferred, message)),
    [undefined, { topic: A, sendId: 'slow' }, { topic: B, sendId: 'fast' }]);
});
test('empty and incremental folds agree across messages edits pairs and session info', () => {
  const branch = [made(A), made(B), owned(A), user('Message'), named(A, 'Named'), entry(BASH, { topic: B }), owned(B), edit(A, { type: 'merge', into: B })];
  const incremental = noTopics();
  assert.deepEqual(incremental, foldTopics([]));
  for (const record of branch) stepTopics(incremental, record);
  assert.deepEqual(incremental, foldTopics(branch));
});
test('invalid message keys and topic edits do not create ownership', () => {
  for (const value of [
    { type: 'user', topic: A, at: 1, index: -1 }, { type: 'user', topic: A, at: 1, index: 0.5 }, { type: 'user', topic: A, at: 1, index: '0' },
    { type: 'user', topic: A, at: NaN, index: 0 }, { type: 'user', topic: A, at: Infinity, index: 0 }, { type: 'user', topic: A, at: 1 },
    { type: 'user', topic: 'invalid', at: 1, index: 0 }, { type: 'post', topic: A, at: 1, call: '' }, { type: 'unknown', topic: A, at: 1, index: 0 },
  ]) assert.deepEqual(topicList(foldTopics([made(A), entry(MESSAGE, value)])), []);
  assert.deepEqual(allTopics(foldTopics([entry(TOPIC, { topic: 'invalid', change: { type: 'made' } })])), []);
});
test('small model parsing cleans wrappers and refuses empty or control-character names', () => {
  assert.equal(parseTopicAnswer('[topic: "Short topic."]'), 'Short topic');
  assert.equal(parseTopicAnswer(''), undefined); assert.equal(parseTopicAnswer('Bad\tname'), undefined);
});
test('a naming deadline aborts the signal given to the completion', async () => {
  let signal: AbortSignal | undefined;
  await assert.rejects(nameTopic({ complete: async (_context, input) => { signal = input; return new Promise(() => {}); } }, 'Input', new AbortController().signal, 1), /timed out/);
  assert.equal(signal?.aborted, true);
});

test("a root job's start counts from its JobRef once a koa.job entry files it, moves with a refiling and a merge, and a spawn counts at its koa.agent entry", () => {
  const result = (job: string, startedAt: number): SessionEntry => ({ type: 'message', id: String(++id).padStart(8, '0'), parentId: null, timestamp: new Date(id).toISOString(), message: { role: 'toolResult', toolCallId: 'c' + id, toolName: 'async_bash', content: [], details: { job: { id: job, startedAt } }, isError: false, timestamp: startedAt } });
  const times = () => allTopics(topics).map(row => [row.id, row.at]);
  const topics = foldTopics([made(A), made(B), made(C), entry(MESSAGE, { type: 'user', topic: A, at: 100, index: 0 }), result('j', 500)]);
  assert.deepEqual(times(), [[A, 100], [B, undefined], [C, undefined]], 'an unfiled job moves no topic');
  stepTopics(topics, entry(JOB, { job: 'j', topic: A }));
  assert.deepEqual(times(), [[A, 500], [B, undefined], [C, undefined]], 'the time is the start, not the filing');
  stepTopics(topics, entry(JOB, { job: 'j', topic: B }));
  assert.deepEqual(times(), [[A, 100], [B, 500], [C, undefined]]);
  stepTopics(topics, entry(TOPIC, { topic: B, change: { type: 'merge', into: C } }));
  assert.deepEqual(times(), [[A, 100], [C, 500]]);
  stepTopics(topics, { ...entry(AGENT, { role: 'subagent', topic: A, name: 'kid' }), timestamp: new Date(1000).toISOString() });
  stepTopics(topics, { ...entry(AGENT, { role: 'peer', topic: C, name: 'peer' }), timestamp: new Date(2000).toISOString() });
  assert.deepEqual(times(), [[A, 1000], [C, 500]]);
  stepTopics(topics, entry(JOB, { job: 'k', topic: C }));
  assert.deepEqual(times(), [[A, 1000], [C, 500]], 'a filed job moves no topic before its start is stored');
  stepTopics(topics, result('k', 3000));
  assert.deepEqual(times(), [[A, 1000], [C, 3000]], 'the filing first, then the tool result, as in production');
});
