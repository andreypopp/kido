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
import { type FullItem, type Item, type RowFeedRecord, type Ref, type RowList, type WireItem, type WireRow } from "./koa-records.ts";
import { shownInTopic, countedMessage, selectTopicRows } from './runs.ts';
import { BASH, MESSAGE, TOPIC, topicSnapshot } from './koa-topics.ts';
import { parseTopicId, parseRootSelection, type TopicId } from './records.ts';
import { referenceWindow } from './testdata/reference-window.ts';
import { seededPicker } from './testdata/seeded-picker.ts';
import { stateIdle } from './testdata/scenario-parts.ts';
import { applyPage, applyRows, beginPage, createRowModel } from './row-client.ts';
import { refKey } from './row-wire.ts';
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
  const feed = openRows(view, topics);
  try {
    const items = view.items(), heads = new Map<number, number>(), full = new Map<TopicId, WireRow[]>();
    const selections = scopes.map(id => { const selection = parseRootSelection(id); assert.ok(selection?.type === 'topic'); return selection; });
    for (const scope of selections) {
      const answer = view.rowsPage(scope, items.length);
      full.set(scope.topic, answer.change.rows);
      const refs = referencesOf(answer.change.rows).filter(ref => ref.part === undefined);
      const details = view.iterateRuns(view.epoch, refs); assert.equal(details.type, 'details');
      for (const group of details.groups) for (const item of group.items) heads.set(item.seq, group.ref.seq);
    }
    const head = (seq: number) => heads.get(seq) ?? seq;
    for (const scope of selections) for (let before = 0; before <= items.length + 1; before++) {
      const answer = view.rowsPage(scope, before), end = head(before);
      const expected = referenceWindow(items, reference, end, scope);
      const message = `${scope.topic}, before ${before}`;
      assert.equal(answer.epoch, view.epoch, message);
      assert.equal(answer.from, head(expected.from), message);
      assert.equal(answer.more, expected.more, message);
      const change = answer.change;
      const unchanged = (full.get(scope.topic) ?? []).filter(row => row.seq < change.from || change.to !== undefined && row.seq >= change.to);
      const joined = [...unchanged, ...change.rows];
      const messages = expected.visible.flatMap(item => {
        if (item.kind === 'user') return [[item.seq, item.text]];
        return item.kind === 'assistant' ? item.blocks.flatMap(block => block.type === 'text' && block.text.trim() ? [[item.seq, block.text]] : []) : [];
      });
      const visible = joined.flatMap(row => (row.kind === 'user' || row.kind === 'text') && row.item >= expected.from && row.item < end
        ? [[row.item, row.text]] : []).sort((a, b) => Number(a[0]) - Number(b[0]));
      assert.deepEqual(visible, messages, message);
      const context = new Set(expected.items.map(item => item.seq));
      const sources = rowSources(view, joined).filter(seq => seq >= expected.from && seq < end);
      assert.deepEqual(sources.filter(seq => !context.has(seq)), [], message);
    }
  } finally { feed.close(); }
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
            append({ type: 'custom', customType: 'koa.annotations', data: { call, annotations: [{ type: 'question', kind: 'open', range: [0, 5] }] } });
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
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  const topics = foldTopics([{ type: 'custom', id: '00000001', parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic: A, change: { type: 'made' } } }]);
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics, activityChanged: () => view.topicActivity() }); t.after(() => view.close());
  stepTopics(topics, { type: 'custom', id: '00000002', parentId: '00000001', timestamp: new Date(2).toISOString(), customType: TOPIC, data: { topic: A, change: { type: 'archive', archived: true } } });
  view.notify('Hidden', 'info', A);
  stepTopics(topics, { type: 'custom', id: '00000003', parentId: '00000002', timestamp: new Date(3).toISOString(), customType: TOPIC, data: { topic: B, change: { type: 'made' } } });
  view.notify('First visible', 'info', B); view.notify('Newest', 'info', B);
  const feed = openRows(view, topics); t.after(feed.close);
  const sentinel = view.items()[0], kind = sentinel.kind;
  let reads = 0;
  Object.defineProperty(sentinel, 'kind', { get: () => { reads++; return kind; } });
  view.rowsPage({ type: 'topic', topic: B }, 3); view.rowsPage({ type: 'topic', topic: B }, 2);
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
  const items = readItems(view);
  assert.deepEqual(items.map(item => item.kind), ['agent', 'notice']);
  const refs = items.map(({ seq, revision }) => ({ seq, revision }));
  const answer = view.iterateRuns(view.epoch, refs);
  assert.equal(answer.type, 'details');
  assert.deepEqual(answer.groups.map(group => [group.ref, group.current(), [...group.items].flatMap(item => stepsForItem(item)).map(step => step.kind)]),
    [[refs[0], true, ['agent']], [refs[1], true, ['notice']]]);
  assert.equal(view.iterateRuns(view.epoch, [{ ...refs[0], revision: refs[0].revision + 1 }]).type, 'stale');
});

function readItems(view: ReturnType<typeof transcript>): Item[] {
  const events = captureFeed({ open: view.openEvents }, String);
  events.close();
  return JSON.parse(JSON.stringify(view.items()));
}

function openRows(view: ReturnType<typeof transcript>, topics?: ReturnType<typeof foldTopics>) {
  if (topics) view.state({ ...stateIdle('/tmp'), ...topicSnapshot(topics) });
  return captureFeed<RowFeedRecord>({ open: view.openRows }, JSON.parse);
}

function agentState(dir: string) {
  const { topics, merged, first, children, ...common } = stateIdle(dir);
  return { ...common, view: { type: 'subagent' as const, id: 'child', path: [] } };
}

function rowsSnapshot(view: ReturnType<typeof transcript>, topics?: ReturnType<typeof foldTopics>) {
  const feed = openRows(view, topics);
  try {
    const reset = feed.drain().find(record => record.type === 'reset');
    assert.ok(reset);
    return reset;
  } finally { feed.close(); }
}

function referencesOf(rows: readonly WireRow[]): Ref[] {
  return [...new Map(rows.flatMap(row => row.kind === 'run' ? row.parts.flatMap(part => part.type === 'ref'
    ? [[refKey(part.ref), part.ref] as const] : []) : [])).values()];
}

function runItems(view: ReturnType<typeof transcript>, rows: readonly WireRow[]) {
  const details = view.iterateRuns(view.epoch, referencesOf(rows));
  assert.equal(details.type, 'details');
  return details.groups.flatMap(group => [...group.items]);
}

function rowSources(view: ReturnType<typeof transcript>, rows: readonly WireRow[]) {
  const sources = rows.flatMap(row => {
    if ('item' in row) return [row.item];
    if (row.kind === 'run') return row.parts.flatMap(part => part.type === 'step' ? [part.step.source.seq] : []);
    return [];
  });
  return [...new Set([...sources, ...runItems(view, rows).map(item => item.seq)])].sort((a, b) => a - b);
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
    const feed = openRows(view, topics); t.after(feed.close);
    let sentinelReads = 0;
    const sentinel = view.items()[1], kind = sentinel.kind;
    Object.defineProperty(sentinel, 'kind', { get: () => { sentinelReads++; return kind; } });
    const check = (before: number) => {
      Object.assign(metrics, { nodes: 0, members: 0, contexts: 0, steps: 0, entryReads: 0 });
      const page = view.rowsPage({ type: 'topic', topic: B }, before);
      assert.equal(page.change.rows.filter(row => row.kind === 'user' && row.seq < before).length, 100);
      assert.equal(sentinelReads, 0);
      assert.equal(metrics.steps, 0);
      assert.equal(metrics.members, 0);
      assert.equal(metrics.contexts, 0);
      const height = Math.ceil(Math.log2(before + 2));
      assert.ok(metrics.nodes <= 16 * height * height + 200, `${metrics.nodes} ordered nodes for ${before} rows`);
      assert.ok(metrics.entryReads <= 4 * height * height + 200 + 2 * page.change.rows.length * height, `${metrics.entryReads} cached entry reads for ${before} rows`);
    };
    check(view.items().length - 1);
    own(A, 103);
    check(view.items().length);
    view.message(assistant('first'), 'start');
    const steps = metrics.steps;
    view.message(assistant('first plus suffix'), 'update'); readItems(view);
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
  const feed = openRows(view, topics); t.after(feed.close);
  const scope = { type: 'topic' as const, topic: A };
  assert.ok(view.rowsPage(scope, 999).change.rows.some(row => row.kind === 'user' && row.text === 'After failure'));
  entry(TOPIC, { topic: A, change: { type: 'archive', archived: true } });
  view.state({ ...stateIdle(dir), ...topicSnapshot(topics) });
  const reader = openRows(view, topics); t.after(reader.close);
  const reconnect = reader.drain().find(record => record.type === 'reset');
  assert.equal(reconnect?.threads.some(thread => thread.topic === A), false);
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
  const fresh = openRows(view, topics); t.after(fresh.close);
  const reset = fresh.drain().find(row => row.type === 'reset'); assert.ok(reset);
  assert.equal(reset.epoch, view.epoch);
  const resume = captureFeed({ open: view.openRows }, JSON.parse, { epoch: reset.epoch, version: reset.version });
  t.after(resume.close);
  assert.deepEqual(resume.drain().find(row => row.type === 'resume'), { type: 'resume', epoch: reset.epoch, version: reset.version });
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
  view.annotation({ type: 'custom', id: 'reply', parentId: null, timestamp: new Date(500).toISOString(), customType: 'koa.annotations', data: { call: 'post', annotations: [{ type: 'question', kind: 'open', range: [0, 10] }] } });
  const atReply = view.items().length;
  user(501, B);
  const feed = openRows(view, topics); t.after(feed.close);
  const page = view.rowsPage({ type: 'topic', topic: B }, atReply + 1);
  assert.ok(page.change.rows.some(row => row.kind === 'user' && row.item === atReply));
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
  view.annotation({ type: 'custom', id: 'reply', parentId: null, timestamp: new Date(106).toISOString(), customType: 'koa.annotations', data: { call: 'post', annotations: [{ type: 'question', kind: 'open', range: [0, 5] }] } });
  const before = view.items().length;
  user(107, 'Newer', B);
  const feed = openRows(view, topics); t.after(feed.close);
  const page = view.rowsPage({ type: 'topic', topic: B }, before);
  assert.ok(page.change.rows.some(row => row.kind === 'text' && row.text === 'Older' && row.annotations.length === 1));
  assert.deepEqual({ from: page.from, more: page.more }, { from: 2, more: true });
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
  const feed = openRows(view, topics); t.after(feed.close);
  const page = view.rowsPage({ type: 'topic', topic: B }, 8);
  assert.equal(page.from, 5);
  assert.ok(page.change.rows.some(row => row.kind === 'text' && row.text === 'Message 6'));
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
  const posted = () => readItems(view).flatMap(item => item.kind === 'assistant' && item.post ? [item] : []);
  assert.deepEqual(posted(), []);
  call.arguments = parser.append('age":"Hello');
  assert.deepEqual(Object.keys(call.arguments), ['topic', 'message']);
  view.message(message, 'update');
  assert.equal(posted().length, 1);
  assert.deepEqual([...view.topicActivity()].map(([topic]) => topic), [A]);
  assert.deepEqual(posted()[0].blocks, [{ type: 'text', text: 'Hello' }]);
  call.arguments = parser.append(' world');
  view.message(message, 'update');
  assert.deepEqual([...view.topicActivity()].map(([topic]) => topic), [A]);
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
  const posted = () => readItems(view).flatMap(item => item.kind === 'assistant' && item.post
    ? item.blocks.flatMap(block => block.type === 'text' ? [[item.post?.call, block.text]] : []) : []);
  assert.deepEqual(posted(), [], 'unfinished destination must not create a post row');
  message.content[0].arguments.topic = A;
  view.message(message, 'update');
  assert.deepEqual(posted(), [], 'a matching partial id must not place a post');
  view.completeToolCall('post'); view.message(message, 'update');
  assert.deepEqual(posted(), [['post', 'Already written']]);
  assert.deepEqual([...view.topicActivity()].map(([topic]) => topic), [A]);
  message.content[0].arguments.message = 'Already written and delivered';
  view.message(message, 'update');
  assert.deepEqual(posted(), [['post', 'Already written and delivered']]);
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
  const projection = () => rowsSnapshot(view, topics).lists.flatMap(list => list.rows.flatMap(row => row.kind === 'text' && row.post ? [[row.topic, row.text]] : [])).sort();
  const before = projection();
  assert.deepEqual(before, [[A, 'Second post'], [B, 'First post']]);
  view.rebuild(entries, 'session');
  assert.deepEqual(order().sort(), live);
  assert.deepEqual(projection(), before);
  compareWindows(view, topics, [A, B]);
});

test('an unchanged placed post is not retransmitted while another block streams', t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  const topics = foldTopics([A, B].map(topic => ({ type: 'custom', id: topic, parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic, change: { type: 'made' } } })));
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(view.close);
  for (const [at, topic] of [A, B].entries()) {
    stepTopics(topics, { type: 'custom', id: 'm' + at, parentId: null, timestamp: '', customType: MESSAGE, data: { type: 'user', topic, at, index: 0 } });
    view.message({ role: 'user', content: 'Start ' + at, timestamp: at }, 'end');
  }
  const feed = openRows(view, topics); t.after(feed.close);
  view.state({ ...stateIdle('/tmp'), ...topicSnapshot(topics), turn: { since: 2, from: 2, topics: [A, B] } });
  const calls: ToolCall[] = [{ type: 'toolCall', id: 'post', name: 'post_message', arguments: { topic: A, message: 'A long post' } }, { type: 'toolCall', id: 'next', name: 'read', arguments: { path: '' } }];
  const message = { ...assistant(''), content: calls };
  const fullPosts = () => feed.drain().flatMap(record => record.type === 'rows'
    ? record.changes.flatMap(change => change.rows.flatMap(row => row.kind === 'text' && row.post ? [row] : [])) : []);
  view.message(message, 'start'); readItems(view);
  const post = fullPosts()[0]; assert.ok(post);
  for (const path of ['s', 'some', 'some/path']) {
    message.content[1].arguments.path = path;
    view.message(message, 'update'); readItems(view);
    assert.deepEqual(fullPosts(), [], 'unchanged post must not be retransmitted');
  }
  for (const suffix of ['x'.repeat(10000), ' more', ' text']) {
    calls[0].arguments.message += suffix;
    view.message(message, 'update'); readItems(view);
    const records = feed.drain();
    assert.deepEqual(records.flatMap(row => row.type === 'text' && row.key === post.key ? [row.suffix] : []), [suffix]);
    assert.ok(records.every(row => row.type !== 'rows' || row.changes.every(change => change.rows.every(row => row.key !== post.key))));
  }
  const text = calls[0].arguments.message; assert.ok(typeof text === 'string');
  calls[0].arguments.topic = B;
  view.post('post', B, text, 3);
  assert.ok(fullPosts().some(row => row.topic === B && row.key === post.key));
  view.toolDone('post', [{ type: 'text', text: 'Posted' }], false, 3);
  const completed = readItems(view).find(item => item.kind === 'assistant' && item.post?.call === 'post');
  assert.equal(completed?.final, true);
  feed.drain();
  message.content[1].arguments.path = 'some/path/finished';
  view.message(message, 'update'); readItems(view);
  assert.deepEqual(fullPosts(), [], 'a final unchanged post must not be retransmitted');
});

test('root output and streamed posts update with their topic and rebuild from successful calls only', t => {
  t.mock.method(Date, 'now', () => 2);
  const A = parseTopicId('aaaaaaaa'); assert.ok(A);
  const entries: SessionEntry[] = [{ type: 'custom', id: '00000001', parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic: A, change: { type: 'made' } } }];
  const topics = foldTopics(entries);
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  const message = { ...assistant('Output'), timestamp: 2, stopReason: 'toolUse' as const, content: [{ type: 'text' as const, text: 'Output' }, { type: 'toolCall' as const, id: 'post', name: 'post_message', arguments: { topic: A, message: 'Hello' } }] };
  const lines = openRows(view, topics); t.after(lines.close);
  view.completeToolCall('post');
  view.message(message, 'start');
  view.textTime(0, 'started', 2); view.textTime(0, 'ended', 3);
  assert.deepEqual([...view.topicActivity()], [[A, 2]]);
  message.content[1] = { type: 'toolCall', id: 'post', name: 'post_message', arguments: { topic: A, message: 'Hello world' } };
  view.message(message, 'update'); view.toolRunning('post', 3);
  readItems(view);
  assert.deepEqual([...view.topicActivity()], [[A, 2]]);
  assert.ok(lines().some(row => row.type === 'text' && row.key === 't1.0' && row.suffix === ' world'));
  view.message(message, 'end', 4);
  const entry: SessionEntry = { type: 'custom', id: '00000002', parentId: '00000001', timestamp: new Date(3).toISOString(), customType: MESSAGE, data: { type: 'post', call: 'post', topic: A, at: 2 } };
  entries.push(entry); stepTopics(topics, entry);
  view.post('post', A, 'Hello world', 2);
  const result = { role: 'toolResult' as const, toolCallId: 'post', toolName: 'post_message', content: [{ type: 'text' as const, text: 'Posted' }], isError: false, timestamp: 5 };
  view.message(result, 'end');
  const live = readItems(view);
  const [stored, post] = live;
  assert.ok(stored.kind === 'assistant' && post.kind === 'assistant');
  assert.equal(stored.blocks[0].type, 'output');
  assert.equal(stored.blocks[0].started, 2); assert.equal(stored.blocks[0].ended, 3);
  assert.deepEqual([...view.topicActivity()], []);
  assert.ok(stored.blocks[1]?.type === 'tool');
  assert.deepEqual(stored.blocks[1].post, { type: 'topic', topic: A });
  assert.deepEqual(post.post, { call: 'post' });
  assert.equal(post.final, true);
  assert.equal(countedMessage(stored), false); assert.equal(countedMessage(post), true);
  assert.equal(shownInTopic(stored, new Set([A])).blocks[1]?.type, 'text');
  assert.equal(shownInTopic(stored, new Set<TopicId>()).blocks[1]?.type, 'tool', 'A hidden destination exposes its retained tool block');
  const page = view.rowsPage({ type: 'topic', topic: A }, 99);
  assert.equal(page.from, 0); assert.equal(page.more, false);
  assert.ok(page.change.rows.some(row => row.kind === 'text' && row.item === 1 && row.topic === A));
  entries.push({ type: 'message', id: '00000003', parentId: '00000002', timestamp: new Date(2).toISOString(), message }, { type: 'message', id: '00000004', parentId: '00000003', timestamp: new Date(5).toISOString(), message: result });
  view.rebuild(entries, 'session');
  const rebuilt = rowsSnapshot(view, topics);
  const semantic = (item: FullItem) => item.kind === 'assistant' ? { post: item.post, blocks: item.blocks.map(block => block.type === 'tool' ? { type: block.type, post: block.post } : { type: block.type, text: block.text }), topic: item.topic, final: item.final } : item;
  assert.deepEqual(readItems(view).map(semantic), live.map(semantic));
  const B = parseTopicId('bbbbbbbb'); assert.ok(B);
  const move: SessionEntry = { type: 'custom', id: '00000005', parentId: '00000004', timestamp: new Date(6).toISOString(), customType: MESSAGE, data: { type: 'post', call: 'post', topic: B, at: 2 } };
  const firstRef = referencesOf(rebuilt.lists.flatMap(list => list.rows)).find(ref => ref.seq === 0); assert.ok(firstRef);
  entries.push(move); view.retopic(1, B, () => stepTopics(topics, move));
  const movedModel = view.items()[0]; assert.ok(movedModel.kind === 'assistant');
  const movedBlock = movedModel.blocks[1]; assert.ok(movedBlock.type === 'tool');
  assert.deepEqual(movedBlock.post, { type: 'topic', topic: B });
  assert.equal(view.iterateRuns(view.epoch, [firstRef]).type, 'stale');
  assert.deepEqual(view.messageAt(1), { type: 'post', call: 'post', at: 2 });
  view.rebuild(entries, 'session');
  const moved = readItems(view)[0]; assert.ok(moved.kind === 'assistant');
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
  readItems(view);
  assert.deepEqual([...view.topicActivity()], [[A, 300]]);
  clock = 400; view.completeToolCall('second'); message.content.push({ type: 'toolCall', id: 'second', name: 'post_message', arguments: { topic: B, message: 'B post' } }); view.message(message, 'update');
  readItems(view);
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

test('a post from inside another tool call rebuilds from its record where the live post sat, and a direct post keeps one row', t => {
  const A = parseTopicId('aaaaaaaa'); assert.ok(A);
  let clock = 3; t.mock.method(Date, 'now', () => clock);
  const entries: SessionEntry[] = [{ type: 'custom', id: 'made', parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic: A, change: { type: 'made' } } }];
  const topics = foldTopics(entries), view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  const lines = openRows(view, topics); t.after(lines.close);
  const add = (entry: SessionEntry) => { entry.parentId = entries.at(-1)?.id ?? null; entries.push(entry); stepTopics(topics, entry); return entry; };
  const script = { ...assistant(''), timestamp: 2, stopReason: 'toolUse' as const, content: [{ type: 'toolCall' as const, id: 'script', name: 'codemode', arguments: { code: 'await tools.post_message(...)' } }] };
  view.message(script, 'start'); view.message(script, 'end', 2);
  add({ type: 'message', id: 'script', parentId: null, timestamp: new Date(2).toISOString(), message: script });
  clock = 2.5; view.notify('During the script', 'info'); clock = 3;
  const at = view.postAt('script/5') ?? Date.now();
  view.appendEntry(add({ type: 'custom', id: 'posted', parentId: null, timestamp: new Date(3).toISOString(), customType: MESSAGE, data: { type: 'post', call: 'script/5', topic: A, at, message: 'From a script' } }));
  view.post('script/5', A, 'From a script', at);
  const result = { role: 'toolResult' as const, toolCallId: 'script', toolName: 'codemode', content: [{ type: 'text' as const, text: 'done' }], isError: false, timestamp: 4 };
  view.message(result, 'end');
  add({ type: 'message', id: 'result', parentId: null, timestamp: new Date(4).toISOString(), message: result });
  clock = 5; const after = { ...assistant('After'), timestamp: 5 };
  view.message(after, 'start'); view.message(after, 'end', 5);
  add({ type: 'message', id: 'after', parentId: null, timestamp: new Date(5).toISOString(), message: after });
  clock = 6; const direct = { ...assistant(''), timestamp: 6, stopReason: 'toolUse' as const, content: [{ type: 'toolCall' as const, id: 'direct', name: 'post_message', arguments: { topic: A, message: 'Direct' } }] };
  view.message(direct, 'start'); view.message(direct, 'end', 6);
  add({ type: 'message', id: 'direct', parentId: null, timestamp: new Date(6).toISOString(), message: direct });
  view.appendEntry(add({ type: 'custom', id: 'direct-posted', parentId: null, timestamp: new Date(7).toISOString(), customType: MESSAGE, data: { type: 'post', call: 'direct', topic: A, at: 6, message: 'Direct' } }));
  view.post('direct', A, 'Direct', 6);
  const directResult = { role: 'toolResult' as const, toolCallId: 'direct', toolName: 'post_message', content: [{ type: 'text' as const, text: 'Posted' }], isError: false, timestamp: 8 };
  view.message(directResult, 'end');
  add({ type: 'message', id: 'direct-result', parentId: null, timestamp: new Date(8).toISOString(), message: directResult });
  const rows = () => readItems(view).map(item => item.kind === 'assistant' ? { seq: item.seq, at: item.at, post: item.post, text: item.blocks.map(block => block.type === 'tool' ? block.name : block.text) } : { seq: item.seq, kind: item.kind, at: item.at });
  const live = rows();
  const inTopic = () => view.rowsPage({ type: 'topic', topic: A }, 99).change.rows.flatMap(row => row.kind === 'text' && row.topic === A ? [[row.item, row.text]] : []);
  assert.deepEqual(live[1], { seq: 1, kind: 'notify', at: 2.5 });
  assert.deepEqual(live[2], { seq: 2, at: 3, post: { call: 'script/5' }, text: ['From a script'] });
  assert.deepEqual(readItems(view).flatMap(item => item.kind === 'assistant' && item.post ? [item.post.call] : []), ['script/5', 'direct']);
  assert.deepEqual(inTopic(), [[2, 'From a script'], [5, 'Direct']]);
  view.rebuild(entries, 'session');
  assert.deepEqual(rows(), live);
  assert.deepEqual(inTopic(), [[2, 'From a script'], [5, 'Direct']]);
  assert.deepEqual([...view.newestPosts()], [[A, 6]]);
});

test('text timing edges keep assistant updates in their scheduled batch', t => {
  const dir = directory(t), topics = foldTopics([]);
  const view = transcript({ dir, flushMs: 50, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  view.state({ ...stateIdle(dir), turn: { since: 1, from: 0, topics: [] } });
  const message = assistant(''); message.content = [];
  view.message(message, 'start');
  message.content = [{ type: 'text', text: 'Finished output' }]; view.message(message, 'update');
  view.textTime(0, 'started', 100); view.textTime(0, 'ended', 200);
  assert.equal(view.items().some(item => item.kind === 'assistant' && item.blocks.length > 0), false);
  view.message(message, 'end');
  const item = readItems(view).findLast(item => item.kind === 'assistant');
  assert.ok(item?.final); assert.equal(item.blocks[0].started, 100); assert.equal(item.blocks[0].ended, 200);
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
  const check = () => { const row = readItems(view)[0]; assert.ok(row.kind === 'assistant'); const block = row.blocks[0]; assert.ok(block.type === 'tool' && block.state.type === 'done');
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
  const before = rowsSnapshot(view, topics);
  assert.ok(before.lists.some(list => list.more));
  const preview = (reset: typeof before, topic: TopicId) => reset.threads.find(thread => thread.topic === topic)?.rows.flatMap(row =>
    row.kind === 'user' || row.kind === 'text' ? [[row.kind, row.at]] : []) ?? [];
  assert.deepEqual(preview(before, B), [['user', 2], ['text', 3]]);
  assert.ok(preview(before, A).some(row => row[0] === 'text' && row[1] === 4));
  view.retopic(1, A, () => stepTopics(topics, entry(MESSAGE, { type: 'user', topic: A, at: 2, index: 0 })));
  const moved = rowsSnapshot(view, topics);
  assert.deepEqual(preview(moved, B), [['text', 3]]);
  assert.equal(moved.epoch, before.epoch);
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
  const stream = openRows(view, topics); t.after(stream.close);
  const move = entry('00000008', MESSAGE, { type: 'user', topic: B, at: 7, index: 0 });
  move.parentId = '00000007'; entries.push(move); view.retopic(0, B, () => stepTopics(topics, move));
  const changes = stream.drain().flatMap(row => row.type === 'rows' && row.moved ? [row.moved] : []);
  assert.deepEqual(changes, [{ from: A, to: B, seq: 0 }]);
  const live = rowsSnapshot(view, topics).lists.find(list => list.scope.type === 'topic' && list.scope.topic === B)?.rows;
  assert.ok(live);
  assert.deepEqual(live.flatMap(row => row.kind === 'user' ? [row.topic] : []), [B, B]);
  const bash = readItems(view).find(row => row.kind === 'bash'); assert.ok(bash);
  assert.equal(bash.topic, undefined);
  view.rebuild(entries, 'session');
  assert.deepEqual(rowsSnapshot(view, topics).lists.find(list => list.scope.type === 'topic' && list.scope.topic === B)?.rows, live);
  assert.deepEqual(view.historyEntries(A).entries, []);
  assert.deepEqual(view.historyEntries(B).entries, ['second', 'first']);
  assert.deepEqual(view.historyEntries('all').entries, ['!unpaired', 'second', 'first']);
  stepTopics(topics, entry('00000009', MESSAGE, { type: 'user', topic: A, at: 9, index: 0 }));
  view.message({ role: 'user', content: 'third', timestamp: 9 }, 'end');
  assert.deepEqual(view.historyEntries(A).entries, ['third']);
  stepTopics(topics, entry('00000010', TOPIC, { topic: B, change: { type: 'merge', into: A } }));
  assert.deepEqual(view.historyEntries(A).entries, ['third', 'second', 'first']);
});
test('a late command marker owns its execution, not older unpaired commands', t => {
  const topic = parseTopicId('aaaaaaaa'); assert.ok(topic);
  const execution = { role: 'bashExecution' as const, timestamp: 1, command: 'old', output: '', exitCode: 0, cancelled: false, truncated: false };
  const first = { type: 'message' as const, id: '00000001', parentId: null, timestamp: new Date(1).toISOString(), message: execution };
  const made: SessionEntry = { type: 'custom', id: '00000002', parentId: first.id, timestamp: new Date(2).toISOString(), customType: TOPIC, data: { topic, change: { type: 'made' } } };
  const next = { ...first, id: '00000003', parentId: made.id, message: { ...execution, command: 'new', timestamp: 3 } };
  const owner: SessionEntry = { type: 'custom', id: '00000004', parentId: next.id, timestamp: new Date(4).toISOString(), customType: BASH, data: { topic, sendId: 'sent' } };
  const topics = foldTopics([first]);
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  view.rebuild([first], 'session');
  const epoch = view.epoch;
  for (const entry of [made, next]) stepTopics(topics, entry);
  view.message(next.message, 'end');
  stepTopics(topics, owner);
  const rows = () => readItems(view);
  const live = rows();
  assert.deepEqual(live.flatMap((row: WireItem) => row.kind === 'bash' ? [[row.seq, row.topic, row.sendId]] : []), [[0, undefined, undefined], [1, topic, 'sent']]);
  assert.equal(view.epoch, epoch);
  view.rebuild([first, made, next, owner], 'session');
  assert.deepEqual(rows(), fresh(live));
  assert.deepEqual(view.historyEntries(topic).entries, ['!new']);
});

test('a command marker waits for its deferred execution without claiming older history', t => {
  const topic = parseTopicId('aaaaaaaa'); assert.ok(topic);
  const old = { type: 'message' as const, id: '00000001', parentId: null, timestamp: new Date(10).toISOString(),
    message: { role: 'bashExecution' as const, timestamp: 10, command: 'old', output: '', exitCode: 0, cancelled: false, truncated: false } };
  const made: SessionEntry = { type: 'custom', id: '00000002', parentId: old.id, timestamp: new Date(20).toISOString(), customType: TOPIC, data: { topic, change: { type: 'made' } } };
  const marker: SessionEntry = { ...made, id: '00000003', parentId: made.id, timestamp: new Date(30).toISOString(), customType: BASH, data: { topic, start: 20 } };
  const deferred = { ...old, id: '00000004', parentId: marker.id, timestamp: new Date(40).toISOString(), message: { ...old.message, command: 'deferred', timestamp: 30 } };
  const topics = foldTopics([old, made]);
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  view.rebuild([old, made], 'session');
  const owners = () => readItems(view).flatMap(item => item.kind === 'bash' ? [[item.command, item.topic]] : []);
  stepTopics(topics, marker);
  assert.deepEqual(owners(), [['old', undefined]]);
  stepTopics(topics, deferred); view.appendEntry(deferred);
  assert.deepEqual(owners(), [['old', undefined], ['deferred', topic]]);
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
  const epoch = view.epoch, events = openRows(view); t.after(events.close);
  view.appendEntry(second);
  view.command({ type: 'compaction', state: { type: 'running' } });
  view.appendEntry(compact);
  const reset = rowsSnapshot(view), rows = reset.lists[0].rows;
  assert.doesNotMatch(JSON.stringify(reset), /Second private body|Private compaction body/);
  const items = runItems(view, rows);
  assert.match(JSON.stringify(items), /Second private body.*Private compaction body/);
  assert.deepEqual(readItems(view).map(item => [item.kind, item.seq]), [['assistant', 0], ['assistant', 1], ['summary', 2]]);
  assert.equal(view.epoch, epoch);
  assert.equal(events.drain().filter(row => row.type === 'reset').length, 1);
  view.rebuild([first, second, compact], 'session');
  assert.equal(JSON.stringify(runItems(view, rowsSnapshot(view).lists[0].rows)), JSON.stringify(fresh(items)));
});

test('a range of 500 tools and a compaction body stay out of the row reset and history', t => {
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages });
  t.after(() => view.close());
  for (let index = 0; index < 500; index++) {
    const id = 'private-call-' + index;
    view.message({ ...assistant(''), stopReason: 'toolUse', content: [{ type: 'toolCall', id, name: 'private-tool', arguments: { path: 'private-arg' } }] }, 'end');
    view.toolDone(id, index === 499 ? [{ type: 'text', text: 'private-result' }, { type: 'image', data: png.toString('base64'), mimeType: 'image/png' }]
      : 'private-result', false, index);
  }
  view.message({ role: 'compactionSummary', summary: 'Lead\nprivate-summary', timestamp: 500, tokensBefore: 100 }, 'end');
  const feed = openRows(view); t.after(feed.close);
  const reset = feed.drain().find(row => row.type === 'reset');
  assert.ok(reset);
  const rows = reset.lists[0].rows, refs = referencesOf(rows);
  assert.equal(reset.through, 500);
  assert.deepEqual(refs.map(ref => ref.seq), [0, 500]);
  const page = view.rowsPage({ type: 'agent' }, 501);
  for (const record of [reset, page]) assert.doesNotMatch(JSON.stringify(record), /private-(call|tool|arg|result|summary)|"blocks"/);
  const items = runItems(view, rows);
  assert.equal(items.length, 501);
  assert.match(JSON.stringify(items[499]), /private-call-499.*private-tool.*private-arg.*private-result/);
  const last = items[499]; assert.equal(last.kind, 'assistant');
  const tool = last.blocks[0]; assert.equal(tool.type, 'tool'); assert.equal(tool.state.type, 'done');
  assert.deepEqual(tool.state.result.images.map(({ width, height }) => [width, height]), [[1, 1]]);
  assert.equal(items[500].kind === 'summary' && items[500].text, 'Lead\nprivate-summary');
  const interior = view.rowsPage({ type: 'agent' }, 250);
  assert.ok(interior.change.rows.every(row => row.seq < 250));
  assert.doesNotMatch(JSON.stringify(interior), /private-(call|tool|arg|result|summary)|"blocks"/);
});

test('settling seals a final suffix and a late parallel result seals its original owner', t => {
  const dir = directory(t), view = transcript({ dir, flushMs: 1, sessionEntryToContextMessages }); t.after(view.close);
  const idle = agentState(dir), feed = openRows(view); t.after(feed.close);
  view.state({ ...idle, turn: { since: 1, from: 0 } });
  const parallel = { ...assistant(''), stopReason: 'toolUse' as const, content: ['left', 'right'].map(id => ({
    type: 'toolCall' as const, id, name: 'read', arguments: { path: id },
  })) };
  view.message(parallel, 'end');
  view.toolDone('left', 'left result', false, 3);
  view.message(assistant('This is a boundary.'), 'end');
  const current = () => rowsSnapshot(view).lists[0].rows;
  assert.ok(referencesOf(current()).every(ref => ref.seq !== 0));
  view.toolDone('right', 'right result', false, 4);
  const original = runItems(view, current()).find(item => item.seq === 0);
  assert.ok(original?.kind === 'assistant');
  assert.deepEqual(original.blocks.map(block => block.type === 'tool' && block.state.type === 'done' && block.state.result.text), ['left result', 'right result']);
  view.message({ ...assistant(''), content: [{ type: 'thinking', thinking: 'final suffix' }] }, 'end', 6);
  const raw = readItems(view).at(-1); assert.ok(raw?.kind === 'assistant' && raw.final);
  assert.ok(referencesOf(current()).every(ref => ref.seq !== raw.seq));
  view.state(idle);
  const reset = rowsSnapshot(view), final = referencesOf(reset.lists[0].rows).find(ref => ref.seq === raw.seq);
  assert.ok(final && final.revision > raw.revision);
  const resumed = captureFeed({ open: view.openRows }, JSON.parse, { epoch: view.epoch, version: reset.version }); t.after(resumed.close);
  assert.deepEqual(resumed.drain().find(row => row.type === 'resume'), { type: 'resume', epoch: view.epoch, version: reset.version });
});

test('a late result replaces a compact head inside the merged host range', t => {
  const dir = directory(t), view = transcript({ dir, flushMs: 1, sessionEntryToContextMessages });
  t.after(() => view.close());
  view.state({ ...agentState(dir), turn: { since: 1, from: 0 } });
  const events = openRows(view), model = createRowModel(); t.after(events.close);
  const feed = () => {
    for (const row of events.drain()) {
      if (row.type === 'state' || row.type === 'unread') continue;
      if (row.type === 'reset' || row.type === 'rows' || row.type === 'text' || row.type === 'threads' || row.type === 'work' || row.type === 'resume') applyRows(model, row);
    }
    const list = model.scopes.get('agent')?.list; assert.ok(list);
    return list.rows;
  };
  view.message({ ...assistant(''), stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'late', name: 'read', arguments: {} }] }, 'end');
  for (const text of ['First final', 'Second final']) {
    view.message({ ...assistant(''), stopReason: 'toolUse', content: [{ type: 'thinking', thinking: text }] }, 'end');
  }
  view.message(assistant('Boundary'), 'end');
  const before = feed(), prior = referencesOf(before);
  assert.ok(prior.some(ref => ref.seq === 2) && prior.every(ref => ref.seq !== 0));
  view.toolDone('late', 'Done', false, 4);
  const after = feed(), updated = referencesOf(after);
  assert.ok(updated.some(ref => ref.seq === 0) && updated.every(ref => ref.seq !== 2));
  assert.deepEqual(runItems(view, after).map(item => item.seq), [0, 1, 2]);
  assert.equal(model.through, 3);
});

test('a failed tentative post does not seal the open suffix at its provisional boundary', t => {
  const A = parseTopicId('aaaaaaaa'); assert.ok(A);
  const topics = foldTopics([{ type: 'custom', id: 'made', parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC,
    data: { topic: A, change: { type: 'made' } } }]);
  const dir = directory(t), view = transcript({ dir, flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  stepTopics(topics, { type: 'custom', id: 'start', parentId: null, timestamp: '', customType: MESSAGE, data: { type: 'user', topic: A, at: 1, index: 0 } });
  view.message({ role: 'user', content: 'Start', timestamp: 1 }, 'end');
  const idle = { ...stateIdle(dir), ...topicSnapshot(topics) };
  view.state({ ...idle, turn: { since: 1, from: 1, topics: [A] } });
  const stream = captureFeed<RowFeedRecord>({ open: view.openRows }, JSON.parse); t.after(stream.close);
  view.message({ ...assistant(''), stopReason: 'toolUse', content: [{ type: 'thinking', thinking: 'Earlier ended work' }] }, 'end');
  view.message({ ...assistant(''), stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'bad', name: 'post_message', arguments: { topic: A, message: 'Provisional' } }] }, 'end');
  const snapshot = () => {
    const peer = captureFeed<RowFeedRecord>({ open: view.openRows }, JSON.parse);
    const reset = peer.drain().find(row => row.type === 'reset'); peer.close(); assert.ok(reset);
    return reset;
  };
  assert.ok(snapshot().lists[0].rows.some(row => row.kind === 'text' && row.post && !row.final));
  view.toolDone('bad', 'Failed to post', true, 4);
  assert.deepEqual(referencesOf(snapshot().lists[0].rows), []);
  view.state(idle);
  const replay = snapshot(), rows = replay.lists[0].rows;
  assert.ok(referencesOf(rows).some(ref => ref.seq === 1));
  assert.ok(rows.some(row => row.kind === 'run' && row.summary.failed));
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
  const feed = openRows(view, topics); t.after(feed.close);
  const scope = (topic: TopicId) => ({ type: 'topic' as const, topic });
  const window = (topic: TopicId) => rowSources(view, view.rowsPage(scope(topic), 99).change.rows);
  const live = rowsSnapshot(view, topics).lists;
  for (const topic of [A, B]) assert.deepEqual(window(topic), rowSources(view, live.find(list => list.scope.type === 'topic' && list.scope.topic === topic)?.rows ?? []), topic);
  assert.deepEqual([window(A), window(B)], [[0], [1, 2]]);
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
  const feed = openRows(view, topics); t.after(feed.close);
  const page = view.rowsPage({ type: 'topic', topic: A }, 104);
  assert.equal(page.from, 4); assert.equal(page.more, true); assert.equal(page.change.rows[0].seq, 4);
  assert.equal(rowSources(view, page.change.rows).includes(2), false);
  const empty = view.rowsPage({ type: 'topic', topic: B }, 2);
  assert.deepEqual([empty.epoch, empty.from, empty.more, empty.change.rows], [view.epoch, 2, false, []]);
});
test('topic history crosses other topics and widens after merge', t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  const topics = foldTopics([A, B].map((topic, index): SessionEntry => ({ type: 'custom', id: 'made' + index, parentId: null, timestamp: new Date(0).toISOString(), customType: TOPIC, data: { topic, change: { type: 'made' } } })));
  const edit = (change: unknown) => stepTopics(topics, { type: 'custom', id: 'edit', parentId: null, timestamp: new Date(0).toISOString(), customType: TOPIC, data: { topic: B, change } });
  const view = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => view.close());
  const post = (call: string, topic: TopicId, text: string, at: number) => { stepTopics(topics, { type: 'custom', id: call, parentId: null, timestamp: new Date(at).toISOString(), customType: MESSAGE, data: { type: 'post', call, topic, at } }); view.post(call, topic, text, at); };
  post('old', A, 'old live', 0);
  for (let seq = 1; seq <= 150; seq++) post('hidden' + seq, B, 'archived', seq);
  for (let seq = 151; seq <= 251; seq++) post('live' + seq, A, 'live', seq);
  edit({ type: 'archive', archived: true });
  const feed = openRows(view, topics); t.after(feed.close);
  const fetchPage = (before: number) => view.rowsPage({ type: 'topic', topic: A }, before);
  const poses = (page: ReturnType<typeof fetchPage>) => page.change.rows.flatMap(row => row.kind === 'text' && row.seq < page.before ? [row.seq] : []);
  const newest = fetchPage(252); assert.equal(newest.from, 152); assert.equal(newest.more, true); assert.equal(poses(newest).length, 100);
  const oldest = fetchPage(newest.from); assert.deepEqual(poses(oldest), [0, 151]); assert.equal(oldest.from, 0); assert.equal(oldest.more, false);
  const empty = fetchPage(151); assert.deepEqual(poses(empty), [0]); assert.equal(empty.more, false);
  stepTopics(topics, { type: 'custom', id: 'moved-old', parentId: null, timestamp: new Date(0).toISOString(), customType: MESSAGE, data: { type: 'post', call: 'old', topic: B, at: 0 } });
  const prefix = fetchPage(152); assert.deepEqual(poses(prefix), [151]); assert.equal(prefix.more, false);
  assert.equal(fetchPage(252).from, 152);
  edit({ type: 'archive', archived: false });
  assert.deepEqual(poses(fetchPage(151)), [], 'restoring B does not add B’s rows to A');
  edit({ type: 'merge', into: A });
  const merged = fetchPage(151); assert.equal(merged.from, 51); assert.equal(poses(merged).length, 100); assert.equal(merged.more, true);
  const child = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages }); t.after(child.close);
  assert.throws(() => child.rowsPage({ type: 'topic', topic: A }, 0), { message: 'The history scope is invalid' });
});
test('large resets keep a stalled stream open until live output exceeds the cap', t => {
  const child = transcript({ dir: directory(t), flushMs: 1, sessionEntryToContextMessages });
  t.after(() => child.close());
  for (let i = 0; i < 80; i++) child.message({ role: 'user', content: 'x'.repeat(16384), timestamp: i }, 'end');
  const { subscriber } = queueFeed(new AbortController().signal);
  child.openRows(subscriber, 'child');
  assert.ok(subscriber.bytes > 1 << 20);
  assert.equal(subscriber.closed, false);
  for (let i = 0; i < 80; i++) child.message({ role: 'user', content: 'y'.repeat(16384), timestamp: 100 + i }, 'end');
  assert.equal(subscriber.closed, true);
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
  const items = readItems(view);
  assert.deepEqual(items.map((item: WireItem) => item.kind), ['user', 'assistant', 'annotations', 'summary', 'notice', 'summary', 'user', 'summary', 'assistant']);
  assert.deepEqual(items.filter((item: WireItem) => item.kind === 'summary').map((item: { source: string; text: string }) => [item.source, item.text]), [['compaction', 'first summary'], ['branch', 'branch summary'], ['compaction', 'second summary']]);
  assert.ok(items[2].kind === 'annotations' && items[4].kind === 'notice' && items[8].kind === 'assistant' && items[8].blocks[0].type === 'text');
  assert.deepEqual(items[2].reply, { seq: 1, block: 0 });
  assert.equal(items[4].text, 'custom body');
  assert.deepEqual(items.flatMap(item => item.kind === 'user' ? [item.text] : []), ['before', 'middle']);
  assert.equal(items[8].blocks[0].text, 'after');
});


test('live compaction replaces its command without changing earlier items or epoch', t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 }); t.after(() => view.close());
  view.message({ role: 'user', content: 'before', timestamp: 1 }, 'end');
  const epoch = view.epoch, before = readItems(view);
  view.command({ type: 'compaction', state: { type: 'running' } });
  view.message({ role: 'compactionSummary', summary: 'saved', tokensBefore: 10, timestamp: 3 }, 'end');
  const after = readItems(view);
  assert.equal(view.epoch, epoch);
  assert.deepEqual(after[0], before[0]);
  assert.deepEqual(after.map(item => item.kind), ['user', 'summary']);
  assert.equal(after[1].seq, 1);
  assert.equal(after[1].at, 3);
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
  const live = readItems(view);
  assert.deepEqual(live, [{ seq: 0, revision: 1, at: 42, final: true, kind: 'bash', command: 'quiet', result: { output: { text: 'partial', cut: 0 }, exit: 2, cancelled: true, truncated: true, fullOutputPath: '/tmp/full' }, excludeFromContext: true }]);
  view.rebuild(...linked([message]));
  assert.deepEqual(readItems(view), fresh(live));
});

test('post question annotations select the post topic live and after rebuild', t => {
  const topic = parseTopicId('aaaaaaaa'); assert.ok(topic);
  const message = { ...assistant(''), stopReason: 'toolUse' as const, content: [{ type: 'text' as const, text: 'Hidden output' }, { type: 'toolCall' as const, id: 'post', name: 'post_message', arguments: { topic, message: 'Original argument' } }] };
  const entries: SessionEntry[] = [
    { type: 'custom', id: 'topic', parentId: null, timestamp: new Date(1).toISOString(), customType: TOPIC, data: { topic, change: { type: 'made' } } },
    { type: 'message', id: 'assistant', parentId: 'topic', timestamp: new Date(123).toISOString(), message },
    { type: 'custom', id: 'post', parentId: 'assistant', timestamp: new Date(124).toISOString(), customType: MESSAGE, data: { type: 'post', call: 'post', topic, at: 123, message: 'Proceed?😀' } },
    { type: 'message', id: 'result', parentId: 'post', timestamp: new Date(125).toISOString(), message: { role: 'toolResult', toolCallId: 'post', toolName: 'post_message', content: [{ type: 'text', text: 'Posted' }], isError: false, timestamp: 125 } },
    { type: 'custom', id: 'annotation', parentId: 'result', timestamp: new Date(126).toISOString(), customType: 'koa.annotations', data: { call: 'post', annotations: [{ type: 'question', kind: 'yes_no', range: [0, 8] }, { type: 'question', kind: 'open', range: [8, 10] }] } },
  ];
  const topics = foldTopics(entries), view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1, topics: () => topics });
  t.after(() => view.close());
  view.message(message, 'end');
  view.post('post', topic, 'Proceed?😀', 123);
  const result = entries[3]; assert.ok(result.type === 'message');
  view.message(result.message, 'end');
  view.annotation(entries[4]);
  const project = () => {
    const reset = rowsSnapshot(view, topics);
    const list = reset.lists.find(list => list.scope.type === 'topic' && list.scope.topic === topic);
    const row = list?.rows.find(row => row.kind === 'text' && row.post);
    assert.ok(row?.kind === 'text');
    assert.equal(row.text, 'Proceed?😀');
    assert.deepEqual(row.annotations, [{ type: 'question', kind: 'yes_no', range: [0, 8] }]);
    return [row.item, row.index, row.annotations];
  };
  const live = project();
  view.rebuild(entries, 'session');
  assert.deepEqual(project(), live);
});

test('post annotations select one of the posts of a script, and an unknown or failed call makes none', t => {
  const topic = parseTopicId('aaaaaaaa'); assert.ok(topic);
  const message: ReturnType<typeof assistant> = { ...assistant(''), stopReason: 'toolUse', content: [
    { type: 'toolCall', id: 'script', name: 'codemode', arguments: {} },
    { type: 'toolCall', id: 'failed', name: 'post_message', arguments: { topic, message: 'Proceed?' } },
  ] };
  const custom = (at: number, customType: string, data: unknown) => ({ type: 'custom' as const, id: `entry-${at}`, parentId: at === 1 ? null : `entry-${at - 1}`, timestamp: new Date(at).toISOString(), customType, data });
  const failed = { role: 'toolResult' as const, toolCallId: 'failed', toolName: 'post_message', content: [], isError: true, timestamp: 5 };
  const annotations = [{ type: 'question', kind: 'yes_no', range: [0, 8] }];
  const entries: SessionEntry[] = [
    custom(1, TOPIC, { topic, change: { type: 'made' } }),
    { type: 'message', id: 'entry-2', parentId: 'entry-1', timestamp: new Date(2).toISOString(), message: { ...message, timestamp: 2 } },
    custom(3, MESSAGE, { type: 'post', call: 'script/1', topic, at: 3, message: 'Continue?' }),
    custom(4, MESSAGE, { type: 'post', call: 'script/2', topic, at: 4, message: 'Proceed?' }),
    { type: 'message', id: 'entry-5', parentId: 'entry-4', timestamp: new Date(5).toISOString(), message: failed },
    ...['script/2', 'script/3', 'failed'].map((call, index) => custom(6 + index, 'koa.annotations', { call, annotations })),
  ];
  const topics = foldTopics(entries), view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1, topics: () => topics });
  t.after(() => view.close());
  view.message({ ...message, timestamp: 2 }, 'end');
  view.post('script/1', topic, 'Continue?', 3); view.post('script/2', topic, 'Proceed?', 4);
  view.message(failed, 'end');
  for (const entry of entries.slice(5)) view.appendEntry(entry);
  const check = () => {
    assert.equal(view.items().filter(item => item.kind === 'annotations').length, 1);
    const list = rowsSnapshot(view, topics).lists.find(list => list.scope.type === 'topic' && list.scope.topic === topic);
    assert.deepEqual(list?.rows.flatMap(row => row.kind === 'text' ? [[row.text, row.annotations]] : []), [['Continue?', []], ['Proceed?', annotations]]);
  };
  check();
  view.rebuild(entries, 'session');
  check();
});

test('reply annotations resolve live and after replay and validate code points', t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 });
  t.after(() => view.close());
  const message = assistant('😀 Pick one or two?');
  const question = { type: 'question', kind: 'choice', range: [2, 18], options: [[7, 10], [14, 17], [0, 1], [9, 8], [7, 30]] };
  const entry = { type: 'custom' as const, id: 'annotation', parentId: null, customType: 'reply-annotations', timestamp: new Date(124).toISOString(), data: { reply: { at: 123, block: 0, length: 18 }, annotations: [question, { ...question, type: 'future' }, { ...question, kind: 'future' }, { ...question, range: [18, 2] }, { ...question, range: [0, 19] }] } };
  view.message(message, 'start'); view.message(message, 'end');
  view.annotation(entry);
  const item = { seq: 1, revision: 1, at: 124, final: true, kind: 'annotations', reply: { seq: 0, block: 0 }, annotations: [{ ...question, options: [[7, 10], [14, 17]] }] };
  const live = readItems(view);
  assert.deepEqual(live.at(-1), item);
  for (const bad of [{ ...entry, data: { ...entry.data, reply: { ...entry.data.reply, length: 19 } } }, { ...entry, data: { ...entry.data, reply: { ...entry.data.reply, at: 999 } } }, { ...entry, data: { ...entry.data, annotations: [{ ...question, type: 'unknown' }] } }]) view.annotation(bad);
  assert.deepEqual(readItems(view), live);
  const replacement = { ...entry, id: 'replacement', parentId: entry.id, timestamp: new Date(126).toISOString(), data: { ...entry.data, annotations: [{ ...question, kind: 'open' }] } };
  view.annotation(replacement);
  const replaced = readItems(view);
  const annotation = replaced[2]; assert.equal(annotation.kind, 'annotations');
  const actualQuestion = annotation.annotations[0]; assert.equal(actualQuestion.kind, 'open');
  assert.equal(Object.hasOwn(actualQuestion, 'options'), false);
  view.rebuild(...linked([message, { ...assistant('Later'), timestamp: 130 }], 'same', [entry, replacement]));
  const replay = readItems(view);
  assert.deepEqual(JSON.parse(JSON.stringify(replay.slice(0, 3))), JSON.parse(JSON.stringify(fresh(replaced))));
  assert.deepEqual(replay.map((item: WireItem) => item.kind), ['assistant', 'annotations', 'annotations', 'assistant']);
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
  const items = readItems(view);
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
    const items = readItems(view);
    assert.equal(items.length, 2);
    const annotations = items[1]; assert.equal(annotations.kind, 'annotations');
    const question = annotations.annotations[0]; assert.equal(question.type, 'question'); assert.equal(question.kind, kind);
  }
  view.rebuild([root], 'branch');
  assert.equal(readItems(view).length, 1);
  view.annotation({ ...left, timestamp: 'not a timestamp' });
  assert.equal(readItems(view).length, 1);
});

test('reply annotation replay keeps branch message order when timestamps go backward', t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 });
  t.after(() => view.close());
  view.rebuild(...linked([{ ...assistant('first'), timestamp: 200 }, { ...assistant('second'), timestamp: 100 }]));
  const items = readItems(view);
  assert.deepEqual(items.map(item => { assert.equal(item.kind, 'assistant'); const block = item.blocks[0]; assert.equal(block.type, 'text'); return block.text; }), ['first', 'second']);
});

test('startup notifications bind to the first session and not to a later session', t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 });
  view.notify('Extension failed to load', 'error');
  view.rebuild(...linked([], 'first-session'));
  const items = readItems(view);
  assert.equal(items.length, 1);
  const notice = items[0]; assert.equal(notice.kind, 'notify'); assert.equal(notice.text.text, 'Extension failed to load');
  view.rebuild(...linked([], 'second-session'));
  assert.deepEqual(readItems(view), []); view.close();
});

test('notifications are retained transcript items across reconnect and same-session rebuild', t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 }), first = assistant('before');
  view.rebuild(...linked([first], 'session-one'));
  view.notify('Remember this warning', 'warning');
  const live = readItems(view);
  assert.equal(live.length, 2);
  assert.equal(live[1].kind, 'notify'); assert.equal(live[1].text.text, 'Remember this warning');
  view.rebuild(...linked([first], 'session-one'));
  assert.deepEqual(readItems(view), fresh(live));
  const observer = captureFeed<RowFeedRecord>({ open: view.openRows }, JSON.parse); t.after(observer.close);
  const reconnect = observer.drain().find(row => row.type === 'reset');
  const refs = reconnect?.lists[0]?.rows.flatMap(row => row.kind === 'run' ? row.parts.flatMap(part => part.type === 'ref' ? [part.ref] : []) : []);
  assert.ok(reconnect && refs);
  const detail = view.iterateRuns(reconnect.epoch, refs);
  assert.equal(detail.type, 'details');
    const data = [...(reconnect.lists[0]?.rows ?? []), ...detail.groups.flatMap(group => [...group.items])];
  assert.match(JSON.stringify(data), /Remember this warning/);
  const later = { ...assistant('after'), timestamp: live[1].at + 1 };
  view.rebuild(...linked([first, later], 'session-one'));
  assert.deepEqual(readItems(view).map((item: WireItem) => item.kind), ['assistant', 'notify', 'assistant']);
  view.notify('x'.repeat(20000), 'error');
  const notice = readItems(view).at(-1); assert.equal(notice?.kind, 'notify');
  assert.deepEqual(notice.text, { text: 'x'.repeat(16384), cut: 3616 });
  view.rebuild(...linked([], 'new-session')); assert.deepEqual(readItems(view), []); view.close();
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
  const live = readItems(view);
  assert.deepEqual(live[0], { seq: 0, revision: 1, at: 1, final: true, kind: 'agent', index: 0, direction: 'in', from: { name: 'boss', session: 'boss-id', pane: 'pane_2' }, text: { text: 'Review the module', cut: 0 }, inbound: { form: 'message', relation: 'parent', runtime: 'dev' } });
  assert.deepEqual(live[1], { seq: 1, revision: 1, at: 2, final: true, kind: 'job', job: { id: 'j1', name: 'build', service: false, log, command: 'make', startedAt: 1, place: { type: 'mac' as const } }, event: { type: 'stream', batch: { text: 'compiled', cut: 0 }, omitted: 2, cut: true } });
  assert.equal(live[2].kind, 'notice'); view.rebuild(...linked(messages));
  assert.deepEqual(readItems(view), fresh(live)); view.close();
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
  const items = readItems(view);
  assert.deepEqual(items.slice(0, forms.length - 1).flatMap(item => item.kind === 'agent' ? [item.inbound] : []), forms.slice(0, -1).map(value => value.inbound));
  assert.equal(items[forms.length - 1].kind, 'notice');
  assert.ok(items[1].kind === 'agent');
  assert.deepEqual(items[1].text, { text: 'x'.repeat(16384), cut: 3616 });
  assert.deepEqual(items.slice(forms.length, forms.length + ends.length).flatMap(item => item.kind === 'job' && item.event.type === 'ended' ? [item.event.end] : []), ends);
  assert.equal(items.at(-1)?.kind, 'notice'); view.close();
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
  const row = readItems(view)[0]; assert.equal(row.kind, 'assistant');
  const before = row.blocks[0]; assert.equal(before.type, 'tool');
  assert.deepEqual(before.agent?.text, { text: 'x'.repeat(16384), cut: 3616 }); assert.equal(before.agent?.outcome, undefined);
  const results: Extract<AgentMessage, { role: 'toolResult' }>[] = [
    { role: 'toolResult', toolCallId: 'spawn', toolName: 'spawn_agent', content: [{ type: 'text', text: 'do not parse this result' }], isError: false, timestamp: 200, details: { agent: { name: 'worker', session: 'worker-id', pane: 'pane_2' }, outcome: { ok: true } } },
    { role: 'toolResult', toolCallId: 'send', toolName: 'message_agent', content: [], isError: false, timestamp: 201, details: { to: 'worker', outcome: { ok: false, failure: 'refused', message: 'Not now' } } },
    { role: 'toolResult', toolCallId: 'job', toolName: 'async_bash', content: [], isError: false, timestamp: 202, details: { job: { id: 'j1', name: 'build', log, service: true, command: 'make', startedAt: 1, place: { type: 'mac' as const } }, stream: false } },
  ];
  for (const result of results) view.toolDone(result.toolCallId, result.content, result.isError, result.timestamp, undefined, undefined, result.details);
  const settled = readItems(view)[0]; assert.ok(settled.kind === 'assistant');
  const live = settled.blocks.filter(block => block.type === 'tool');
  assert.equal(live.length, 3);
  assert.deepEqual(live[0].agent?.to, { name: 'worker', session: 'worker-id', pane: 'pane_2' });
  assert.deepEqual(live[1].agent?.outcome, { ok: false, failure: 'refused', message: 'Not now' }); assert.equal(live[1].agent?.text.text, 'Review');
  assert.deepEqual(live[2].job, { id: 'j1', name: 'build', log, service: true, command: 'make', startedAt: 1, place: { type: 'mac' as const } });
  view.rebuild(...linked([message, ...results]));
  const after = readItems(view)[0]; assert.ok(after.kind === 'assistant');
  const replay = after.blocks.filter(block => block.type === 'tool');
  assert.deepEqual(replay.map(block => [block.agent, block.job]), live.map(block => [block.agent, block.job])); view.close();
});

test("caps preserve UTF-8 and windows retain the newest hundred messages", t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 });
  view.message({ role: "bashExecution", command: "test", output: "a".repeat(16383) + "😀", exitCode: 0, cancelled: false, truncated: false, timestamp: 12 }, "end");
  const item = readItems(view)[0];
  assert.equal(item.kind, "bash");
  if (item.kind !== "bash") return;
  assert.deepEqual(item.result.output, { text: "a".repeat(16383), cut: 4 });
  assert.equal(item.at, 12);
  for (let i = 0; i < 105; i++) view.message({ role: "user", content: `message ${i}`, timestamp: i }, "end");
  const page = rowsSnapshot(view).lists[0];
  assert.equal(page.rows.length, 100);
  const first = page.rows[0], last = page.rows.at(-1);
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
  const feed = openRows(view); t.after(feed.close);
  const scope = { type: 'agent' as const };
  const check = (rows: WireRow[], more: boolean, first: string) => {
    assert.equal(rows.filter(row => (row.kind === 'user' || row.kind === 'text') && row.counted).length, 100);
    assert.equal(rows[0].kind === 'user' && rows[0].text, first);
    assert.doesNotMatch(JSON.stringify(rows), /"args"|"result"/);
    assert.equal(runItems(view, rows).filter(item => item.kind === 'assistant' && !countedMessage(item)).length, 250);
    assert.equal(more, true);
  };
  const snapshot = feed.drain().find(row => row.type === 'reset');
  const list = snapshot?.lists[0]; assert.ok(list);
  check(list.rows, list.more, 'Question 70');
  const newest = view.rowsPage(scope, Number.MAX_SAFE_INTEGER);
  check(newest.change.rows.filter(row => row.seq < newest.before), newest.more, 'Question 70');
  const older = view.rowsPage(scope, newest.from);
  check(older.change.rows.filter(row => row.seq < older.before), older.more, 'Question 20');
});


test("the row feed appends an unchanged text prefix and replaces changed text", t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1000 });
  t.after(view.close);
  const rows = captureFeed<RowFeedRecord>({ open: view.openRows }, JSON.parse); t.after(rows.close);
  view.message(assistant("hello"), "start");
  readItems(view);
  rows.drain();
  view.message(assistant("hello world"), "update");
  readItems(view);
  assert.deepEqual(rows.drain().flatMap(record => record.type === 'text' ? [[record.key, record.suffix]] : []), [['t0.0', ' world']]);
  view.message(assistant("replacement"), "update");
  readItems(view);
  assert.equal(rows.drain().some(record => record.type === 'rows'
    && record.changes.some(change => change.rows.some(row => row.kind === 'text' && row.text === 'replacement'))), true);
  view.message(assistant("replacement", "error"), "end");
  const ended = readItems(view)[0];
  assert.ok(ended.kind === 'assistant');
  assert.deepEqual([ended.stop, ended.final, ended.at], ['error', true, 123]);
  const thinking = assistant("");
  thinking.content = [{ type: "thinking", thinking: "hidden", redacted: false }];
  view.message(thinking, "start");
  readItems(view);
  thinking.content = [{ type: "thinking", thinking: "hidden", redacted: true }];
  view.message(thinking, "update");
  const item = readItems(view).at(-1);
  assert.ok(item?.kind === 'assistant');
  assert.deepEqual(item.blocks, [{ type: 'thinking', text: 'hidden', redacted: true }]);
});

test("a row reset contains the published text and the next update appends only its suffix", t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1000 }); t.after(view.close);
  const feed = captureFeed<RowFeedRecord>({ open: view.openRows }, JSON.parse); t.after(feed.close);
  view.message(assistant("hello"), "start");
  readItems(view);
  feed.drain();
  view.message(assistant("hello world"), "update");
  assert.equal(readItems(view)[0].revision, 2);
  assert.deepEqual(feed.drain().flatMap(record => record.type === 'text' ? [record.suffix] : []), [' world']);
  const peer = captureFeed<RowFeedRecord>({ open: view.openRows }, JSON.parse); t.after(peer.close);
  const reset = peer.drain().find(record => record.type === 'reset');
  assert.deepEqual(reset?.lists.flatMap(list => list.rows.flatMap(row => row.kind === 'text' ? [row.text] : [])), ['hello world']);
  view.message(assistant("hello world!"), "update");
  assert.equal(readItems(view)[0].revision, 3);
  assert.deepEqual(feed.drain().flatMap(record => record.type === 'text' ? [record.suffix] : []), ['!']);
});

test("tool timing survives assistant updates and replay", t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1000 });
  const message = assistant("");
  message.content = [{ type: "toolCall", id: "call", name: "read", arguments: { path: "file" } }];
  view.message(message, "start");
  view.toolRunning("call", 200);
  view.toolPartial("call", [{ type: "text", text: "partial" }]);
  assert.doesNotMatch(JSON.stringify(view.items()), /partial/);
  view.toolDone("call", [{ type: "text", text: "done" }], false, 250, 49);
  view.message(message, "end");
  const item = readItems(view)[0];
  assert.equal(item.kind, "assistant");
  if (item.kind !== "assistant") return;
  assert.deepEqual(item.blocks[0], { type: "tool", id: "call", name: "read", args: { text: '{"path":"file"}', cut: 0 }, state: { type: "done", result: { text: "done", cut: 0, images: [] }, error: false }, started: 200, ended: 250, durationMs: 49 });
  view.rebuild(...linked([message, { role: "toolResult", toolCallId: "call", toolName: "read", content: [{ type: "text", text: "saved" }], isError: false, timestamp: 300 }]));
  const restored = readItems(view)[0];
  assert.equal(restored.kind, "assistant");
  if (restored.kind === "assistant" && restored.blocks[0].type === "tool") assert.deepEqual({ started: restored.blocks[0].started, ended: restored.blocks[0].ended }, { started: 123, ended: 300 });
  else assert.fail("The restored tool is missing");
  view.close();
});

test("bash exit codes come from structured results or the status footer", t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1000 });
  const message = assistant("");
  message.content = [{ type: "toolCall", id: "call", name: "bash", arguments: { command: "make verify" } }];
  const block = () => { const row = readItems(view)[0]; assert.ok(row.kind === 'assistant'); const block = row.blocks[0]; assert.ok(block.type === 'tool' && block.state.type === 'done'); return { exit: block.exit, result: block.state.result }; };
  view.message(message, "start");
  view.toolDone("call", [{ type: "text", text: "failed\n\nCommand exited with code 101" }], true, 250, 49, { exit_code: 101 });
  assert.equal(block().exit, 101);
  assert.equal(block().result.text, "failed");
  view.rebuild(...linked([message, { role: "toolResult", toolCallId: "call", toolName: "bash", content: [{ type: "text", text: "saved\n\nCommand exited with code 7" }], isError: true, timestamp: 300 }]));
  assert.equal(block().exit, 7);
  assert.equal(block().result.text, "saved");
  view.close();
});

test("delivered attachment paths are data and a rebuild never guesses them", t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 });
  const file = { id: "upload", name: "data.txt", size: 4, path: "/tmp/copy/my data.txt", kind: "file" as const };
  const message = { role: "user" as const, timestamp: 1, content: "Inspect\n" + file.path };
  view.message(message, "start");
  view.message(message, "end", undefined, [file]);
  const item = readItems(view).at(-1); assert.ok(item?.kind === 'user');
  assert.equal(item.text, "Inspect");
  assert.deepEqual(item?.attachments, [file]);
  assert.equal(view.attachmentPath(0, 0), file.path);
  assert.equal(view.attachmentPath(0, 1), undefined);
  assert.equal(view.attachmentPath(1, 0), undefined);
  view.rebuild(...linked([message]));
  const rebuilt = readItems(view)[0]; assert.ok(rebuilt.kind === 'user');
  assert.equal(rebuilt?.text, message.content);
  assert.deepEqual(rebuilt?.attachments, []);
  assert.equal(view.attachmentPath(0, 0), undefined);
  view.close();
});

test("queued delivery keeps the submitted text and attachments through pi image normalization", t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1 });
  const image = { id: 'image', name: 'image.png', path: '/tmp/image.png', kind: 'image' as const, size: 15, mimeType: 'image/png' };
  const file = { id: 'file', name: 'report.txt', path: '/tmp/report.txt', kind: 'file' as const, size: 3 };
  view.message({ role: 'user', timestamp: 1, content: '[image resized]' }, 'end', undefined, [image], { id: 'one', text: '' });
  view.message({ role: 'user', timestamp: 2, content: 'Inspect\n/tmp/report.txt\n\n[image dropped]' }, 'end', undefined, [file, image],
    { id: 'two', text: 'Inspect\n/tmp/report.txt' });
  assert.deepEqual(readItems(view).flatMap(row => row.kind === 'user' ? [[row.sendId, row.text, row.attachments]] : []),
    [['one', '', [image]], ['two', 'Inspect', [file, image]]]);
  view.close();
});

test("identical image partials preserve the revision and changed bytes advance it", t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1000 });
  t.after(view.close);
  view.message({ ...assistant(""), content: [{ type: "toolCall", id: "image", name: "read", arguments: {} }] }, "start");
  const image = { type: "image" as const, mimeType: "image/png", data: Buffer.from("old").toString("base64") }, old = [image];
  view.toolPartial("image", old);
  const before = readItems(view)[0];
  view.toolPartial("image", old);
  assert.deepEqual(readItems(view)[0], before);
  view.toolPartial("image", [{ ...image, data: Buffer.from("new").toString("base64") }]);
  const changed = readItems(view)[0];
  assert.equal(changed.revision, before.revision + 1);
  assert.ok(changed.kind === 'assistant');
  const tool = changed.blocks[0];
  assert.ok(tool.type === 'tool' && tool.state.type === 'running');
  assert.deepEqual(tool.state.result?.images, [{ id: "0.0.0", revision: 1, mimeType: "application/octet-stream", bytes: 3 }]);
});

test("rebuild sends reset then exactly one caller-supplied state and keeps the epoch format", t => {
  const view = transcript({ sessionEntryToContextMessages, dir: directory(t), flushMs: 1000 });
  const state = { ...agentState('/tmp'), name: 'before' };
  view.state(state);
  const lines = openRows(view); t.after(lines.close);
  assert.deepEqual(lines().map(record => record.type), ['state', 'reset']);
  const firstReset = lines()[1]; assert.ok(firstReset?.type === 'reset');
  const firstEpoch = firstReset.epoch;
  assert.match(firstEpoch, /^[A-Za-z0-9_-]{22}$/);
  lines().length = 0;
  view.rebuild(...linked([{ role: "user", content: "restored", timestamp: 456 }]));
  view.state({ ...state, turn: { since: 1, from: 0 }, name: "after" });
  const records = lines();
  assert.deepEqual(records.filter(record => record.type === 'reset' || record.type === 'state').map(record => record.type), ['reset', 'state']);
  assert.ok(records[0].type === 'reset');
  const restored = records[0].lists[0].rows;
  assert.deepEqual(restored.map(row => row.kind === 'user' ? [row.key, row.item, row.at, row.text, row.images, row.attachments] : row.kind), [['u0', 0, 456, 'restored', [], []]]);
  assert.match(records[0].epoch, /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(records[0].epoch, firstEpoch);
  assert.deepEqual(records[1], { ...state, type: "state", turn: { since: 1, from: 0 }, name: "after" });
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
  const item = readItems(view)[0];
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
  const current = readItems(view)[1];
  const block = current?.kind === 'assistant' ? current.blocks[0] : undefined;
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
  const items = readItems(view);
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
  const snapshot = rowsSnapshot(view, topics);
  const window = (topic: TopicId) => snapshot.lists.find(list => list.scope.type === 'topic' && list.scope.topic === topic)?.rows ?? [];
  assert.deepEqual(window(A).flatMap(row => row.kind === 'user' ? [row.topic] : []), [A]);
  assert.deepEqual(runItems(view, window(A)).map(item => item.kind), ['job', 'agent']);
  assert.deepEqual(window(B).flatMap(row => row.kind === 'user' ? [row.topic] : []), [B]);
  assert.deepEqual(runItems(view, window(B)), []);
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
  const feed = openRows(view, topics); t.after(feed.close);
  const reset = feed.drain().find(row => row.type === 'reset'); assert.ok(reset);
  for (const topic of [A, C]) {
    const scope = { type: 'topic' as const, topic };
    const list: RowList | undefined = reset.lists.find(list => list.scope.type === 'topic' && list.scope.topic === topic); assert.ok(list);
    assert.deepEqual(rowSources(view, view.rowsPage(scope, 99).change.rows), rowSources(view, list.rows), topic);
  }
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
  const shows = (topic: TopicId) => rowSources(view, rowsSnapshot(view, topics).lists.find(list => list.scope.type === 'topic' && list.scope.topic === topic)?.rows ?? []);
  assert.deepEqual([shows(B), shows(C)], [[1, 2, 4], [0, 4]]);
  compareWindows(view, topics, [A, B, C]);
  view.message({ role: 'user', content: 'next', timestamp: 5 }, 'end');
  post('one', A, 6);
  assert.deepEqual([shows(A), shows(B)], [[3, 4, 5, 6], [1, 2]]);
  compareWindows(view, topics, [A, B, C]);
});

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
    const reset = rowsSnapshot(view, topics);
    const loaded = (topic: TopicId) => reset.lists.find(list => list.scope.type === 'topic' && list.scope.topic === topic)?.rows ?? [];
    const hasWork = (rows: WireRow[]) => rowSources(view, rows).some(seq => view.items()[seq]?.at === 7);
    if (mode === 'sparse') {
      assert.deepEqual(view.items().filter(item => item.kind === 'agent').map(item => item.starts), [true, undefined]);
      const all = readItems(view);
      for (const topic of [A, B]) assert.ok(rowSources(view, loaded(topic)).length < all.length);
    } else if (mode === 'merge') {
      assert.deepEqual(view.turnTopics().map(row => row.topic), [A]);
      assert.deepEqual([hasWork(loaded(A)), hasWork(loaded(B))], [true, false]);
    } else {
      assert.deepEqual([hasWork(loaded(A)), hasWork(loaded(B))], mode === 'starts' ? [false, true] : mode === 'post' ? [true, false] : [true, true]);
      if (mode === 'post') assert.ok(rowSources(view, loaded(B)).some(seq => view.items()[seq]?.kind === 'agent'));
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
  const feed = openRows(view, topics); t.after(feed.close);
  const page = view.rowsPage({ type: 'topic', topic: B }, 3);
  assert.equal(page.from, 1); assert.equal(page.more, false);
  assert.deepEqual(rowSources(view, page.change.rows), [1, 2, 3, 4, 5]);
  assert.ok(page.change.rows.some(row => row.kind === 'run' && rowSources(view, [row]).includes(4)));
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
  const feed = openRows(view, topics); t.after(feed.close);
  for (const phase of ['live', 'rebuild']) {
    if (phase === 'rebuild') view.rebuild(entries, 'session');
    const page = view.rowsPage({ type: 'topic', topic }, 2);
    assert.deepEqual(page.change.rows.map(row => row.kind), ['run', 'text'], phase);
    const run = page.change.rows[0];
    assert.deepEqual(rowSources(view, [run]), [2], phase);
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
  const feed = openRows(view, topics); t.after(feed.close);
  const page = view.rowsPage({ type: 'topic', topic: A }, 1);
  const rows = page.change.rows;
  assert.deepEqual(rows.map(row => [row.kind, row.seq]), [['run', 0], ['text', 0]]);
  assert.deepEqual(rowSources(view, [rows[0]]), [2]);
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
  const feed = openRows(view, topics); t.after(feed.close);
  const scope = { type: 'topic' as const, topic: C };
  const page = view.rowsPage(scope, 2), reset = rowsSnapshot(view, topics);
  const model = createRowModel();
  applyRows(model, { ...reset, lists: reset.lists.map(list => list.scope.type === 'topic' && list.scope.topic === C
    ? { ...list, from: 2, more: true, rows: list.rows.filter(row => row.seq >= 2) } : list) });
  assert.equal(applyPage(model, beginPage(model, { type: 'page', scope, before: 2 }), page), true);
  assert.deepEqual(rowSources(view, model.scopes.get(C)?.list.rows ?? []), [1, 2], 'the work joins its closing post');
  assert.deepEqual(rowSources(view, model.scopes.get(A)?.list.rows ?? []), [0]);
});
