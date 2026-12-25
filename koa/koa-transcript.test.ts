import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JsonValue } from '@earendil-works/chord/json';
import { fauxAssistantMessage, type AssistantMessage, type ToolCall, type ToolResultMessage, type UserMessage } from '@earendil-works/pi-ai';
import { ToolCallArgumentsStream } from '@earendil-works/pi-ai/utils/streaming-json';
import type { EntryDraft } from '@earendil-works/pi-durable';
import { customDraft, messageDraft } from './extension/entries.ts';
import { dispatcher } from '../webview/app/server.ts';
import { captureFeed } from './koa-feed-fixture.ts';
import { queueFeed } from './koa-feed.ts';
import { appendBashOutput, itemOf } from './koa-item.ts';
import { bashDraft } from './koa-store.ts';
import { compactionDraft, piDraft, storeFixture } from './koa-transcript-fixture.ts';
import { transcript } from './koa-transcript.ts';
import type { FullItem, Item, RowFeedRecord, Ref, WireItem, WireRow } from './koa-records.ts';
import type { IndexChange, StoredEntry } from './koa-contract.ts';
import { gate, prompt, sessionFixture } from './koa-session-fixture.ts';
import { countedMessage, selectTopicRows } from './runs.ts';
import { applyTopics, loadTopics, noTopics, postMessage, topicSnapshot, MESSAGE, TOPIC } from './koa-topics.ts';
import { parseTopicId, parseRootSelection, type TopicId } from './records.ts';
import { referenceWindow } from './testdata/reference-window.ts';
import { seededPicker } from './testdata/seeded-picker.ts';
import { stateIdle } from './testdata/scenario-parts.ts';
import { applyPage, applyRows, beginPage, createRowModel } from './row-client.ts';
import { refKey } from './row-wire.ts';
import { stepsForItem } from './steps.ts';

const topicId = (text: string): TopicId => { const id = parseTopicId(text); assert.ok(id); return id; };
const A = topicId('aaaaaaaa'), B = topicId('bbbbbbbb'), C = topicId('cccccccc');
const edit = (topic: string, change: JsonValue) => customDraft(TOPIC, { topic, change }, 1);
const made = (...topics: string[]) => topics.map(topic => edit(topic, { type: 'made' }));
const user = (at: number, topic?: string, content: UserMessage['content'] = 'Question ' + at): EntryDraft =>
  piDraft({ role: 'user', content, timestamp: at }, topic ? { topic } : {});
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const assistant = (content: string | AssistantMessage['content'], timestamp = 123, stopReason: AssistantMessage['stopReason'] = 'stop'): AssistantMessage =>
  ({ role: 'assistant', content: typeof content === 'string' ? [{ type: 'text', text: content }] : content, stopReason, api: 'openai-responses', provider: 'openai', model: 'test', timestamp, usage });
const thinking = (text: string, at = 123, stop: AssistantMessage['stopReason'] = 'stop') => assistant([{ type: 'thinking', thinking: text }], at, stop);
const call = (id: string, name: string, args: ToolCall['arguments'] = {}): ToolCall => ({ type: 'toolCall', id, name, arguments: args });
const calls = (at: number, ...content: AssistantMessage['content']) => assistant(content, at, 'toolUse');
const result = (id: string, text: string, at: number, isError = false, name = 'read', details?: JsonValue): ToolResultMessage => ({ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text }], isError, timestamp: at, details });
const posted = (call: string, topic: string, at: number, message?: string) => customDraft(MESSAGE, { type: 'post', call, topic, at, ...(message !== undefined && { message }) }, at);
const moved = (entry: number, topic: string) => customDraft(MESSAGE, { type: 'entry', entry, topic, at: 1 }, 1);
const question = (range: number[], kind = 'open') => ({ type: 'question', kind, range });
const annotated = (call: string, at: number, ...annotations: JsonValue[]) => customDraft('koa.annotations', { call, annotations }, at);
const noted = (at: number, block: number, text: string, when: number, ...annotations: JsonValue[]) => customDraft('reply-annotations', { reply: { at, block, length: Array.from(text).length }, annotations }, when);
const custom = (details: JsonValue, at: number, customType = 'koa.notice', content = 'Do not parse me') => messageDraft({ customType, content, display: true, details }, at);
const report = (at: number, topic?: string, form = 'report') => custom({ agent: { name: 'probe', session: 's1' }, body: 'probe done', inbound: { form, relation: 'child' }, ...(topic && { topic }) }, at);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==', 'base64');

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'koa-transcript-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
type View = ReturnType<typeof transcript>;
type Options = Partial<Parameters<typeof transcript>[0]> & { root?: boolean };
async function session(t: TestContext, { root = true, ...options }: Options, ...drafts: EntryDraft[]) {
  const store = await storeFixture(t, ...drafts), dir = directory(t), live = new Map<number, Item>();
  let topics = noTopics();
  const view = transcript({ dir, flushMs: 1, verifyRows: true, ...(root && { topics: () => topics }), ...options });
  t.after(() => view.close());
  const keep = <T extends Item | undefined>(item: T): T => { if (item) live.set(item.seq, item); return item; };
  store.follow(change => { if (change.type === 'rows') view.change(change.items, () => { if (root) applyTopics(topics, change); }); });
  const s = {
    store, view, dir, live,
    get topics() { return topics; },
    async load() {
      const rows = await store.items();
      live.clear();
      if (root) topics = loadTopics(rows, await store.topics(), store.facts());
      await view.load(store, rows, 'session');
    },
    enter(entries: readonly StoredEntry[], message?: AssistantMessage) { return entries.flatMap(entry => view.entry(entry, message)).map(keep); },
    async add(...drafts: EntryDraft[]) { const entries = await store.append(...drafts); return { ids: entries.map(entry => Number(entry.id)), items: s.enter(entries) }; },
    stream(message: AssistantMessage, phase: 'start' | 'update' | 'end') { return keep(view.message(message, phase)); },
    async end(message: AssistantMessage, order: 'first' | 'last' = 'first') {
      if (order === 'first') s.stream(message, 'end');
      const entries = await store.append(piDraft(message));
      if (order === 'last') s.stream(message, 'end');
      s.enter(entries, message);
      return Number(entries[0].id);
    },
    async post(id: string, topic: string, text: string, at: number) {
      await s.end(calls(at, call(id, 'post_message', { topic, message: text })));
      await s.add(posted(id, topic, at, text));
      await s.add(piDraft(result(id, 'Posted', at, false, 'post_message')));
    },
    state(extra: object = {}) { view.state({ ...(root ? { ...stateIdle(dir), ...topicSnapshot(topics) } : agentState(dir)), ...extra }); },
    async feed() { s.state(); const feed = await captureFeed<RowFeedRecord, { epoch: string; version: number }>({ open: view.openRows }, JSON.parse); t.after(feed.close); return feed; },
    async reset() {
      const feed = await captureFeed<RowFeedRecord>({ open: view.openRows }, JSON.parse), reset = feed.drain().find(record => record.type === 'reset');
      feed.close(); assert.ok(reset);
      return reset;
    },
    async snapshot() { s.state(); return s.reset(); },
    async items(): Promise<Item[]> {
      const rows = await store.items(), entries = new Map((await store.entries(rows.flatMap(row => Array.from({ length: (row.until ?? row.entry) - row.entry + 1 }, (_, index) => row.entry + index).concat(row.text ?? [])))).map(entry => [Number(entry.id), entry]));
      const seqOf = (row: { entry: number; call?: string }) => view.inputSeq(row.call === undefined ? { type: 'entry', entry: row.entry } : { type: 'post', call: row.call });
      const answer = view.items().map((fact, seq): Item => {
        const item = live.get(seq), base = { seq, revision: 0, at: fact.at, final: fact.final, topic: fact.topic };
        if (item) return item;
        switch (fact.kind) {
          case 'notify': return { ...base, kind: 'notify', level: 'info', text: { text: '', cut: 0 } };
          case 'command': return { ...base, kind: 'command', result: { type: 'compaction', state: { type: 'running' } } };
          default: return { ...base, final: true, kind: 'retopic', ranges: [], topic: A };
        }
      });
      for await (const item of view.newestMessages()) answer[item.seq] = item;
      for (const row of rows) {
        const seq = seqOf(row), target = row.reply && rows.find(other => other.entry === row.reply?.entry && other.part === row.reply.part), reply = target && seqOf(target);
        if (seq === undefined || live.has(seq) || answer[seq].kind === 'assistant') continue;
        answer[seq] = itemOf(row, { seq, revision: 0, root, entries, continues: false, final: () => true, reply: target && reply !== undefined ? { seq: reply, row: target } : undefined,
          images: (_, content) => typeof content === 'string' ? [] : content.flatMap(block => block.type === 'image' ? [{ id: '', revision: 0, mimeType: '', bytes: 0 }] : []),
          target: id => { const post = postMessage(topics, id); return post && { type: 'topic', topic: post.topic }; } });
      }
      return answer;
    },
  };
  await s.load();
  return s;
}
type Session = Awaited<ReturnType<typeof session>>;
function agentState(dir: string) {
  const { topics, merged, first, children, ...common } = stateIdle(dir);
  return { ...common, view: { type: 'subagent' as const, id: 'child', path: [] } };
}
const refsOf = (rows: readonly WireRow[]): Ref[] => [...new Map(rows.flatMap(row => row.kind === 'run' ? row.parts.flatMap(part => part.type === 'ref' ? [[refKey(part.ref), part.ref] as const] : []) : [])).values()];
async function runItems(view: View, rows: readonly WireRow[]): Promise<FullItem[]> {
  const details = await view.iterateRuns(view.epoch, refsOf(rows));
  assert.equal(details.type, 'details');
  const items: FullItem[] = [];
  for (const group of details.groups) for await (const item of group.items) items.push(item);
  return items;
}
async function rowSources(view: View, rows: readonly WireRow[]) {
  const sources = rows.flatMap(row => 'item' in row ? [row.item] : row.kind === 'run' ? row.parts.flatMap(part => part.type === 'step' ? [part.step.source.seq] : []) : []);
  return [...new Set([...sources, ...(await runItems(view, rows)).map(item => item.seq)])].sort((a, b) => a - b);
}
const listOf = (reset: Extract<RowFeedRecord, { type: 'reset' }>, topic: TopicId) => reset.lists.find(list => list.scope.type === 'topic' && list.scope.topic === topic)?.rows ?? [];
const scope = (topic: TopicId) => ({ type: 'topic' as const, topic });
const textRows = (rows: readonly WireRow[]) => rows.flatMap(row => row.kind === 'user' || row.kind === 'text' ? [row.text] : []);

function applyFeed(model: ReturnType<typeof createRowModel>, records: readonly RowFeedRecord[]) {
  for (const record of records) if (record.type === 'reset' || record.type === 'rows' || record.type === 'text' || record.type === 'threads' || record.type === 'work' || record.type === 'resume') applyRows(model, record);
}
async function compareWindows(s: Session, scopes: readonly TopicId[] = [A, B, C]) {
  const { view, topics } = s, feed = await s.feed();
  try {
    const items = await s.items(), facts = view.items(), heads = new Map<number, number>(), full = new Map<TopicId, WireRow[]>(), topicAt = (seq: number) => facts[seq]?.topic;
    for (const topic of scopes) {
      const { change } = await view.rowsPage(scope(topic), items.length);
      full.set(topic, change.rows);
      const details = await view.iterateRuns(view.epoch, refsOf(change.rows).filter(ref => ref.part === undefined)); assert.equal(details.type, 'details');
      for (const group of details.groups) for await (const item of group.items) heads.set(item.seq, group.ref.seq);
    }
    const head = (seq: number) => heads.get(seq) ?? seq;
    for (const topic of scopes) for (let before = 0; before <= items.length + 1; before++) {
      const selection = parseRootSelection(topic); assert.ok(selection);
      const { epoch, from, more, change } = await view.rowsPage(scope(topic), before), end = head(before), expected = referenceWindow(items, topicAt, topics, end, selection), message = `${topic}, before ${before}`;
      assert.deepEqual([epoch, from, more], [view.epoch, head(expected.from), expected.more], message);
      const joined = [...(full.get(topic) ?? []).filter(row => row.seq < change.from || change.to !== undefined && row.seq >= change.to), ...change.rows];
      const messages = expected.visible.flatMap(item => item.kind === 'user' ? [[item.seq, item.text]]
        : item.kind === 'assistant' ? item.blocks.flatMap(block => block.type === 'text' && block.text.trim() ? [[item.seq, block.text]] : []) : []);
      const visible = joined.flatMap(row => (row.kind === 'user' || row.kind === 'text') && row.item >= expected.from && row.item < end ? [[row.item, row.text]] : []).sort((a, b) => Number(a[0]) - Number(b[0]));
      assert.deepEqual(visible, messages, message);
      const context = new Set(expected.items.map(item => item.seq));
      assert.deepEqual((await rowSources(view, joined)).filter(seq => seq >= expected.from && seq < end && !context.has(seq)), [], message);
    }
  } finally { feed.close(); }
}
// The rows of a new load are those of the live view.
async function sameAsNewLoad(s: Session) {
  const strip = (reset: Extract<RowFeedRecord, { type: 'reset' }>) => JSON.parse(JSON.stringify(reset.lists), (key, value) => key === 'revision' ? undefined : value);
  const live = strip(await s.snapshot());
  await s.load();
  assert.deepEqual(strip(await s.snapshot()), live);
}

test('a stored session loads and an answer with a tool and a post streams after it', async t => {
  t.mock.method(Date, 'now', () => 6);
  const s = await session(t, {}, ...made(A), user(1, A, 'Stored'), piDraft(calls(2, call('old', 'read', { path: 'a' }))), piDraft(result('old', 'Read a', 3)), piDraft(assistant('Stored output', 4)));
  assert.deepEqual(s.view.items().map(item => item.kind), ['user', 'assistant', 'assistant']);
  const feed = await s.feed(), model = createRowModel(), apply = () => { applyFeed(model, feed.drain()); return model.scopes.get(A)?.list.rows ?? []; };
  assert.deepEqual(textRows(apply()), ['Stored']);
  await s.add(user(5, A, 'Next'));
  s.state({ turn: { since: 5, from: s.view.items().length - 1, topics: [A] } });
  const args = { topic: A, message: 'Hel' }, message = calls(6, call('new', 'read', { path: 'b' }), call('post', 'post_message', args));
  s.stream(message, 'start'); s.view.completeToolCall('post');
  assert.deepEqual(textRows(apply()), ['Stored', 'Next', 'Hel']);
  args.message = 'Hello'; s.stream(message, 'update');
  await s.end(message);
  s.view.toolRunning('new', 6);
  s.view.toolDone('new', [{ type: 'text', text: 'Read b' }], false, 8); await s.add(piDraft(result('new', 'Read b', 8)));
  await s.add(posted('post', A, s.view.postAt('post') ?? 0)); s.view.toolDone('post', [], false, 9); await s.add(piDraft(result('post', '', 9, false, 'post_message')));
  await s.end(assistant('Output', 10)); s.state();
  assert.deepEqual(textRows(apply()), ['Stored', 'Next', 'Hello']);
  assert.match(JSON.stringify(await runItems(s.view, apply())), /Read a.*Stored output.*Read b.*Output/);
  assert.deepEqual(apply(), listOf(await s.reset(), A), 'the followed rows are those of a new page');
  await sameAsNewLoad(s);
});

for (const seed of [21, 94, 212]) test(`scoped windows agree with the batch projection after seeded topic edits, seed ${seed}`, async t => {
  const ids = [A, B, C], s = await session(t, {}, ...made(...ids)), check = () => compareWindows(s, ids);
  await s.add(report(1, C, 'steer'));
  await s.add(edit(C, { type: 'dropped' })); await check();
  await s.add(user(2, A)); const second = (await s.add(user(2, C))).ids[0]; await check();
  await s.add(edit(C, { type: 'made' })); await check();
  await s.add(moved(second, B)); await check();
  const pick = seededPicker(seed), users: number[] = [];
  let clock = 99; t.mock.method(Date, 'now', () => clock);
  for (let i = 0; i < 36; i++) {
    const id = ids[pick(3)], at = clock = 100 + i;
    if (i % 12 === 11) await s.load();
    switch (pick(9)) {
      case 0: await s.add(edit(id, { type: 'name', name: `Renamed ${i}`, by: 'user' })); break;
      case 1: await s.add(edit(id, { type: 'archive', archived: !!pick(2) })); break;
      case 2: if (users.length) await s.add(moved(users[pick(users.length)], id)); break;
      case 3:
        s.view.command({ type: 'compaction', state: { type: 'running' } }, id);
        if (pick(2)) s.view.command({ type: 'compaction', state: { type: 'failed', message: 'Failed' } }); else await s.add(compactionDraft('Saved', at));
        break;
      case 4: {
        const late = `late-${i}`, args = { topic: ids[pick(3)], message: '' }, reply = calls(at, call(late, 'post_message', args));
        s.stream(reply, 'start'); await check();
        args.message = 'Reply'; s.stream(reply, 'update'); await check();
        await s.end(reply, pick(2) ? 'first' : 'last');
        const isError = !!pick(2);
        if (!isError) {
          const target = ids[pick(3)];
          await s.add(posted(late, target, at)); await check();
          await s.add(annotated(late, at, question([0, 5])));
          await s.add(edit(target, { type: 'archive', archived: true })); await check();
          await s.add(edit(target, { type: 'archive', archived: false })); await check();
        }
        await s.add(piDraft(result(late, '', at + 1, isError, 'post_message')));
        break;
      }
      case 5: await s.add(report(at, id, 'steer')); break;
      default: users.push(...(await s.add(user(at, id, pick(2) ? 'Question' : ''))).ids); await s.end(assistant('Output', at + 1000));
    }
    await check();
  }
  await s.add(edit(A, { type: 'merge', into: B })); await check();
  await s.add(edit(B, { type: 'merge', into: C })); await check();
  await sameAsNewLoad(s); await check();
});

async function followed(s: Session) {
  const feed = await s.feed(), model = createRowModel();
  return Object.assign(feed, { model, rows(topic?: TopicId) { applyFeed(model, feed.drain()); return model.scopes.get(topic ?? 'agent')?.list.rows ?? []; } });
}
const stored = (count: number, topic: TopicId, from = 0) => Array.from({ length: count }, (_, index) => user(from + index, topic));
const range = (from: number, end: number, topic = '') => Array.from({ length: end - from }, (_, index) => `Question ${from + index}${topic}`);
const own = (page: { change: { rows: WireRow[] }; from: number }, before: number) => textRows(page.change.rows.filter(row => row.seq >= page.from && row.seq < before));

test('the first load reads only the bodies of the first windows and the Inbox, not those of folded work', async t => {
  const s = await session(t, {}, ...made(A, B), user(1, B, 'Only in B'), ...stored(300, A, 2), piDraft(thinking('Last work', 400)));
  const rows = await s.store.items(), first = rows.filter(row => row.kind === 'user');
  await s.feed();
  const asked = [...s.store.asked];
  assert.equal(new Set(asked).size, asked.length, 'no entry is read twice');
  assert.deepEqual(asked.toSorted((a, b) => a - b), [first[0], ...first.slice(-100)].map(row => row.entry));
  assert.deepEqual(textRows((await s.reset()).threads.find(thread => thread.topic === B)?.rows ?? []), ['Only in B']);
});

test('a page that waits for bodies is refused when the epoch changes, and a new page follows the new epoch', async t => {
  const s = await session(t, {}, ...made(A), ...stored(250, A)), feed = await s.feed(), before = (await s.reset()).lists[0].from, asked = s.store.asked.length, rows = await s.store.items();
  const release = s.store.hold(), page = s.view.rowsPage(scope(A), before), refused = assert.rejects(page, /The row feed is not open/);
  await new Promise(setImmediate);
  assert.ok(s.store.asked.length > asked, 'the page waits for the store');
  const load = s.view.load(s.store, rows, 'session'), epoch = s.view.epoch, open = s.reset();
  release();
  await Promise.all([load, refused]);
  assert.equal((await open).epoch, epoch);
  assert.deepEqual(feed.drain().flatMap(record => record.type === 'reset' ? [record.epoch] : []).at(-1), epoch);
  assert.deepEqual(own(await s.view.rowsPage(scope(A), before), before), range(50, 150));
});

for (const root of [true, false]) test(`a page that waits for bodies keeps the answer that streams meanwhile (${root ? 'root' : 'subagent'})`, async t => {
  const s = await session(t, { root }, ...root ? made(A) : [], ...stored(250, A)), feed = await followed(s), topic = root ? A : undefined;
  feed.rows();
  await s.add(user(300, A, 'Live question'));
  s.state({ turn: { since: 300, from: s.view.items().length - 1, topics: root ? [A] : undefined } });
  const say = (text: string) => root ? [call('post', 'post_message', { topic: A, message: text })] : [{ type: 'text' as const, text }];
  const message = calls(301, ...say('One')), before = 150;
  s.stream(message, 'start'); s.view.completeToolCall('post');
  const release = s.store.hold(), page = s.view.rowsPage(topic ? scope(topic) : { type: 'agent' }, before);
  await new Promise(setImmediate);
  message.content = say('One two'); s.stream(message, 'update'); s.view.seenChanged();
  assert.deepEqual(textRows(feed.rows(topic)).slice(-2), ['Live question', 'One two']);
  message.content = say('One two three'); s.stream(message, 'update');
  release();
  assert.deepEqual(own(await page, before), range(50, 150));
  assert.deepEqual(textRows(feed.rows(topic)).slice(-2), ['Live question', 'One two three']);
  message.stopReason = root ? 'toolUse' : 'stop'; await s.end(message);
  if (root) { await s.add(posted('post', A, 301)); await s.add(piDraft(result('post', '', 302, false, 'post_message'))); }
  s.state();
  assert.deepEqual(textRows(feed.rows(topic)).slice(-2), ['Live question', 'One two three']);
  const reset = (await s.reset()).lists[0];
  assert.deepEqual(feed.rows(topic).filter(row => row.seq >= reset.from), reset.rows);
});

test('a move of a cold message corrects the followed page and both topics', async t => {
  const s = await session(t, { metrics: true }, ...made(A, B), ...stored(130, B), ...stored(250, A, 200)), feed = await followed(s), rows = await s.store.items();
  feed.rows();
  for (const at of [205, 320, 449]) {
    await s.add(...stored(450, A, 1000 * at));
    const row = rows.find(row => row.at === at); assert.ok(row);
    const seq = s.view.inputSeq({ type: 'entry', entry: row.entry }); assert.ok(seq !== undefined);
    await s.view.prepareMove(seq); await s.add(...stored(600, A, 1000 * at + 450)); // more bodies than stay in memory
    feed.drain(); await s.add(moved(row.entry, B));
    assert.deepEqual(feed.drain().flatMap(record => record.type === 'rows' && record.moved ? [record.moved] : []), [{ from: A, to: B, seq }]);
    assert.deepEqual(s.view.messageAt(seq), { type: 'entry', entry: row.entry, at, topic: B });
    const page = await s.view.rowsPage(scope(B), seq + 1);
    assert.equal(own(page, seq + 1).at(-1), 'Question ' + at);
    assert.ok(!own(await s.view.rowsPage(scope(A), seq + 2), seq + 2).includes('Question ' + at));
  }
  assert.deepEqual(s.view.metrics?.rowMoves, { corrected: 3, reopened: 0 });
});

test('a merge names its target in cold work and reads no body for it', async t => {
  const s = await session(t, {}, ...made(A, B, C), user(1, A), piDraft(calls(2, call('one', 'read'), call('post', 'post_message', { topic: B, message: 'Said in B' }))), piDraft(result('one', 'Read', 3)), posted('post', B, 3), piDraft(result('post', '', 4, false, 'post_message')), piDraft(assistant('Output', 5)), ...stored(210, A, 10));
  await s.feed();
  const count = s.store.asked.length;
  await s.add(edit(B, { type: 'merge', into: C }));
  assert.equal(s.store.asked.length, count);
  await compareWindows(s);
  const page = await s.view.rowsPage(scope(C), 9), posts = (await runItems(s.view, page.change.rows)).flatMap(item => item.kind === 'assistant' ? item.blocks.flatMap(block => block.type === 'tool' && block.post ? [block.post] : []) : []);
  assert.deepEqual(textRows(page.change.rows), ['Said in B']);
  assert.deepEqual(posts, [{ type: 'topic', topic: C }]);
  assert.match(JSON.stringify(page.change.rows), /cccccccc/); assert.doesNotMatch(JSON.stringify(page.change.rows), /bbbbbbbb/);
  await sameAsNewLoad(s);
});

test('an archived topic that comes back shows its cold preview', async t => {
  const s = await session(t, {}, ...made(A, B), user(1, A, 'Old in A'), edit(A, { type: 'archive', archived: true }), ...stored(220, B, 10)), feed = await followed(s);
  feed.rows();
  assert.equal(feed.model.threads.has(A), false);
  await s.add(edit(A, { type: 'archive', archived: false })); s.state();
  await s.view.recentTopicMessages(A, 3);
  feed.rows();
  assert.deepEqual(textRows(feed.model.threads.get(A)?.rows ?? []), ['Old in A']);
  assert.deepEqual(textRows((await s.reset()).threads.find(thread => thread.topic === A)?.rows ?? []), ['Old in A']);
});

test('bodies above the window are dropped and a page reads them again', async t => {
  const s = await session(t, { metrics: true }, ...made(A)), feed = await followed(s);
  for (let at = 0; at < 1000; at += 100) { await s.add(...stored(100, A, at)); feed.rows(); }
  const bodies = s.view.metrics?.bodies ?? Infinity;
  assert.ok(bodies < 850, `${bodies} bodies are in memory`);
  assert.equal(s.store.asked.length, 0);
  assert.deepEqual(own(await s.view.rowsPage(scope(A), 250), 250), range(150, 250));
  assert.ok(s.store.asked.length > 0);
  const messages: string[] = [];
  for await (const item of s.view.newestMessages()) if (item.kind === 'user') messages.push(item.text);
  assert.deepEqual(messages, range(0, 1000).toReversed());
});

test('a load during a turn keeps the answer that streams, and its entry adds no second item', async t => {
  t.mock.method(Date, 'now', () => 3);
  for (const root of [true, false]) {
    const s = await session(t, { root }, ...root ? made(A) : [], user(1, A)), feed = await followed(s), topic = root ? A : undefined;
    s.state({ turn: { since: 1, from: 0, topics: root ? [A] : undefined } });
    const message = calls(2, { type: 'text', text: 'Say' }, call('post', 'post_message', { topic: A, message: 'Partial' }), call('tool', 'read'));
    s.stream(message, 'start'); s.view.completeToolCall('post'); s.view.command({ type: 'compaction', state: { type: 'running' } }, topic); s.view.notify('Remember', 'info', topic);
    await s.load();
    s.state({ turn: { since: 1, from: s.view.openTurn()?.from ?? -1, topics: root ? [A] : undefined } });
    assert.deepEqual(s.view.openTurn(), { from: 0, since: 1 });
    message.content[1] = call('post', 'post_message', { topic: A, message: 'Partial and more' }); s.stream(message, 'update');
    assert.deepEqual(textRows(feed.rows(topic)).filter(text => text !== 'Question 1'), root ? ['Partial'] : ['Say']);
    await s.end(message, 'last');
    s.view.toolRunning('tool', 2); await s.load();
    s.state({ turn: { since: 1, from: 0, topics: root ? [A] : undefined } });
    await s.add(piDraft(result('tool', 'Read', 3)));
    if (root) await s.add(posted('post', A, 3));
    await s.add(piDraft(result('post', '', 4, false, 'post_message')), compactionDraft('Saved', 5)); await s.end(assistant('Done', 6)); s.state();
    assert.deepEqual(s.view.items().filter(item => item.kind !== 'retopic').map(item => item.kind).toSorted(), ['assistant', 'assistant', 'notify', 'summary', 'user', ...root ? ['assistant'] : []].toSorted());
    assert.deepEqual(textRows(feed.rows(topic)), root ? ['Question 1', 'Partial and more'] : ['Question 1', 'Say', 'Done']);
    assert.match(JSON.stringify(await runItems(s.view, feed.rows(topic))), /Read/);
  }
});

test('the last load or clear() wins over a load that still waits', async t => {
  const s = await session(t, {}, ...made(A), user(1, A)), other = await storeFixture(t, ...made(B), user(2, B, 'Other session'));
  const feed = await s.feed(), rows = [await s.store.items(), await other.items()], release = s.store.hold(), waits = s.view.load(s.store, rows[0], 'session');
  await s.view.load(other, rows[1], 'other');
  release(); await waits;
  assert.deepEqual(s.view.items().map(item => item.at), [2]);
  assert.equal(feed.drain().filter(record => record.type === 'reset').at(-1)?.epoch, s.view.epoch);
  const hold = other.hold(), again = s.view.load(other, rows[1], 'other');
  s.view.clear(); hold(); await again;
  assert.deepEqual([s.view.items(), (await s.reset()).lists.flatMap(list => list.rows)], [[], []]);
});

const shown = async (s: Session, topic: TopicId) => textRows(listOf(await s.snapshot(), topic));
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const fresh = (items: readonly object[]) => plain(items).map(item => ({ ...item, revision: 0 }));
// Each item that the page can show: the counted messages and the work in the loaded runs.
async function pageItems(s: Session, topic?: TopicId): Promise<FullItem[]> {
  s.state();
  const reset = await s.reset(), items = new Map((await runItems(s.view, topic ? listOf(reset, topic) : reset.lists[0].rows)).map(item => [item.seq, item]));
  return [...items.values()].sort((a, b) => a.seq - b.seq);
}
const done = async (s: Session, id: string, text: string, at: number, isError = false, name = 'read') => {
  s.view.toolDone(id, [{ type: 'text', text }], isError, at); await s.add(piDraft(result(id, text, at, isError, name)));
};
const activity = (s: Session) => [...s.view.topicActivity()];

test('clean scoped windows do not inspect an unrelated archived row', async t => {
  const s = await session(t, {}, ...made(A), edit(A, { type: 'archive', archived: true }), ...made(B), user(1, A), user(2, B), user(3, B));
  await s.feed();
  const sentinel = s.view.items()[0], { kind } = sentinel;
  let reads = 0;
  Object.defineProperty(sentinel, 'kind', { get: () => { reads++; return kind; } });
  await s.view.rowsPage(scope(B), 3); await s.view.rowsPage(scope(B), 2);
  assert.equal(reads, 0, 'clean newest and older windows must not read the archived sentinel');
});

test('rank queries skip wide prefixes and archived gaps, including after a move', async t => {
  for (const hidden of [32, 2048]) {
    const metrics = { nodes: 0, members: 0, contexts: 0, steps: 0, entryReads: 0 };
    const aliases = Array.from({ length: 3 + Math.floor(hidden / 64) }, (_, index) => topicId((index + 0x1000).toString(16).padStart(8, '0')));
    const s = await session(t, { historyMetrics: metrics, verifyRows: false }, ...made(A, B), edit(A, { type: 'archive', archived: true }), ...made(...aliases), user(1, A),
      ...Array.from({ length: hidden }, () => custom({}, 1)), ...stored(50, aliases[0], 2), ...stored(hidden, A, 1000), ...stored(52, aliases[0], 52),
      ...aliases.map((id, index) => edit(id, { type: 'merge', into: aliases[index + 1] ?? B })));
    await s.feed();
    let sentinelReads = 0;
    const sentinel = s.view.items()[1], { kind } = sentinel;
    Object.defineProperty(sentinel, 'kind', { get: () => { sentinelReads++; return kind; } });
    const check = async (before: number) => {
      Object.assign(metrics, { nodes: 0, members: 0, contexts: 0, steps: 0, entryReads: 0 });
      const page = await s.view.rowsPage(scope(B), before), height = Math.ceil(Math.log2(before + 2));
      assert.equal(page.change.rows.filter(row => row.kind === 'user' && row.seq < before).length, 100);
      assert.deepEqual([sentinelReads, metrics.steps, metrics.members, metrics.contexts], [0, 0, 0, 0]);
      assert.ok(metrics.nodes <= 2 * (16 * height * height + 200), `${metrics.nodes} ordered nodes for ${before} rows`);
      assert.ok(metrics.entryReads <= 2 * (4 * height * height + 200 + 2 * page.change.rows.length * height), `${metrics.entryReads} cached entry reads for ${before} rows`);
    };
    await check(s.view.items().length - 1);
    await s.add(user(103, A));
    await check(s.view.items().length);
    s.stream(assistant('first'), 'start');
    const { steps } = metrics;
    s.stream(assistant('first plus suffix'), 'update'); s.view.seenChanged();
    assert.equal(metrics.steps, steps);
  }
});

test('a body that cannot be read refuses its page, and the transcript goes on', async t => {
  const s = await session(t, {}, ...made(A), user(1, A, [{ type: 'image', data: 'eA==', mimeType: 'image/png' }]), ...stored(150, A, 2));
  await s.feed();
  const reading = t.mock.method(s.store, 'entries', async () => { throw Error('The disk is gone'); });
  await assert.rejects(s.view.rowsPage(scope(A), 20), /disk is gone/);
  await s.add(user(200, A, 'After failure'));
  assert.equal((await shown(s, A)).at(-1), 'After failure');
  reading.mock.restore();
  const [first] = (await s.view.rowsPage(scope(A), 20)).change.rows; assert.ok(first.kind === 'user');
  assert.equal(first.images.length, 1);
});

test('a load of another session switches the epoch, the topics and the history together', async t => {
  const s = await session(t, {}, ...made(A), user(1, A, 'Old session')), other = await storeFixture(t, ...made(B), user(1, B, 'New session'));
  const before = s.view.epoch;
  await compareWindows(s, [A, B]);
  s.view.clear();
  await s.view.load(other, await other.items(), 'other');
  assert.notEqual(s.view.epoch, before);
  await s.feed();
  const reset = await s.reset(), resumed = await captureFeed<RowFeedRecord, { epoch: string; version: number }>({ open: s.view.openRows }, JSON.parse, { epoch: reset.epoch, version: reset.version });
  t.after(resumed.close);
  assert.equal(reset.epoch, s.view.epoch);
  assert.deepEqual(resumed.drain().find(row => row.type === 'resume' || row.type === 'reset'), { type: 'resume', epoch: reset.epoch, version: reset.version });
});

test('history comes from the whole transcript and omits consecutive duplicates', async t => {
  const s = await session(t, { root: false }, ...Array.from({ length: 111 }, (_, i) => [user(2 * i + 1, undefined, i === 110 ? ' prompt 109 ' : `prompt ${i}`), piDraft(assistant(`answer ${i}`, 2 * i + 2))]).flat());
  const { entries } = await s.view.historyEntries();
  assert.deepEqual([entries.length, entries[0], entries.at(-1)], [100, 'prompt 109', 'prompt 10']);
  assert.equal(await s.view.lastAssistantText(), 'answer 110');
});

test('run details resolve final agent and notice items and reject a stale revision', async t => {
  const s = await session(t, {}, ...made(A), user(1, A)), { items } = await s.add(report(1000, A, 'steer'), custom({}, 1100, 'note', 'Remember'));
  assert.deepEqual(items.map(item => item.kind), ['agent', 'notice']);
  const refs = items.map(({ seq }) => ({ seq, revision: 1 })), answer = await s.view.iterateRuns(s.view.epoch, refs);
  assert.equal(answer.type, 'details');
  const steps: unknown[] = [];
  for (const group of answer.groups) for await (const item of group.items) steps.push([group.ref, group.current(), stepsForItem(item).map(step => step.kind)]);
  assert.deepEqual(steps, [[refs[0], true, ['agent']], [refs[1], true, ['notice']]]);
  assert.equal((await s.view.iterateRuns(s.view.epoch, [{ ...refs[0], revision: 2 }])).type, 'stale');
});

test('counted wide rows set the cut but do not trim an own reply', async t => {
  const s = await session(t, {}, ...made(A, B), user(1, A));
  await s.post('post', B, 'A question', 2);
  await s.add(user(3, undefined, ' '), user(4, undefined, [{ type: 'image', data: 'eA==', mimeType: 'image/png' }]), ...Array.from({ length: 99 }, (_, i) => user(i + 5)));
  for (let i = 0; i < 50; i++) s.view.notify('Discarded wide stretch', 'info');
  await s.add(annotated('post', 500, question([0, 10])));
  const atReply = s.view.items().length;
  await s.add(user(501, B)); await s.feed();
  const page = await s.view.rowsPage(scope(B), atReply + 1);
  assert.ok(page.change.rows.some(row => row.kind === 'user' && row.item === atReply));
  assert.deepEqual([page.from, page.more], [atReply - 1, true]);
  await compareWindows(s, [A, B]);
  await s.add(posted('post', A, 2));
  await compareWindows(s, [A, B]);
});

test('a non-primary topic pages past a gap of counted wide rows', async t => {
  const s = await session(t, {}, ...made(A, B), user(1, A));
  await s.post('post', B, 'Older', 2);
  await s.add(...Array.from({ length: 102 }, (_, i) => user(4 + i)), annotated('post', 106, question([0, 5])));
  const before = s.view.items().length;
  await s.add(user(107, B, 'Newer')); await s.feed();
  const page = await s.view.rowsPage(scope(B), before);
  assert.ok(page.change.rows.some(row => row.kind === 'text' && row.text === 'Older' && row.annotations.length === 1));
  assert.deepEqual({ from: page.from, more: page.more }, { from: 2, more: true });
});

test('a later post can move the start past the first selected tail', async t => {
  const s = await session(t, {}, ...made(A, B), user(1, A));
  await s.add(posted('script/2', A, 2, 'Message 2')); await s.end(assistant('First tail', 3));
  for (const at of [4, 6]) {
    await s.add(posted(`script/${at}`, B, at, `Message ${at}`)); await compareWindows(s, [A, B]);
    await s.end(assistant('Next tail', at + 1)); await compareWindows(s, [A, B]);
  }
  await s.feed();
  const page = await s.view.rowsPage(scope(B), 8);
  assert.equal(page.from, 5);
  assert.ok(textRows(page.change.rows).includes('Message 6'));
});

test('a topic-first post grows while pi parses its message string', async t => {
  const s = await session(t, {}, ...made(A), user(1, A)), parser = new ToolCallArgumentsStream();
  const post = call('stream', 'post_message', parser.append('{"topic":"aaaaaaaa')), message = assistant([post]);
  s.stream(message, 'start');
  post.arguments = parser.append('","mess'); s.stream(message, 'update');
  assert.deepEqual(Object.keys(post.arguments), ['topic']);
  assert.deepEqual(await shown(s, A), ['Question 1']);
  for (const [delta, text] of [['age":"Hello', 'Hello'], [' world', 'Hello world']]) {
    post.arguments = parser.append(delta); s.stream(message, 'update');
    assert.deepEqual(await shown(s, A), ['Question 1', text]);
    assert.equal(activity(s).length, 1);
  }
  await compareWindows(s, [A]);
});

for (const partial of ['', 'Work', 'Old']) test(`unfinished post destination ${JSON.stringify(partial)} is not placed`, async t => {
  const s = await session(t, {}, ...made(A), edit(A, { type: 'name', name: 'Old', by: 'user' }), edit(A, { type: 'name', name: 'Work', by: 'user' }), user(1, A));
  const args = { message: 'Already written', topic: partial }, message = calls(3, call('post', 'post_message', args));
  s.stream(message, 'start');
  assert.deepEqual(await shown(s, A), ['Question 1'], 'an unfinished destination makes no post row');
  args.topic = A; s.stream(message, 'update');
  assert.deepEqual(await shown(s, A), ['Question 1'], 'a matching partial id does not place a post');
  s.view.completeToolCall('post'); s.stream(message, 'update');
  assert.deepEqual(await shown(s, A), ['Question 1', 'Already written']);
  args.message = 'Already written and delivered'; s.stream(message, 'update'); await s.end(message);
  await s.add(posted('post', A, s.view.postAt('post') ?? 0)); await done(s, 'post', 'Posted', 5, false, 'post_message');
  assert.deepEqual(await shown(s, A), ['Question 1', 'Already written and delivered']);
  await sameAsNewLoad(s); await compareWindows(s, [A]);
});

test('posts to a new name and a known topic have equal placement live and after a load', async t => {
  t.mock.method(Date, 'now', () => 3);
  const s = await session(t, {}, ...made(A), user(1, A)), message = calls(3, call('new', 'post_message', { topic: 'New subject', message: 'First post' }), call('known', 'post_message', { topic: A, message: 'Second post' }));
  s.stream(message, 'start'); await s.end(message);
  await s.add(...made(B), posted('new', B, 3, 'First post')); await done(s, 'new', 'Posted', 5, false, 'post_message');
  await s.add(posted('known', A, 3, 'Second post')); await done(s, 'known', 'Posted', 7, false, 'post_message');
  const check = async () => { assert.deepEqual([await shown(s, A), await shown(s, B)], [['Question 1', 'Second post'], ['First post']]); await compareWindows(s, [A, B]); };
  await check(); await s.load(); await check();
});

test('an unchanged placed post is not sent again while another block streams', async t => {
  const s = await session(t, {}, ...made(A, B), user(0, A), user(1, B)), feed = await s.feed(), args = { topic: A, message: 'A long post' }, path = { path: '' };
  s.state({ turn: { since: 2, from: 2, topics: [A, B] } });
  const message = calls(2, call('post', 'post_message', args), call('next', 'read', path));
  const posts = () => { s.view.seenChanged(); return feed.drain().flatMap(record => record.type === 'rows' ? record.changes.flatMap(change => change.rows.flatMap(row => row.kind === 'text' && row.post ? [row] : [])) : []); };
  s.stream(message, 'start');
  const [post] = posts(); assert.ok(post);
  for (path.path of ['s', 'some', 'some/path']) { s.stream(message, 'update'); assert.deepEqual(posts(), [], 'an unchanged post is not sent again'); }
  for (const suffix of ['x'.repeat(10000), ' more', ' text']) {
    args.message += suffix; s.stream(message, 'update'); s.view.seenChanged();
    const records = feed.drain();
    assert.deepEqual(records.flatMap(row => row.type === 'text' && row.key === post.key ? [row.suffix] : []), [suffix]);
    assert.ok(records.every(row => row.type !== 'rows' || row.changes.every(change => change.rows.every(row => row.key !== post.key))));
  }
  await s.add(posted('post', B, 3));
  s.view.toolDone('post', [{ type: 'text', text: 'Posted' }], false, 3); feed.drain();
  path.path = 'some/path/finished'; s.stream(message, 'update');
  assert.deepEqual(posts(), [], 'a final unchanged post is not sent again');
  await s.end(message); await s.add(piDraft(result('post', 'Posted', 3, false, 'post_message')));
  s.view.toolDone('next', [], false, 4); await s.add(piDraft(result('next', '', 4)));
  assert.deepEqual([await shown(s, A), await shown(s, B)], [['Question 0'], ['Question 1', args.message]]);
});

test('root output and streamed posts update with their topic and load from successful calls only', async t => {
  t.mock.method(Date, 'now', () => 2);
  const s = await session(t, {}, ...made(A, B), user(1, A)), args = { topic: A, message: 'Hello' }, message = calls(2, { type: 'text', text: 'Output' }, call('post', 'post_message', args)), feed = await s.feed();
  s.view.completeToolCall('post'); s.stream(message, 'start');
  s.view.textTime(0, 'started', 2); s.view.textTime(0, 'ended', 3);
  assert.deepEqual(activity(s), [[A, 2]]);
  args.message = 'Hello world'; s.stream(message, 'update'); s.view.toolRunning('post', 3);
  assert.ok(feed.drain().some(row => row.type === 'text' && row.key === 't2.0' && row.suffix === ' world'));
  await s.end(message); await s.add(posted('post', A, 2)); await done(s, 'post', 'Posted', 5, false, 'post_message');
  assert.deepEqual(activity(s), []);
  const [output] = await pageItems(s, A); assert.ok(output.kind === 'assistant');
  assert.deepEqual(output.blocks.map(block => block.type === 'tool' ? block.post : [block.type, block.started, block.ended]), [['output', 2, 3], { type: 'topic', topic: A }]);
  assert.deepEqual(s.view.items().slice(1).map(item => [item.counted, item.final]), [[false, true], [true, true]]);
  const [ref] = refsOf(listOf(await s.snapshot(), A));
  await s.add(posted('post', B, 2));
  assert.equal((await s.view.iterateRuns(s.view.epoch, [ref])).type, 'stale');
  assert.deepEqual(s.view.messageAt(2), { type: 'post', call: 'post', at: 2, topic: B });
  for (const phase of ['live', 'loaded']) {
    if (phase === 'loaded') await s.load();
    const [item] = await pageItems(s, B); assert.ok(item.kind === 'assistant' && item.blocks[1].type === 'tool');
    assert.deepEqual([item.blocks[1].post, await shown(s, B)], [{ type: 'topic', topic: B }, ['Hello world']], phase);
  }
});

test('each streamed post starts its own activity after earlier thinking and user sends', async t => {
  let clock = 100; t.mock.method(Date, 'now', () => clock);
  const s = await session(t, {}, ...made(A, B), user(50, A), user(90, B)), message = assistant('Thinking first', 100);
  s.stream(message, 'start');
  for (const [id, topic, at] of [['first', A, 300], ['second', B, 400]] as const) {
    clock = at; s.view.completeToolCall(id); message.content.push(call(id, 'post_message', { topic, message: id })); s.stream(message, 'update'); s.view.seenChanged();
  }
  assert.deepEqual(activity(s), [[A, 300], [B, 400]]);
  message.stopReason = 'toolUse'; await s.end(message);
  for (const [id, topic] of [['first', A], ['second', B]] as const) { const at = s.view.postAt(id); assert.ok(at !== undefined); await s.add(posted(id, topic, at)); await done(s, id, 'Posted', clock, false, 'post_message'); }
  const times = () => s.view.items().flatMap(item => item.call !== undefined ? [[item.call, item.at]] : []);
  assert.deepEqual(times(), [['first', 300], ['second', 400]]);
  await s.load();
  assert.deepEqual(times(), [['first', 300], ['second', 400]]);
  assert.deepEqual([...s.view.newestPosts()], [[A, 300], [B, 400]]);
});

test('a post from inside another tool call loads where the live post sat, and a direct post keeps one row', async t => {
  let clock = 3; t.mock.method(Date, 'now', () => clock);
  const s = await session(t, {}, ...made(A), user(1, A)); await s.feed();
  await s.end(calls(2, call('script', 'codemode', { code: 'await tools.post_message(...)' })));
  s.view.notify('During the script', 'info'); clock = 4;
  const { items } = await s.add(posted('script/5', A, 4, 'From a script'));
  assert.deepEqual(items.map(item => item.kind === 'assistant' && item.post), [{ call: 'script/5' }]);
  await done(s, 'script', 'done', 5, false, 'codemode'); await s.end(assistant('After', 6));
  clock = 7; const direct = calls(7, call('direct', 'post_message', { topic: A, message: 'Direct' }));
  s.stream(direct, 'start'); await s.end(direct); await s.add(posted('direct', A, 7, 'Direct')); await done(s, 'direct', 'Posted', 8, false, 'post_message');
  const facts = () => s.view.items().map(({ kind, at, call }) => [kind, at, call]), live = facts();
  assert.deepEqual(live, [['user', 1, undefined], ['assistant', 2, undefined], ['notify', 3, undefined], ['assistant', 4, 'script/5'], ['assistant', 6, undefined], ['assistant', 7, undefined], ['assistant', 7, 'direct']]);
  assert.deepEqual(await shown(s, A), ['Question 1', 'From a script', 'Direct']);
  await s.load();
  assert.deepEqual([facts(), await shown(s, A)], [live, ['Question 1', 'From a script', 'Direct']]);
  assert.deepEqual([...s.view.newestPosts()], [[A, 7]]);
});

test('text timing edges keep assistant updates in their scheduled batch', async t => {
  const s = await session(t, { flushMs: 50 }, ...made(A), user(1, A)), message = assistant([]);
  s.state({ turn: { since: 1, from: 0, topics: [] } });
  const item = s.stream(message, 'start'); assert.ok(item?.kind === 'assistant');
  message.content = [{ type: 'text', text: 'Finished output' }]; s.stream(message, 'update');
  s.view.textTime(0, 'started', 100); s.view.textTime(0, 'ended', 200);
  assert.equal(item.blocks.length, 0);
  await s.end(message);
  assert.deepEqual([item.final, item.blocks[0].started, item.blocks[0].ended], [true, 100, 200]);
});

test('streamed post activity is published once by the scheduled batch, not by each delta', async t => {
  let changes = 0;
  const s = await session(t, { flushMs: 50, activityChanged: () => { changes++; } }, ...made(A)), args = { topic: A, message: '' }, message = assistant([]);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  s.stream(message, 'start'); s.view.completeToolCall('post'); message.content = [call('post', 'post_message', args)];
  for (args.message of ['one', 'one two', 'one two three']) s.stream(message, 'update');
  assert.deepEqual([changes, activity(s)], [0, []]);
  t.mock.timers.tick(50); assert.equal(changes, 1);
  args.message += ' four'; s.stream(message, 'update');
  t.mock.timers.tick(50); assert.equal(changes, 1);
});

test('an unresolved failed post keeps its plain name live and loaded', async t => {
  const s = await session(t, {}, ...made(A), user(1, A));
  await s.end(calls(2, call('bad', 'post_message', { topic: 'ffffffff', message: 'Not posted' }))); await done(s, 'bad', 'Unknown topic', 3, true, 'post_message');
  for (const phase of ['live', 'loaded']) {
    if (phase === 'loaded') await s.load();
    const [item] = await pageItems(s, A); assert.ok(item.kind === 'assistant' && item.blocks[0].type === 'tool' && item.blocks[0].state.type === 'done');
    assert.deepEqual([item.blocks[0].post, item.blocks[0].state.error], [{ type: 'name', name: 'ffffffff' }, true], phase);
  }
});

for (const aborted of [false, true]) test(`a${aborted ? 'n aborted' : ' failed'} post empties its streamed text and is absent after a load`, async t => {
  const s = await session(t, {}, ...made(A), user(1, A)), message = calls(2, call('bad', 'post_message', { topic: A, message: 'Partial' }));
  s.view.completeToolCall('bad'); s.stream(message, 'start');
  assert.deepEqual(await shown(s, A), ['Question 1', 'Partial']);
  if (aborted) { message.stopReason = 'aborted'; message.content = [call('bad', 'post_message')]; }
  await s.end(message);
  if (!aborted) await done(s, 'bad', 'Failed', 3, true, 'post_message');
  assert.deepEqual([s.view.items()[2].final, s.view.items()[2].counted, await shown(s, A)], [true, false, ['Question 1']]);
  if (aborted) { const [item] = await pageItems(s, A); assert.ok(item.kind === 'assistant' && item.blocks[0].type === 'tool'); assert.equal(item.blocks[0].post, undefined); }
  await s.load();
  assert.deepEqual(s.view.items().map(item => [item.call, item.counted]), [[undefined, true], [undefined, false]]);
});

test('Inbox history fills only older winners, including unread posts across the reset', async t => {
  const s = await session(t, { topicSeenAt: () => 3 }, ...made(A, B)), moving = (await s.add(user(1, A), user(2, B))).ids[1];
  await s.post('post-3', B, 'Post 3', 3); await s.post('post-4', A, 'Post 4', 4); await s.add(...stored(107, A, 5)); await s.post('post-112', A, 'Post 112', 112);
  const preview = (reset: Extract<RowFeedRecord, { type: 'reset' }>, topic: TopicId) => textRows(reset.threads.find(thread => thread.topic === topic)?.rows ?? []);
  const before = await s.snapshot();
  assert.ok(before.lists.some(list => list.more));
  assert.deepEqual(preview(before, B), ['Question 2', 'Post 3']); assert.ok(preview(before, A).includes('Post 4'));
  assert.deepEqual(s.view.unreadTopics().map(row => [row.topic, row.count]), [[A, 2]]);
  await s.add(moved(moving, A));
  const after = await s.snapshot();
  assert.deepEqual([preview(after, B), after.epoch], [['Post 3'], before.epoch]);
  await s.load(); assert.deepEqual(preview(await s.snapshot(), B), ['Post 3']);
});

test('a message move changes one user row and a load keeps the same projection', async t => {
  const s = await session(t, {}, ...made(A, B), user(7, A, 'first'), user(7, B, 'second')), history = async (selection: string) => (await s.view.historyEntries(selection)).entries;
  assert.deepEqual([await history(A), await history(B)], [['first'], ['second']]);
  const execution = { role: 'bashExecution' as const, timestamp: 8, command: 'unpaired', output: '', exitCode: 0, cancelled: false, truncated: false };
  await s.add(bashDraft(execution)); await s.add(bashDraft({ ...execution, command: 'owned', timestamp: 9 }, { topic: A, sendId: 'sent' }));
  const feed = await s.feed(), key = s.view.messageAt(0); assert.ok(key?.type === 'entry');
  await s.add(moved(key.entry, B));
  assert.deepEqual(feed.drain().flatMap(row => row.type === 'rows' && row.moved ? [row.moved] : []), [{ from: A, to: B, seq: 0 }]);
  const check = async () => {
    const rows = listOf(await s.snapshot(), B);
    assert.deepEqual(rows.flatMap(row => row.kind === 'user' ? [[row.text, row.topic]] : []), [['first', B], ['second', B]]);
    assert.deepEqual([await history(A), await history(B), await history('all')], [['!owned'], ['second', 'first'], ['!owned', '!unpaired', 'second', 'first']]);
    assert.deepEqual(s.view.items().flatMap(item => item.kind === 'bash' ? [item.topic] : []), [undefined, A]);
  };
  await check(); await s.load(); await check();
  await s.add(user(10, A, 'third'), edit(B, { type: 'merge', into: A }));
  assert.deepEqual(await history(A), ['third', '!owned', 'second', 'first']);
});

test('saved entries seal work and replace the running compaction with a digest', async t => {
  const s = await session(t, { root: false }, piDraft(thinking('First private body', 1))), { epoch } = s.view, feed = await s.feed();
  await s.end(thinking('Second private body', 2));
  s.view.command({ type: 'compaction', state: { type: 'running' } });
  await s.add(compactionDraft('Lead\n\nPrivate compaction body', 3));
  assert.doesNotMatch(JSON.stringify(await s.snapshot()), /private body|Private compaction body/);
  const items = await pageItems(s);
  assert.match(JSON.stringify(items), /First private body.*Second private body.*Private compaction body/);
  assert.deepEqual(s.view.items().map(item => [item.kind, item.at]), [['assistant', 1], ['assistant', 2], ['summary', 3]]);
  assert.equal(s.view.epoch, epoch); assert.equal(feed.drain().filter(row => row.type === 'reset').length, 1);
  await s.load(); assert.deepEqual(fresh(await pageItems(s)), fresh(items));
});

test('a range of 500 tools and a compaction body stay out of the row reset and history', async t => {
  const s = await session(t, { root: false });
  for (let index = 0; index < 500; index++) {
    const id = 'private-call-' + index;
    await s.end({ ...calls(index, call(id, 'private-tool', { path: 'private-arg' })) });
    const content = [{ type: 'text' as const, text: 'private-result' }, ...index === 499 ? [{ type: 'image' as const, data: png.toString('base64'), mimeType: 'image/png' }] : []];
    s.view.toolDone(id, content, false, index); await s.add(piDraft({ ...result(id, '', index), content }));
  }
  await s.add(compactionDraft('Lead\nprivate-summary', 500)); await s.feed();
  for (const phase of ['live', 'loaded']) {
    if (phase === 'loaded') await s.load();
    const reset = await s.snapshot(), rows = reset.lists[0].rows;
    assert.deepEqual([reset.through, refsOf(rows).map(ref => ref.seq)], [500, [0, 500]], phase);
    const interior = await s.view.rowsPage({ type: 'agent' }, 250);
    assert.ok(interior.change.rows.every(row => row.seq < 250));
    for (const record of [reset, await s.view.rowsPage({ type: 'agent' }, 501), interior]) assert.doesNotMatch(JSON.stringify(record), /private-(call|tool|arg|result|summary)|"blocks"/);
    const items = await runItems(s.view, rows), last = items[499]; assert.equal(items.length, 501);
    assert.match(JSON.stringify(last), /private-call-499.*private-tool.*private-arg.*private-result/);
    assert.ok(last.kind === 'assistant' && last.blocks[0].type === 'tool' && last.blocks[0].state.type === 'done');
    assert.deepEqual(last.blocks[0].state.result.images.map(({ width, height }) => [width, height]), [[1, 1]]);
    assert.equal(items[500].kind === 'summary' && items[500].text, 'Lead\nprivate-summary');
  }
});

test('settling seals a final suffix and a late parallel result seals its original owner', async t => {
  const s = await session(t, { root: false }); await s.feed();
  s.state({ turn: { since: 1, from: 0 } });
  await s.end(calls(1, call('left', 'read'), call('right', 'read')));
  await done(s, 'left', 'left result', 3); await s.end(assistant('This is a boundary.', 3));
  const rows = async () => (await s.reset()).lists[0].rows;
  assert.ok(refsOf(await rows()).every(ref => ref.seq !== 0));
  await done(s, 'right', 'right result', 4);
  const original = (await runItems(s.view, await rows())).find(item => item.seq === 0); assert.ok(original?.kind === 'assistant');
  assert.deepEqual(original.blocks.map(block => block.type === 'tool' && block.state.type === 'done' && block.state.result.text), ['left result', 'right result']);
  await s.end(thinking('final suffix', 6)); const last = s.view.items().length - 1;
  assert.ok(refsOf(await rows()).every(ref => ref.seq !== last));
  s.state();
  const reset = await s.reset(); assert.ok(refsOf(reset.lists[0].rows).some(ref => ref.seq === last));
});

test('a late result replaces a compact head inside the merged host range', async t => {
  const s = await session(t, { root: false }), feed = await followed(s); s.state({ turn: { since: 1, from: 0 } });
  await s.end(calls(1, call('late', 'read')));
  for (const text of ['First final', 'Second final']) await s.end(thinking(text, 2, 'toolUse'));
  await s.end(assistant('Boundary', 3));
  const prior = refsOf(feed.rows()); assert.ok(prior.some(ref => ref.seq === 2) && prior.every(ref => ref.seq !== 0));
  await done(s, 'late', 'Done', 4);
  const after = feed.rows(), updated = refsOf(after); assert.ok(updated.some(ref => ref.seq === 0) && updated.every(ref => ref.seq !== 2));
  assert.deepEqual((await runItems(s.view, after)).map(item => item.seq), [0, 1, 2]);
  assert.equal(feed.model.through, 3);
});

test('a failed tentative post does not seal the open suffix at its provisional boundary', async t => {
  const s = await session(t, {}, ...made(A), user(1, A)); s.state({ turn: { since: 1, from: 1, topics: [A] } });
  await s.end(thinking('Earlier ended work', 2, 'toolUse'));
  await s.end(calls(3, call('bad', 'post_message', { topic: A, message: 'Provisional' })));
  assert.ok((await s.reset()).lists[0].rows.some(row => row.kind === 'text' && row.post && !row.final));
  await done(s, 'bad', 'Failed to post', 4, true, 'post_message');
  assert.deepEqual(refsOf((await s.reset()).lists[0].rows), []);
  s.state();
  const replay = await s.reset(), { rows } = replay.lists[0];
  assert.ok(refsOf(rows).some(ref => ref.seq === 1)); assert.ok(rows.some(row => row.kind === 'run' && row.summary.failed));
  assert.doesNotMatch(JSON.stringify(replay), /Earlier ended work|Provisional|Failed to post/);
});

// The row changes of a stretch: which keys went, and that no other row changed.
const keysOf = (rows: readonly WireRow[]) => rows.map(row => row.key);
for (const root of [true, false]) test(`the cut part of an answer stays until the later answer is stored (${root ? 'root' : 'subagent'})`, async t => {
  const s = await session(t, { root }, ...root ? made(A) : [], user(1, A)), feed = await followed(s), topic = root ? A : undefined;
  feed.rows(topic);
  s.state({ turn: { since: 1, from: 0, topics: root ? [A] : undefined } });
  const [entry] = (await s.add(piDraft(assistant('The first h', 2, 'aborted')))).ids;
  assert.deepEqual(s.view.openTurn(), { from: 0, since: 1 }, 'a second restart continues the same turn');
  // The open work of a root is in its work record until the next input files it in a run.
  const part = async () => { const rows = feed.rows(topic); return root ? !!s.view.workDetails(scope(A), ['1:0']) || rows.some(row => row.kind === 'run' && row.parts.some(part => part.type === 'step' && part.step.source.seq === 1))
    || (await runItems(s.view, rows)).some(item => item.seq === 1 && item.kind === 'assistant' && item.blocks.length > 0) : textRows(rows).includes('The first h'); };
  const failed = assistant('The first', 3, 'error'); failed.errorMessage = 'Provider failed';
  s.stream(failed, 'start'); assert.ok(await part(), 'it stays while the new answer streams');
  await s.end(failed); assert.ok(await part(), 'it stays when the new answer fails');
  const full = assistant('The first half and the rest', 4); s.stream(full, 'start');
  await s.add(user(5, A, 'Below')); const before = feed.rows(topic), { epoch } = s.view;
  assert.ok(await part());
  s.stream(full, 'end');
  feed.drain();
  const row = (await s.store.items()).find(row => row.entry === entry); assert.ok(row);
  s.view.change([{ ...row, cut: true }], () => {});
  const records = feed.drain(); applyFeed(feed.model, records);
  assert.equal(await part(), false);
  assert.deepEqual([records.filter(record => record.type === 'reset').length, s.view.epoch], [0, epoch]);
  const after = feed.model.scopes.get(topic ?? 'agent')?.list.rows ?? [], gone = keysOf(before).filter(key => !keysOf(after).includes(key));
  assert.deepEqual(gone, root ? [] : ['t1.0']);
  assert.deepEqual(keysOf(after), keysOf(before).filter(key => !gone.includes(key)), 'the rows below keep their keys and their order');
});

for (const root of [true, false]) test(`the cut part of a sealed run goes without a reset (${root ? 'root' : 'subagent'})`, async t => {
  const s = await session(t, { root }, ...root ? made(A) : [], user(1, A), piDraft(calls(2, call('one', 'read'))), piDraft(result('one', 'Read', 3)), piDraft(assistant([{ type: 'thinking', thinking: 'Cut thought' }, { type: 'text', text: 'Cut text' }], 4, 'aborted')), piDraft(assistant('Full text', 5)), user(6, A));
  const feed = await followed(s), topic = root ? A : undefined, before = feed.rows(topic), row = (await s.store.items()).find(row => row.aborted); assert.ok(row);
  s.view.change([{ ...row, cut: true }], () => {});
  const records = feed.drain(); applyFeed(feed.model, records);
  assert.equal(records.some(record => record.type === 'reset'), false);
  const after = feed.model.scopes.get(topic ?? 'agent')?.list.rows ?? [], items = await runItems(s.view, after);
  assert.doesNotMatch(JSON.stringify([after, items]), /Cut/); assert.match(JSON.stringify([after, items]), /Full text/);
  assert.deepEqual(keysOf(after).at(-1), keysOf(before).at(-1));
  assert.deepEqual(after, (await s.reset()).lists[0].rows);
  s.view.close();
});

test('the state of a reload is the last record of a connected page, and a page that comes later gets all', async t => {
  const written: string[] = []; t.mock.method(process.stderr, 'write', (text: string) => { written.push(text); return true; });
  const s = await session(t, { topicSeenAt: () => 0 }, ...made(A, B), ...stored(3, A)), rows = await s.feed(), events = await captureFeed<{ type: string }>({ open: s.view.openEvents }, JSON.parse); t.after(events.close);
  await s.post('one', A, 'Is it so?', 5); rows.drain(); events.drain();
  s.state({ life: { type: 'reloading' } });
  assert.deepEqual([rows.drain().at(-1)?.type, events.drain().at(-1)?.type], ['state', 'state']);
  const release = s.store.hold(); t.mock.method(s.store, 'entries', async () => { throw Error('The store is closed'); });
  await s.add(annotated('one', 6, question([0, 5]))); release(); await new Promise(setImmediate);
  await s.add(user(7, A)); await s.post('two', B, 'More', 8); s.view.notify('Late', 'info'); s.state({ life: { type: 'reloading' } });
  await new Promise(setImmediate);
  assert.deepEqual([rows.drain(), events.drain()], [[], []]);
  assert.deepEqual([...new Set(written)], ['koa: transcript: The store is closed\n'], 'a late read reports its error');
  t.mock.restoreAll(); await s.load();
  assert.deepEqual([rows.drain(), events.drain()], [[], []], 'also no reset of a load');
  const later = await captureFeed<RowFeedRecord>({ open: s.view.openRows }, JSON.parse); t.after(later.close);
  const reset = later.drain(); assert.deepEqual(reset.map(record => record.type), ['state', 'unread', 'notices', 'reset']); assert.match(JSON.stringify(reset), /Question 7/);
  await s.add(user(9, A)); assert.deepEqual(later.drain(), []);
});

for (const next of ['clear', 'load'] as const) test(`a body that comes after a ${next} of the transcript changes nothing`, async t => {
  const warned = t.mock.method(console, 'error', () => {}), s = await session(t, {}, ...made(A), user(1, A)), other = await storeFixture(t); await s.post('one', A, 'Is it so?', 2);
  await s.feed(); const release = s.store.hold();
  await s.add(annotated('one', 3, question([0, 5])));
  if (next === 'clear') s.view.clear(); else await s.view.load(other, [], 'other');
  release(); await s.store.entries([]); await new Promise(setImmediate);
  s.view.notify('Hello', 'info'); s.view.notify('Again', 'info');
  assert.deepEqual([s.view.items().map(item => item.kind), warned.mock.callCount()], [['notify', 'notify'], 0]);
  assert.match(JSON.stringify(await runItems(s.view, (await s.reset()).lists[0].rows)), /Hello.*Again/);
});

test('a load that already has the row of an answer that streams shows it once', async t => {
  const s = await session(t, { root: false }, user(1)), message = calls(2, { type: 'text', text: 'Said once' }, call('one', 'read')), feed = await followed(s); feed.rows();
  s.stream(message, 'start'); s.stream(message, 'update');
  const entries = await s.store.append(piDraft(message));
  await s.load(); s.stream(message, 'end'); s.enter(entries, message);
  s.view.toolDone('one', [{ type: 'text', text: 'The output' }], false, 3); await s.add(piDraft(result('one', 'The output', 3)), user(4));
  const read = async () => { const { rows } = (await s.reset()).lists[0]; return [textRows(rows), (await runItems(s.view, rows)).flatMap(item => item.kind === 'assistant' ? item.blocks.map(block => block.type === 'tool' ? block.state : block.type) : [])]; };
  const live = await read(); assert.deepEqual(live[0], ['Question 1', 'Said once', 'Question 4']); assert.match(JSON.stringify(live), /The output/);
  assert.deepEqual(textRows(feed.rows()), live[0]);
  feed.close(); await s.load(); assert.deepEqual(await read(), live);
});

test('the bodies of a prepared move leave memory when the move ends without its change', async t => {
  const s = await session(t, {}, ...made(A, B), ...stored(320, A, 1)); await s.feed();
  const { asked } = s.store, entry = (await s.store.items())[205].entry, again = async () => { const from = asked.length; await s.view.attachmentPath(205, 0); return asked.slice(from).includes(entry); };
  const end = await s.view.prepareMove(205); await s.add(...stored(600, A, 1000)); assert.equal(await again(), false);
  end(); await s.add(...stored(1200, A, 2000)); assert.equal(await again(), true);
});

for (const root of [true, false]) test(`an info line after a run leaves its time, live and after a load (${root ? 'root' : 'subagent'})`, async t => {
  const topic = root ? A : undefined; let clock = 5000; t.mock.method(Date, 'now', () => clock);
  const s = await session(t, { root }, ...root ? made(A) : [], user(1000, A), piDraft(calls(2000, call('one', 'read'))), piDraft(result('one', 'Read', 4000)), piDraft(thinking('Done', 4000))), feed = await followed(s);
  const times = (rows: readonly WireRow[]) => rows.flatMap(row => row.kind === 'run' ? [row.summary.time] : []), before = times(feed.rows(topic));
  assert.deepEqual(before, [{ type: 'span', start: 2000, end: 4000 }]);
  clock = 900000; s.view.notify('session: reopened', 'info');
  const live = feed.rows(topic); assert.deepEqual(times(live), before); assert.match(JSON.stringify(await runItems(s.view, live)), /session: reopened/);
  await s.load(); assert.deepEqual(times((await s.reset()).lists[0].rows), before);
});

test('a compaction summary takes the place of its live row, or its stored place below a prompt that ran inside', async t => {
  for (const inside of [false, true]) {
    const s = await session(t, {}, ...made(A), user(1, A)), feed = await followed(s); feed.rows();
    s.view.command({ type: 'compaction', state: { type: 'running' } }, A);
    if (inside) { await s.add(user(2, A)); await s.end(assistant('Inside', 3)); }
    await s.add(compactionDraft('Saved', 4));
    assert.deepEqual(s.view.items().map(item => [item.kind, item.at]).slice(-1), [['summary', 4]]);
    assert.equal(s.view.items().length, inside ? 5 : 2);
    const rows = JSON.parse(JSON.stringify(feed.rows(A)));
    assert.deepEqual(rows, (await s.snapshot()).lists[0].rows);
    const sources = (rows: readonly WireRow[]) => rows.map(row => [row.kind, 'text' in row && row.text]);
    await s.load(); assert.deepEqual(sources(rows), sources((await s.snapshot()).lists[0].rows));
  }
});

// The view of a real session: a change goes in before the entry that it belongs to.
type Running = Awaited<ReturnType<typeof sessionFixture>>;
async function bind(t: TestContext, { session, store }: Running, root: boolean) {
  const changes: Extract<IndexChange, { type: 'rows' }>[] = [], rows = await store.items(), topics = root ? loadTopics(rows, await store.topics(), store.facts()) : undefined, dir = directory(t);
  const view = transcript({ dir, flushMs: 1, verifyRows: true, ...(topics && { topics: () => topics }) }); t.after(() => view.close());
  store.follow(change => { if (change.type === 'rows') changes.push(change); });
  await view.load(store, rows, 'session');
  view.state({ ...(topics ? { ...stateIdle(dir), ...topicSnapshot(topics) } : agentState(dir)) });
  session.subscribe(event => {
    if (event.type === 'message_start' || event.type === 'message_update' || event.type === 'message_end') view.message(event.message, event.type === 'message_start' ? 'start' : event.type === 'message_end' ? 'end' : 'update');
    if (event.type === 'compaction_start') view.command({ type: 'compaction', state: { type: 'running' } });
    if (event.type === 'tool_execution_end') view.toolDone(event.toolCallId, event.result.content, event.isError, 1);
    if (event.type !== 'entry') return;
    const last = changes.findIndex(change => change.entry >= Number(event.entry.id));
    for (const change of changes.splice(0, last + 1)) view.change(change.items, () => { if (topics) applyTopics(topics, change); });
    view.entry(event.entry, event.live);
  });
  return view;
}
async function readRows(view: View) {
  const feed = await captureFeed<RowFeedRecord>({ open: view.openRows }, JSON.parse), reset = feed.drain().find(record => record.type === 'reset'); assert.ok(reset);
  const { rows } = reset.lists[0], items = await runItems(view, rows); feed.close();
  return { rows: rows.map(row => [row.kind, row.key, 'text' in row && row.text]), items: items.map(item => [item.kind, item.seq, item.kind === 'assistant' && item.blocks.map(block => block.type === 'tool' ? [block.name, block.state.type] : block.text)]) };
}
const ran = async (fake: Running, text: string, topic?: TopicId) => { const from = fake.events.length; await fake.session.submit({ ...prompt(text), ...(topic && { topic }) }); await fake.until(event => event.type === 'agent_settled', from); };

test('a prompt inside a manual compaction of a real session gives the rows of a new load', async t => {
  const fake = await sessionFixture(t, { settings: { compaction: { keepRecentTokens: 1 } }, replies: [fauxAssistantMessage('One'), fauxAssistantMessage('Two')] }), view = await bind(t, fake, false);
  await ran(fake, 'First'); await ran(fake, 'Second');
  const summary = gate(fauxAssistantMessage('the summary')); fake.faux.setResponses([summary.reply, fauxAssistantMessage('Three')]);
  const compacted = fake.session.compact(); await summary.entered; await ran(fake, 'Inside'); summary.open(); await compacted;
  const live = await readRows(view), kinds = ({ rows, items }: typeof live) => [rows.map(([kind, , text]) => [kind, text]), items.map(([kind]) => kind)];
  assert.deepEqual(kinds(live), kinds(await readRows(await bind(t, fake, false))));
  assert.match(JSON.stringify(live), /First.*One.*Second.*Two.*Inside.*Three.*summary/);
});

// The first words of the answer are there, and most of it is still to come.
const streams = (fake: Running, words = 'word word') => fake.until(event => event.type === 'message_update' && 'content' in event.message && JSON.stringify(event.message.content).includes(words));
for (const root of [true, false]) for (const how of ['answered', 'answered at the second try', 'failed', 'stopped'] as const) test(`an answer cut in its stream is ${how} after a reopen (${root ? 'root' : 'subagent'})`, async t => {
  const topic = root ? A : undefined, part = 'word '.repeat(5000), stopped = how === 'stopped', answered = how.startsWith('answered');
  let first: Running = await sessionFixture(t, { root, waits: true, settings: { retry: { enabled: false } }, tokensPerSecond: 400, replies: [fauxAssistantMessage(part)] });
  first.session.resume();
  if (root) await first.session.commit([{ type: TOPIC, data: { topic: A, change: { type: 'made' } } }]);
  await first.session.submit({ ...prompt('Ask'), ...(topic && { topic }) });
  await streams(first);
  if (stopped) await first.session.abort();
  if (how === 'answered at the second try') {
    first = await first.reopen('reload'); first.faux.setResponses([fauxAssistantMessage('again '.repeat(5000))]); first.session.resume();
    await streams(first, 'again again');
  }
  const next = await first.reopen('reload'), held = gate(how === 'failed' ? fauxAssistantMessage('Second', { stopReason: 'error', errorMessage: 'Provider failed' }) : fauxAssistantMessage('Full answer'));
  next.faux.setResponses([held.reply]);
  const view = await bind(t, next, root);
  // The output of a root is in the open work until an input files it in a run.
  const shows = async () => { const { rows, items } = await readRows(view), work = root && view.workDetails(scope(A), [`${view.items().findIndex(fact => fact.kind === 'assistant')}:0`]); return /word word/.test(JSON.stringify([rows, items, work])); };
  const from = next.events.length; next.session.resume();
  if (stopped) await next.session.submit({ ...prompt('Later'), ...(topic && { topic }) });
  else await next.until(event => event.type === 'entry' && event.entry.type === 'message' && event.entry.message.role === 'assistant' && event.entry.message.stopReason === 'aborted'); // resume() stores the part
  await held.entered; assert.ok(await shows(), 'the part is there while the new answer runs');
  held.open(); await next.until(event => event.type === 'agent_settled', from);
  assert.equal(await shows(), !answered);
  assert.equal((await next.store.items()).filter(row => row.cut).length, how === 'answered' ? 1 : answered ? 2 : 0);
  assert.deepEqual(await readRows(view), await readRows(await bind(t, next, root)));
});

for (const root of [true, false]) test(`a stop in the arguments of a call leaves none of them (${root ? 'root' : 'subagent'})`, async t => {
  for (const [name, args] of [['bash', { command: 'rm -r /tmp/half' }], ['message_agent', { to: 'peer', message: 'Half a mess' }], ['post_message', { topic: A, message: 'Half a post' }]] as const) {
    const s = await session(t, { root }, ...root ? made(A) : [], user(1, A)), whole = call('whole', 'read', { path: 'a.txt' }); await s.feed();
    const message = calls(2, whole, call('cut', name, args)); s.stream(message, 'start'); s.stream(message, 'update');
    message.stopReason = 'aborted'; await s.end(message);
    const read = async () => {
      const rows = (await s.reset()).lists[0].rows, items = (await runItems(s.view, rows)).map(({ revision, ...item }) => item);
      return JSON.parse(JSON.stringify([rows.map(row => [row.kind, 'text' in row && row.text]), items], (key, value) => key === 'started' || key === 'ended' ? undefined : value));
    };
    await s.add(user(3, A)); const live = await read(), text = JSON.stringify(live);
    assert.doesNotMatch(text, /[Hh]alf/); assert.match(text, /a\.txt/);
    await s.load(); assert.deepEqual(await read(), live);
  }
});

test('a continued turn starts at its last input, but not before the work above it ended', async t => {
  for (const [sent, since] of [[20, 60], [70, 70]]) {
    const s = await session(t, {}, ...made(A), user(1, A), piDraft(calls(10, call('one', 'read'))), piDraft(result('one', 'Read', 60)), user(sent, A));
    assert.deepEqual(s.view.openTurn(), { from: 2, since });
  }
});

test('a result that comes after a load shows in a step that a page made before it', async t => {
  for (const running of [true, false]) {
    const s = await session(t, {}, ...made(A), user(1, A), piDraft(calls(2, call('one', 'read', { path: 'a.txt' }))));
    const steps = async () => { const item = s.view.items().findLastIndex(fact => fact.kind === 'assistant'), page = await s.view.rowsPage(scope(A), item + 1); return JSON.stringify((await runItems(s.view, page.change.rows)).flatMap(item => stepsForItem(item))); };
    await s.feed(); s.state({ turn: { since: 1, from: 0, topics: [A] } }); s.state();
    assert.doesNotMatch(await steps(), /The output/);
    if (running) s.view.toolRunning('one', 3);
    s.view.toolDone('one', [{ type: 'text', text: 'The output' }], false, 4);
    await s.add(piDraft(result('one', 'The output', 4)));
    assert.match(await steps(), /The output/);
  }
});

test('a custom message with a text and an image shows its text, live and after a load', async t => {
  const s = await session(t, {}, ...made(A), user(1, A)); await s.feed();
  await s.add(messageDraft({ customType: 'ext.note', content: [{ type: 'text', text: 'Look at this' }, { type: 'image', data: png.toString('base64'), mimeType: 'image/png' }], display: true, details: {} }, 2));
  const notice = async () => { const [list] = (await s.reset()).lists; return [JSON.stringify([list.rows, await runItems(s.view, list.rows)]).includes('Look at this'), s.view.items().map(fact => fact.kind)]; };
  const live = await notice(); assert.deepEqual(live, [true, ['user', 'notice']]);
  await s.load(); assert.deepEqual(await notice(), live);
});

test('a topic window files work steps by the posts after them, as the live projection does', async t => {
  const s = await session(t, {}, ...made(A, B), user(1, A), piDraft(thinking('Work for B', 2)));
  await s.add(posted('script/1', B, 3, 'Answer in B')); await s.feed();
  const live = await s.snapshot();
  for (const [topic, expected] of [[A, [0]], [B, [1, 2]]] as const) {
    assert.deepEqual(await rowSources(s.view, (await s.view.rowsPage(scope(topic), 99)).change.rows), expected);
    assert.deepEqual(await rowSources(s.view, listOf(live, topic)), expected);
  }
});

test('a sparse topic window counts posts not output and reports coverage', async t => {
  const s = await session(t, {}, ...made(A, B), user(1, A), piDraft(thinking('First step', 1)), user(2, B), piDraft(assistant([{ type: 'thinking', thinking: 'Continuation' }, { type: 'text', text: 'Output' }], 2)),
    ...Array.from({ length: 100 }, (_, i) => posted('answer/' + i, A, 3 + i, 'Answer ' + i)));
  await s.feed();
  const page = await s.view.rowsPage(scope(A), 104);
  assert.deepEqual([page.from, page.more, page.change.rows[0].seq], [4, true, 4]);
  assert.equal((await rowSources(s.view, page.change.rows)).includes(2), false);
  const empty = await s.view.rowsPage(scope(B), 2);
  assert.deepEqual([empty.epoch, empty.from, empty.more, empty.change.rows], [s.view.epoch, 2, false, []]);
  const top = await s.view.rowsTop(scope(A));
  assert.deepEqual([textRows(top.change.rows)[0], top.change.from], ['Question 1', 0]);
});

test('topic history crosses other topics and widens after a merge', async t => {
  const says = (count: number, topic: TopicId, from: number) => Array.from({ length: count }, (_, i) => posted(`say/${from + i}`, topic, from + i, 'Said ' + (from + i)));
  const s = await session(t, {}, ...made(A, B), ...says(1, A, 0), ...says(150, B, 1), ...says(101, A, 151), edit(B, { type: 'archive', archived: true }));
  await s.feed();
  const page = async (before: number) => { const page = await s.view.rowsPage(scope(A), before); return { from: page.from, more: page.more, seqs: page.change.rows.flatMap(row => row.kind === 'text' && row.seq < before ? [row.seq] : []) }; };
  const newest = await page(252); assert.deepEqual([newest.from, newest.more, newest.seqs.length], [152, true, 100]);
  assert.deepEqual(await page(152), { from: 0, more: false, seqs: [0, 151] });
  assert.deepEqual(await page(151), { from: 0, more: false, seqs: [0] });
  await s.add(posted('say/0', B, 0));
  const { seqs, more } = await page(152); assert.deepEqual([seqs, more], [[151], false]);
  await s.add(edit(B, { type: 'archive', archived: false }));
  assert.deepEqual((await page(151)).seqs, [], 'a restored B adds no rows to A');
  await s.add(edit(B, { type: 'merge', into: A }));
  const merged = await page(151); assert.deepEqual([merged.from, merged.seqs.length, merged.more], [51, 100, true]);
  const child = await session(t, { root: false }); await child.feed();
  await assert.rejects(child.view.rowsPage(scope(A), 0), { message: 'The history scope is invalid' });
});

test('large resets keep a stalled stream open until live output exceeds the cap', async t => {
  const s = await session(t, { root: false }, ...Array.from({ length: 80 }, (_, at) => user(at, undefined, 'x'.repeat(16384)))), { subscriber } = queueFeed(new AbortController().signal);
  await s.view.openRows(subscriber, 'child');
  assert.ok(subscriber.bytes > 1 << 20); assert.equal(subscriber.closed, false);
  await s.add(...Array.from({ length: 80 }, (_, at) => user(100 + at, undefined, 'y'.repeat(16384))));
  assert.equal(subscriber.closed, true);
});

test('a compaction, a notice and a branch summary keep their places among the messages', async t => {
  const s = await session(t, { root: false }, user(1, undefined, 'before'), piDraft(assistant('Proceed?')), compactionDraft('first summary', 125), custom({}, 126, 'test', 'custom body'), custom({}, 127, 'branch_summary', 'branch summary'), user(128, undefined, 'middle'), compactionDraft('second summary', 129), piDraft(assistant('after', 130)));
  assert.deepEqual(s.view.items().map(item => item.kind), ['user', 'assistant', 'summary', 'notice', 'summary', 'user', 'summary', 'assistant']);
  const texts = (await pageItems(s)).flatMap(item => item.kind === 'summary' ? [[item.source, item.text]] : item.kind === 'notice' ? [['notice', item.text]] : []);
  assert.deepEqual(texts, [['compaction', 'first summary'], ['notice', 'custom body'], ['branch', 'branch summary'], ['compaction', 'second summary']]);
});

test('live output bounds keep a UTF-8 tail and count omitted bytes', () => {
  assert.deepEqual(appendBashOutput({ text: 'first', cut: 4 }, '😀' + 'x'.repeat(16383)), { text: 'x'.repeat(16383), cut: 13 });
  assert.deepEqual(appendBashOutput({ text: '😀', cut: 0 }, 'x'.repeat(16380)), { text: '😀' + 'x'.repeat(16380), cut: 0 });
});

test('stored bash facts survive', async t => {
  const s = await session(t, { root: false }), message = { role: 'bashExecution' as const, command: 'quiet', output: 'a'.repeat(16383) + '😀', exitCode: 2, cancelled: true, truncated: true, fullOutputPath: '/tmp/full', excludeFromContext: true, timestamp: 42 };
  const [item] = (await s.add(bashDraft(message))).items;
  assert.deepEqual(plain(item), { seq: 0, revision: 0, at: 42, final: true, kind: 'bash', command: 'quiet', result: { output: { text: 'a'.repeat(16383), cut: 4 }, exit: 2, cancelled: true, truncated: true, fullOutputPath: '/tmp/full' }, excludeFromContext: true });
  const rows = (await s.snapshot()).lists[0].rows; await s.load();
  assert.deepEqual((await s.snapshot()).lists[0].rows, rows);
});

test('post annotations select one of the posts, and an unknown or failed call makes none', async t => {
  const s = await session(t, {}, ...made(A), user(1, A)), yes = question([0, 8], 'yes_no');
  await s.end(calls(2, { type: 'text', text: 'Hidden output' }, call('script', 'codemode'), call('failed', 'post_message', { topic: A, message: 'Proceed?' }), call('post', 'post_message', { topic: A, message: 'Original argument' })));
  await s.add(posted('script/1', A, 3, 'Continue?'), posted('script/2', A, 4, 'Proceed?')); await s.add(posted('post', A, 4, 'Proceed?😀'));
  await done(s, 'failed', '', 5, true, 'post_message'); await done(s, 'post', '', 5, false, 'post_message'); await done(s, 'script', '', 6, false, 'codemode');
  await s.add(annotated('script/2', 7, yes)); await s.add(annotated('script/3', 8, yes)); await s.add(annotated('failed', 9, yes)); await s.add(annotated('post', 10, yes, question([8, 10])));
  for (const phase of ['live', 'loaded']) {
    if (phase === 'loaded') await s.load();
    const posts = new Map(listOf(await s.snapshot(), A).flatMap(row => row.kind === 'text' ? [[row.text, row.annotations]] : []));
    assert.deepEqual(posts, new Map([['Continue?', []], ['Proceed?', [yes]], ['Proceed?😀', [yes]]]), phase);
  }
});

test('reply annotations resolve live and loaded, validate code points and keep text order', async t => {
  const text = '😀 Pick one or two? 0123456789', s = await session(t, { root: false }, piDraft(assistant(text))), choice = (range: number[], options: number[][] = []) => ({ type: 'question', kind: 'choice', range, options });
  const annotate = (at: number, block: number, ...annotations: JsonValue[]) => s.add(noted(123, block, text, at, ...annotations));
  const read = async () => (await s.snapshot()).lists[0].rows.flatMap(row => row.kind === 'text' ? row.annotations : []), check = async (expected: object[]) => { assert.deepEqual(await read(), expected); };
  await annotate(124, 0, choice([2, 18], [[7, 10], [14, 17], [0, 1], [9, 8], [7, 30]]), { ...choice([2, 18]), type: 'future' }, { ...choice([2, 18]), kind: 'future' }, choice([18, 2]), choice([0, 99]));
  await check([choice([2, 18], [[7, 10], [14, 17]])]);
  await annotate(125, 1, choice([0, 5])); await check([choice([2, 18], [[7, 10], [14, 17]])]);
  await annotate(126, 0, choice([8, 14]), choice([2, 10], [[7, 9], [3, 6], [5, 8], [6, 7], [3, 4]]), choice([10, 15]), choice([15, 20]), choice([2, 3]));
  const last = [choice([2, 10], [[3, 6], [6, 7], [7, 9]]), choice([10, 15]), choice([15, 20])];
  await check(last); await s.load(); await check(last);
});

// The body of an annotation comes with a read of the store. A second read ends after it.
const annotate = async (s: Session, draft: EntryDraft) => { const { ids } = await s.add(draft); await s.store.entries(ids); await new Promise(setImmediate); };
for (const target of ['post', 'reply'] as const) test(`annotations of a ${target} that are all invalid replace nothing`, async t => {
  const root = target === 'post', s = await session(t, { root }, ...made(...root ? [A] : []), user(1, A)), mark = (at: number, range: number[]) => root ? annotated('said', at, question(range)) : noted(2, 0, 'Should I go?', at, question(range));
  if (root) await s.post('said', A, 'Should I go?', 2); else await s.end(assistant('Should I go?', 2));
  const feed = await followed(s), read = async () => [feed.rows(root ? A : undefined), (await s.reset()).lists[0].rows].map(rows => rows.flatMap(row => row.kind === 'text' ? row.annotations : []));
  await annotate(s, mark(3, [0, 12])); assert.deepEqual(await read(), [[question([0, 12])], [question([0, 12])]]);
  await annotate(s, mark(4, [0, 99])); assert.deepEqual(await read(), [[question([0, 12])], [question([0, 12])]]);
  feed.close(); await s.load(); assert.deepEqual((await read())[1], [question([0, 12])]);
});

test('annotations of an earlier reply change only its text row, also when a page brings the reply later', async t => {
  const pages = async (view: View, { model }: Awaited<ReturnType<typeof followed>>) => {
    for (let list = model.scopes.get('agent')?.list; list?.more; list = model.scopes.get('agent')?.list) applyPage(model, beginPage(model, { type: 'page', scope: list.scope, before: list.from }), await view.rowsPage(list.scope, list.from));
    return plain(model.scopes.get('agent')?.list.rows ?? []);
  };
  for (const after of [3, 1000]) {
    const s = await session(t, { root: false }, user(1), piDraft(assistant('Should I go?', 2)), ...stored(after, A, 3)), feed = await followed(s), before = feed.rows(), { epoch } = s.view;
    await annotate(s, noted(2, 0, 'Should I go?', 5000, question([0, 12])));
    const records = feed.drain(); applyFeed(feed.model, records);
    assert.deepEqual([records.filter(record => record.type === 'reset').length, s.view.epoch], [0, epoch]);
    assert.deepEqual(plain(feed.rows()), plain(before.map(row => row.key === 't1.0' && row.kind === 'text' ? { ...row, annotations: [question([0, 12])] } : row)));
    if (after === 1000) continue;
    feed.close(); await s.add(...stored(1000, A, 6000));
    const later = await followed(s); later.rows(); const rows = await pages(s.view, later), row = rows.find(row => row.key === 't1.0');
    assert.ok(row?.kind === 'text'); assert.deepEqual([row.text, row.annotations], ['Should I go?', [question([0, 12])]]);
    const fresh = await session(t, { root: false }); await fresh.view.load(s.store, await s.store.items(), 'again');
    const other = await followed(fresh); other.rows(); assert.deepEqual(rows, await pages(fresh.view, other));
  }
});

test('messages keep their stored order when timestamps go backward', async t => {
  const s = await session(t, { root: false }, piDraft(assistant('first', 200)), piDraft(assistant('second', 100)));
  assert.deepEqual(textRows((await s.snapshot()).lists[0].rows), ['first', 'second']);
});

test('notifications bind to the first session, stay across its loads and leave with it', async t => {
  let clock = 100; t.mock.method(Date, 'now', () => clock);
  const s = await session(t, { root: false }, piDraft(assistant('before', 50))), other = await storeFixture(t), early = transcript({ dir: directory(t), flushMs: 1 }); t.after(() => early.close());
  early.notify('Extension failed to load', 'error'); await early.load(s.store, await s.store.items(), 'first');
  assert.deepEqual(early.items().map(item => item.kind), ['assistant', 'notify']);
  await early.load(other, [], 'second'); assert.deepEqual(early.items(), []);
  s.view.notify('Remember this warning', 'warning'); clock = 300; await s.end(assistant('after', 200));
  await s.load();
  assert.deepEqual(s.view.items().map(item => item.kind), ['assistant', 'notify', 'assistant']);
  const text = async () => JSON.stringify((await s.snapshot()).lists[0].rows);
  assert.match(await text(), /Remember this warning/);
  s.view.notify('x'.repeat(20000), 'error');
  assert.match(await text(), /[^x]x{16384}[^x]/);
});

test('agent forms, streams and every job ending use typed details, capped bodies and strict shape checks', async t => {
  const agent = { name: 'boss', session: 'boss-id', pane: 'pane_2' }, place = { type: 'mac' as const }, job = { id: 'j', name: 'build', service: false, log: '/tmp/log', command: 'make', startedAt: 1, place };
  const ends: JsonValue[] = [{ type: 'exit', code: 0 }, { type: 'exit', code: 1 }, { type: 'signal', signal: 'SIGKILL' }, { type: 'failed', message: 'could not start' }, { type: 'timeout', seconds: 600 }, { type: 'stopped' }];
  const s = await session(t, { root: false }), { items } = await s.add(
    custom({ agent, body: 'Review the module', inbound: { form: 'message', relation: 'parent', runtime: 'dev' } }, 1, 'ko-message'),
    custom({ agent, body: 'redirect', inbound: { form: 'steer' } }, 2, 'ko-steer'), custom({ agent, body: 'x'.repeat(20000), inbound: { form: 'report' } }, 3, 'ko-notice'), custom({ agent, body: 'notice', inbound: { form: 'notice' } }, 4, 'ko-notice'),
    custom({ agent, body: 'an ended form', inbound: { form: 'ended', reported: false } }, 5, 'ko-notice', 'ended'),
    custom({ job, batch: 'compiled', omitted: 2, cut: true }, 6, 'ko-stream'), ...ends.map(end => custom({ kind: 'job', job: { ...job, end }, tail: 'tail' }, 7, 'ko-notice')));
  assert.deepEqual(plain(items[0]), { seq: 0, revision: 0, at: 1, final: true, kind: 'agent', index: 0, direction: 'in', from: agent, text: { text: 'Review the module', cut: 0 }, inbound: { form: 'message', relation: 'parent', runtime: 'dev' } });
  assert.deepEqual(items.slice(1, 4).map(item => item.kind === 'agent' && [item.inbound, item.text.cut]), [[{ form: 'steer' }, 0], [{ form: 'report' }, 3616], [{ form: 'notice' }, 0]]);
  assert.equal(items[4].kind, 'notice');
  assert.deepEqual(plain(items[5]), { seq: 5, revision: 0, at: 6, final: true, kind: 'job', job, event: { type: 'stream', batch: { text: 'compiled', cut: 0 }, omitted: 2, cut: true } });
  assert.deepEqual(items.slice(6).map(item => item.kind === 'job' && item.event.type === 'ended' && item.event.end), ends);
  const live = await pageItems(s); await s.load(); assert.deepEqual(fresh(await pageItems(s)), fresh(live));
});

test('agent tool cards keep full capped arguments and typed outcomes, and answer who was asked where', async t => {
  const peer = { name: 'worker', session: 'worker-id', pane: 'pane_2' }, job = { id: 'j1', name: 'build', log: '/tmp/log', service: true, command: 'make', startedAt: 1, place: { type: 'mac' as const } };
  const s = await session(t, {}, ...made(A, B), user(1, A)), message = calls(2, call('spawn', 'spawn_agent', { name: 'worker', task: 'x'.repeat(20000), model: 'provider/model' }), call('send', 'message_agent', { to: 'worker', message: 'Review', mode: 'steer' }), call('refused', 'message_agent', { to: 'other', message: 'No' }), call('job', 'async_bash', { command: 'make', name: 'build' }));
  s.stream(message, 'start'); await s.end(message);
  for (const [id, name, details] of [['spawn', 'spawn_agent', { agent: peer, outcome: { ok: true } }], ['send', 'message_agent', { agent: peer, outcome: { ok: true } }], ['refused', 'message_agent', { to: 'other', outcome: { ok: false, failure: 'refused', message: 'Not now' } }], ['job', 'async_bash', { job, stream: false }]] as const) {
    s.view.toolDone(id, [], false, 3, undefined, undefined, details); await s.add(piDraft(result(id, '', 3, false, name, details)));
  }
  await s.add(user(4, B), report(5, B)); await s.add(custom({ agent: peer, body: 'Reviewed', inbound: { form: 'message', relation: 'child' }, topic: A }, 6));
  for (const phase of ['live', 'loaded']) {
    if (phase === 'loaded') await s.load();
    const item = (await pageItems(s, A)).find(item => item.seq === 1); assert.ok(item?.kind === 'assistant');
    const blocks = item.blocks.filter(block => block.type === 'tool');
    assert.deepEqual([blocks[0].agent?.text, blocks[0].agent?.to, blocks[1].agent?.outcome, blocks[2].agent?.outcome, blocks[3].job], [{ text: 'x'.repeat(16384), cut: 3616 }, peer, { ok: true }, { ok: false, failure: 'refused', message: 'Not now' }, job], phase);
    assert.deepEqual([s.view.lastPeerTopic(peer), s.view.lastPeerTopic({ name: 'other' })], [A, undefined], phase);
    assert.deepEqual(await s.view.peerContext(peer), { inbound: [{ topic: A, text: 'Reviewed' }], outbound: [{ topic: A, text: 'Review' }] }, phase);
    assert.deepEqual(await s.view.recentTopicMessages(B, 3), [{ role: 'user', text: 'Question 4' }], phase);
  }
});

test('windows retain the newest hundred messages, and tool-heavy resets and pages count messages', async t => {
  const drafts = Array.from({ length: 120 }, (_, turn) => [user(turn), ...Array.from({ length: 5 }, (_, step) => { const id = `${turn}-${step}`; return [piDraft(calls(turn, call(id, 'bash', { command: 'x'.repeat(4096) }))), piDraft(result(id, 'y'.repeat(16384), turn, false, 'bash'))]; }).flat(), piDraft(assistant('Answer ' + turn, turn))]).flat();
  const s = await session(t, { root: false }, ...drafts), list = (await s.snapshot()).lists[0]; await s.feed();
  const check = async (rows: WireRow[], more: boolean, first: string) => {
    assert.equal(rows.filter(row => (row.kind === 'user' || row.kind === 'text') && row.counted).length, 100);
    assert.deepEqual([textRows(rows)[0], more], [first, true]); assert.doesNotMatch(JSON.stringify(rows), /"args"|"result"/);
    assert.equal((await runItems(s.view, rows)).filter(item => item.kind === 'assistant' && !countedMessage(item)).length, 250);
  };
  await check(list.rows, list.more, 'Question 70');
  const newest = await s.view.rowsPage({ type: 'agent' }, Number.MAX_SAFE_INTEGER), older = await s.view.rowsPage({ type: 'agent' }, newest.from);
  await check(newest.change.rows, newest.more, 'Question 70'); await check(older.change.rows.filter(row => row.seq < older.before), older.more, 'Question 20');
  const top = await s.view.rowsTop({ type: 'agent' }); assert.equal(textRows(top.change.rows)[0], 'Answer 69');
});

test('the row feed appends an unchanged text prefix, and a reset holds the published text', async t => {
  const s = await session(t, { root: false, flushMs: 1000 }), feed = await s.feed(), say = (text: string, phase: 'start' | 'update') => { s.stream(assistant(text), phase); s.view.seenChanged(); return feed.drain(); };
  say('hello', 'start');
  const appended = (records: RowFeedRecord[]) => records.flatMap(record => record.type === 'text' ? [[record.key, record.suffix]] : []);
  assert.deepEqual(appended(say('hello world', 'update')), [['t0.0', ' world']]);
  assert.deepEqual(textRows((await s.reset()).lists[0].rows), ['hello world']);
  assert.deepEqual(appended(say('hello world!', 'update')), [['t0.0', '!']]);
  assert.ok(say('replacement', 'update').some(record => record.type === 'rows' && record.changes.some(change => textRows(change.rows).includes('replacement'))));
  await s.end(assistant('replacement', 123, 'error'));
  const item = s.live.get(0); assert.ok(item?.kind === 'assistant'); assert.deepEqual([item.stop, item.final, item.at], ['error', true, 123]);
});

test('tool timing, partial results and exit codes', async t => {
  const s = await session(t, { root: false, flushMs: 1000 }), message = calls(123, call('call', 'read', { path: 'file' }), call('bash', 'bash', { command: 'make' }));
  const item = s.stream(message, 'start'); assert.ok(item?.kind === 'assistant');
  s.view.toolRunning('call', 200); s.view.toolPartial('call', [{ type: 'text', text: 'partial' }]);
  assert.doesNotMatch(JSON.stringify(item), /partial/); s.view.seenChanged(); assert.match(JSON.stringify(item), /partial/);
  await s.end(message); s.view.toolDone('call', [{ type: 'text', text: 'done' }], false, 250, 49);
  s.view.toolDone('bash', [{ type: 'text', text: 'failed\n\nCommand exited with code 101' }], true, 250, 49, { exit_code: 101 });
  assert.deepEqual(plain(item.blocks[0]), { type: 'tool', id: 'call', name: 'read', args: { text: '{"path":"file"}', cut: 0 }, state: { type: 'done', result: { text: 'done', cut: 0, images: [] }, error: false }, started: 200, ended: 250, durationMs: 49 });
  await s.add(piDraft(result('call', 'saved', 300))); await s.add(piDraft(result('bash', 'saved\n\nCommand exited with code 7', 300, true, 'bash')));
  const tools = async () => { const [item] = await pageItems(s); assert.ok(item.kind === 'assistant'); return item.blocks.map(block => block.type === 'tool' && block.state.type === 'done' && [block.started, block.ended, block.exit, block.state.result.text]); };
  assert.deepEqual(await tools(), [[200, 250, undefined, 'done'], [undefined, 250, 101, 'failed']]);
  assert.equal(await s.view.itemFile(0, 0), 'file');
  await s.load();
  assert.deepEqual(await tools(), [[123, 300, undefined, 'saved'], [123, 300, 7, 'saved']]);
  assert.deepEqual([await s.view.itemFile(0, 0), await s.view.itemFile(0, 1), await s.view.itemFile(9, 0)], ['file', undefined, undefined]);
});

test('attachments and the typed text of a prompt come from its entry, live and loaded', async t => {
  const image = { id: 'image', name: 'image.png', path: '/tmp/image.png', kind: 'image' as const, size: 15, mimeType: 'image/png' }, file = { id: 'file', name: 'report.txt', path: '/tmp/copy/my report.txt', kind: 'file' as const, size: 3 };
  const say = (at: number, content: string, input: Parameters<typeof piDraft>[1]) => piDraft({ role: 'user', content, timestamp: at }, input);
  const s = await session(t, { root: false }), { items } = await s.add(say(1, '[image resized]', { sendId: 'one', text: '', attachments: [image] }), say(2, `Inspect\n${file.path}\n\n[image dropped]`, { sendId: 'two', text: `Inspect\n${file.path}`, attachments: [file, image] }), say(3, 'Inspect\n' + file.path, {}));
  assert.deepEqual(items.map(item => item.kind === 'user' && [item.sendId, item.text, item.attachments]), [['one', '', [image]], ['two', 'Inspect', [file, image]], [undefined, 'Inspect\n' + file.path, []]]);
  const rows = (await s.snapshot()).lists[0].rows; await s.load(); assert.deepEqual((await s.snapshot()).lists[0].rows, rows);
  assert.deepEqual([await s.view.attachmentPath(1, 0), await s.view.attachmentPath(1, 1), await s.view.attachmentPath(2, 0), await s.view.attachmentPath(9, 0)], [file.path, undefined, undefined, undefined]);
});

test('identical image partials preserve the revision and changed bytes advance it', async t => {
  const s = await session(t, { root: false, flushMs: 1000 }), message = calls(1, call('image', 'read')), item = s.stream(message, 'start'); assert.ok(item?.kind === 'assistant');
  const image = (text: string) => [{ type: 'image' as const, mimeType: 'image/png', data: Buffer.from(text).toString('base64') }], refs = () => { s.view.seenChanged(); const [block] = item.blocks; return block.type === 'tool' && block.state.type === 'running' ? block.state.result?.images : undefined; };
  s.view.toolPartial('image', image('old')); const before = refs(); s.view.toolPartial('image', image('old')); assert.deepEqual(refs(), before);
  s.view.toolPartial('image', image('new'));
  assert.deepEqual(refs(), [{ id: '0.0.0', revision: 1, mimeType: 'application/octet-stream', bytes: 3 }]);
});

test('a load sends one reset and then the state, and keeps the epoch format', async t => {
  const s = await session(t, { root: false }), feed = await s.feed(), first = feed.drain(), epochs = first.flatMap(record => record.type === 'reset' ? [record.epoch] : []);
  assert.deepEqual(first.map(record => record.type), ['state', 'notices', 'reset']);
  await s.store.append(user(456, undefined, 'restored')); feed.drain(); await s.load(); s.state({ turn: { since: 1, from: 0 }, name: 'after' });
  const records = feed.drain().filter(record => record.type === 'reset' || record.type === 'state');
  assert.deepEqual(records.map(record => record.type), ['reset', 'state']);
  assert.ok(records[0].type === 'reset'); epochs.push(records[0].epoch);
  assert.deepEqual(textRows(records[0].lists[0].rows), ['restored']);
  assert.equal(new Set(epochs).size, 2); for (const epoch of epochs) assert.match(epoch, /^[A-Za-z0-9_-]{22}$/);
});

test('image references keep disk bytes beyond the feed window and serve missing and unknown images', async t => {
  const s = await session(t, { root: false }), { view, dir } = s;
  const rpc = dispatcher({ 'koa-files': { calls: {}, streams: {}, bytes: { image: { values: 3, run: (_: object, id: string, key: Parameters<typeof view.imageFile>[1]) => view.imageFile(id, key) } } } }, 'build');
  const server = createServer((request, response) => { rpc(request, response); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const get = (id: string, revision = 0) => fetch(`http://127.0.0.1:${address.port}/@rpc/koa-files/image?a=${encodeURIComponent(JSON.stringify([{}, id, { epoch: view.epoch, revision }]))}&b=build`);
  const image = (data: Buffer, mimeType = 'image/png') => ({ type: 'image' as const, mimeType, data: data.toString('base64') });
  const [item] = (await s.add(user(1, undefined, [{ type: 'text', text: 'Compare this' }, image(png)]))).items; assert.ok(item.kind === 'user');
  assert.deepEqual(item.images, [{ id: '0.0', revision: 0, mimeType: 'image/png', bytes: png.length, width: 1, height: 1 }]);
  const message = calls(2, call('a', 'read'), call('b', 'read')); s.stream(message, 'start');
  view.toolPartial('a', [image(png)]); view.toolRunning('b', 3);
  const path = join(dir, 'images', '1.0.0'), { ino } = statSync(path);
  view.toolPartial('a', [image(png)]); view.toolRunning('b', 4); assert.equal(statSync(path).ino, ino, 'an identical partial result does not rewrite its image');
  const changed = Buffer.from(png); changed[changed.length - 1] ^= 1;
  view.toolPartial('a', [image(changed)]); view.toolRunning('b', 5);
  assert.deepEqual(Buffer.from(await (await get('1.0.0', 1)).arrayBuffer()), changed);
  await s.end(message); view.toolDone('b', [image(png)], false, 6); view.toolDone('a', [], false, 7);
  assert.deepEqual([(await get('1.0.0', 1)).status, (await get('1.1.0')).status], [500, 200], 'another tool block keeps its image');
  await s.add(piDraft({ ...result('b', '', 6), content: [image(png)] }), piDraft(result('a', '', 7)), ...stored(105, A, 8));
  const response = await get('0.0');
  assert.deepEqual([response.status, response.headers.get('content-type'), response.headers.get('content-length'), response.headers.get('cache-control')], [200, 'image/png', String(png.length), 'no-store']);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  rmSync(join(dir, 'images', '0.0')); assert.deepEqual([(await get('0.0')).status, (await get('unknown')).status], [500, 500]);
  for (const [mimeType, data] of [['text/html', '<!doctype html><script>globalThis.pwned=true</script>'], ['image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"><script>globalThis.pwned=true</script></svg>']]) {
    const other = await storeFixture(t, user(1, undefined, [image(Buffer.from(data), mimeType)]));
    view.clear(); assert.equal((await get('0.0')).status, 500);
    await view.load(other, await other.items(), 'other');
    const response = await get('0.0');
    assert.deepEqual([response.status, ...['content-type', 'x-content-type-options', 'content-security-policy'].map(name => response.headers.get(name)), await response.text()], [200, 'application/octet-stream', 'nosniff', "sandbox; default-src 'none'", data]);
  }
});

test('an aborted turn shows no provider error text and a real error still shows', async t => {
  const s = await session(t, { root: false });
  for (const [text, stop, errorMessage] of [['partial', 'aborted', 'Request was aborted'], ['failed', 'error', 'provider said no']] as const) await s.end({ ...assistant(text, 1, stop), errorMessage });
  for (const phase of ['live', 'loaded']) {
    if (phase === 'loaded') await s.load();
    const text = JSON.stringify((await s.snapshot()).lists[0].rows);
    assert.match(text, /provider said no/, phase); assert.doesNotMatch(text, /Request was aborted/, phase);
  }
});

test('counted messages require user content or assistant text', () => {
  const base = { seq: 0, revision: 1, at: 1, final: true }, user = { ...base, kind: 'user' as const, text: ' ', images: [], attachments: [] }, said = { ...base, kind: 'assistant' as const, stop: 'stop', error: '' };
  const cases: [WireItem, boolean][] = [[user, false], [{ ...user, text: 'hello' }, true], [{ ...user, images: [{ id: 'image', revision: 1, mimeType: 'image/png', bytes: 1 }] }, true], [{ ...user, attachments: [{ kind: 'file', id: 'file', name: 'file', size: 1, path: '/tmp/file' }] }, true],
    [{ ...said, blocks: [{ type: 'tool', id: 'tool', name: 'bash', args: { text: '{}', cut: 0 }, state: { type: 'done', error: false, result: { text: 'output', cut: 0, images: [] } } }] }, false], [{ ...said, blocks: [{ type: 'text', text: 'hello' }] }, true]];
  for (const [item, expected] of cases) assert.equal(countedMessage(item), expected);
});

test('a job notice and a subagent report show only in the topic of their work', async t => {
  const job = { id: 'j1', name: 'sleep', service: false, log: '/tmp/log', command: 'sleep 1', startedAt: 1, place: { type: 'mac' }, end: { type: 'exit', code: 0 } };
  const s = await session(t, {}, ...made(A, B), user(1, A), user(2, B), custom({ kind: 'job', job, tail: '', topic: A }, 3), report(4, A)), reset = await s.snapshot();
  await s.feed();
  assert.deepEqual((await runItems(s.view, listOf(reset, A))).map(item => item.kind), ['job', 'agent']);
  assert.deepEqual([textRows(listOf(reset, B)), await runItems(s.view, listOf(reset, B))], [['Question 2'], []]);
  await compareWindows(s, [A, B]);
});

for (const wide of [false, true]) test(`topic windows hold the messages that start and end their segments (${wide ? 'session-wide segment' : 'topic segment'})`, async t => {
  const s = await session(t, {}, ...made(A, B, C), user(1, A), ...wide ? [user(2)] : [], piDraft(thinking('W', 2)), user(3, B), piDraft(thinking('V', 3)), posted('script/1', C, 4, 'Answer in C')), reset = await s.snapshot();
  await s.feed();
  for (const topic of [A, C]) assert.deepEqual(await rowSources(s.view, (await s.view.rowsPage(scope(topic), 99)).change.rows), await rowSources(s.view, listOf(reset, topic)), topic);
  await compareWindows(s);
});

test('a report whose topic is not listed keeps its turn in its topic once that topic is listed', async t => {
  const s = await session(t, {}, ...made(A, B, C), user(1, C), user(2, B)); await s.feed();
  await s.end(thinking('W', 2)); await s.add(report(3, A)); await s.end(assistant('private work', 4));
  const shows = async (topic: TopicId) => rowSources(s.view, listOf(await s.snapshot(), topic));
  assert.deepEqual([await shows(B), await shows(C)], [[1, 2, 4], [0, 4]]); await compareWindows(s);
  await s.add(user(5), posted('script/1', A, 6, 'Answer'));
  assert.deepEqual([await shows(A), await shows(B)], [[3, 4, 5, 6], [1, 2]]); await compareWindows(s);
});

test('open work is wide until a new input files it with the start and joined topics', () => {
  const rows = [{ kind: 'user', seq: 0, topic: A }, { kind: 'assistant', seq: 1 }, { kind: 'work', role: 'report', seq: 2, topic: B }] as const;
  const views = (items: readonly (typeof rows[number] | { kind: 'user'; seq: number; topic: TopicId })[]) => [A, B, C].map(topic => selectTopicRows(items, () => undefined, topic, 0).some(item => item.seq === 1));
  assert.deepEqual(views(rows), [true, true, true]);
  assert.deepEqual(views([...rows, { kind: 'user', seq: 3, topic: A }]), [true, true, false]);
});

for (const mode of ['starts', 'joins', 'post', 'sparse', 'merge'] as const) test(`delivery topics in a turn: ${mode}`, async t => {
  const s = await session(t, {}, ...made(A, B), user(2, B), user(1, A)); await s.feed();
  await s.end(thinking('work 3', 3, 'toolUse'));
  if (mode === 'starts' || mode === 'sparse') { await s.post('post', A, 'Answer', 4); await s.end(thinking('work 5', 5)); }
  await s.add(report(6, B)); if (mode === 'sparse') await s.add(report(6, A));
  await s.end(thinking('work 7', 7, mode === 'post' ? 'toolUse' : 'stop'));
  if (mode === 'post') { await s.post('post', A, 'Answer', 7); await s.end(thinking('last', 7)); }
  const topics = async () => (await s.view.turnTopics()).map(row => row.topic);
  if (mode === 'merge') { assert.deepEqual(await s.view.turnTopics(), [{ topic: A, text: 'Question 1' }, { topic: B, text: 'probe done' }]); await s.add(edit(B, { type: 'merge', into: A })); } else await s.add(user(8, A));
  const check = async () => {
    const reset = await s.snapshot(), items = s.view.items(), sources = (topic: TopicId) => rowSources(s.view, listOf(reset, topic)), work = async (topic: TopicId) => (await sources(topic)).some(seq => items[seq].at === 7 && items[seq].call === undefined);
    if (mode === 'sparse') {
      assert.deepEqual((await s.store.items()).filter(row => row.kind === 'agent').map(row => row.starts), [true, false]);
      for (const topic of [A, B]) assert.ok((await sources(topic)).length < items.length);
    } else if (mode === 'merge') assert.deepEqual([await topics(), await work(A), await work(B)], [[A], true, false]);
    else {
      assert.deepEqual([await work(A), await work(B)], mode === 'starts' ? [false, true] : mode === 'post' ? [true, false] : [true, true]);
      if (mode === 'post') assert.ok((await sources(B)).some(seq => items[seq].kind === 'agent'));
    }
    await compareWindows(s, [A, B]);
  };
  await check(); await s.load(); await check();
});

test('history windows keep the completed trailing work and its run owner across the post', async t => {
  const s = await session(t, {}, ...made(A, B), user(1, A), user(2, B), piDraft(thinking('Check the notes', 2, 'toolUse')), posted('script/1', B, 3, 'Ready'), piDraft(calls(4, call('check', 'read', { path: '/tmp/check' }))), piDraft(result('check', 'PASS', 5)), piDraft(assistant('Done.', 6)));
  await compareWindows(s, [A, B]); await s.feed();
  const page = await s.view.rowsPage(scope(B), 3), sources = await rowSources(s.view, page.change.rows);
  assert.deepEqual([page.from, page.more, sources], [1, false, [1, 2, 3, 4, 5]]);
});

test('a topic page that ends at a post includes its trailing work', async t => {
  const s = await session(t, {}, ...made(A)); await s.post('post', A, 'Ready', 2); await s.end(thinking('Check the notes', 4)); await s.feed();
  for (const phase of ['live', 'loaded']) {
    if (phase === 'loaded') await s.load();
    const { change: { rows } } = await s.view.rowsPage(scope(A), 2);
    assert.deepEqual([rows.map(row => row.kind), await rowSources(s.view, rows.slice(0, 1))], [['run', 'text'], [2]], phase);
  }
  const two = await session(t, {}, ...made(A, B), posted('script/1', A, 2, 'Ready'), posted('script/2', B, 3, 'Ready'), piDraft(thinking('Check the notes', 4))); await two.feed();
  const { change: { rows } } = await two.view.rowsPage(scope(A), 1);
  assert.deepEqual([rows.map(row => [row.kind, row.seq]), await rowSources(two.view, rows.slice(0, 1))], [[['run', 0], ['text', 0]], [2]]);
});

test('a page that ends between work and its closing post still holds that post', async t => {
  const s = await session(t, {}, ...made(A, C), user(1, A), piDraft(thinking('W', 2)), posted('script/1', C, 3, 'Answer in C')); await s.feed();
  const page = await s.view.rowsPage(scope(C), 2), reset = await s.snapshot(), model = createRowModel();
  applyRows(model, { ...reset, lists: reset.lists.map(list => list.scope.type === 'topic' && list.scope.topic === C ? { ...list, from: 2, more: true, rows: list.rows.filter(row => row.seq >= 2) } : list) });
  assert.equal(applyPage(model, beginPage(model, { type: 'page', scope: scope(C), before: 2 }), page), true);
  const loaded = (topic: TopicId) => rowSources(s.view, model.scopes.get(topic)?.list.rows ?? []);
  assert.deepEqual([await loaded(C), await loaded(A)], [[1, 2], [0]], 'the work joins its closing post');
});

test('a body that streams or moves while a page reads the store is not replaced', async t => {
  const s = await session(t, {}, ...made(A, B), ...stored(250, A)); await s.feed();
  const row = (await s.store.items()).find(row => row.at === 60); assert.ok(row);
  const seq = s.view.inputSeq({ type: 'entry', entry: row.entry }); assert.ok(seq !== undefined);
  const release = s.store.hold(), page = s.view.rowsPage(scope(A), 150);
  await new Promise(setImmediate);
  await Promise.race([s.store.append(moved(row.entry, B)).then(() => release()), page]);
  assert.ok(!own(await page, 150).includes('Question 60'));
  assert.deepEqual(own(await s.view.rowsPage(scope(B), 99), 99), ['Question 60']);
  await compareWindows(s, [B]);
});

test('a topic history projection keeps hidden input boundaries from the full transcript', async t => {
  const s = await session(t, {}, ...made(A, B), user(1, A), report(10, A), user(40, B), report(100, A)); await s.feed();
  const page = await s.view.rowsPage(scope(A), s.view.items().length);
  assert.deepEqual(page.change.rows.find(row => row.kind === 'run')?.summary.time, { type: 'elapsed', ms: 0 });
});

test('a history answer preserves a waiting prompt in a topic with no loaded row', async t => {
  const s = await session(t, {}, ...made(A, B), user(1, A), ...stored(129, B, 2)), model = createRowModel();
  await s.feed(); s.state({ queue: { steering: [], followUp: [{ id: 'later', text: 'Later', topic: A, attachments: [] }] } });
  applyFeed(model, [await s.reset()]);
  const list = model.scopes.get(A)?.list; assert.ok(list); assert.deepEqual(keysOf(list.rows), ['slater']);
  applyPage(model, beginPage(model, { type: 'page', scope: scope(A), before: list.from }), await s.view.rowsPage(scope(A), list.from));
  assert.deepEqual(keysOf(model.scopes.get(A)?.list.rows ?? []), ['u0', 'slater']);
});

test('a move below loaded history corrects its source, or reopens it when no row remains below', async t => {
  const users = new Map(Array.from({ length: 130 }, (_, seq) => [seq, seq === 2 ? C : seq % 7 === 0 ? B : A] as const));
  const s = await session(t, { metrics: true }, ...made(A, B, C), ...[...users].map(([seq, topic]) => user(seq + 1, topic))), feed = await followed(s), { model } = feed; feed.rows();
  const actual = (topic: TopicId) => { feed.rows(); return keysOf(model.scopes.get(topic)?.list.rows ?? []); }, keys = (topic: TopicId, from = 0) => [...users].filter(([seq, owner]) => seq >= from && owner === topic).map(([seq]) => 'u' + seq);
  const initial = model.scopes.get(A)?.list.from; assert.ok(initial && initial > 2);
  for (const topic of [A, B, C]) {
    for (let list = model.scopes.get(topic)?.list; list?.more; list = model.scopes.get(topic)?.list) applyPage(model, beginPage(model, { type: 'page', scope: scope(topic), before: list.from }), await s.view.rowsPage(scope(topic), list.from));
    assert.deepEqual(actual(topic), keys(topic));
  }
  const move = async (seq: number) => { const key = s.view.messageAt(seq); assert.ok(key?.type === 'entry'); await s.view.prepareMove(seq); await s.add(moved(key.entry, B)); users.set(seq, B); };
  await move(129); await move(3);
  assert.deepEqual([actual(A), actual(B), s.view.metrics?.rowMoves], [keys(A), keys(B, initial), { corrected: 1, reopened: 0 }]);
  for (let at = 200; at < 320; at++) { users.set(s.view.items().length, B); await s.add(user(at, B)); feed.rows(); }
  const lists = (await s.reset()).lists, from = (topic: TopicId) => lists.find(list => list.scope.type === 'topic' && list.scope.topic === topic)?.from ?? 0;
  assert.ok(from(A) > initial);
  const before = model.scopes.get(C)?.list.from ?? 0, pending = beginPage(model, { type: 'page', scope: scope(C), before }), response = await s.view.rowsPage(scope(C), before);
  await move(2); feed.rows();
  assert.equal(applyPage(model, pending, response), false);
  assert.deepEqual([actual(C), actual(B), s.view.metrics?.rowMoves], [[], keys(B, from(B)), { corrected: 1, reopened: 1 }]);
  await s.add(edit(B, { type: 'merge', into: A })); s.state();
  assert.deepEqual(actual(A), [...users.keys()].filter(seq => seq >= from(B)).map(seq => 'u' + seq)); assert.equal(model.scopes.has(B), false);
});

test('a move of an old closing post reopens the third topic in its folded segment', async t => {
  const s = await session(t, {}, ...made(A, B, C), piDraft(thinking('Before', 2, 'toolUse')), posted('script/0', A, 10, 'Post 0'), posted('script/1', C, 11, 'Post 1'), piDraft(thinking('Done', 20)), ...stored(134, C, 21)), feed = await followed(s), { model } = feed; feed.rows();
  const seq = s.view.inputSeq({ type: 'post', call: 'script/0' }), before = model.scopes.get(C)?.list.from; assert.ok(seq !== undefined && before !== undefined && before > seq);
  const page = { type: 'page', scope: scope(C), before } as const, loaded = () => model.scopes.get(C)?.list.rows.some(row => row.seq < before);
  applyPage(model, beginPage(model, page), await s.view.rowsPage(scope(C), before)); assert.ok(loaded());
  const pending = beginPage(model, page);
  await s.view.prepareMove(seq); await s.add(posted('script/0', B, 10));
  const records = feed.drain(); applyFeed(model, records);
  assert.ok(records.some(record => record.type === 'rows' && record.scopes.some(({ scope, history }) => history.type === 'reopen' && scope.type === 'topic' && scope.topic === C)));
  assert.deepEqual([model.scopes.get(C)?.list.from, loaded()], [before, false]);
  assert.equal(applyPage(model, pending, await s.view.rowsPage(scope(C), before)), false);
});

test('the hundred-message cut keeps the leading run and its joined notice after paging', async t => {
  const s = await session(t, { root: false }), live = await followed(s);
  await s.add(user(0), user(1)); await s.end(calls(2, call('earlier', 'read'))); await done(s, 'earlier', '', 2);
  s.view.notify('Joined earlier notice', 'info');
  await s.end(assistant([call('cutoff', 'read'), { type: 'text', text: 'Cutoff prose' }], 3)); await done(s, 'cutoff', 'done', 3); await s.add(...stored(99, A, 4));
  const expected = live.rows(); live.close();
  const later = await followed(s), list = (later.rows(), later.model.scopes.get('agent')?.list); assert.ok(list?.more);
  applyPage(later.model, beginPage(later.model, { type: 'page', scope: list.scope, before: list.from }), await s.view.rowsPage(list.scope, list.from));
  const joined = later.model.scopes.get('agent')?.list.rows ?? []; assert.deepEqual(plain(joined), plain(expected));
  const run = joined.find(row => row.kind === 'run' && row.key === 'r2'); assert.ok(run?.kind === 'run');
  assert.match(JSON.stringify([run, await runItems(s.view, [run])]), /Joined earlier notice/);
});

test('a late result below the stage floor reopens that scope and cancels its pending page', async t => {
  const s = await session(t, { root: false }); await s.end(calls(1, call('old', 'read'))); await s.add(...stored(104, A, 2));
  const feed = await followed(s), { model } = feed, agent = { type: 'agent' } as const; feed.rows();
  const floor = model.scopes.get('agent')?.list.from; assert.ok(floor);
  applyPage(model, beginPage(model, { type: 'page', scope: agent, before: floor }), await s.view.rowsPage(agent, floor));
  assert.equal(model.scopes.get('agent')?.list.from, 0);
  const id = beginPage(model, { type: 'page', scope: agent, before: 0 }), pending = await s.view.rowsPage(agent, 0);
  s.view.toolDone('old', [{ type: 'text', text: 'Late result' }], false, 200);
  const records = feed.drain(); applyFeed(model, records);
  assert.deepEqual(records.flatMap(record => record.type === 'rows' ? record.scopes.filter(entry => entry.history.type === 'reopen') : []), [{ scope: agent, history: { type: 'reopen', from: floor, more: true } }]);
  applyPage(model, id, pending);
  assert.deepEqual([[...model.scopes.values()].some(scope => scope.pending), model.scopes.get('agent')?.list.from], [false, floor]);
});

test('a cursor from a released stage cannot resume the stage of another client', async t => {
  const s = await session(t, { root: false }), stale = () => assert.rejects(s.view.rowsPage({ type: 'agent' }, 0), { data: { kind: 'stale' } });
  await stale(); const reset = await s.reset(); await stale();
  await s.add(user(1000)); await s.feed();
  assert.ok((await s.reset()).version > reset.version);
  const again = await captureFeed<RowFeedRecord, { epoch: string; version: number }>({ open: s.view.openRows }, JSON.parse, { epoch: reset.epoch, version: reset.version }); t.after(again.close);
  assert.deepEqual(again.drain().map(record => record.type), ['state', 'notices', 'reset']);
});
