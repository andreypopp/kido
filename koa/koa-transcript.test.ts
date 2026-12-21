import assert from "node:assert/strict";
import { dispatcher } from '../webview/app/server.ts';
import { buildId } from './koa-build-fixture.ts';
import { bytesUrl } from './koa-program-fixture.ts';
import { createServer } from "node:http";

import { test, type TestContext } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionEntryToContextMessages, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolCall } from '@earendil-works/pi-ai';
import { ToolCallArgumentsStream } from '@earendil-works/pi-ai/utils/streaming-json';
import { captureFeed } from "./koa-feed-fixture.ts";
import { queueFeed } from "./koa-feed.ts";
import { transcript, appendBashOutput } from "./koa-transcript.ts";
import { through, type FullItem, type PageRecord, type Ref, type WireItem } from "./koa-records.ts";
import { shownInTopic, countedMessage, selectTopicRows } from './runs.ts';
import { BASH, MESSAGE, TOPIC } from './koa-topics.ts';
import { parseTopicId, parseRootSelection, type TopicId } from './records.ts';
import { referenceWindow } from './testdata/reference-window.ts';
import { seededPicker } from './testdata/seeded-picker.ts';
import { stateIdle } from './testdata/scenario-parts.ts';
import { createStore, installStore, patchStore, putItem, sorted } from './row-store.ts';
import { project } from './rows.ts';
import { stepsForItem } from './steps.ts';
const { foldTopics: fold, stepTopics: step } = await import('./koa-topics.ts');
const { foldTopics: referenceFold, stepTopics: referenceStep } = await import('./testdata/reference-topics.ts');

const references = new WeakMap<ReturnType<typeof fold>, ReturnType<typeof referenceFold>>();
function foldTopics(branch: readonly SessionEntry[]) {
  const topics = fold(branch);
  references.set(topics, referenceFold(branch));
  return topics;
}
function stepTopics(topics: ReturnType<typeof fold>, entry: SessionEntry) {
  const reference = references.get(topics); assert.ok(reference);
  referenceStep(reference, entry); step(topics, entry);
}

function compareWindows(view: ReturnType<typeof transcript>, topics: ReturnType<typeof foldTopics>, scopes: string[]) {
  const reference = references.get(topics); assert.ok(reference);
  const ranges = new Map<number, number>();
  for (const row of captureFeed(view, record, { epoch: view.epoch, after: -1 })()) if (row.type === 'item' && row.item.kind === 'work') {
    for (let seq = row.item.seq; seq <= row.item.through; seq++) ranges.set(seq, row.item.seq);
  }
  const head = (seq: number) => ranges.get(seq) ?? seq;
  for (const scope of ['all', ...scopes, 'ffffffff']) for (let before = 0; before <= view.items().length + 1; before++) {
    const selection = parseRootSelection(scope); assert.ok(selection);
    const { epoch, items, from, more }: { epoch: string; items: WireItem[]; from: number; more: boolean } = view.page(before, scope);
    assert.equal(epoch, view.epoch);
    const expected = referenceWindow(view.items(), reference, head(before), selection);
    const message = `${scope}, before ${before}`;
    assert.equal(from, head(expected.from), message); assert.equal(more, expected.more, message);
    assert.deepEqual(items.map(item => item.seq), [...new Set(expected.items.map(item => head(item.seq)))], message);
    const chosen = new Set(expected.items.map(item => item.seq));
    assert.deepEqual(JSON.parse(JSON.stringify(expand(view, items).filter(item => chosen.has(item.seq)))), JSON.parse(JSON.stringify(expected.items)), message);
  }
}

test('scoped windows agree with the batch projection after seeded topic edits', t => {
  const ids = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc'];
  for (const seed of [21, 94, 212]) {
    const topics = foldTopics([]), entries: SessionEntry[] = [];
    const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
    const append = (entry: Pick<Extract<SessionEntry, { type: 'custom' }>, 'type' | 'customType' | 'data'> | Pick<Extract<SessionEntry, { type: 'message' }>, 'type' | 'message'>) => {
      const next = { ...entry, id: (entries.length + 1).toString(16).padStart(8, '0'), parentId: entries.at(-1)?.id ?? null, timestamp: new Date(entries.length + 1).toISOString() };
      entries.push(next); stepTopics(topics, next);
    };
    const edit = (topic: string, change: object) => append({ type: 'custom', customType: TOPIC, data: { topic, change } });
    const move = (at: number, topic: string, index = 0) => append({ type: 'custom', customType: MESSAGE, data: { type: 'user', topic, at, index } });
    for (const id of ids) edit(id, { type: 'made' });
    const child = { role: 'custom' as const, customType: 'koa.notice', content: 'Inbound', display: true, details: { agent: { name: 'child' }, body: 'Inbound', inbound: { form: 'steer', relation: 'child' }, topic: ids[2] }, timestamp: 1 };
    append({ type: 'message', message: child }); view.message(child, 'end');
    edit(ids[2], { type: 'dropped' }); compareWindows(view, topics, ids);
    for (const [index, owner] of [ids[0], ids[2]].entries()) {
      const message = { role: 'user' as const, content: 'Same time ' + index, timestamp: 2 };
      move(2, owner, index); append({ type: 'message', message }); view.message(message, 'end');
    }
    compareWindows(view, topics, ids);
    edit(ids[2], { type: 'made' }); compareWindows(view, topics, ids);
    move(2, ids[1], 1); compareWindows(view, topics, ids);
    const pick = seededPicker(seed);
    const users: number[] = [];
    for (let i = 0; i < 36; i++) {
      const id = ids[pick(ids.length)], at = 100 + i;
      switch (pick(9)) {
        case 0: edit(id, { type: 'name', name: `Renamed ${i}`, by: 'user' }); break;
        case 1: edit(id, { type: 'archive', archived: !!pick(2) }); break;
        case 2: if (users.length) move(users[pick(users.length)], id); break;
        case 3: {
          view.command({ type: 'compaction', state: { type: 'running' } }, parseTopicId(id));
          if (pick(2)) view.command({ type: 'compaction', state: { type: 'failed', message: 'Failed' } });
          else view.message({ role: 'compactionSummary', summary: 'Saved', tokensBefore: 10, timestamp: at }, 'end');
          break;
        }
        case 4: {
          const call = `late-${i}`, destination = ids[pick(ids.length)];
          const args = { topic: destination, message: '' };
          const reply = { ...assistant(''), timestamp: at, stopReason: 'toolUse' as const, content: [{ type: 'toolCall' as const, id: call, name: 'post_message', arguments: args }] };
          view.message(reply, 'start'); compareWindows(view, topics, ids);
          args.message = 'Reply'; view.message(reply, 'update'); compareWindows(view, topics, ids);
          view.message(reply, 'end'); append({ type: 'message', message: reply });
          const isError = !!pick(2);
          if (!isError) {
            const postedTo = ids[pick(ids.length)], stored = parseTopicId(postedTo); assert.ok(stored);
            append({ type: 'custom', customType: MESSAGE, data: { type: 'post', call, topic: stored, at } });
            compareWindows(view, topics, ids); view.post(call, stored, args.message, at);
            append({ type: 'custom', customType: 'reply-annotations', data: { reply: { at, block: 0, length: 5 }, annotations: [{ type: 'question', kind: 'open', range: [0, 5] }] } });
            const annotation = entries.at(-1); if (annotation) view.annotation(annotation);
            edit(stored, { type: 'archive', archived: true }); compareWindows(view, topics, ids);
            edit(stored, { type: 'archive', archived: false }); compareWindows(view, topics, ids);
          }
          const result = { role: 'toolResult' as const, toolCallId: call, toolName: 'post_message', content: [], isError, timestamp: at + 1 };
          append({ type: 'message', message: result }); view.message(result, 'end');
          break;
        }
        case 5: {
          const message = { role: 'custom' as const, customType: 'koa.notice', content: 'Inbound', display: true, details: { agent: { name: 'child' }, body: 'Inbound', inbound: { form: 'steer', relation: 'child' }, topic: id }, timestamp: at };
          append({ type: 'message', message }); view.message(message, 'end'); break;
        }
        default: {
          const user = { role: 'user' as const, content: pick(2) ? 'Question' : '', timestamp: at };
          move(at, id); users.push(at); append({ type: 'message', message: user }); view.message(user, 'end');
          const reply = { ...assistant('Output'), timestamp: at + 1000 };
          append({ type: 'message', message: reply }); view.message(reply, 'start'); view.message(reply, 'end');
        }
      }
      compareWindows(view, topics, ids);
    }
    edit(ids[0], { type: 'merge', into: ids[1] }); compareWindows(view, topics, ids);
    edit(ids[1], { type: 'merge', into: ids[2] }); compareWindows(view, topics, ids);
    view.rebuild(entries, 'session'); compareWindows(view, topics, ids);
  }
});

test('clean scoped windows do not inspect an unrelated archived row', t => {
  const A = parseTopicId('aaaaaaaa'); assert.ok(A);
  const topics = foldTopics([{ type: 'custom', id: '00000001', parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic: A, change: { type: 'made' } } }]);
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics, activityChanged: () => view.topicActivity() }); t.after(() => view.close());
  stepTopics(topics, { type: 'custom', id: '00000002', parentId: '00000001', timestamp: new Date(2).toISOString(), customType: TOPIC, data: { topic: A, change: { type: 'archive', archived: true } } });
  view.notify('Hidden', 'info', A);
  view.notify('First visible', 'info'); view.notify('Newest', 'info');
  view.page(3, 'all');
  const sentinel = view.items()[0], kind = sentinel.kind;
  let reads = 0;
  Object.defineProperty(sentinel, 'kind', { get: () => { reads++; return kind; } });
  view.page(3, 'all'); view.page(2, 'all');
  assert.equal(reads, 0, 'clean newest and older windows must not read the archived sentinel');
});

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "koa-transcript-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('history comes from the whole transcript and omits consecutive duplicates', t => {
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages });
  t.after(() => view.close());
  const messages = Array.from({ length: 111 }, (_, i) => [
    { role: 'user' as const, content: i === 110 ? ' prompt 109 ' : `prompt ${i}`, timestamp: 2 * i + 1 },
    { ...assistant(`answer ${i}`), timestamp: 2 * i + 2 },
  ]).flat();
  view.rebuild(...linked(messages, 'session'));
  const { entries } = view.historyEntries();
  assert.equal(entries.length, 100);
  assert.equal(entries[0], 'prompt 109');
  assert.equal(entries.at(-1), 'prompt 10');
});

test('run details resolve final agent and notice items and reject a stale revision', t => {
  const topics = foldTopics([]);
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics });
  t.after(() => view.close());
  view.message({ role: 'custom', customType: 'koa.notice', content: 'Result', display: true, timestamp: 1000,
    details: { agent: { name: 'child' }, body: 'Result', inbound: { form: 'steer', relation: 'child' } } }, 'end');
  view.message({ role: 'custom', customType: 'note', content: 'Remember', display: true, timestamp: 1100 }, 'end');
  const items = view.page(100, 'all').items;
  assert.deepEqual(items.map(item => item.kind), ['agent', 'notice']);
  const refs = items.map(({ seq, revision }) => ({ seq, revision }));
  const answer = view.iterateRuns(view.epoch, refs);
  assert.equal(answer.type, 'details');
  assert.deepEqual(answer.groups.map(group => [group.ref, group.current(), [...group.items].flatMap(item => stepsForItem(item)).map(step => step.kind)]),
    [[refs[0], true, ['agent']], [refs[1], true, ['notice']]]);
  assert.equal(view.iterateRuns(view.epoch, [{ ...refs[0], revision: refs[0].revision + 1 }]).type, 'stale');
});

function expand(view: ReturnType<typeof transcript>, rows: readonly WireItem[]): FullItem[] {
  const refs = rows.flatMap<Ref>(item => item.kind === 'digest' || item.kind === 'work' && item.role !== 'mixed' ? [{ seq: item.seq, revision: item.revision }] : []);
  const data = view.iterateRuns(view.epoch, refs); assert.equal(data.type, 'details');
  const groups = new Map(data.groups.map(group => [group.ref.seq, [...group.items]]));
  return rows.flatMap(item => item.kind === 'work' || item.kind === 'digest' ? groups.get(item.seq) ?? [] : [item]);
}
function readPage(view: ReturnType<typeof transcript>, before = 100, topic?: string) {
  return JSON.parse(JSON.stringify(expand(view, view.page(before, topic).items)));
}

function record(line: string | undefined) {
  assert.ok(line !== undefined);
  return JSON.parse(line);
}



test('rank queries skip wide prefixes and archived gaps, including after a move', t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  for (const hidden of [32, 2048]) {
    const topics = foldTopics([]), metrics = { nodes: 0, members: 0, contexts: 0, steps: 0, entryReads: 0 };
    const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics, historyMetrics: metrics, activityChanged: () => view.topicActivity() });
    t.after(() => view.close());
    const entry = (customType: string, data: unknown) => stepTopics(topics, { type: 'custom', id: '00000001', parentId: null, timestamp: '', customType, data });
    const edit = (topic: TopicId, change: object) => entry(TOPIC, { topic, change });
    const own = (topic: TopicId, at: number) => entry(MESSAGE, { type: 'user', topic, at, index: 0 });
    const user = (topic: TopicId, at: number) => { own(topic, at); view.message({ role: 'user', content: 'question', timestamp: at }, 'end'); };
    edit(A, { type: 'made' }); edit(B, { type: 'made' }); edit(A, { type: 'archive', archived: true });
    const aliases = Array.from({ length: 3 + Math.floor(hidden / 64) }, (_, index) => parseTopicId((index + 0x1000).toString(16).padStart(8, '0')));
    const source = aliases[0]; assert.ok(source);
    for (const id of aliases) { assert.ok(id); edit(id, { type: 'made' }); }
    user(A, 1);
    for (let i = 0; i < hidden; i++) view.notify('Wide prefix', 'info');
    for (let i = 0; i < 102; i++) {
      if (i === 50) for (let j = 0; j < hidden; j++) user(A, 1000 + j);
      user(source, i + 2);
    }
    for (const [index, id] of aliases.entries()) { assert.ok(id); edit(id, { type: 'merge', into: aliases[index + 1] ?? B }); }
    let sentinelReads = 0;
    const sentinel = view.items()[1], kind = sentinel.kind;
    Object.defineProperty(sentinel, 'kind', { get: () => { sentinelReads++; return kind; } });
    const check = (scope: string, before: number) => {
      Object.assign(metrics, { nodes: 0, members: 0, contexts: 0, steps: 0, entryReads: 0 });
      const page = view.page(before, scope);
      assert.equal(page.items.length, 100);
      assert.equal(sentinelReads, 0);
      assert.equal(metrics.steps, 0);
      assert.equal(metrics.members, 0);
      assert.equal(metrics.contexts, 0);
      const height = Math.ceil(Math.log2(before + 2));
      assert.ok(metrics.nodes <= 16 * height * height + 200, `${scope}: ${metrics.nodes} ordered nodes for ${before} rows`);
      assert.ok(metrics.entryReads <= 4 * height * height + 200, `${scope}: ${metrics.entryReads} cached entry reads for ${before} rows`);
    };
    check('all', view.items().length); check(B, view.items().length - 1);
    own(A, 103);
    check('all', view.items().length); check(B, view.items().length);
    view.message(assistant('first'), 'start');
    const steps = metrics.steps;
    view.message(assistant('first plus suffix'), 'update'); view.page(0, 'all');
    assert.equal(metrics.steps, steps);
  }
});

test('a failed replay does not disable history maintenance', t => {
  const dir = directory(t), topics = foldTopics([]);
  const view = transcript({ dir, flushMs: 1, topics: () => topics, sessionEntryToContextMessages: entry => {
    if (entry.id === 'image') mkdirSync(join(dir, 'images', '1.0.tmp'));
    return sessionEntryToContextMessages(entry);
  } }); t.after(() => view.close());
  const A = parseTopicId('aaaaaaaa'); assert.ok(A);
  const entry = (customType: string, data: unknown) => stepTopics(topics, { type: 'custom', id: '00000001', parentId: null, timestamp: '', customType, data });
  entry(TOPIC, { topic: A, change: { type: 'made' } });
  const user = (id: string, parentId: string | null, timestamp: number, content: Extract<AgentMessage, { role: 'user' }>['content']): SessionEntry => ({ type: 'message', id, parentId, timestamp: new Date(timestamp).toISOString(), message: { role: 'user', content, timestamp } });
  entry(MESSAGE, { type: 'user', topic: A, at: 1, index: 0 });
  const first = user('first', null, 1, 'Initial row'), image = user('image', 'first', 2, [{ type: 'image', data: 'eA==', mimeType: 'image/png' }]);
  assert.throws(() => view.rebuild([first, image], 'session'), /EISDIR/);
  entry(MESSAGE, { type: 'user', topic: A, at: 3, index: 0 });
  view.message({ role: 'user', content: 'After failure', timestamp: 3 }, 'end');
  const page = () => view.page(999, 'all').items;
  assert.ok(page().some((row: WireItem) => row.kind === 'user' && row.text === 'After failure'));
  entry(TOPIC, { topic: A, change: { type: 'archive', archived: true } });
  assert.ok(!page().some((row: WireItem) => row.kind === 'user' && row.text === 'After failure'));
});

test('a rebuild switches the epoch, fold and history together', t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  const entries = (topic: TopicId, content: string): SessionEntry[] => [
    { type: 'custom', id: '00000001', parentId: null, timestamp: '', customType: TOPIC, data: { topic, change: { type: 'made' } } },
    { type: 'custom', id: '00000002', parentId: '00000001', timestamp: '', customType: MESSAGE, data: { type: 'user', topic, at: 1, index: 0 } },
    { type: 'message', id: '00000003', parentId: '00000002', timestamp: new Date(1).toISOString(), message: { role: 'user', content, timestamp: 1 } },
  ];
  const oldBranch = entries(A, 'Old session'), newBranch = entries(B, 'New session'), oldFold = foldTopics(oldBranch);
  let topics = oldFold;
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  view.rebuild(oldBranch, 'old'); compareWindows(view, topics, [A, B]);
  const before = view.epoch;
  topics = foldTopics(newBranch);
  compareWindows(view, oldFold, [A, B]);
  view.rebuild(newBranch, 'new');
  assert.notEqual(view.epoch, before);
  const archive = (topic: TopicId): SessionEntry => ({ type: 'custom', id: '00000004', parentId: '00000003', timestamp: '', customType: TOPIC, data: { topic, change: { type: 'archive', archived: true } } });
  stepTopics(oldFold, archive(A)); compareWindows(view, topics, [A, B]);
  stepTopics(topics, archive(B)); compareWindows(view, topics, [A, B]);
  const reset = captureFeed(view, record)().find(row => row.type === 'reset');
  const replay = captureFeed(view, record, { epoch: view.epoch, after: -1 })().filter(row => row.type === 'item');
  assert.deepEqual(reset?.items.map((item: WireItem) => item.seq), [0], 'reset remains unfiltered');
  assert.deepEqual(replay.map(row => row.item), reset?.items);
});

test('counted wide rows set the cut but do not trim an own reply', t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  const topics = foldTopics([]), view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  const entry = (customType: string, data: unknown) => stepTopics(topics, { type: 'custom', id: '00000001', parentId: null, timestamp: '', customType, data });
  for (const topic of [A, B]) entry(TOPIC, { topic, change: { type: 'made' } });
  const user = (at: number, topic?: TopicId, content: Extract<AgentMessage, { role: 'user' }>['content'] = 'Question') => {
    if (topic) entry(MESSAGE, { type: 'user', topic, at, index: 0 });
    view.message({ role: 'user', content, timestamp: at }, 'end');
  };
  user(1, A);
  const call = { ...assistant(''), timestamp: 2, stopReason: 'toolUse' as const, content: [{ type: 'toolCall' as const, id: 'post', name: 'post_message', arguments: { topic: B, message: 'A question' } }] };
  view.message(call, 'end');
  entry(MESSAGE, { type: 'post', call: 'post', topic: B, at: 2 }); view.post('post', B, 'A question', 2);
  view.toolDone('post', [], false, 3);
  user(3, undefined, ' ');
  user(4, undefined, [{ type: 'image', data: 'eA==', mimeType: 'image/png' }]);
  for (let i = 0; i < 99; i++) user(i + 5);
  for (let i = 0; i < 50; i++) view.notify('Discarded wide stretch', 'info');
  view.annotation({ type: 'custom', id: 'reply', parentId: null, timestamp: new Date(500).toISOString(), customType: 'reply-annotations', data: { reply: { at: 2, block: 0, length: 10 }, annotations: [{ type: 'question', kind: 'open', range: [0, 10] }] } });
  const atReply = view.items().length;
  user(501, B);
  const page = view.page(atReply + 1, B);
  assert.deepEqual(page.items.map((row: WireItem) => row.kind), ['annotations', 'user']);
  assert.equal(page.from, atReply - 1); assert.equal(page.more, true);
  compareWindows(view, topics, [A, B]);
  view.retopic(2, A, () => { entry(MESSAGE, { type: 'post', call: 'post', topic: A, at: 2 }); });
  compareWindows(view, topics, [A, B]);
});

test('a non-primary topic pages past a gap of counted wide rows', t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  const topics = foldTopics([]), view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  const entry = (customType: string, data: unknown) => stepTopics(topics, { type: 'custom', id: '00000001', parentId: null, timestamp: '', customType, data });
  for (const topic of [A, B]) entry(TOPIC, { topic, change: { type: 'made' } });
  const user = (at: number, content: string, topic?: TopicId) => {
    if (topic) entry(MESSAGE, { type: 'user', topic, at, index: 0 });
    view.message({ role: 'user', content, timestamp: at }, 'end');
  };
  user(1, 'Primary', A);
  const call = { ...assistant(''), timestamp: 2, stopReason: 'toolUse' as const, content: [{ type: 'toolCall' as const, id: 'post', name: 'post_message', arguments: { topic: B, message: 'Older' } }] };
  view.message(call, 'end');
  entry(MESSAGE, { type: 'post', call: 'post', topic: B, at: 2 }); view.post('post', B, 'Older', 2);
  view.toolDone('post', [], false, 3);
  for (let at = 4; at < 106; at++) user(at, 'Session-wide');
  view.annotation({ type: 'custom', id: 'reply', parentId: null, timestamp: new Date(106).toISOString(), customType: 'reply-annotations', data: { reply: { at: 2, block: 0, length: 5 }, annotations: [{ type: 'question', kind: 'open', range: [0, 5] }] } });
  const before = view.items().length;
  user(107, 'Newer', B);
  const page = view.page(before, B);
  assert.equal(page.items.at(-1)?.kind, 'annotations');
  assert.deepEqual({ from: page.from, more: page.more, seqs: page.items.map((row: WireItem) => row.seq) }, { from: 2, more: true, seqs: Array.from({ length: 104 }, (_, index) => index + 2) });
});

test('a later folded post can move the start past the first selected tail', t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  const topics = foldTopics([]), metrics = { nodes: 0, members: 0, contexts: 0, steps: 0, entryReads: 0 };
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics, historyMetrics: metrics }); t.after(() => view.close());
  const entry = (customType: string, data: unknown) => stepTopics(topics, { type: 'custom', id: '00000001', parentId: null, timestamp: '', customType, data });
  for (const topic of [A, B]) entry(TOPIC, { topic, change: { type: 'made' } });
  entry(MESSAGE, { type: 'user', topic: A, at: 1, index: 0 });
  view.message({ role: 'user', content: 'Start', timestamp: 1 }, 'end');
  const post = (topic: TopicId, at: number) => {
    const call = `post-${at}`;
    entry(MESSAGE, { type: 'post', call, topic, at }); view.post(call, topic, `Message ${at}`, at);
  };
  post(A, 2);
  view.message({ ...assistant('First tail'), timestamp: 3 }, 'end');
  post(B, 4);
  compareWindows(view, topics, [A, B]);
  view.message({ ...assistant('Second tail'), timestamp: 5 }, 'end');
  compareWindows(view, topics, [A, B]);
  post(B, 6);
  compareWindows(view, topics, [A, B]);
  view.message({ ...assistant('Third tail'), timestamp: 7 }, 'end');
  compareWindows(view, topics, [A, B]);
  metrics.contexts = 0;
  const page = view.page(8, B);
  assert.equal(page.from, 5);
  assert.deepEqual(page.items.map((item: WireItem) => item.seq), [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(metrics.contexts, 1);
});

test('a topic-first post grows while pi parses its message string', t => {
  const A = parseTopicId('aaaaaaaa'); assert.ok(A);
  const topics = foldTopics([{ type: 'custom', id: 'made', parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic: A, change: { type: 'made' } } }]);
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  const parser = new ToolCallArgumentsStream();
  const call: ToolCall = { type: 'toolCall', id: 'stream', name: 'post_message', arguments: parser.append('{"topic":"aaaaaaaa') };
  const message = { ...assistant(''), content: [call] };
  view.message(message, 'start');
  assert.deepEqual(Object.keys(call.arguments), ['topic']);
  call.arguments = parser.append('","mess');
  assert.deepEqual(Object.keys(call.arguments), ['topic']);
  view.message(message, 'update');
  const posted = () => captureFeed(view, record)().find(row => row.type === 'reset').items.filter((item: WireItem) => item.kind === 'assistant' && item.post);
  assert.deepEqual(posted(), []);
  call.arguments = parser.append('age":"Hello');
  assert.deepEqual(Object.keys(call.arguments), ['topic', 'message']);
  view.message(message, 'update');
  assert.equal(posted().length, 1);
  assert.equal(posted()[0].topic, A);
  assert.deepEqual(posted()[0].blocks, [{ type: 'text', text: 'Hello' }]);
  call.arguments = parser.append(' world');
  view.message(message, 'update');
  assert.equal(posted()[0].topic, A);
  assert.deepEqual(posted()[0].blocks, [{ type: 'text', text: 'Hello world' }]);
  compareWindows(view, topics, [A]);
});

for (const partial of ['', 'Work', 'Old']) test(`unfinished post destination ${JSON.stringify(partial)} is not placed`, t => {
  const A = parseTopicId('aaaaaaaa'); assert.ok(A);
  const entries: SessionEntry[] = [
    { type: 'custom', id: 'made', parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic: A, change: { type: 'made' } } },
    { type: 'custom', id: 'old', parentId: 'made', timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic: A, change: { type: 'name', name: 'Old', by: 'user' } } },
    { type: 'custom', id: 'named', parentId: 'old', timestamp: new Date(2).toISOString(), customType: TOPIC, data: { topic: A, change: { type: 'name', name: 'Work', by: 'user' } } },
  ];
  const topics = foldTopics(entries), view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  const message = { ...assistant(''), stopReason: 'toolUse' as const, content: [{ type: 'toolCall' as const, id: 'post', name: 'post_message', arguments: { message: 'Already written', topic: partial } }] };
  view.message(message, 'start');
  const rows = (): WireItem[] => captureFeed(view, record)().find(row => row.type === 'reset').items;
  assert.deepEqual(rows().filter(item => item.kind === 'assistant' && item.post), [], 'unfinished destination must not create a post row');
  message.content[0].arguments.topic = A;
  view.message(message, 'update');
  assert.deepEqual(rows().filter(item => item.kind === 'assistant' && item.post), [], 'a matching partial id must not place a post');
  view.completeToolCall('post'); view.message(message, 'update');
  const posted = () => rows().flatMap(item => item.kind === 'assistant' && item.post ? [{ topic: item.topic, blocks: item.blocks }] : []);
  assert.deepEqual(posted(), [{ topic: A, blocks: [{ type: 'text', text: 'Already written' }] }]);
  message.content[0].arguments.message = 'Already written and delivered';
  view.message(message, 'update');
  assert.deepEqual(posted(), [{ topic: A, blocks: [{ type: 'text', text: 'Already written and delivered' }] }]);
  view.message(message, 'end');
  view.post('post', A, 'Already written and delivered', 3);
  entries.push({ type: 'message', id: 'message', parentId: 'named', timestamp: new Date(3).toISOString(), message }, { type: 'custom', id: 'posted', parentId: 'message', timestamp: new Date(4).toISOString(), customType: MESSAGE, data: { type: 'post', call: 'post', topic: A, at: 3 } });
  entries.push({ type: 'message', id: 'result', parentId: 'posted', timestamp: new Date(5).toISOString(), message: { role: 'toolResult', toolCallId: 'post', toolName: 'post_message', content: [{ type: 'text', text: 'Posted' }], isError: false, timestamp: 5 } });
  for (const entry of entries.slice(3)) stepTopics(topics, entry);
  const live = posted();
  view.rebuild(entries, 'session');
  assert.deepEqual(posted(), live);
  compareWindows(view, topics, [A]);
});

test('posts to a new name and a known topic have equal placement live and after rebuild', t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  const entries: SessionEntry[] = [{ type: 'custom', id: '00000001', parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic: A, change: { type: 'made' } } }];
  const topics = foldTopics(entries), view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  const message = { ...assistant(''), stopReason: 'toolUse' as const, content: [{ type: 'toolCall' as const, id: 'new', name: 'post_message', arguments: { topic: 'New subject', message: 'First post' } }, { type: 'toolCall' as const, id: 'known', name: 'post_message', arguments: { topic: A, message: 'Second post' } }] };
  view.message(message, 'start'); view.message(message, 'end');
  const append = (entry: SessionEntry) => { entry.parentId = entries.at(-1)?.id ?? null; entries.push(entry); stepTopics(topics, entry); };
  append({ type: 'message', id: '00000002', parentId: null, timestamp: new Date(2).toISOString(), message });
  append({ type: 'custom', id: '00000003', parentId: null, timestamp: new Date(3).toISOString(), customType: TOPIC, data: { topic: B, change: { type: 'made' } } });
  for (const [index, call, topic, text] of [[4, 'new', B, 'First post'], [6, 'known', A, 'Second post']] as const) {
    append({ type: 'custom', id: String(index).padStart(8, '0'), parentId: null, timestamp: new Date(index).toISOString(), customType: MESSAGE, data: { type: 'post', call, topic, at: message.timestamp } });
    view.post(call, topic, text, message.timestamp);
    const result = { role: 'toolResult' as const, toolCallId: call, toolName: 'post_message', content: [{ type: 'text' as const, text: 'Posted' }], isError: false, timestamp: index + 1 };
    view.message(result, 'end');
    append({ type: 'message', id: String(index + 1).padStart(8, '0'), parentId: null, timestamp: new Date(index + 1).toISOString(), message: result });
  }
  const order = () => view.items().flatMap(item => item.kind === 'assistant' && item.post ? [item.post.call] : []);
  const live = order().sort(); assert.deepEqual(live, ['known', 'new']);
  const projection = () => { const rows: WireItem[] = view.page(999, 'all', true).items;
    return rows.flatMap(row => row.kind === 'assistant' && row.post ? [[row.topic, row.post.call]] : []).sort(); };
  const before = projection();
  assert.deepEqual(before, [[A, 'known'], [B, 'new']]);
  view.rebuild(entries, 'session');
  assert.deepEqual(order().sort(), live);
  assert.deepEqual(projection(), before);
  compareWindows(view, topics, [A, B]);
});

test('an unchanged placed post is not retransmitted while another block streams', t => {
  const A = parseTopicId('aaaaaaaa'); assert.ok(A);
  const topics = foldTopics([{ type: 'custom', id: 'made', parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic: A, change: { type: 'made' } } }]);
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  const lines = captureFeed(view, record);
  const calls: ToolCall[] = [{ type: 'toolCall', id: 'post', name: 'post_message', arguments: { topic: A, message: 'A long post' } }, { type: 'toolCall', id: 'next', name: 'read', arguments: { path: '' } }];
  const message = { ...assistant(''), content: calls };
  view.message(message, 'start');
  const postItems = () => lines().filter(row => row.type === 'item' && row.item.post?.call === 'post');
  assert.equal(postItems().length, 1);
  for (const path of ['s', 'some', 'some/path']) {
    message.content[1].arguments.path = path;
    view.message(message, 'update'); captureFeed(view, String);
  }
  assert.equal(postItems().length, 1, 'unchanged post must not be retransmitted');
  const seq = postItems()[0].item.seq;
  for (const suffix of ['x'.repeat(10000), ' more', ' text']) {
    calls[0].arguments.message += suffix;
    view.message(message, 'update'); captureFeed(view, String);
  }
  assert.equal(postItems().length, 1, 'growing post must use suffix patches');
  const patches = () => lines().filter(row => row.type === 'patch' && row.seq === seq);
  assert.deepEqual(patches().map(row => row.blocks), [[{ index: 0, suffix: 'x'.repeat(10000) }], [{ index: 0, suffix: ' more' }], [{ index: 0, suffix: ' text' }]]);
  const B = parseTopicId('bbbbbbbb'); assert.ok(B);
  const text = calls[0].arguments.message; assert.ok(typeof text === 'string');
  calls[0].arguments.topic = B;
  view.post('post', B, text, 3);
  assert.equal(postItems().length, 2);
  assert.equal(postItems().at(-1).item.topic, B);
  view.toolDone('post', [{ type: 'text', text: 'Posted' }], false, 3);
  assert.equal(postItems().length, 2);
  assert.equal(patches().at(-1).final, true);
  message.content[1].arguments.path = 'some/path/finished';
  view.message(message, 'update'); captureFeed(view, String);
  assert.equal(postItems().length, 2, 'a final unchanged post must not be retransmitted');
});

test('root output and streamed posts update with their topic and rebuild from successful calls only', t => {
  t.mock.method(Date, 'now', () => 2);
  const A = parseTopicId('aaaaaaaa'); assert.ok(A);
  const entries: SessionEntry[] = [{ type: 'custom', id: '00000001', parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic: A, change: { type: 'made' } } }];
  const topics = foldTopics(entries);
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  const message = { ...assistant('Output'), timestamp: 2, stopReason: 'toolUse' as const, content: [{ type: 'text' as const, text: 'Output' }, { type: 'toolCall' as const, id: 'post', name: 'post_message', arguments: { topic: A, message: 'Hello' } }] };
  const lines = captureFeed(view, record);
  view.completeToolCall('post');
  view.message(message, 'start');
  view.textTime(0, 'started', 2); view.textTime(0, 'ended', 3);
  assert.deepEqual([...view.topicActivity()], [[A, 2]]);
  message.content[1] = { type: 'toolCall', id: 'post', name: 'post_message', arguments: { topic: A, message: 'Hello world' } };
  view.message(message, 'update'); view.toolRunning('post', 3);
  captureFeed(view, String);
  assert.deepEqual([...view.topicActivity()], [[A, 2]]);
  assert.ok(lines().some(row => row.type === 'patch' && row.seq === 1 && row.blocks.some((block: { suffix?: string }) => block.suffix === ' world')));
  view.message(message, 'end', 4);
  const entry: SessionEntry = { type: 'custom', id: '00000002', parentId: '00000001', timestamp: new Date(3).toISOString(), customType: MESSAGE, data: { type: 'post', call: 'post', topic: A, at: 2 } };
  entries.push(entry); stepTopics(topics, entry);
  view.post('post', A, 'Hello world', 2);
  const result = { role: 'toolResult' as const, toolCallId: 'post', toolName: 'post_message', content: [{ type: 'text' as const, text: 'Posted' }], isError: false, timestamp: 5 };
  view.message(result, 'end');
  const live = readPage(view, 99, 'all');
  assert.equal(live[0].blocks[0].type, 'output');
  assert.equal(live[0].blocks[0].started, 2); assert.equal(live[0].blocks[0].ended, 3);
  assert.deepEqual([...view.topicActivity()], []);
  assert.equal(live[0].blocks[1].post.topic, A);
  assert.deepEqual(live[1].post, { call: 'post' });
  assert.equal(live[1].topic, A); assert.equal(live[1].final, true);
  assert.equal(countedMessage(live[0]), false); assert.equal(countedMessage(live[1]), true);
  const all = view.page(99, 'all');
  assert.equal(all.from, 0);
  assert.equal(all.more, false);
  assert.deepEqual(all.items.map((item: WireItem) => item.seq), live.map((item: WireItem) => item.seq));
  const stored = expand(view, all.items)[0]; assert.ok(stored.kind === 'assistant');
  assert.equal(stored.topic, undefined, 'Plain output in the compact range has no topic');
  assert.equal(stored.blocks[1]?.type, 'tool', 'History retains the canonical post_message block');
  assert.equal(shownInTopic(stored, new Set([A])).blocks[1]?.type, 'text');
  assert.equal(shownInTopic(stored, new Set<TopicId>()).blocks[1]?.type, 'tool', 'A hidden destination exposes its retained tool block');
  const page = view.page(99, A);
  assert.ok(page.items.some((item: WireItem) => item.seq === 1));
  entries.push({ type: 'message', id: '00000003', parentId: '00000002', timestamp: new Date(2).toISOString(), message }, { type: 'message', id: '00000004', parentId: '00000003', timestamp: new Date(5).toISOString(), message: result });
  view.rebuild(entries, 'session');
  const rebuilt = captureFeed(view, record)().find(row => row.type === 'reset').items;
  const semantic = (item: FullItem) => item.kind === 'assistant' ? { post: item.post, blocks: item.blocks.map(block => block.type === 'tool' ? { type: block.type, post: block.post } : { type: block.type, text: block.text }), topic: item.topic, final: item.final } : item;
  assert.deepEqual(expand(view, rebuilt).map(semantic), live.map(semantic));
  const B = parseTopicId('bbbbbbbb'); assert.ok(B);
  const move: SessionEntry = { type: 'custom', id: '00000005', parentId: '00000004', timestamp: new Date(6).toISOString(), customType: MESSAGE, data: { type: 'post', call: 'post', topic: B, at: 2 } };
  const movedLines = captureFeed(view, record);
  entries.push(move); view.retopic(1, B, () => stepTopics(topics, move));
  const movedModel = view.items()[0]; assert.ok(movedModel.kind === 'assistant');
  const movedBlock = movedModel.blocks[1]; assert.ok(movedBlock.type === 'tool');
  assert.deepEqual(movedBlock.post, { type: 'topic', topic: B });
  assert.ok(movedLines().some(row => row.type === 'item' && row.item.kind === 'work' && row.item.seq === 0
    && row.item.posts?.some((post: { topic: string }) => post.topic === B)));
  assert.equal(view.iterateRuns(view.epoch, [{ seq: 0, revision: rebuilt[0].revision }]).type, 'stale');
  const caught = captureFeed(view, record, { epoch: view.epoch, after: 1 })().filter(row => row.type === 'item');
  assert.deepEqual(caught.map(row => [row.item.seq, row.item.kind]), [[0, 'work'], [2, 'retopic']]);
  assert.deepEqual(view.messageAt(1), { type: 'post', call: 'post', at: 2 });
  view.rebuild(entries, 'session');
  const movedReset = captureFeed(view, record)().find(row => row.type === 'reset');
  assert.equal(movedReset.items[1].topic, B);
  const moved = expand(view, movedReset.items)[0]; assert.equal(moved.kind, 'assistant');
  assert.equal(moved.blocks[1]?.type === 'tool' && moved.blocks[1].post?.type === 'topic' && moved.blocks[1].post.topic, B);
  const child = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages }); t.after(() => child.close());
  child.rebuild(entries.slice(0, -1), 'child');
  const childItems = child.items(); assert.equal(childItems.length, 1);
  assert.ok(childItems[0].kind === 'assistant'); assert.equal(childItems[0].blocks[0].type, 'text');
});

test('each streamed post starts its own activity after earlier thinking and user sends', t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  let clock = 100; t.mock.method(Date, 'now', () => clock);
  const entries: SessionEntry[] = [A, B].map((topic, index) => ({ type: 'custom', id: String(index), parentId: index ? '0' : null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic, change: { type: 'made' } } }));
  entries.push({ type: 'custom', id: 'user-topic', parentId: '1', timestamp: new Date(200).toISOString(), customType: MESSAGE, data: { type: 'user', topic: B, at: 200, index: 0 } });
  const topics = foldTopics(entries), view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  const message = { ...assistant('Thinking first'), timestamp: 100 };
  view.message(message, 'start');
  clock = 300; view.completeToolCall('first'); message.content.push({ type: 'toolCall', id: 'first', name: 'post_message', arguments: { topic: A, message: 'A post' } }); view.message(message, 'update');
  captureFeed(view, String);
  assert.deepEqual([...view.topicActivity()], [[A, 300]]);
  clock = 400; view.completeToolCall('second'); message.content.push({ type: 'toolCall', id: 'second', name: 'post_message', arguments: { topic: B, message: 'B post' } }); view.message(message, 'update');
  captureFeed(view, String);
  assert.deepEqual([...view.topicActivity()], [[A, 300], [B, 400]]);
  view.message({ ...message, stopReason: 'toolUse' }, 'end');
  entries.push({ type: 'message', id: 'model', parentId: entries.at(-1)?.id ?? null, timestamp: new Date(100).toISOString(), message: { ...message, stopReason: 'toolUse' } });
  for (const [call, topic, text] of [['first', A, 'A post'], ['second', B, 'B post']] as const) {
    const at = view.postAt(call); assert.ok(at !== undefined);
    const entry: SessionEntry = { type: 'custom', id: call + '-topic', parentId: null, timestamp: new Date(clock).toISOString(), customType: MESSAGE, data: { type: 'post', call, topic, at } };
    entry.parentId = entries.at(-1)?.id ?? null; entries.push(entry); stepTopics(topics, entry); view.post(call, topic, text, at);
    const result = { role: 'toolResult' as const, toolCallId: call, toolName: 'post_message', timestamp: clock, isError: false, content: [{ type: 'text' as const, text: 'Posted' }] };
    entries.push({ type: 'message', id: call + '-result', parentId: entry.id, timestamp: new Date(clock).toISOString(), message: result }); view.message(result, 'end');
  }
  const times = () => view.items().flatMap(item => item.kind === 'assistant' && item.post ? [[item.post.call, item.at]] : []);
  const live = times(); assert.deepEqual(live, [['first', 300], ['second', 400]]);
  view.rebuild(entries, 'session'); assert.deepEqual(times(), live);
});

test('text timing edges keep assistant updates in their scheduled batch', t => {
  const dir = directory(t), topics = foldTopics([]);
  const view = transcript({ dir, flushMs: 50, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  view.state({ ...stateIdle(dir), turn: { since: 1, from: 0, topics: [] } });
  const lines = captureFeed(view, record), message = assistant(''); message.content = [];
  view.message(message, 'start');
  message.content = [{ type: 'text', text: 'Finished output' }]; view.message(message, 'update');
  view.textTime(0, 'started', 100); view.textTime(0, 'ended', 200);
  assert.equal(lines().some(row => row.type === 'item' && row.item.kind === 'assistant' && row.item.blocks.length > 0), false);
  view.message(message, 'end');
  const item = lines().findLast(row => row.type === 'item' && row.item.kind === 'assistant')?.item;
  assert.equal(item?.final, true); assert.equal(item.blocks[0].started, 100); assert.equal(item.blocks[0].ended, 200);
});

test('streamed post activity is published once by the scheduled batch, not by each delta', t => {
  const A = parseTopicId('aaaaaaaa'); assert.ok(A);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const topics = foldTopics([]); let changes = 0;
  const view = transcript({ dir: directory(t), flushMs: 50, sessionEntryToContextMessages, topics: () => topics, activityChanged: () => { changes++; } }); t.after(() => view.close());
  stepTopics(topics, { type: 'custom', id: 'made', parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic: A, change: { type: 'made' } } });
  const message = assistant(''); view.message(message, 'start');
  view.completeToolCall('post');
  for (const text of ['one', 'one two', 'one two three']) { message.content = [{ type: 'toolCall', id: 'post', name: 'post_message', arguments: { topic: A, message: text } }]; view.message(message, 'update'); }
  assert.equal(changes, 0); assert.deepEqual([...view.topicActivity()], []);
  t.mock.timers.tick(50); assert.equal(changes, 1);
  message.content = [{ type: 'toolCall', id: 'post', name: 'post_message', arguments: { topic: A, message: 'one two three four' } }]; view.message(message, 'update');
  t.mock.timers.tick(50); assert.equal(changes, 1);
});

test('an unresolved failed post keeps its plain name live and rebuilt', t => {
  const topics = foldTopics([]), view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  const message = { ...assistant(''), stopReason: 'toolUse' as const, content: [{ type: 'toolCall' as const, id: 'bad-name', name: 'post_message', arguments: { topic: 'ffffffff', message: 'Not posted' } }] };
  const result = { role: 'toolResult' as const, toolCallId: 'bad-name', toolName: 'post_message', content: [{ type: 'text' as const, text: 'Unknown topic' }], isError: true, timestamp: 3 };
  view.message(message, 'start'); view.message(message, 'end'); view.message(result, 'end');
  const check = () => { const row = readPage(view, 99, 'all')[0]; const block = row.blocks[0];
    assert.deepEqual(block.post, { type: 'name', name: 'ffffffff' }); assert.equal(block.state.error, true); };
  check();
  view.rebuild([{ type: 'message', id: '00000001', parentId: null, timestamp: new Date(2).toISOString(), message }, { type: 'message', id: '00000002', parentId: '00000001', timestamp: new Date(3).toISOString(), message: result }], 'session');
  check();
});

test('failed and aborted posts empty their streamed text and are absent after rebuild', t => {
  const A = parseTopicId('aaaaaaaa'); assert.ok(A);
  for (const aborted of [false, true]) {
    const topics = foldTopics([{ type: 'custom', id: '00000001', parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic: A, change: { type: 'made' } } }]);
    const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
    const message = { ...assistant(''), content: [{ type: 'toolCall' as const, id: 'bad', name: 'post_message', arguments: { topic: A, message: 'Partial' } }] };
    view.completeToolCall('bad');
    view.message(message, 'start');
    assert.equal(view.items().length, 2);
    view.message({ ...message, stopReason: aborted ? 'aborted' : 'toolUse', ...(aborted ? { content: [{ type: 'toolCall', id: 'bad', name: 'post_message', arguments: {} }] } : {}) }, 'end');
    if (!aborted) view.toolDone('bad', [{ type: 'text', text: 'Failed' }], true, 3);
    const item = view.items()[1]; assert.ok(item.kind === 'assistant'); assert.deepEqual(item.blocks, [{ type: 'text', text: '' }]);
    assert.equal(item.final, true);
    if (aborted) { const model = view.items()[0]; assert.ok(model.kind === 'assistant'); const block = model.blocks[0]; assert.ok(block.type === 'tool'); assert.deepEqual(block.post, { type: 'topic', topic: A }); }
    const stored = { ...message, stopReason: aborted ? 'aborted' as const : 'toolUse' as const, ...(aborted ? { content: [{ type: 'toolCall' as const, id: 'bad', name: 'post_message', arguments: {} }] } : {}) };
    const entries: SessionEntry[] = [{ type: 'message', id: '00000002', parentId: null, timestamp: new Date(2).toISOString(), message: stored }];
    if (!aborted) entries.push({ type: 'message', id: '00000003', parentId: '00000002', timestamp: new Date(3).toISOString(), message: { role: 'toolResult', toolCallId: 'bad', toolName: 'post_message', content: [{ type: 'text', text: 'Failed' }], isError: true, timestamp: 3 } });
    view.rebuild(entries, 'session');
    assert.equal(view.items().some(row => row.kind === 'assistant' && row.post), false);
    assert.equal(view.items().some(countedMessage), false);
  }
});

test('Inbox history fills only older winners, including unread posts across the reset', t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  const entry = (customType: string, data: unknown): SessionEntry => ({ type: 'custom', id: String(next++).padStart(8, '0'), parentId: null,
    timestamp: new Date(1).toISOString(), customType, data });
  let next = 0;
  const topics = foldTopics([A, B].map(topic => entry(TOPIC, { topic, change: { type: 'made' } })));
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics, topicSeenAt: () => 3 }); t.after(() => view.close());
  const user = (topic: typeof A, at: number) => {
    stepTopics(topics, entry(MESSAGE, { type: 'user', topic, at, index: 0 }));
    view.message({ role: 'user', content: 'User ' + at, timestamp: at }, 'end');
  };
  const post = (topic: typeof A, at: number) => {
    const call = 'post-' + at;
    stepTopics(topics, entry(MESSAGE, { type: 'post', call, topic, at }));
    view.post(call, topic, 'Post ' + at, at);
    view.toolDone(call, [{ type: 'text', text: 'Posted' }], false, at);
  };
  user(A, 1); user(B, 2); post(B, 3); post(A, 4); user(A, 5);
  for (let at = 6; at < 112; at++) user(A, at);
  post(A, 112);
  const reset = captureFeed(view, record)().find(row => row.type === 'reset');
  assert.equal(reset.more, true);
  const before = reset.items[0].seq;
  const inbox = () => view.page(before, 'all', true);
  assert.deepEqual(inbox().items.map((item: WireItem) => [item.kind, item.at]), [['user', 2], ['assistant', 3], ['assistant', 4]]);
  view.retopic(1, A, () => stepTopics(topics, entry(MESSAGE, { type: 'user', topic: A, at: 2, index: 0 })));
  const moved = inbox();
  assert.deepEqual(moved.items.map((item: WireItem) => [item.kind, item.at]), [['assistant', 3], ['assistant', 4]]);
  assert.deepEqual([moved.from, moved.more, moved.epoch], [before, false, reset.epoch]);
});

test('a message move changes one user row and rebuild keeps the same projection', t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  const entry = (id: string, customType: string, data: unknown): SessionEntry => ({ type: 'custom', id, parentId: null, timestamp: new Date(1).toISOString(), customType, data });
  const entries: SessionEntry[] = [entry('00000001', TOPIC, { topic: A, change: { type: 'made' } }), entry('00000002', TOPIC, { topic: B, change: { type: 'made' } }),
    entry('00000003', MESSAGE, { type: 'user', topic: A, at: 7, index: 0 }), entry('00000004', MESSAGE, { type: 'user', topic: B, at: 7, index: 1 }),
    { type: 'message', id: '00000005', parentId: null, timestamp: new Date(7).toISOString(), message: { role: 'user', content: 'first', timestamp: 7 } },
    { type: 'message', id: '00000006', parentId: null, timestamp: new Date(7).toISOString(), message: { role: 'user', content: 'second', timestamp: 7 } }];
  entries.forEach((entry, index) => { entry.parentId = entries[index - 1]?.id ?? null; });
  const topics = foldTopics(entries), view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  view.rebuild(entries, 'session');
  assert.deepEqual(view.historyEntries(A).entries, ['first']);
  assert.deepEqual(view.historyEntries(B).entries, ['second']);
  const execution: SessionEntry = { type: 'message', id: '00000007', parentId: '00000006', timestamp: new Date(8).toISOString(), message: { role: 'bashExecution', timestamp: 8, command: 'unpaired', output: '', exitCode: 0, cancelled: false, truncated: false } };
  entries.push(execution); stepTopics(topics, execution); view.message(execution.message, 'end');
  const lines = captureFeed(view, record), epoch = view.epoch;
  const move = entry('00000008', MESSAGE, { type: 'user', topic: B, at: 7, index: 0 });
  move.parentId = '00000007'; entries.push(move); view.retopic(0, B, () => stepTopics(topics, move));
  const changes = lines().filter(row => row.type === 'item' && row.item.kind === 'retopic');
  assert.deepEqual(changes.map(row => row.item.ranges), [[[0, 0]]]);
  assert.deepEqual(captureFeed(view, record, { epoch: epoch, after: 2 })().filter(row => row.type === 'item'), changes);
  const live = view.page(99, B).items;
  assert.deepEqual(live.filter((row: WireItem) => row.kind === 'user').map((row: WireItem) => 'topic' in row ? row.topic : undefined), [B, B]);
  const bash = live.find(row => row.kind === 'bash'); assert.ok(bash);
  assert.equal(bash.topic, undefined);
  const replay = captureFeed(view, record, { epoch: epoch, after: -1 })().find(row => row.type === 'item' && row.item.kind === 'bash');
  assert.equal(replay.item.topic, undefined);
  view.rebuild(entries, 'session');
  assert.deepEqual(view.page(99, B).items, live.map((row: WireItem) => ({ ...row, revision: 0 })));
  assert.deepEqual(view.historyEntries(A).entries, []);
  assert.deepEqual(view.historyEntries(B).entries, ['second', 'first']);
  assert.deepEqual(view.historyEntries('all').entries, ['!unpaired', 'second', 'first']);
  stepTopics(topics, entry('00000009', MESSAGE, { type: 'user', topic: A, at: 9, index: 0 }));
  view.message({ role: 'user', content: 'third', timestamp: 9 }, 'end');
  assert.deepEqual(view.historyEntries(A).entries, ['third']);
  stepTopics(topics, entry('00000010', TOPIC, { topic: B, change: { type: 'merge', into: A } }));
  assert.deepEqual(view.historyEntries(A).entries, ['third', 'second', 'first']);
});
test('late bash ownership corrects the persisted row at its ordinal', t => {
  const topic = parseTopicId('aaaaaaaa'); assert.ok(topic);
  const execution = { role: 'bashExecution' as const, timestamp: 1, command: 'old', output: '', exitCode: 0, cancelled: false, truncated: false };
  const first = { type: 'message' as const, id: '00000001', parentId: null, timestamp: new Date(1).toISOString(), message: execution };
  const made: SessionEntry = { type: 'custom', id: '00000002', parentId: first.id, timestamp: new Date(2).toISOString(), customType: TOPIC, data: { topic, change: { type: 'made' } } };
  const next = { ...first, id: '00000003', parentId: made.id, message: { ...execution, command: 'new', timestamp: 3 } };
  const owner: SessionEntry = { type: 'custom', id: '00000004', parentId: next.id, timestamp: new Date(4).toISOString(), customType: BASH, data: { topic, sendId: 'sent' } };
  const topics = foldTopics([first]);
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  view.rebuild([first], 'session');
  const epoch = view.epoch, lines = captureFeed(view, record);
  for (const entry of [made, next, owner]) stepTopics(topics, entry);
  view.message(next.message, 'end', undefined, [], { id: 'sent', text: 'new' });
  const rows = () => view.page(99, 'all').items;
  const live = rows();
  assert.deepEqual(live.flatMap((row: WireItem) => row.kind === 'bash' ? [[row.seq, row.topic, row.sendId]] : []), [[0, topic, 'sent'], [1, undefined, undefined]]);
  assert.deepEqual(lines().filter(row => row.type === 'item').map(row => row.item.seq), [0, 1]);
  const caughtUp = captureFeed(view, record, { epoch: epoch, after: 0 })();
  assert.deepEqual(caughtUp.filter(row => row.type === 'item').map(row => row.item), live);
  assert.deepEqual(caughtUp.at(-1), { type: 'resume', epoch, after: 0 });
  assert.equal(view.epoch, epoch);
  view.rebuild([first, made, next, owner], 'session');
  assert.deepEqual(rows(), fresh(live));
  assert.deepEqual(view.historyEntries(topic).entries, ['!old']);
});

test('following saved entries seals work and replaces the running compaction with a digest', t => {
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages });
  t.after(() => view.close());
  const first: SessionEntry = { type: 'message', id: 'first', parentId: null, timestamp: new Date(1).toISOString(),
    message: { ...assistant(''), timestamp: 1, content: [{ type: 'thinking', thinking: 'First private body' }] } };
  const second: SessionEntry = { ...first, id: 'second', parentId: first.id, timestamp: new Date(2).toISOString(),
    message: { ...assistant(''), timestamp: 2, content: [{ type: 'thinking', thinking: 'Second private body' }] } };
  const compact: SessionEntry = { type: 'compaction', id: 'compact', parentId: second.id, timestamp: new Date(3).toISOString(),
    summary: 'Lead\n\nPrivate compaction body', tokensBefore: 100, firstKeptEntryId: first.id };
  view.rebuild([first], 'session');
  const epoch = view.epoch, events = captureFeed(view, record);
  view.appendEntry(second);
  view.command({ type: 'compaction', state: { type: 'running' } });
  view.appendEntry(compact);
  const rows = (): WireItem[] => view.page(99).items;
  const live = rows();
  assert.deepEqual(live.map(item => item.kind === 'work' ? [item.kind, item.seq, item.id] : [item.kind, item.seq]),
    [['work', 0, 0], ['work', 1, 1], ['digest', 2]]);
  const updates = events().flatMap(row => row.type === 'item' ? [[row.item.kind, row.item.seq]] : []);
  assert.deepEqual(updates, [['work', 1], ['command', 2], ['digest', 2]]);
  const replay = captureFeed(view, record, { epoch: epoch, after: 0 })();
  assert.deepEqual(replay.flatMap(row => row.type === 'item' ? [row.item] : []), JSON.parse(JSON.stringify(live.slice(1))));
  assert.deepEqual(replay.at(-1), { type: 'resume', epoch, after: 0 });
  assert.doesNotMatch(JSON.stringify(replay), /Second private body|Private compaction body/);
  const details = view.iterateRuns(epoch, live.slice(1).map(({ seq, revision }) => ({ seq, revision })));
  assert.equal(details.type, 'details');
  assert.match(JSON.stringify(details.groups.flatMap(group => [...group.items])), /Second private body.*Private compaction body/);
  view.rebuild([first, second, compact], 'session');
  assert.deepEqual(rows(), fresh(live));
});

test('a range of 500 tools and a compaction body stay out of reset, history and replay', t => {
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages });
  t.after(() => view.close());
  for (let index = 0; index < 500; index++) {
    const id = 'private-call-' + index;
    view.message({ ...assistant(''), stopReason: 'toolUse', content: [{ type: 'toolCall', id, name: 'private-tool', arguments: { path: 'private-arg' } }] }, 'end');
    view.toolDone(id, index === 499 ? [{ type: 'text', text: 'private-result' }, { type: 'image', data: png.toString('base64'), mimeType: 'image/png' }]
      : 'private-result', false, index);
  }
  view.message({ role: 'compactionSummary', summary: 'Lead\nprivate-summary', timestamp: 500, tokensBefore: 100 }, 'end');
  const reset = captureFeed(view, record)().find((row: PageRecord) => row.type === 'reset');
  assert.ok(reset);
  const replay = captureFeed(view, record, { epoch: view.epoch, after: 250 })().filter(row => row.type === 'item');
  const page = view.page(501);
  for (const items of [reset.items, page.items, replay.map(row => row.item)]) {
    assert.doesNotMatch(JSON.stringify(items), /private-(call|tool|arg|result|summary)|"blocks"/);
    assert.deepEqual(items.map((item: WireItem) => [item.kind, item.seq, through(item)]), [['work', 0, 499], ['digest', 500, 500]]);
  }
  const [work, summary] = reset.items;
  assert.equal(work.kind === 'work' && work.id, 0); assert.equal(summary.kind === 'digest' && summary.lead, 'Lead');
  const rows = expand(view, reset.items);
  assert.equal(rows.length, 501);
  assert.match(JSON.stringify(rows[499]), /private-call-499.*private-tool.*private-arg.*private-result/);
  const last = rows[499]; assert.equal(last.kind, 'assistant');
  const tool = last.blocks[0]; assert.equal(tool.type, 'tool'); assert.equal(tool.state.type, 'done');
  assert.deepEqual(tool.state.result.images.map(({ width, height }) => [width, height]), [[1, 1]]);
  assert.equal(rows[500].kind === 'summary' && rows[500].text, 'Lead\nprivate-summary');
  assert.deepEqual(view.page(250).items, []);
});

test('settling seals a final suffix and a late parallel result seals its original owner', t => {
  const dir = directory(t), view = transcript({ dir, flushMs: 1, sessionEntryToContextMessages });
  t.after(() => view.close());
  const idle = stateIdle(dir);
  view.state({ ...idle, turn: { since: 1, from: 0, topics: [] } });
  const events = captureFeed(view, record);
  const parallel = { ...assistant(''), stopReason: 'toolUse' as const, content: ['left', 'right'].map(id => ({
    type: 'toolCall' as const, id, name: 'read', arguments: { path: id },
  })) };
  view.message(parallel, 'end');
  view.toolDone('left', 'left result', false, 3);
  view.message(assistant('This is a boundary.'), 'end');
  assert.equal(events().some(row => row.type === 'item' && row.item.kind === 'work'), false);
  view.toolDone('right', 'right result', false, 4);
  const sealed = events().findLast(row => row.type === 'item' && row.item.kind === 'work');
  assert.equal(sealed?.item.seq, 0);
  const original = expand(view, [sealed.item])[0];
  assert.equal(original.kind, 'assistant');
  assert.deepEqual(original.blocks.map(block => block.type === 'tool' && block.state.type === 'done' && block.state.result.text), ['left result', 'right result']);
  view.message({ ...assistant(''), content: [{ type: 'thinking', thinking: 'final suffix' }] }, 'end', 6);
  const raw = events().findLast(row => row.type === 'item' && row.item.seq === 2);
  assert.equal(raw.item.kind, 'assistant'); assert.equal(raw.item.final, true);
  view.state(idle);
  const final = events().findLast(row => row.type === 'item' && row.item.seq === 2);
  assert.equal(final.item.kind, 'work'); assert.ok(final.item.revision > raw.item.revision);
  const resumed = captureFeed(view, record, { epoch: view.epoch, after: 1 }, idle.view.id);
  assert.deepEqual(resumed().filter(row => row.type === 'item' || row.type === 'resume'), [final, { type: 'resume', epoch: view.epoch, after: 1 }]);
});

test('a late result replaces a compact head inside the merged host range', t => {
  const dir = directory(t), view = transcript({ dir, flushMs: 1, sessionEntryToContextMessages });
  t.after(() => view.close());
  view.state({ ...stateIdle(dir), turn: { since: 1, from: 0, topics: [] } });
  const events = captureFeed(view, String), store = createStore();
  const feed = () => {
    for (const data of events().splice(0)) {
      const row: PageRecord = record(data);
      if (row.type === 'reset') installStore(store, row.epoch, row.items);
      else if (row.type === 'item') putItem(store, row.item);
      else if (row.type === 'patch') assert.equal(patchStore(store, row).type, 'applied');
    }
  };
  view.message({ ...assistant(''), stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'late', name: 'read', arguments: {} }] }, 'end');
  for (const text of ['First final', 'Second final']) {
    view.message({ ...assistant(''), stopReason: 'toolUse', content: [{ type: 'thinking', thinking: text }] }, 'end');
  }
  view.message(assistant('Boundary'), 'end');
  feed();
  assert.deepEqual(sorted(store).map(item => [item.kind, item.seq, through(item)]), [['assistant', 0, 0], ['assistant', 1, 1], ['work', 2, 2], ['assistant', 3, 3]]);
  assert.equal(store.after, -1);
  view.toolDone('late', 'Done', false, 4);
  feed();
  assert.deepEqual(sorted(store).map(item => [item.kind, item.seq, through(item)]), [['work', 0, 2], ['assistant', 3, 3]]);
  assert.equal(store.after, 3);
});

test('a failed tentative post does not seal the open suffix at its provisional boundary', t => {
  const A = parseTopicId('aaaaaaaa'); assert.ok(A);
  const topics = foldTopics([{ type: 'custom', id: 'made', parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC,
    data: { topic: A, change: { type: 'made' } } }]);
  const dir = directory(t), view = transcript({ dir, flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  const idle = stateIdle(dir);
  view.state({ ...idle, turn: { since: 1, from: 0, topics: [] } });
  const events = captureFeed(view, record);
  view.message({ ...assistant(''), stopReason: 'toolUse', content: [{ type: 'thinking', thinking: 'Earlier ended work' }] }, 'end');
  view.message({ ...assistant(''), stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'bad', name: 'post_message', arguments: { topic: A, message: 'Provisional' } }] }, 'end');
  const snapshot = captureFeed(view, record)().find(row => row.type === 'reset');
  assert.ok(snapshot.items.some((row: WireItem) => row.kind === 'assistant' && !!row.post && !row.final));
  view.toolDone('bad', 'Failed to post', true, 4);
  assert.equal(events().some(row => row.type === 'item' && row.item.kind === 'work'), false);
  view.state(idle);
  const seals = events().filter(row => row.type === 'item' && row.item.kind === 'work');
  assert.ok(seals.some(row => row.item.seq === 0));
  assert.ok(seals.some(row => row.item.summary?.failed === true && !row.item.posts));
  const replay = captureFeed(view, record)().find(row => row.type === 'reset');
  assert.doesNotMatch(JSON.stringify(replay), /Earlier ended work|Provisional|Failed to post/);
});

test('a topic window files work steps by the posts after them, as the live projection does', t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  const topics = foldTopics([A, B].map((topic, index): SessionEntry => ({ type: 'custom', id: String(index).padStart(8, '0'), parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic, change: { type: 'made' } } })));
  stepTopics(topics, { type: 'custom', id: '00000005', parentId: null, timestamp: new Date(1).toISOString(), customType: MESSAGE, data: { type: 'user', topic: A, at: 1, index: 0 } });
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  view.message({ role: 'user', content: 'in A', timestamp: 1 }, 'end');
  view.message({ ...assistant(''), content: [{ type: 'thinking', thinking: 'Work for B' }] }, 'end');
  stepTopics(topics, { type: 'custom', id: 'post', parentId: null, timestamp: new Date(2).toISOString(), customType: MESSAGE, data: { type: 'post', call: 'post', topic: B, at: 2 } });
  view.post('post', B, 'Answer in B', 2);
  const window = (topic: TopicId) => selectTopicRows(view.page(99, topic).items, () => undefined, topic, 0).map(item => item.seq);
  const live = captureFeed(view, record)().filter(row => row.type === 'item' || row.type === 'reset').flatMap(row => row.type === 'reset' ? row.items : [row.item]);
  for (const topic of [A, B]) assert.deepEqual(window(topic), selectTopicRows(live, () => undefined, topic, 0).map(item => item.seq), topic);
  assert.deepEqual([window(A), window(B)], [[0], [1, 2]]);
  const pages: WireItem[] = [A, B].flatMap(topic => view.page(99, topic).items), store = [...new Map(pages.map(item => [item.seq, item])).values()].sort((a, b) => a.seq - b.seq);
  for (const topic of [A, B]) assert.deepEqual(selectTopicRows(store, () => undefined, topic, 0).map(item => item.seq), window(topic), 'the page projection of loaded pages equals the host window');
});
test('a sparse topic window counts posts not output and reports coverage', t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  const topics = foldTopics([A, B].flatMap((topic, index): SessionEntry[] => [
    { type: 'custom', id: String(index).padStart(8, '0'), parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic, change: { type: 'made' } } },
    { type: 'custom', id: String(index + 2).padStart(8, '0'), parentId: null, timestamp: new Date(1).toISOString(), customType: MESSAGE, data: { type: 'user', topic, at: index + 1, index: 0 } },
  ]));
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  view.message({ role: 'user', content: 'older A', timestamp: 1 }, 'end');
  view.message({ ...assistant(''), content: [{ type: 'thinking', thinking: 'First step' }] }, 'end');
  view.message({ role: 'user', content: 'hidden B boundary', timestamp: 2 }, 'end');
  view.message({ ...assistant(''), content: [{ type: 'thinking', thinking: 'Continuation' }, { type: 'text', text: 'First counted answer' }] }, 'end');
  for (let index = 0; index < 100; index++) {
    const call = 'answer-' + index;
    stepTopics(topics, { type: 'custom', id: call, parentId: null, timestamp: new Date(3 + index).toISOString(), customType: MESSAGE, data: { type: 'post', call, topic: A, at: 3 + index } });
    view.post(call, A, 'Answer ' + index, 3 + index);
  }
  const page = view.page(104, A);
  assert.equal(page.from, 4); assert.equal(page.more, true); assert.equal(page.items[0].seq, 4);
  assert.equal(page.items.some((item: WireItem) => item.seq === 2), false);
  assert.deepEqual(view.page(2, B), { epoch: view.epoch, from: 2, more: false, items: [] });
});
test('all history crosses archived-only spans and reopens after restore and merge', t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  const topics = foldTopics([A, B].map((topic, index): SessionEntry => ({ type: 'custom', id: 'made' + index, parentId: null, timestamp: new Date(0).toISOString(), customType: TOPIC, data: { topic, change: { type: 'made' } } })));
  const edit = (change: unknown) => stepTopics(topics, { type: 'custom', id: 'edit', parentId: null, timestamp: new Date(0).toISOString(), customType: TOPIC, data: { topic: B, change } });
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  const post = (call: string, topic: TopicId, text: string, at: number) => { stepTopics(topics, { type: 'custom', id: call, parentId: null, timestamp: new Date(at).toISOString(), customType: MESSAGE, data: { type: 'post', call, topic, at } }); view.post(call, topic, text, at); };
  post('old', A, 'old live', 0);
  for (let seq = 1; seq <= 150; seq++) post('hidden' + seq, B, 'archived', seq);
  for (let seq = 151; seq <= 251; seq++) post('live' + seq, A, 'live', seq);
  edit({ type: 'archive', archived: true });
  const fetchPage = (before: number) => view.page(before, 'all');
  const newest = fetchPage(252); assert.equal(newest.from, 152); assert.equal(newest.more, true); assert.equal(newest.items.length, 100);
  const oldest = fetchPage(newest.from); assert.deepEqual(oldest.items.map((row: WireItem) => row.seq), [0, 151]); assert.equal(oldest.from, 0); assert.equal(oldest.more, false);
  const empty = fetchPage(151); assert.deepEqual(empty.items.map((row: WireItem) => row.seq), [0]); assert.equal(empty.more, false);
  stepTopics(topics, { type: 'custom', id: 'moved-old', parentId: null, timestamp: new Date(0).toISOString(), customType: MESSAGE, data: { type: 'post', call: 'old', topic: B, at: 0 } });
  const prefix = fetchPage(152); assert.deepEqual(prefix.items.map((row: WireItem) => row.seq), [151]); assert.equal(prefix.from, 0); assert.equal(prefix.more, false);
  const remaining = fetchPage(252); assert.equal(remaining.from, 152); assert.equal(remaining.more, true);
  edit({ type: 'archive', archived: false });
  const restored = fetchPage(151); assert.equal(restored.from, 51); assert.equal(restored.items.length, 100); assert.equal(restored.more, true);
  edit({ type: 'merge', into: A });
  const merged = fetchPage(151); assert.equal(merged.from, 51); assert.equal(merged.items.length, 100); assert.equal(merged.more, true);
  const child = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages }); t.after(() => child.close());
  assert.throws(() => child.page(0, 'all'), { message: 'The history scope is invalid' });
});
test('large resets keep a stalled stream open until live output exceeds the cap', t => {
  const child = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages });
  t.after(() => child.close());
  for (let i = 0; i < 80; i++) child.message({ role: 'user', content: 'x'.repeat(16384), timestamp: i }, 'end');
  const { subscriber } = queueFeed(new AbortController().signal);
  child.open(subscriber, 'child');
  assert.ok(subscriber.bytes > 1 << 20);
  assert.equal(subscriber.closed, false);
  for (let i = 0; i < 80; i++) child.message({ role: 'user', content: 'y'.repeat(16384), timestamp: 100 + i }, 'end');
  assert.equal(subscriber.closed, true);
});

test('large reconnect replays keep a stalled stream open', t => {
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages });
  t.after(() => view.close());
  view.message({ role: 'user', content: 'initial', timestamp: 0 }, 'end');
  const snapshot = view.page(1);
  const last = snapshot.items.at(-1); assert.ok(last);
  const after = last.seq;
  for (let i = 0; i < 80; i++) view.message({ role: 'user', content: 'x'.repeat(16384), timestamp: i + 1 }, 'end');
  const { subscriber } = queueFeed(new AbortController().signal);
  view.open(subscriber, '', { epoch: snapshot.epoch, after });
  assert.ok(subscriber.bytes > 1 << 20);
  assert.equal(subscriber.closed, false);
});







test('rebuild replays the whole active branch across compactions', t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 }); t.after(() => view.close());
  const entries: SessionEntry[] = [
    { type: 'message', id: 'user', parentId: null, timestamp: new Date(1).toISOString(), message: { role: 'user', content: 'before', timestamp: 1 } },
    { type: 'message', id: 'reply', parentId: 'user', timestamp: new Date(123).toISOString(), message: assistant('Proceed?') },
    { type: 'custom', id: 'annotation', parentId: 'reply', timestamp: new Date(124).toISOString(), customType: 'reply-annotations', data: { reply: { at: 123, block: 0, length: 8 }, annotations: [{ type: 'question', kind: 'yes_no', range: [0, 8] }] } },
    { type: 'compaction', id: 'compact1', parentId: 'annotation', timestamp: new Date(125).toISOString(), summary: 'first summary', tokensBefore: 100, firstKeptEntryId: 'reply' },
    { type: 'custom_message', id: 'custom', parentId: 'compact1', timestamp: new Date(126).toISOString(), customType: 'test', content: 'custom body', display: true },
    { type: 'branch_summary', id: 'branch', parentId: 'custom', timestamp: new Date(127).toISOString(), summary: 'branch summary', fromId: 'sibling' },
    { type: 'message', id: 'middle', parentId: 'branch', timestamp: new Date(128).toISOString(), message: { role: 'user', content: 'middle', timestamp: 128 } },
    { type: 'compaction', id: 'compact2', parentId: 'middle', timestamp: new Date(129).toISOString(), summary: 'second summary', tokensBefore: 200, firstKeptEntryId: 'middle' },
    { type: 'message', id: 'last', parentId: 'compact2', timestamp: new Date(130).toISOString(), message: { ...assistant('after'), timestamp: 130 } },
    { type: 'message', id: 'sibling', parentId: 'user', timestamp: new Date(131).toISOString(), message: { role: 'user', content: 'excluded', timestamp: 131 } },
  ];
  view.rebuild(entries.slice(0, -1), 'session');
  const items = readPage(view);
  assert.deepEqual(items.map((item: WireItem) => item.kind), ['user', 'assistant', 'annotations', 'summary', 'notice', 'summary', 'user', 'summary', 'assistant']);
  assert.deepEqual(items.filter((item: WireItem) => item.kind === 'summary').map((item: { source: string; text: string }) => [item.source, item.text]), [['compaction', 'first summary'], ['branch', 'branch summary'], ['compaction', 'second summary']]);
  assert.deepEqual(items[2].reply, { seq: 1, block: 0 });
  assert.equal(items[4].text, 'custom body');
  assert.deepEqual(items.filter((item: WireItem) => item.kind === 'user').map((item: { text: string }) => item.text), ['before', 'middle']);
  assert.equal(items[8].blocks[0].text, 'after');
});


test('live compaction replaces its command without changing earlier items or epoch', t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 }); t.after(() => view.close());
  view.message({ role: 'user', content: 'before', timestamp: 1 }, 'end');
  const before = view.page(100);
  view.command({ type: 'compaction', state: { type: 'running' } });
  view.message({ role: 'compactionSummary', summary: 'saved', tokensBefore: 10, timestamp: 3 }, 'end');
  const after = view.page(100);
  assert.equal(after.epoch, before.epoch);
  assert.deepEqual(after.items[0], before.items[0]);
  assert.deepEqual(after.items.map((item: WireItem) => item.kind), ['user', 'digest']);
  assert.equal(after.items[1].seq, 1);
  assert.equal(after.items[1].at, 3);
});

const fresh = (items: object[]) => items.map(item => ({ ...item, revision: 0 }));

function linked(messages: readonly AgentMessage[], session?: string, extra: readonly SessionEntry[] = []): [SessionEntry[], string | undefined] {
  const entries: SessionEntry[] = messages.map((message, index) => ({ type: 'message', id: 'message-' + index, parentId: index ? 'message-' + (index - 1) : null, timestamp: new Date(message.timestamp).toISOString(), message }));
  const leaf = entries.at(-1)?.id ?? null;
  return [[...entries, ...extra.map(entry => entry.parentId === null ? { ...entry, parentId: leaf } : entry)], session];
}

function assistant(text: string, stopReason: "stop" | "error" = "stop"): Extract<AgentMessage, { role: "assistant" }> {
  return { role: "assistant", content: [{ type: "text", text }], api: "openai-responses", provider: "openai", model: "test", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason, timestamp: 123 };
}







test('live output bounds keep a UTF-8 tail and count omitted bytes', () => {
  assert.deepEqual(appendBashOutput({ text: 'first', cut: 4 }, '😀' + 'x'.repeat(16383)), { text: 'x'.repeat(16383), cut: 13 });
  assert.deepEqual(appendBashOutput({ text: '😀', cut: 0 }, 'x'.repeat(16380)), { text: '😀' + 'x'.repeat(16380), cut: 0 });
});

test('stored bash facts survive live conversion and authoritative rebuild', t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 }); t.after(() => view.close());
  const message = { role: 'bashExecution' as const, command: 'quiet', output: 'partial', exitCode: 2, cancelled: true, truncated: true, fullOutputPath: '/tmp/full', excludeFromContext: true, timestamp: 42 };
  view.message(message, 'end');
  const live = view.page(100).items;
  assert.deepEqual(live, [{ seq: 0, revision: 1, at: 42, final: true, kind: 'bash', command: 'quiet', result: { output: { text: 'partial', cut: 0 }, exit: 2, cancelled: true, truncated: true, fullOutputPath: '/tmp/full' }, excludeFromContext: true }]);
  view.rebuild(...linked([message]));
  assert.deepEqual(view.page(100).items, fresh(live));
});

test('post question annotations select the post topic live and after rebuild', t => {
  const topic = parseTopicId('aaaaaaaa'); assert.ok(topic);
  const message = { ...assistant(''), stopReason: 'toolUse' as const, content: [{ type: 'text' as const, text: 'Hidden output' }, { type: 'toolCall' as const, id: 'post', name: 'post_message', arguments: { topic, message: 'Proceed?😀' } }] };
  const entries: SessionEntry[] = [
    { type: 'custom', id: 'topic', parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic, change: { type: 'made' } } },
    { type: 'message', id: 'assistant', parentId: 'topic', timestamp: new Date(123).toISOString(), message },
    { type: 'custom', id: 'post', parentId: 'assistant', timestamp: new Date(124).toISOString(), customType: MESSAGE, data: { type: 'post', call: 'post', topic, at: 123 } },
    { type: 'message', id: 'result', parentId: 'post', timestamp: new Date(125).toISOString(), message: { role: 'toolResult', toolCallId: 'post', toolName: 'post_message', content: [{ type: 'text', text: 'Posted' }], isError: false, timestamp: 125 } },
    { type: 'custom', id: 'annotation', parentId: 'result', timestamp: new Date(126).toISOString(), customType: 'reply-annotations', data: { reply: { at: 123, block: 1, length: 9 }, annotations: [{ type: 'question', kind: 'yes_no', range: [0, 8] }] } },
  ];
  const topics = foldTopics(entries), view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1, topics: () => topics });
  t.after(() => view.close());
  view.message(message, 'end');
  view.post('post', topic, 'Proceed?😀', 123);
  const result = entries[3]; assert.ok(result.type === 'message');
  view.message(result.message, 'end');
  view.annotation(entries[4]);
  const project = () => {
    const items: WireItem[] = view.page(100, topic).items;
    const post = items.find(item => item.kind === 'assistant' && item.post);
    assert.ok(post?.kind === 'assistant');
    const selected = selectTopicRows(items, item => item.kind === 'annotations' ? item.reply.seq : undefined, topic, 0);
    const annotation = selected.find(item => item.kind === 'annotations');
    assert.ok(annotation?.kind === 'annotations');
    assert.deepEqual(annotation.reply, { seq: post.seq, block: 0 });
    assert.deepEqual(post.blocks, [{ type: 'text', text: 'Proceed?😀' }]);
    return annotation.annotations;
  };
  const live = project();
  view.rebuild(entries, 'session');
  assert.deepEqual(project(), live);
});

test('reply annotations resolve live and replay, validate code points and keep cursor and paging items', t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 });
  t.after(() => view.close());
  const message = assistant('😀 Pick one or two?');
  const question = { type: 'question', kind: 'choice', range: [2, 18], options: [[7, 10], [14, 17], [0, 1], [9, 8], [7, 30]] };
  const entry = { type: 'custom' as const, id: 'annotation', parentId: null, customType: 'reply-annotations', timestamp: new Date(124).toISOString(), data: { reply: { at: 123, block: 0, length: 18 }, annotations: [question, { ...question, type: 'future' }, { ...question, kind: 'future' }, { ...question, range: [18, 2] }, { ...question, range: [0, 19] }] } };
  view.message(message, 'start'); view.message(message, 'end');
  const events = captureFeed(view, String), epoch = record(events()[0]).epoch;
  view.annotation(entry);
  const item = { seq: 1, revision: 1, at: 124, final: true, kind: 'annotations', reply: { seq: 0, block: 0 }, annotations: [{ ...question, options: [[7, 10], [14, 17]] }] };
  assert.deepEqual(record(events().at(-1)).item, item);
  assert.deepEqual(captureFeed(view, record, { epoch, after: 0 })()[0].item, item);
  const live = view.page(100).items;
  for (const bad of [{ ...entry, data: { ...entry.data, reply: { ...entry.data.reply, length: 19 } } }, { ...entry, data: { ...entry.data, reply: { ...entry.data.reply, at: 999 } } }, { ...entry, data: { ...entry.data, annotations: [{ ...question, type: 'unknown' }] } }]) view.annotation(bad);
  assert.deepEqual(view.page(100).items, live);
  const replacement = { ...entry, id: 'replacement', parentId: entry.id, timestamp: new Date(126).toISOString(), data: { ...entry.data, annotations: [{ ...question, kind: 'open' }] } };
  view.annotation(replacement);
  const replaced = view.page(100).items;
  const annotation = replaced[2]; assert.equal(annotation.kind, 'annotations');
  const actualQuestion = annotation.annotations[0]; assert.equal(actualQuestion.kind, 'open');
  assert.equal(Object.hasOwn(actualQuestion, 'options'), false);
  view.rebuild(...linked([message, { ...assistant('Later'), timestamp: 130 }], 'same', [entry, replacement]));
  const replay = view.page(100).items;
  assert.deepEqual(JSON.parse(JSON.stringify(replay.slice(0, 3))), JSON.parse(JSON.stringify(fresh(replaced))));
  assert.deepEqual(replay.map((item: WireItem) => item.kind), ['assistant', 'annotations', 'annotations', 'assistant']);
  assert.deepEqual(JSON.parse(JSON.stringify(view.page(2).items)), JSON.parse(JSON.stringify(fresh(live))));
});

test('reply annotations keep disjoint questions and options in text order', t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 });
  t.after(() => view.close());
  view.rebuild(...linked([assistant('01234567890123456789')]));
  const question = (range: number[], options: number[][] = []) => ({ type: 'question', kind: 'choice', range, options });
  view.annotation({ type: 'custom', id: 'overlap', parentId: null, timestamp: new Date(124).toISOString(), customType: 'reply-annotations', data: {
    reply: { at: 123, block: 0, length: 20 },
    annotations: [question([8, 14]), question([2, 10], [[7, 9], [3, 6], [5, 8], [6, 7], [3, 4]]), question([10, 15]), question([15, 20]), question([2, 3])],
  } });
  const items = view.page(100).items;
  const annotations = items[1]; assert.equal(annotations.kind, 'annotations');
  assert.deepEqual(annotations.annotations, [question([2, 10], [[3, 6], [6, 7], [7, 9]]), question([10, 15]), question([15, 20])]);
});

test('reply annotation replay follows the active leaf, not another branch with the same reply', t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 });
  t.after(() => view.close());
  const message = assistant('Should I proceed?');
  const root = { type: 'message' as const, id: 'reply', parentId: null, timestamp: new Date(123).toISOString(), message };
  const left = { type: 'custom' as const, id: 'left', parentId: root.id, timestamp: new Date(124).toISOString(), customType: 'reply-annotations', data: { reply: { at: 123, block: 0, length: 17 }, annotations: [{ type: 'question', kind: 'open', range: [0, 17] }] } };
  const right = { ...left, id: 'right', timestamp: new Date(125).toISOString(), data: { ...left.data, annotations: [{ type: 'question', kind: 'yes_no', range: [0, 17] }] } };
  for (const [leaf, kind] of [[left, 'open'], [right, 'yes_no']] as const) {
    view.rebuild([root, leaf], 'branch');
    const items = view.page(100).items;
    assert.equal(items.length, 2);
    const annotations = items[1]; assert.equal(annotations.kind, 'annotations');
    const question = annotations.annotations[0]; assert.equal(question.type, 'question'); assert.equal(question.kind, kind);
  }
  view.rebuild([root], 'branch');
  assert.equal(view.page(100).items.length, 1);
  view.annotation({ ...left, timestamp: 'not a timestamp' });
  assert.equal(view.page(100).items.length, 1);
});

test('reply annotation replay keeps branch message order when timestamps go backward', t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 });
  t.after(() => view.close());
  view.rebuild(...linked([{ ...assistant('first'), timestamp: 200 }, { ...assistant('second'), timestamp: 100 }]));
  const items = view.page(100).items;
  assert.deepEqual(items.map(item => { assert.equal(item.kind, 'assistant'); const block = item.blocks[0]; assert.equal(block.type, 'text'); return block.text; }), ['first', 'second']);
});

test('startup notifications bind to the first session and not to a later session', t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 });
  view.notify('Extension failed to load', 'error');
  view.rebuild(...linked([], 'first-session'));
  const items = view.page(100).items;
  assert.equal(items.length, 1);
  const notice = items[0]; assert.equal(notice.kind, 'notify'); assert.equal(notice.text.text, 'Extension failed to load');
  view.rebuild(...linked([], 'second-session'));
  assert.deepEqual(view.page(100).items, []); view.close();
});

test('notifications are retained transcript items across reconnect and same-session rebuild', t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 }), first = assistant('before');
  view.rebuild(...linked([first], 'session-one'));
  view.notify('Remember this warning', 'warning');
  const live = view.page(100).items;
  assert.equal(live.length, 2);
  assert.equal(live[1].kind, 'notify'); assert.equal(live[1].text.text, 'Remember this warning');
  view.rebuild(...linked([first], 'session-one'));
  assert.deepEqual(view.page(100).items, fresh(live));
  const reconnect = captureFeed(view, record)()[0];
  assert.deepEqual(reconnect.items, fresh(live));
  const later = { ...assistant('after'), timestamp: live[1].at + 1 };
  view.rebuild(...linked([first, later], 'session-one'));
  assert.deepEqual(view.page(100).items.map((item: WireItem) => item.kind), ['assistant', 'notify', 'assistant']);
  view.notify('x'.repeat(20000), 'error');
  const notice = view.page(100).items.at(-1); assert.equal(notice?.kind, 'notify');
  assert.deepEqual(notice.text, { text: 'x'.repeat(16384), cut: 3616 });
  view.rebuild(...linked([], 'new-session')); assert.deepEqual(view.page(100).items, []); view.close();
});

test('structured agent and job details render identically live and on rebuild', t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 }), log = join(directory(t), 'build.log');
  writeFileSync(log, '');
  const messages: AgentMessage[] = [
    { role: 'custom', customType: 'ko-message', display: true, timestamp: 1, content: 'Do not parse this header', details: { agent: { name: 'boss', session: 'boss-id', pane: 'pane_2' }, body: 'Review the module', inbound: { form: 'message', relation: 'parent', runtime: 'dev' } } },
    { role: 'custom', customType: 'ko-stream', display: true, timestamp: 2, content: 'Do not parse this output', details: { job: { id: 'j1', name: 'build', service: false, log, command: 'make', startedAt: 1, place: { type: 'mac' as const } }, batch: 'compiled', omitted: 2, cut: true } },
    { role: 'custom', customType: 'other-extension', display: true, timestamp: 3, content: 'plain notice', details: {} },
  ];
  for (const message of messages) view.message(message, 'end');
  const live = readPage(view);
  assert.deepEqual(live[0], { seq: 0, revision: 1, at: 1, final: true, kind: 'agent', direction: 'in', from: { name: 'boss', session: 'boss-id', pane: 'pane_2' }, text: { text: 'Review the module', cut: 0 }, inbound: { form: 'message', relation: 'parent', runtime: 'dev' } });
  assert.deepEqual(live[1], { seq: 1, revision: 1, at: 2, final: true, kind: 'job', job: { id: 'j1', name: 'build', service: false, log, command: 'make', startedAt: 1, place: { type: 'mac' as const } }, event: { type: 'stream', batch: { text: 'compiled', cut: 0 }, omitted: 2, cut: true } });
  assert.equal(live[2].kind, 'notice'); view.rebuild(...linked(messages));
  assert.deepEqual(readPage(view), fresh(live)); view.close();
});

test('agent forms and every job ending use typed details, capped bodies and strict shape checks', t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 }), agent = { name: 'worker' }, job = { id: 'j', name: 'build', service: false, log: '/tmp/log', command: 'make', startedAt: 1, place: { type: 'mac' as const } };
  const forms = [
    { customType: 'ko-steer', details: { agent, body: 'redirect', inbound: { form: 'steer' } }, inbound: { form: 'steer' } },
    { customType: 'ko-notice', details: { agent, inbound: { form: 'report' }, body: 'x'.repeat(20000) }, inbound: { form: 'report' } },
    { customType: 'ko-notice', details: { agent, inbound: { form: 'notice' }, body: 'notice' }, inbound: { form: 'notice' } },
    { customType: 'ko-notice', details: { agent, inbound: { form: 'ended', reported: false }, body: 'an ended form is not a notice' }, inbound: undefined },
  ];
  for (const [index, value] of forms.entries()) view.message({ role: 'custom', display: true, timestamp: index, customType: value.customType, content: 'Do not read me', details: value.details }, 'end');
  const ends = [{ type: 'exit', code: 0 }, { type: 'exit', code: 1 }, { type: 'signal', signal: 'SIGKILL' }, { type: 'failed', message: 'could not start' }, { type: 'timeout', seconds: 600 }, { type: 'stopped' }];
  for (const end of ends) view.message({ role: 'custom', display: true, timestamp: 5, customType: 'ko-notice', content: 'wrong', details: { kind: 'job', job: { ...job, end }, tail: 'tail' } }, 'end');
  view.message({ role: 'custom', display: true, timestamp: 6, customType: 'ko-notice', content: 'unknown', details: { agent, inbound: { form: 'ended' }, body: 'not a typed ending' } }, 'end');
  const items = readPage(view);
  assert.deepEqual(items.slice(0, forms.length - 1).map((item: { inbound: unknown }) => item.inbound), forms.slice(0, -1).map(value => value.inbound));
  assert.equal(items[forms.length - 1].kind, 'notice');
  assert.deepEqual(items[1].text, { text: 'x'.repeat(16384), cut: 3616 });
  assert.deepEqual(items.slice(forms.length, forms.length + ends.length).map((item: { event: { end: unknown } }) => item.event.end), ends);
  assert.equal(items.at(-1).kind, 'notice'); view.close();
});

test('agent tool cards keep full capped arguments and typed outcomes on live and replay paths', t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 }), message = assistant(''), log = join(directory(t), 'build.log');
  writeFileSync(log, '');
  message.content = [
    { type: 'toolCall', id: 'spawn', name: 'spawn_agent', arguments: { name: 'worker', task: 'x'.repeat(20000), model: 'provider/model' } },
    { type: 'toolCall', id: 'send', name: 'message_agent', arguments: { to: 'worker', message: 'Review', mode: 'steer' } },
    { type: 'toolCall', id: 'job', name: 'async_bash', arguments: { command: 'make', name: 'build' } },
  ];
  view.message(message, 'start');
  const row = view.page(100).items[0]; assert.equal(row.kind, 'assistant');
  const before = row.blocks[0]; assert.equal(before.type, 'tool');
  assert.deepEqual(before.agent?.text, { text: 'x'.repeat(16384), cut: 3616 }); assert.equal(before.agent?.outcome, undefined);
  const results: Extract<AgentMessage, { role: 'toolResult' }>[] = [
    { role: 'toolResult', toolCallId: 'spawn', toolName: 'spawn_agent', content: [{ type: 'text', text: 'do not parse this result' }], isError: false, timestamp: 200, details: { agent: { name: 'worker', session: 'worker-id', pane: 'pane_2' }, outcome: { ok: true } } },
    { role: 'toolResult', toolCallId: 'send', toolName: 'message_agent', content: [], isError: false, timestamp: 201, details: { to: 'worker', outcome: { ok: false, failure: 'refused', message: 'Not now' } } },
    { role: 'toolResult', toolCallId: 'job', toolName: 'async_bash', content: [], isError: false, timestamp: 202, details: { job: { id: 'j1', name: 'build', log, service: true, command: 'make', startedAt: 1, place: { type: 'mac' as const } }, stream: false } },
  ];
  for (const result of results) view.toolDone(result.toolCallId, result.content, result.isError, result.timestamp, undefined, undefined, result.details);
  const live = readPage(view)[0].blocks;
  assert.deepEqual(live[0].agent.to, { name: 'worker', session: 'worker-id', pane: 'pane_2' });
  assert.deepEqual(live[1].agent.outcome, { ok: false, failure: 'refused', message: 'Not now' }); assert.equal(live[1].agent.text.text, 'Review');
  assert.deepEqual(live[2].job, { id: 'j1', name: 'build', log, service: true, command: 'make', startedAt: 1, place: { type: 'mac' as const } });
  view.rebuild(...linked([message, ...results])); const replay = readPage(view)[0].blocks;
  assert.deepEqual(replay.map((block: { agent?: unknown; job?: unknown }) => [block.agent, block.job]), live.map((block: { agent?: unknown; job?: unknown }) => [block.agent, block.job])); view.close();
});

test("caps preserve UTF-8 and windows retain the newest hundred messages", t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 });
  view.message({ role: "bashExecution", command: "test", output: "a".repeat(16383) + "😀", exitCode: 0, cancelled: false, truncated: false, timestamp: 12 }, "end");
  const item = view.page(100).items[0];
  assert.equal(item.kind, "bash");
  if (item.kind !== "bash") return;
  assert.deepEqual(item.result.output, { text: "a".repeat(16383), cut: 4 });
  assert.equal(item.at, 12);
  for (let i = 0; i < 105; i++) view.message({ role: "user", content: `message ${i}`, timestamp: i }, "end");
  const page = view.page(106);
  assert.equal(page.items.length, 100);
  const first = page.items[0], last = page.items.at(-1);
  assert.equal(first.kind, 'user'); assert.equal(last?.kind, 'user');
  assert.equal(first.text, "message 5");
  assert.equal(last.text, "message 104");
  assert.equal(page.more, true);
  view.close();
});

test('tool-heavy reset and older pages count messages', t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 }); t.after(() => view.close());
  const messages: AgentMessage[] = [];
  for (let turn = 0; turn < 120; turn++) {
    messages.push({ role: 'user', content: 'Question ' + turn, timestamp: turn });
    for (let step = 0; step < 5; step++) {
      const id = turn + '-' + step;
      messages.push({ ...assistant(''), content: [{ type: 'toolCall', id, name: 'bash', arguments: { command: 'x'.repeat(4096) } }] });
      messages.push({ role: 'toolResult', toolCallId: id, toolName: 'bash', content: [{ type: 'text', text: 'y'.repeat(16384) }], isError: false, timestamp: turn });
    }
    messages.push(assistant('Answer ' + turn));
  }
  view.rebuild(...linked(messages));
  const counted = (item: WireItem) => item.kind === 'user' || item.kind === 'assistant' && item.blocks.some(block => block.type === 'text' && block.text.trim());
  const check = (page: { items: WireItem[]; more: boolean }, first: string) => {
    assert.equal(page.items.filter(counted).length, 100);
    assert.equal(page.items[0].kind === 'user' && page.items[0].text, first);
    assert.doesNotMatch(JSON.stringify(page), /"args"|"result"/);
    assert.equal(page.items.filter(item => item.kind === 'work').length, 250);
    assert.equal(expand(view, page.items).filter(item => item.kind === 'assistant' && !counted(item)).length, 250);
    assert.equal(page.more, true);
  };
  const reset = captureFeed(view, record)()[0];
  check(reset, 'Question 70');
  const newest = view.page(Number.MAX_SAFE_INTEGER);
  check(newest, 'Question 70');
  check(view.page(newest.items[0].seq), 'Question 20');
});


test("patches append only unchanged text prefixes and replace changed blocks", t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1000 });
  const lines = captureFeed(view, String);
  view.message(assistant("hello"), "start");
  view.message(assistant("hello world"), "update");
  captureFeed(view, String);
  assert.deepEqual(record(lines().findLast(line => line.includes('"type":"patch"'))).blocks, [{ index: 0, suffix: " world" }]);
  view.message(assistant("replacement"), "update");
  captureFeed(view, String);
  assert.deepEqual(record(lines().findLast(line => line.includes('"type":"patch"'))).blocks, [{ index: 0, block: { type: "text", text: "replacement" } }]);
  view.message(assistant("replacement", "error"), "end");
  const patch = record(lines().findLast(line => line.includes('"type":"patch"')));
  assert.equal(patch.stop, "error");
  assert.equal(patch.final, true);
  assert.deepEqual(patch.blocks, []);
  assert.equal(view.page(100).items[0].at, 123);
  const thinking = assistant("");
  thinking.content = [{ type: "thinking", thinking: "hidden", redacted: false }];
  view.message(thinking, "start");
  thinking.content = [{ type: "thinking", thinking: "hidden", redacted: true }];
  view.message(thinking, "update");
  captureFeed(view, String);
  assert.deepEqual(record(lines().findLast(line => line.includes('"type":"patch"'))).blocks, [{ index: 0, block: { type: "thinking", text: "hidden", redacted: true } }]);
  view.close();
});

test("a history snapshot holds only published state and carries the stream's revision", t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1000 });
  const lines = captureFeed(view, String);
  view.message(assistant("hello"), "start");
  view.message(assistant("hello world"), "update");
  const page = view.page(100).items[0];
  const patch = record(lines().findLast(line => line.includes('"type":"patch"')));
  assert.equal(page.kind, 'assistant'); const block = page.blocks[0]; assert.equal(block.type, 'text');
  assert.deepEqual([page.revision, block.text, patch.baseRevision, patch.revision, patch.blocks], [2, "hello world", 1, 2, [{ index: 0, suffix: " world" }]]);
  view.message(assistant("hello world!"), "update");
  captureFeed(view, String);
  const next = record(lines().findLast(line => line.includes('"type":"patch"')));
  assert.deepEqual([next.baseRevision, next.revision, next.blocks], [2, 3, [{ index: 0, suffix: "!" }]]);
  view.close();
});

test("tool timing survives assistant updates and reaches patches", t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1000 });
  const message = assistant("");
  message.content = [{ type: "toolCall", id: "call", name: "read", arguments: { path: "file" } }];
  const lines = captureFeed(view, String);
  view.message(message, "start");
  view.toolRunning("call", 200);
  view.toolPartial("call", [{ type: "text", text: "partial" }]);
  view.toolDone("call", [{ type: "text", text: "done" }], false, 250, 49);
  view.message(message, "end");
  const item = readPage(view)[0];
  assert.equal(item.kind, "assistant");
  if (item.kind !== "assistant") return;
  assert.deepEqual(item.blocks[0], { type: "tool", id: "call", name: "read", args: { text: '{"path":"file"}', cut: 0 }, state: { type: "done", result: { text: "done", cut: 0, images: [] }, error: false }, started: 200, ended: 250, durationMs: 49 });
  assert.equal(lines().some(line => line.includes('"started":200') && line.includes('"ended":250') && line.includes('"durationMs":49')), true);
  assert.equal(lines().some(line => line.includes('"text":"partial"')), false);
  view.rebuild(...linked([message, { role: "toolResult", toolCallId: "call", toolName: "read", content: [{ type: "text", text: "saved" }], isError: false, timestamp: 300 }]));
  const restored = readPage(view)[0];
  assert.equal(restored.kind, "assistant");
  if (restored.kind === "assistant" && restored.blocks[0].type === "tool") assert.deepEqual({ started: restored.blocks[0].started, ended: restored.blocks[0].ended }, { started: 123, ended: 300 });
  else assert.fail("The restored tool is missing");
  view.close();
});

test("bash exit codes come from structured results or the status footer", t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1000 });
  const message = assistant("");
  message.content = [{ type: "toolCall", id: "call", name: "bash", arguments: { command: "make verify" } }];
  const block = () => readPage(view)[0].blocks[0];
  view.message(message, "start");
  view.toolDone("call", [{ type: "text", text: "failed\n\nCommand exited with code 101" }], true, 250, 49, { exit_code: 101 });
  assert.equal(block().exit, 101);
  assert.equal(block().state.result.text, "failed");
  view.rebuild(...linked([message, { role: "toolResult", toolCallId: "call", toolName: "bash", content: [{ type: "text", text: "saved\n\nCommand exited with code 7" }], isError: true, timestamp: 300 }]));
  assert.equal(block().exit, 7);
  assert.equal(block().state.result.text, "saved");
  view.close();
});

test("delivered attachment paths are data and a rebuild never guesses them", t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 });
  const lines = captureFeed(view, record);
  const file = { id: "upload", name: "data.txt", size: 4, path: "/tmp/copy/my data.txt", kind: "file" as const };
  const message = { role: "user" as const, timestamp: 1, content: "Inspect\n" + file.path };
  view.message(message, "start");
  view.message(message, "end", undefined, [file]);
  const item = lines().filter(record => record.type === "item").at(-1)?.item;
  assert.equal(item?.text, "Inspect");
  assert.deepEqual(item?.attachments, [file]);
  assert.equal(view.attachmentPath(0, 0), file.path);
  assert.equal(view.attachmentPath(0, 1), undefined);
  assert.equal(view.attachmentPath(1, 0), undefined);
  lines().length = 0;
  view.rebuild(...linked([message]));
  const rebuilt = lines().find(record => record.type === "reset")?.items[0];
  assert.equal(rebuilt?.text, message.content);
  assert.deepEqual(rebuilt?.attachments, []);
  assert.equal(view.attachmentPath(0, 0), undefined);
  view.close();
});

test("queued delivery keeps the submitted text and attachments through pi image normalization", t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 });
  const lines = captureFeed(view, record);
  const image = { id: 'image', name: 'image.png', path: '/tmp/image.png', kind: 'image' as const, size: 15, mimeType: 'image/png' };
  const file = { id: 'file', name: 'report.txt', path: '/tmp/report.txt', kind: 'file' as const, size: 3 };
  view.message({ role: 'user', timestamp: 1, content: '[image resized]' }, 'end', undefined, [image], { id: 'one', text: '' });
  view.message({ role: 'user', timestamp: 2, content: 'Inspect\n/tmp/report.txt\n\n[image dropped]' }, 'end', undefined, [file, image],
    { id: 'two', text: 'Inspect\n/tmp/report.txt' });
  assert.deepEqual(lines().flatMap(row => row.type === 'item' ? [[row.item.sendId, row.item.text, row.item.attachments]] : []),
    [['one', '', [image]], ['two', 'Inspect', [file, image]]]);
  view.close();
});

test("identical image partials emit no patch and changed bytes advance the wire revision", t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1000 });
  const lines = captureFeed(view, String);
  view.message({ ...assistant(""), content: [{ type: "toolCall", id: "image", name: "read", arguments: {} }] }, "start");
  const image = { type: "image" as const, mimeType: "image/png", data: Buffer.from("old").toString("base64") }, old = [image];
  view.toolPartial("image", old); captureFeed(view, String);
  const before = lines().length;
  view.toolPartial("image", old); captureFeed(view, String);
  assert.equal(lines().length, before);
  const next = [{ ...image, data: Buffer.from("new").toString("base64") }];
  view.toolPartial("image", next); captureFeed(view, String);
  assert.equal(lines().length, before + 1);
  const patch = record(lines().at(-1));
  assert.equal(patch.type, "patch");
  assert.deepEqual(patch.blocks[0].block.state.result.images, [{ id: "0.0.0", revision: 1, mimeType: "application/octet-stream", bytes: 3 }]);
  view.close();
});

test("rebuild sends reset then exactly one caller-supplied state and keeps the epoch format", t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1000 });
  const state = { jobs: [], topics: [], merged: [], pathEditor: false, agents: [], bash: [], compaction: 'idle' as const, name: "before", model: { provider: "test", id: "test" }, aborted: false, levels: [], cwd: "/tmp", home: "/tmp", dialogs: [], statuses: {}, queue: { steering: [], followUp: [] }, view: { id: "root", path: [{ id: "root", name: "pi", type: "agent" as const }], type: 'root' as const }, life: { type: "ready" as const } };
  view.state(state);
  const lines = captureFeed(view, record);
  assert.deepEqual(lines().map(record => record.type), ['state', 'reset']);
  const firstEpoch = lines()[1].epoch;
  assert.match(firstEpoch, /^[A-Za-z0-9_-]{22}$/);
  lines().length = 0;
  view.rebuild(...linked([{ role: "user", content: "restored", timestamp: 456 }]));
  view.state({ ...state, turn: { since: 1, from: 0, topics: [] }, name: "after" });
  const records = lines();
  assert.deepEqual(records.map(record => record.type), ["reset", "state"]);
  assert.deepEqual(records[0].items, [{ seq: 0, revision: 0, at: 456, final: true, kind: "user", text: "restored", images: [], attachments: [] }]);
  assert.match(records[0].epoch, /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(records[0].epoch, firstEpoch);
  assert.deepEqual(records[1], { ...state, type: "state", turn: { since: 1, from: 0, topics: [] }, name: "after" });
  view.close();
});

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==", "base64");

test("image references keep disk bytes beyond the feed window and serve missing and unknown images", async t => {
  const dir = directory(t);
  const view = transcript({ sessionEntryToContextMessages, dir, flushMs: 1 });
  const rpc = dispatcher({ 'koa-files': { calls: {}, streams: {}, bytes: { image: { values: 3, run: (_: object, id: string, key: Parameters<typeof view.imageFile>[1]) => view.imageFile(id, key) } } } }, buildId());
  const server = createServer((request, response) => { rpc(request, response); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => { view.close(); server.closeAllConnections(); server.close(() => resolve()); }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const get = (id: string, revision = 0, epoch = view.epoch) => fetch(bytesUrl(`http://127.0.0.1:${address.port}/`, 'image', {}, id, { epoch, revision }));
  const user = { role: "user" as const, timestamp: 1, content: [{ type: "text" as const, text: "Compare this" }, { type: "image" as const, mimeType: "image/png", data: png.toString("base64") }] };
  view.message(user, "end");
  const page = view.page(1);
  const item = page.items[0];
  assert.equal(item?.kind, "user");
  if (item?.kind !== "user") return;
  assert.ok(Array.isArray(item.images));
  assert.equal(item.images.length, 1);
  const image = item.images[0];
  assert.ok(image);
  assert.deepEqual(image, { id: image.id, revision: 0, mimeType: "image/png", bytes: png.length, width: 1, height: 1 });
  assert.deepEqual(readFileSync(join(dir, "images", image.id)), png);
  const call: Extract<AgentMessage, { role: "assistant" }> = { role: "assistant", timestamp: 2, api: "openai-responses", provider: "openai", model: "test", stopReason: "toolUse", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, content: [{ type: "toolCall", id: "a", name: "read", arguments: {} }, { type: "toolCall", id: "b", name: "read", arguments: {} }] };
  view.message(call, "start");
  const imageContent = { type: "image" as const, data: png.toString("base64"), mimeType: "image/png" }, content = [imageContent];
  view.toolPartial("a", content); view.toolRunning("b", 3);
  const path = join(dir, "images", "1.0.0"), inode = statSync(path).ino;
  view.toolPartial("a", content); view.toolRunning("b", 4);
  assert.equal(statSync(path).ino, inode, "an identical partial result must not rewrite its image");
  const changed = Buffer.from(png); changed.writeUInt8(changed.readUInt8(changed.length - 1) ^ 1, changed.length - 1);
  const replacement = [{ ...imageContent, data: changed.toString("base64") }];
  view.toolPartial("a", replacement); view.toolRunning("b", 5);
  const current = view.page(2);
  const block = current.items[1]?.kind === "assistant" ? current.items[1].blocks[0] : undefined;
  assert.ok(block?.type === "tool" && "result" in block.state && block.state.result);
  assert.equal(block.state.result.images[0]?.revision, 1);
  assert.deepEqual(Buffer.from(await (await get("1.0.0", 1)).arrayBuffer()), changed);
  view.toolDone("b", content, false, 6);
  view.toolDone("a", [], false, 7);
  assert.equal((await get("1.0.0", 1)).status, 500);
  assert.equal((await get("1.1.0")).status, 200, "another tool block keeps its image");
  for (let i = 0; i < 105; i++) view.message({ role: "user", timestamp: i + 2, content: "later" }, "end");
  const response = await get(image.id);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.equal(response.headers.get("content-length"), String(png.length));
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  rmSync(join(dir, "images", image.id));
  assert.equal((await get(image.id)).status, 500);
  assert.equal((await get("unknown")).status, 500);
  view.rebuild(...linked([user]));
  assert.deepEqual(readFileSync(join(dir, "images", image.id)), png);
  view.rebuild(...linked([]));
  assert.equal((await get(image.id)).status, 500);
  for (const [mimeType, data] of [["text/html", "<!doctype html><script>globalThis.pwned=true</script>"], ["image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg"><script>globalThis.pwned=true</script></svg>']]) {
    assert.ok(mimeType !== undefined && data !== undefined);
    view.rebuild(...linked([{ role: "user", timestamp: 1, content: [{ type: "image", mimeType, data: Buffer.from(data).toString("base64") }] }]));
    const response = await get("0.0");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/octet-stream");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("content-security-policy"), "sandbox; default-src 'none'");
    assert.equal(await response.text(), data);
  }
});

test("an aborted turn shows no provider error text and a real error still shows", t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 });
  view.message({ ...assistant("partial"), stopReason: "aborted", errorMessage: "Request was aborted" }, "end");
  view.message({ ...assistant("failed", "error"), errorMessage: "provider said no" }, "end");
  const items = view.page(100).items;
  assert.deepEqual(items.map(item => { assert.equal(item.kind, 'assistant'); return [item.stop, item.error]; }), [["aborted", ""], ["error", "provider said no"]]);
  view.close();
});

test('counted messages require user content or assistant text', () => {
  const base = { seq: 0, revision: 1, at: 1, final: true };
  const user = { ...base, kind: 'user' as const, text: ' ', images: [], attachments: [] };
  const cases: [WireItem, boolean][] = [
    [user, false], [{ ...user, text: 'hello' }, true],
    [{ ...user, images: [{ id: 'image', revision: 1, mimeType: 'image/png', bytes: 1 }] }, true],
    [{ ...user, attachments: [{ kind: 'file', id: 'file', name: 'file', size: 1, path: '/tmp/file' }] }, true],
    [{ ...base, kind: 'assistant', blocks: [{ type: 'tool', id: 'tool', name: 'bash', args: { text: '{}', cut: 0 }, state: { type: 'done', error: false, result: { text: 'output', cut: 0, images: [] } } }], stop: 'stop', error: '' }, false],
    [{ ...base, kind: 'assistant', blocks: [{ type: 'text', text: 'hello' }], stop: 'stop', error: '' }, true],
  ];
  for (const [item, expected] of cases) assert.equal(countedMessage(item), expected);
});
test('a job notice and a subagent report show only in the topic of their work', t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  const topics = foldTopics([A, B].map((topic, index): SessionEntry => ({ type: 'custom', id: String(index).padStart(8, '0'), parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic, change: { type: 'made' } } })));
  for (const [index, topic] of [A, B].entries()) stepTopics(topics, { type: 'custom', id: 'u' + index, parentId: null, timestamp: new Date(index + 1).toISOString(), customType: MESSAGE, data: { type: 'user', topic, at: index + 1, index: 0 } });
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  view.message({ role: 'user', content: 'in A', timestamp: 1 }, 'end');
  view.message({ role: 'user', content: 'in B', timestamp: 2 }, 'end');
  const job = { id: 'j1', name: 'sleep', service: false, log: '/tmp/log', command: 'sleep 1', startedAt: 1, place: { type: 'mac' } };
  view.message({ role: 'custom', customType: 'koa.notice', content: 'job ended', display: true, details: { kind: 'job', job: { ...job, end: { type: 'exit', code: 0 } }, tail: '', topic: A }, timestamp: 3 }, 'end');
  view.message({ role: 'custom', customType: 'koa.notice', content: 'report', display: true, details: { agent: { name: 'probe', session: 's1' }, body: 'probe done', inbound: { form: 'report', relation: 'child' }, topic: A }, timestamp: 4 }, 'end');
  const window = (topic: TopicId) => readPage(view, 99, topic).map((item: FullItem) => item.kind + ('topic' in item && item.topic ? ':' + item.topic : ''));
  assert.deepEqual([window(A), window(B)], [['user:' + A, 'job:' + A, 'agent:' + A], ['user:' + B]]);
  compareWindows(view, topics, [A, B]);
});
for (const promptStart of [false, true]) test(`topic windows hold the messages that start and end their segments, so loaded pages project as the host does (${promptStart ? 'session-wide segment' : 'topic segment'})`, t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'), C = parseTopicId('cccccccc'); assert.ok(A && B && C);
  const topics = foldTopics([A, B, C].map((topic, index): SessionEntry => ({ type: 'custom', id: String(index).padStart(8, '0'), parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic, change: { type: 'made' } } })));
  const user = (topic: TopicId | undefined, at: number) => { if (topic) stepTopics(topics, { type: 'custom', id: 'u' + at, parentId: null, timestamp: new Date(at).toISOString(), customType: MESSAGE, data: { type: 'user', topic, at, index: 0 } }); };
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  user(A, 1); view.message({ role: 'user', content: 'in A', timestamp: 1 }, 'end');
  if (promptStart) { user(undefined, 2); view.message({ role: 'user', content: 'ko prompt', timestamp: 2 }, 'end'); }
  view.message({ ...assistant(''), content: [{ type: 'thinking', thinking: 'W' }] }, 'end');
  user(B, 3); view.message({ role: 'user', content: 'in B', timestamp: 3 }, 'end');
  view.message({ ...assistant(''), content: [{ type: 'thinking', thinking: 'V' }] }, 'end');
  stepTopics(topics, { type: 'custom', id: 'post', parentId: null, timestamp: new Date(4).toISOString(), customType: MESSAGE, data: { type: 'post', call: 'post', topic: C, at: 4 } });
  view.post('post', C, 'Answer in C', 4);
  const all: WireItem[] = captureFeed(view, record)().flatMap(row => row.type === 'reset' ? row.items : row.type === 'item' ? [row.item] : []);
  const pages: WireItem[] = [A, C].flatMap(topic => view.page(99, topic).items);
  const store = [...new Map(pages.map(item => [item.seq, item])).values()].sort((a, b) => a.seq - b.seq);
  for (const topic of [A, C]) assert.deepEqual(selectTopicRows(store, () => undefined, topic, 0).map(item => item.seq), selectTopicRows(all, () => undefined, topic, 0).map(item => item.seq), topic);
  compareWindows(view, topics, [A, B, C]);
});
test('a report whose topic is not listed keeps its turn in its topic once that topic is listed', t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'), C = parseTopicId('cccccccc'); assert.ok(A && B && C);
  const topics = foldTopics([A, B, C].map((topic, index): SessionEntry => ({ type: 'custom', id: String(index).padStart(8, '0'), parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic, change: { type: 'made' } } })));
  for (const [index, topic] of [C, B].entries()) stepTopics(topics, { type: 'custom', id: 'u' + index, parentId: null, timestamp: new Date(index + 1).toISOString(), customType: MESSAGE, data: { type: 'user', topic, at: index + 1, index: 0 } });
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  view.message({ role: 'user', content: 'in C', timestamp: 1 }, 'end');
  view.message({ role: 'user', content: 'in B', timestamp: 2 }, 'end');
  view.message({ ...assistant(''), content: [{ type: 'thinking', thinking: 'W' }] }, 'end');
  view.message({ role: 'custom', customType: 'koa.notice', content: 'report', display: true, details: { agent: { name: 'kid', session: 's1' }, body: 'kid done', inbound: { form: 'report', relation: 'child' }, topic: A }, timestamp: 3 }, 'end');
  const post = (call: string, topic: TopicId, at: number) => { stepTopics(topics, { type: 'custom', id: call, parentId: null, timestamp: new Date(at).toISOString(), customType: MESSAGE, data: { type: 'post', call, topic, at } }); view.post(call, topic, 'Answer', at); };
  view.message({ ...assistant('private work'), timestamp: 4 }, 'end');
  const shows = (topic: TopicId) => projectTopic(view.page(99, topic).items, topic).map(row => row.seq);
  assert.deepEqual([shows(B), shows(C)], [[1, 2, 4], [0, 4]]);
  compareWindows(view, topics, [A, B, C]);
  view.message({ role: 'user', content: 'next', timestamp: 5 }, 'end');
  post('one', A, 6);
  assert.deepEqual([shows(A), shows(B)], [[3, 4, 5, 6], [1, 2]]);
  compareWindows(view, topics, [A, B, C]);
});
const projectTopic = (items: readonly WireItem[], topic: TopicId) => selectTopicRows(items, () => undefined, topic);

test('open work is wide until a new input files it with the start and joined topics', () => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'), C = parseTopicId('cccccccc'); assert.ok(A && B && C);
  const rows = [
    { kind: 'user', seq: 0, topic: A },
    { kind: 'assistant', seq: 1 },
    { kind: 'work', role: 'report', seq: 2, topic: B },
  ] as const;
  const views = (items: readonly (typeof rows[number] | { kind: 'user'; seq: number; topic: TopicId })[]) =>
    [A, B, C].map(topic => selectTopicRows(items, () => undefined, topic, 0).some(item => item.seq === 1));
  assert.deepEqual(views(rows), [true, true, true]);
  assert.deepEqual(views([...rows, { kind: 'user', seq: 3, topic: A }]), [true, true, false]);
});

for (const mode of ['starts', 'joins', 'post', 'sparse', 'merge'] as const) test(`delivery topics in a turn: ${mode}`, t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  const branch: SessionEntry[] = [];
  const custom = (customType: string, data: unknown): SessionEntry => ({ type: 'custom', id: String(branch.length), parentId: branch.at(-1)?.id ?? null, timestamp: new Date(branch.length).toISOString(), customType, data });
  for (const topic of [A, B]) branch.push(custom(TOPIC, { topic, change: { type: 'made' } }));
  branch.push(custom(MESSAGE, { type: 'user', topic: A, at: 1, index: 0 }));
  branch.push(custom(MESSAGE, { type: 'user', topic: B, at: 2, index: 0 }));
  branch.push(custom(MESSAGE, { type: 'user', topic: A, at: 8, index: 0 }));
  const topics = foldTopics(branch);
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  const append = (message: AgentMessage) => {
    const base = { id: String(branch.length), parentId: branch.at(-1)?.id ?? null, timestamp: new Date(message.timestamp).toISOString() };
    if (message.role === 'custom') branch.push({ ...base, type: 'custom_message', customType: message.customType, content: message.content, display: message.display, details: message.details });
    else if (message.role === 'user' || message.role === 'assistant' || message.role === 'toolResult') branch.push({ ...base, type: 'message', message });
    view.message(message, 'end');
  };
  const report = (topic: TopicId, timestamp: number) => append({ role: 'custom', customType: 'koa.notice', content: 'report', display: true, details: { agent: { name: 'probe', session: 's1' }, body: 'probe done', inbound: { form: 'report', relation: 'child' }, topic }, timestamp });
  const work = (timestamp: number, stopReason: 'stop' | 'toolUse') => append({ ...assistant(''), timestamp, stopReason, content: [{ type: 'thinking', thinking: `work ${timestamp}` }] });
  const post = (timestamp: number) => {
    const call = 'post';
    append({ ...assistant(''), timestamp, stopReason: 'toolUse', content: [{ type: 'toolCall', id: call, name: 'post_message', arguments: { topic: A, message: 'Answer' } }] });
    const entry = custom(MESSAGE, { type: 'post', call, topic: A, at: timestamp }); branch.push(entry); stepTopics(topics, entry);
    view.post(call, A, 'Answer', timestamp);
    append({ role: 'toolResult', timestamp, content: [{ type: 'text', text: 'sent' }], toolCallId: call, toolName: 'post_message', isError: false });
  };
  append({ role: 'user', content: 'earlier B', timestamp: 2 });
  append({ role: 'user', content: 'in A', timestamp: 1 });
  work(3, 'toolUse');
  if (mode === 'starts' || mode === 'sparse') { post(4); work(5, 'stop'); }
  report(B, 6);
  if (mode === 'sparse') report(A, 6);
  work(7, mode === 'post' ? 'toolUse' : 'stop');
  if (mode === 'post') { post(7); work(7, 'stop'); }
  if (mode === 'merge') {
    assert.deepEqual(view.turnTopics().map(row => row.topic), [A, B]);
    const entry = custom(TOPIC, { topic: B, change: { type: 'merge', into: A } }); branch.push(entry);
    stepTopics(topics, entry);
  } else append({ role: 'user', content: 'next A', timestamp: 8 });
  const check = () => {
    const all: WireItem[] = view.page(99, 'all').items;
    const loaded = (topic: TopicId) => projectTopic(view.page(99, topic).items, topic);
    const hasWork = (rows: WireItem[]) => rows.some(row => row.at === 7);
    if (mode === 'sparse') {
      assert.deepEqual(view.items().filter(item => item.kind === 'agent').map(item => item.starts), [true, undefined]);
      for (const topic of [A, B]) {
        const page = view.page(99, topic).items;
        assert.ok(page.length < all.length);
        assert.deepEqual(projectTopic(page, topic).map(row => row.seq), projectTopic(all, topic).map(row => row.seq));
      }
    } else if (mode === 'merge') {
      assert.deepEqual(view.turnTopics().map(row => row.topic), [A]);
      assert.deepEqual([hasWork(loaded(A)), hasWork(loaded(B))], [true, false]);
    } else {
      assert.deepEqual([hasWork(loaded(A)), hasWork(loaded(B))], mode === 'starts' ? [false, true] : mode === 'post' ? [true, false] : [true, true]);
      if (mode === 'post') assert.equal(loaded(B).some(row => row.kind === 'work' && row.role === 'report'), true);
    }
    compareWindows(view, topics, [A, B]);
  };
  check();
  view.rebuild(branch);
  check();
});
test('history windows keep the completed trailing work and its run owner across the post', t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  const topics = foldTopics([A, B].map((topic, index): SessionEntry => ({ type: 'custom', id: String(index).padStart(8, '0'), parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic, change: { type: 'made' } } })));
  for (const [index, topic] of [A, B].entries()) stepTopics(topics, { type: 'custom', id: 'user' + index, parentId: null, timestamp: new Date(index + 1).toISOString(), customType: MESSAGE, data: { type: 'user', topic, at: index + 1, index: 0 } });
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  view.message({ role: 'user', content: 'Other topic', timestamp: 1 }, 'end');
  view.message({ role: 'user', content: 'Check the release', timestamp: 2 }, 'end');
  view.message({ ...assistant(''), stopReason: 'toolUse', content: [{ type: 'thinking', thinking: 'Check the notes' }] }, 'end');
  stepTopics(topics, { type: 'custom', id: 'post', parentId: null, timestamp: new Date(3).toISOString(), customType: MESSAGE, data: { type: 'post', call: 'post', topic: B, at: 3 } });
  view.post('post', B, 'Ready', 3);
  view.message({ ...assistant(''), stopReason: 'toolUse', timestamp: 4, content: [{ type: 'toolCall', id: 'trailing-check', name: 'read', arguments: { path: '/tmp/check' } }] }, 'end');
  view.toolDone('trailing-check', [{ type: 'text', text: 'PASS' }], false, 5);
  view.message({ ...assistant('Done.'), timestamp: 6 }, 'end');
  compareWindows(view, topics, [A, B]);
  for (const topic of ['all', B]) {
    const page = view.page(3, topic);
    assert.deepEqual(page.items.map((row: WireItem) => [row.seq, through(row)]), topic === 'all' ? [[0, 0], [1, 1], [2, 2], [3, 3], [4, 5]]
      : [[1, 1], [2, 2], [3, 3], [4, 5]]);
    assert.equal(page.from, topic === 'all' ? 0 : 1); assert.equal(page.more, false);
    assert.deepEqual(selectTopicRows(page.items, () => undefined, B).map(item => item.seq), [1, 2, 3, 4]);
  }
});
test('a topic page ending at a post includes its tail-only work', t => {
  const topic = parseTopicId('aaaaaaaa'); assert.ok(topic);
  const made: SessionEntry = { type: 'custom', id: 'made', parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic, change: { type: 'made' } } };
  const call = { ...assistant(''), timestamp: 2, stopReason: 'toolUse' as const,
    content: [{ type: 'toolCall' as const, id: 'post', name: 'post_message', arguments: { topic, message: 'Ready' } }] };
  const result = { role: 'toolResult' as const, toolCallId: 'post', toolName: 'post_message', timestamp: 3, isError: false,
    content: [{ type: 'text' as const, text: 'Posted' }] };
  const tail = { ...assistant(''), timestamp: 4, content: [{ type: 'thinking' as const, thinking: 'Check the notes' }] };
  const entries: SessionEntry[] = [made,
    { type: 'message', id: 'call', parentId: 'made', timestamp: new Date(2).toISOString(), message: call },
    { type: 'custom', id: 'post', parentId: 'call', timestamp: new Date(2).toISOString(), customType: MESSAGE, data: { type: 'post', call: 'post', topic, at: 2 } },
    { type: 'message', id: 'result', parentId: 'post', timestamp: new Date(3).toISOString(), message: result },
    { type: 'message', id: 'tail', parentId: 'result', timestamp: new Date(4).toISOString(), message: tail },
  ];
  const topics = foldTopics(entries);
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  view.message(call, 'end'); view.post('post', topic, 'Ready', 2); view.message(result, 'end'); view.message(tail, 'end');
  for (const phase of ['live', 'rebuild']) {
    if (phase === 'rebuild') view.rebuild(entries, 'session');
    const { items, from } = view.page(2, topic);
    assert.deepEqual(items.map((row: WireItem) => row.seq), [0, 1, 2], `${phase}: the post page includes its completed tail`);
    const { rows } = project({ items, queue: { steering: [], followUp: [] }, scope: { type: 'topic', topic },
      first: true, covered: from, cards: [], line: undefined, warnings: new Set(), turn: undefined, job: false });
    assert.deepEqual(rows.map(row => row.kind), ['run', 'text', 'ending'], phase);
    assert.deepEqual(rows.find(row => row.kind === 'run')?.steps.map(step => step.seq), [2], phase);
  }
});
test('a topic page ending at the first closing post includes the joined tail', t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  const topics = foldTopics([A, B].map((topic, index): SessionEntry => ({ type: 'custom', id: 'made' + index, parentId: null,
    timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic, change: { type: 'made' } } })));
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  for (const [seq, topic] of [A, B].entries()) {
    const call = 'post' + seq, at = seq + 2;
    stepTopics(topics, { type: 'custom', id: call, parentId: null, timestamp: new Date(at).toISOString(), customType: MESSAGE, data: { type: 'post', call, topic, at } });
    view.post(call, topic, 'Ready', at);
  }
  view.message({ ...assistant(''), timestamp: 4, content: [{ type: 'thinking', thinking: 'Check the notes' }] }, 'end');
  const { items, from } = view.page(1, A);
  assert.deepEqual(items.map((item: WireItem) => item.seq), [0, 1, 2], 'the first post page includes the joined tail');
  const { rows, owners } = project({ items, queue: { steering: [], followUp: [] }, scope: { type: 'topic', topic: A },
    first: true, covered: from, cards: [], line: undefined, warnings: new Set(), turn: undefined, job: false });
  assert.deepEqual(rows.map(row => [row.kind, row.seq]), [['run', 0], ['text', 0], ['ending', undefined]]);
  assert.deepEqual(owners.get('2:item'), { kind: 'item', seq: 0 });
});
test('a page that ends between work and its closing post still holds that post', t => {
  const A = parseTopicId('aaaaaaaa'), C = parseTopicId('cccccccc'); assert.ok(A && C);
  const topics = foldTopics([A, C].map((topic, index): SessionEntry => ({ type: 'custom', id: String(index).padStart(8, '0'), parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic, change: { type: 'made' } } })));
  stepTopics(topics, { type: 'custom', id: 'u', parentId: null, timestamp: new Date(1).toISOString(), customType: MESSAGE, data: { type: 'user', topic: A, at: 1, index: 0 } });
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  view.message({ role: 'user', content: 'in A', timestamp: 1 }, 'end');
  view.message({ ...assistant(''), content: [{ type: 'thinking', thinking: 'W' }] }, 'end');
  stepTopics(topics, { type: 'custom', id: 'post', parentId: null, timestamp: new Date(3).toISOString(), customType: MESSAGE, data: { type: 'post', call: 'post', topic: C, at: 3 } });
  view.post('post', C, 'Answer in C', 3);
  const page: WireItem[] = view.page(2, C).items;
  assert.deepEqual(selectTopicRows(page, () => undefined, A, 0).map(item => item.seq), [0], 'W is C\'s, so A shows only its own message');
  const all = view.page(2, 'all');
  assert.equal(all.from, 0); assert.equal(all.more, false);
  assert.deepEqual(all.items.map((row: WireItem) => row.seq), [0, 1, 2]);
  const inbox = view.page(2, 'all', true);
  assert.deepEqual(inbox.items.map((row: WireItem) => row.seq), [0], 'Only direct winners below the cursor belong in the sparse reply');
});
