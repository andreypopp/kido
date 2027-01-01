import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { JsonValue } from '@earendil-works/chord/json';
import type { EntryDraft } from '@earendil-works/pi-durable';
import { customDraft, messageDraft } from './extension/entries.ts';
import { parseTopicId, parseTopicName, type TopicId } from './records.ts';
import { bashDraft } from './koa-store.ts';
import { piDraft, storeFixture } from './koa-transcript-fixture.ts';
import { setWorkTopics, topicListing, watchTopics, type TopicChange, MESSAGE, TOPIC, JOB, AGENT, applyTopics, loadTopics, nameSession, allTopics, messageTopic, postMessage, seenAt, resolveTopicRef, fallbackTopic, topicLabel, nameTopic, parseTopicAnswer, topicSnapshot, firstTopic, hasTopic, resolveTopic, nameable, type Topics, parseLine, topicLine } from './koa-topics.ts';
import { SEEN } from './koa-seen.ts';
import { fullName, shortName } from './person.ts';

const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'), C = parseTopicId('cccccccc');
assert.ok(A && B && C);
const edit = (topic: string, change: JsonValue) => customDraft(TOPIC, { topic, change }, 1);
const made = (topic: string) => edit(topic, { type: 'made' });
const claimed = (topic: string, at: number) => edit(topic, { type: 'made', claimed: at });
const named = (topic: string, name: string, by = 'model') => edit(topic, { type: 'name', name, by });
const archived = (topic: string, value = true) => edit(topic, { type: 'archive', archived: value });
const merged = (topic: string, into: string) => edit(topic, { type: 'merge', into });
const dropped = (topic: string) => edit(topic, { type: 'dropped' });
const user = (topic: string | undefined, at = 7, content = 'Message') => piDraft({ role: 'user', content, timestamp: at }, topic ? { topic } : {});
const moved = (entry: number, topic: string) => customDraft(MESSAGE, { type: 'entry', entry, topic, at: 1 }, 1);
const posted = (call: string, topic: string, at: number, message = 'Posted') => customDraft(MESSAGE, { type: 'post', call, topic, at, message }, at);
const seen = (data: JsonValue) => customDraft(SEEN, data, 1);
const bash = (topic: string, at: number) => bashDraft({ role: 'bashExecution', command: 'true', output: '', exitCode: 0, cancelled: false, truncated: false, timestamp: at }, { topic });
const report = (at: number) => messageDraft({ customType: 'ko-message', content: 'From a peer', display: true, details: { agent: { name: 'peer', session: 'peer' }, body: 'From a peer', inbound: { form: 'steer' } } }, at);

async function fixture(t: TestContext, ...drafts: EntryDraft[]) {
  const store = await storeFixture(t), load = async () => loadTopics(await store.items(), await store.topics(), store.facts());
  const topics = await load(), entries: number[] = [];
  const stop = store.follow(change => {
    if (change.type !== 'rows') return;
    applyTopics(topics, change); nameSession(topics, store.facts());
  });
  t.after(stop);
  const step = async (...drafts: EntryDraft[]): Promise<number> => {
    const added = (await store.append(...drafts)).map(entry => Number(entry.id));
    entries.push(...added);
    const fresh = await load(), read = (of: typeof topics) => ({ snapshot: topicSnapshot(of), all: allTopics(of), first: firstTopic(of), owners: entries.map(entry => messageTopic(of, entry)), seen: allTopics(of).map(row => seenAt(of, row.id)), refs: allTopics(of).map(row => row.name && resolveTopicRef(of, row.name)) });
    assert.deepEqual(read(topics), read(fresh), 'the live topics are those of a new load');
    return added[0];
  };
  for (const draft of drafts) await step(draft);
  return { topics, step };
}
const topicList = (topics: Topics) => allTopics(topics).filter(row => topicListing(topics, row.id) !== 'unlisted');
const ids = (topics: Topics) => topicList(topics).map(row => row.id);
const times = (topics: Topics) => allTopics(topics).map(row => [row.id, row.at]);

test('messages with the same timestamp have independent topics and moves', async t => {
  const { topics, step } = await fixture(t, made(A), made(B));
  const one = await step(user(A)), two = await step(user(B));
  assert.deepEqual([messageTopic(topics, one), messageTopic(topics, two)], [A, B]);
  await step(moved(one, B));
  assert.deepEqual([messageTopic(topics, one), messageTopic(topics, two)], [B, B]);
  assert.deepEqual(ids(topics), [B]);
});
test('a movable delivery lists its topic and moves without the user of the same time', async t => {
  const { topics, step } = await fixture(t, made(A), made(B), made(C));
  const message = await step(user(A)), delivery = await step(report(7));
  assert.deepEqual([messageTopic(topics, delivery), ids(topics)], [undefined, [A]]);
  await step(moved(delivery, B));
  assert.deepEqual(ids(topics), [A, B]);
  await step(moved(delivery, C));
  assert.deepEqual(ids(topics), [A, C]);
  assert.equal(messageTopic(topics, message), A);
});
test('the state activity includes queued sends without changing stored message times', async t => {
  const { topics } = await fixture(t, made(A), made(B), user(A, 100));
  assert.deepEqual(topicSnapshot(topics, new Map([[A, 50], [B, 200]])).topics.map(row => [row.id, row.at]), [[A, 100], [B, 200]]);
  assert.deepEqual(topicSnapshot(topics).topics.map(row => [row.id, row.at]), [[A, 100]]);
  assert.deepEqual(topicSnapshot(topics, new Map([[B, 0]])).topics.map(row => [row.id, row.at]), [[A, 100], [B, 0]]);
});
test('live work lists an otherwise empty topic, removing it clears the listing, and a merge takes it to the target', async t => {
  const { topics, step } = await fixture(t, made(A), made(B)), changes: TopicChange[] = [];
  watchTopics(topics, batch => changes.push(...batch));
  assert.equal(topicListing(topics, A), 'unlisted');
  setWorkTopics(topics, [A]);
  assert.deepEqual([topicListing(topics, A), topicSnapshot(topics).topics.map(row => row.id)], ['live', [A]]);
  setWorkTopics(topics, [A]); setWorkTopics(topics, []);
  assert.equal(topicListing(topics, A), 'unlisted');
  assert.deepEqual(changes, [{ type: 'listing', topic: A }, { type: 'listing', topic: A }]);
  watchTopics(topics);
  setWorkTopics(topics, [A]);
  setWorkTopics(topics, []);
  await step(merged(A, B));
  setWorkTopics(topics, [A]);
  assert.deepEqual(topicSnapshot(topics).topics.map(row => row.id), [B]);
});
test('ambiguous fallback names prefer live activity and then making order', async t => {
  const { topics, step } = await fixture(t, made(B), made(A), named(B, '@builder'), named(A, '@builder'));
  assert.deepEqual(resolveTopicRef(topics, '@builder'), { type: 'ambiguous', topics: [B, A] });
  assert.deepEqual(fallbackTopic(topics, '@builder'), { type: 'known', topic: B });
  await step(user(A, 10));
  assert.deepEqual(fallbackTopic(topics, '@builder'), { type: 'known', topic: A });
  await step(archived(A));
  assert.deepEqual(fallbackTopic(topics, '@builder'), { type: 'known', topic: B });
});
test('current names win over earlier names, and the newest earlier name wins', async t => {
  const { topics, step } = await fixture(t, made(A), named(A, 'Build work'), archived(A));
  const known = (name: string, topic: TopicId) => assert.deepEqual(resolveTopicRef(topics, name), { type: 'known', topic });
  assert.deepEqual(topicList(topics), []);
  known(' build   WORK ', A);
  assert.equal(topicLabel(topics, A), 'topic aaaaaaaa: Build work (archived)');
  assert.deepEqual(resolveTopicRef(topics, 'New work'), { type: 'new', name: parseTopicName('New work') });
  assert.deepEqual(resolveTopicRef(topics, B), { type: 'unknown' });
  await step(named(A, 'Earlier work')); known(' build   WORK ', A);
  await step(named(A, 'Build work')); await step(made(B)); await step(named(B, 'Build work'));
  assert.deepEqual(resolveTopicRef(topics, 'Build work'), { type: 'ambiguous', topics: [A, B] });
  await step(named(A, 'Renamed work')); known('Renamed work', A);
  await step(named(B, 'Target work')); known(' build   WORK ', B);
  await step(merged(A, B));
  for (const name of [A, 'Renamed work', 'Earlier work', 'Build work']) known(name, B);
  await step(made(C)); await step(named(C, 'Build work')); known('Build work', C);
});
test('the naming model has a deadline and returns a normalized name', async () => {
  assert.equal(parseTopicAnswer('"Short subject."'), 'Short subject');
  let content: unknown;
  assert.equal(await nameTopic({ complete: async context => { content = context.messages[0]?.content; return 'A useful subject'; } }, 'input', new AbortController().signal, 1000), 'A useful subject');
  assert.match(String(content), /^<text>\ninput\n<\/text>\n\nAnswer with a topic name[^\n]*nothing else\.$/);
  await assert.rejects(nameTopic({ complete: async () => new Promise(() => {}) }, 'input', new AbortController().signal, 1), /timed out/);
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
test('the first topic follows making order through merges and drops with queued prompts', async t => {
  const queued = new Map([[A, 0], [B, 0]]), first = async (...drafts: EntryDraft[]) => topicSnapshot((await fixture(t, made(B), made(A), ...drafts)).topics, queued).first;
  assert.deepEqual([await first(), await first(merged(B, A)), await first(dropped(B))], [B, A, A]);
});
test('a merge gives the position of its source to the target', async t => {
  const { topics, step } = await fixture(t, made(A), made(B), made(C), user(C, 7), user(B, 8));
  assert.equal(firstTopic(topics), B);
  await step(merged(A, C));
  assert.equal(firstTopic(topics), C);
  assert.deepEqual(topicList(topics).map(row => [row.id, row.at, row.colour]), [[B, 8, 1], [C, 7, 2]]);
});
test('empty move aliases chain and moving back preserves name archive and colour', async t => {
  const { topics, step } = await fixture(t, made(A), made(B), made(C), named(A, 'Alpha'), archived(A));
  const message = await step(user(A)); await step(moved(message, B)); await step(moved(message, C));
  assert.deepEqual(topicSnapshot(topics).merged, [[A, C], [B, C]]);
  assert.deepEqual(ids(topics), [C]);
  await step(moved(message, A));
  const row = topicList(topics)[0];
  assert.deepEqual([row.id, row.name, row.archived, row.colour], [A, 'Alpha', true, 0]);
  assert.equal(topicSnapshot(topics).merged.some(([from]) => from === A), false);
});
test('made is idempotent and restores a dropped identity without changing its slot', async t => {
  const { topics } = await fixture(t, made(A), named(A, 'Named'), archived(A), made(A), dropped(A), made(B), made(A));
  assert.deepEqual(allTopics(topics).map(row => [row.id, row.colour, row.name, row.archived]), [[A, 0, 'Named', true], [B, 1, undefined, false]]);
});
test('merge chains reject cycles and unknown targets and retain the target archive', async t => {
  const { topics } = await fixture(t, made(A), made(B), made(C), archived(C), user(A), merged(A, B), merged(B, C), merged(C, A), merged(C, 'dddddddd'));
  assert.deepEqual([resolveTopic(topics, A), resolveTopic(topics, B)], [C, C]);
  assert.deepEqual(topicList(topics).map(row => [row.id, row.archived]), [[C, true]]);
  assert.deepEqual(topicSnapshot(topics).merged, [[A, C], [B, C]]);
});
test('the claimed topic has the session name, or the first user line, and no model name', async t => {
  const { topics, step } = await fixture(t);
  await step(user(undefined, 7, 'First line\nSecond line'), claimed(A, 7));
  assert.deepEqual(topicList(topics).map(row => [row.id, row.name, row.at]), [[A, 'First line', 7]]);
  assert.equal(nameable(topics, A), false);
  const session = (name: string) => customDraft('koa.session', { name }, 8);
  await step(session('Session title')); assert.deepEqual(resolveTopicRef(topics, 'session title'), { type: 'known', topic: A });
  await step(session('koa')); assert.equal(topicList(topics)[0].name, 'First line');
  await step(named(A, 'Own', 'user')); assert.equal(topicList(topics)[0].name, 'Own');
  await step(dropped(A)); assert.equal(hasTopic(topics, A), true);
});
test('colours wrap and a dropped slot is not reused', async t => {
  const made8 = Array.from({ length: 8 }, (_, index) => String(index + 10).padStart(8, '0'));
  const { topics, step } = await fixture(t);
  await step(...made8.map(made));
  assert.deepEqual(allTopics(topics).map(row => row.colour), [0, 1, 2, 3, 4, 5, 0, 1]);
  await step(dropped(made8[0])); await step(made('99999999'));
  assert.equal(allTopics(topics).find(row => row.id === '99999999')?.colour, 2);
});
test('dropping requires no owned message or command', async t => {
  for (const protection of [user(A), bash(A, 8), posted('call', A, 9)]) assert.equal(hasTopic((await fixture(t, made(A), protection, dropped(A))).topics, A), true);
  assert.equal(hasTopic((await fixture(t, made(A), dropped(A))).topics, A), false);
});
test('a command without a topic, and an entry with a wrong value, give no topic a message', async t => {
  const wrong: JsonValue[] = [{ type: 'entry', topic: A, entry: -1 }, { type: 'entry', topic: A, entry: 0.5 }, { type: 'entry', topic: A, entry: '1' }, { type: 'entry', topic: A }, { type: 'post', topic: A, at: 1, call: '' }, { type: 'post', topic: A, at: 'now', call: 'call' },
      { type: 'post', topic: 'invalid topic', at: 1, call: 'call' }, { type: 'unknown', topic: A, at: 1, entry: 1 }];
  const { topics } = await fixture(t, made(A), bashDraft({ role: 'bashExecution', command: 'true', output: '', exitCode: 0, cancelled: false, truncated: false, timestamp: 7 }), made('invalid topic'),
    ...wrong.map(data => customDraft(MESSAGE, data, 1)));
  assert.deepEqual([topicList(topics), allTopics(topics).map(row => row.id)], [[], [A]]);
});
test('naming eligibility excludes user names and accepts command names', async t => {
  const { topics, step } = await fixture(t, made(A), user(A)), eligible: boolean[] = [nameable(topics, A)];
  for (const by of ['command', 'model', 'user']) { await step(named(A, by, by)); eligible.push(nameable(topics, A)); }
  assert.deepEqual(eligible, [true, true, false, false]);
});
test('activity follows messages, posts and commands through moves and merges', async t => {
  const { topics, step } = await fixture(t, made(A), made(B), user(B, 9)), message = await step(user(A, 12));
  await step(moved(message, B)); assert.deepEqual(times(topics), [[A, undefined], [B, 12]]);
  await step(moved(message, A)); assert.deepEqual(times(topics), [[A, 12], [B, 9]]);
  await step(bash(B, 20)); await step(posted('call', B, 30)); assert.deepEqual(times(topics), [[A, 12], [B, 30]]);
  await step(posted('call', A, 30)); assert.deepEqual(times(topics), [[A, 30], [B, 20]]);
  assert.deepEqual(postMessage(topics, 'call'), { topic: A, at: 30 });
  await step(merged(B, A)); assert.deepEqual(times(topics), [[A, 30]]);
});
test('the start of a job counts for its topic, moves with a refiling and a merge, and a subagent counts at its entry', async t => {
  const { topics, step } = await fixture(t, made(A), made(B), made(C), user(A, 100));
  await step(customDraft(JOB, { job: 'j', topic: A }, 500)); assert.deepEqual(times(topics), [[A, 500], [B, undefined], [C, undefined]]);
  await step(customDraft(JOB, { job: 'j', topic: B }, 600)); assert.deepEqual(times(topics), [[A, 100], [B, 500], [C, undefined]]);
  await step(merged(B, C)); assert.deepEqual(times(topics), [[A, 100], [C, 500]]);
  await step(customDraft(AGENT, { role: 'subagent', topic: A, name: 'kid', session: 'kid' }, 1000)); assert.deepEqual(times(topics), [[A, 1000], [C, 500]]);
});
test('the floor limits the seen times, the newest time of a topic wins, and a merge keeps that of the target', async t => {
  const { topics, step } = await fixture(t, made(A), made(B), seen({ type: 'topics', times: [{ topic: A, at: 90 }] }));
  assert.equal(seenAt(topics, A), undefined);
  await step(seen({ type: 'floor', at: 40 })); assert.deepEqual([seenAt(topics, A), seenAt(topics, B)], [90, 40]);
  await step(seen({ type: 'topics', times: [{ topic: A, at: 20 }] })); assert.equal(seenAt(topics, A), 40);
  await step(seen({ type: 'topics', times: [{ topic: A, at: 80 }, { topic: B, at: 60 }] }));
  await step(merged(A, B)); assert.equal(seenAt(topics, A), 60);
});
test('each change of a listing, an archive and a merge is told once', async t => {
  const { topics, step } = await fixture(t, made(A), made(B), made(C)), message = await step(user(A));
  const changes: TopicChange[] = []; watchTopics(topics, batch => changes.push(...batch));
  await step(moved(message, B)); await step(archived(B)); await step(merged(B, C)); await step(moved(message, C));
  assert.deepEqual(changes, [{ type: 'listing', topic: A }, { type: 'listing', topic: B },
    { type: 'archive', topic: B }, { type: 'merge', source: B, target: C }, { type: 'listing', topic: B }, { type: 'listing', topic: C }]);
});

test('the mark of a writer counts only for the person of the entry', () => {
  const bo = { login: 'bo', owner: false }, names = (line: string, person?: typeof bo) => parseLine(line, person)?.names;
  assert.deepEqual(names('[topic aaaaaaaa: Email, from Bo]'), ['Email, from Bo']);
  assert.deepEqual(names('[topic aaaaaaaa: Email, from Bo]', bo), ['Email, from Bo']);
  assert.deepEqual(names('[topic aaaaaaaa: Move, from Ana, from bo (spoken)]', bo), ['Move, from Ana', 'Move, from Ana, from bo', 'Move, from Ana, from bo (spoken)']);
  assert.equal(topicLine({ id: A, name: 'Move', person: { login: 'ana', name: 'Ana Lind', owner: false }, spoken: true }), '[topic aaaaaaaa: Move, from Ana Lind (ana) (spoken)]');
});

test('a name is the short or the long form as far as two people share it', () => {
  const ana = { login: 'ana', name: 'Ana Lind', owner: false }, other = { login: 'al', name: 'Ana Berg', owner: false }, twin = { login: 'ana2', name: 'Ana Lind', owner: false }, plain = { login: 'bo', owner: true };
  assert.deepEqual([shortName(ana, [ana, plain]), shortName(plain, [plain]), shortName(ana, [ana, other]), shortName(ana, [ana, twin]), fullName(twin), fullName(plain)],
    ['Ana', 'bo', 'Ana Lind', 'Ana Lind (ana)', 'Ana Lind (ana2)', 'bo']);
});
