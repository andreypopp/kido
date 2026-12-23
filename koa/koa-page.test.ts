import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { Script } from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Lexer, Marked } from "marked";
import remend from "remend";

import { builtPage } from "./koa-build-fixture.ts";
import { callSignal } from './page/call.ts';

test('page calls preserve the 30 second deadline and the caller can cancel first', t => {
  const deadline = new AbortController(), caller = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const signal = callSignal(caller.signal);
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[30000]]);
  deadline.abort(new DOMException('Timed out', 'TimeoutError'));
  assert.equal(signal.reason.name, 'TimeoutError');
  const next = new AbortController();
  timeout.mock.mockImplementation(() => next.signal);
  const cancelled = callSignal(caller.signal);
  caller.abort();
  assert.equal(cancelled.reason.name, 'AbortError');
  assert.equal(next.signal.aborted, false);
});
import { markdown, type Mark } from "./page/markdown.ts";
import { followMonitor, type FollowSample } from './testdata/follow-monitor.ts';
import { markdownLine } from "./markdown-line.ts";
import { revealHeight, type Unit } from "./page/reveal.ts";
import { project, type Projection, type Row } from "./rows.ts";
import { arrange, span, type Layout } from "./page/transcript/layout.ts";
import { fileSegments, fileStep, filingRole, startFiling, selectTopicRows, shownInTopic, placeInTopic, runs, openWork, type Source } from "./runs.ts";
import { sourceKey } from './row-wire.ts';
import { rowSegments } from './page/transcript/find.ts';
import { assistantRange, work } from './koa-run-feed.ts';
import { createStore, installStore, patchStore, putItem, sorted } from './row-store.ts';
import type { Block, Digest, FullItem, TopicChild, WireItem, Work } from "./koa-records.ts";
import { createTopics, topicKids } from './page/topics.ts';
import { topicMark } from '../webview/ui/topic-row.ts';
import { createTranscriptHistory } from './page/transcript-history.ts';
import { encodeRows } from './row-wire.ts';
import { present, type InboxVisit, type SendPlacement, type View } from './page/transcript/view.ts';
import { applyPage, applyRows, beginPage, createRowModel } from './row-client.ts';
import type { RowScope, RowsPage, RowsRequest, WireRow } from './koa-records.ts';
import { parseTopicId, parseRootSelection, type TopicId } from './records.ts';
import { type JobRef } from "./records.ts";
import { answer, current, quote } from "./page/answers.ts";
import { composerLanguage } from "./page/composer.ts";
import { highlightTree, tags } from '@lezer/highlight';
import { HighlightStyle } from '@codemirror/language';
import { Fake, feedbackFixture, settle, shellReply } from './testdata/completion-fixture.ts';
import { trailingRows, trailingTopic, trailingOther, trailingDemo } from './testdata/trailing.ts';

const ownerOf = (rows: readonly WireItem[], source: Source, breaks: ReadonlySet<number> = new Set(), filing?: ReturnType<typeof fileSegments>) => runs([...rows].sort((a, b) => a.seq - b.seq), breaks, filing).owners.get(sourceKey(source));
const runOwner = (rows: readonly WireItem[], source: Source, breaks?: ReadonlySet<number>, filing?: ReturnType<typeof fileSegments>) => ownerOf(rows, source, breaks, filing) ?? source;
const agentView = (items: readonly WireItem[], extra: Partial<Projection> = {}) => project({ items: [...items].sort((a, b) => a.seq - b.seq), queue: { steering: [], followUp: [] }, scope: { type: 'agent' }, first: false, covered: 0, cards: [], line: undefined, warnings: new Set(), turn: undefined, job: false, ...extra });
test('a seal replaces only its range and a sparse page cannot restore interior records', () => {
  const store = createStore();
  const item = (seq: number): WireItem => ({ kind: 'assistant', seq, at: seq, final: true, revision: 1, stop: 'toolUse', error: '',
    blocks: [{ type: 'thinking', text: 'hidden' }] });
  const first = item(4), interior = item(5), outside = { ...item(6), blocks: [{ type: 'text' as const, text: 'answer' }] };
  installStore(store, 'epoch', [first, interior, outside]);
  assert.equal(store.after, 3);
  const seal: Work = { kind: 'work', seq: 4, through: 5, at: 4, id: 2, final: true, revision: 2, role: 'work', summary: { failed: false, aborted: false } };
  putItem(store, seal);
  putItem(store, interior);
  putItem(store, first);
  assert.deepEqual(sorted(store), [seal, outside]);
  assert.equal(store.after, 6);
  assert.equal(patchStore(store, { type: 'patch', seq: 5, baseRevision: 1, revision: 2, blocks: [], final: true, stop: 'toolUse', error: '' }).type, 'stale');
  const later = { ...seal, seq: 6, through: 7 };
  installStore(store, 'epoch', [seal, later]);
  putItem(store, { ...seal, through: 6, revision: 3 });
  assert.deepEqual(sorted(store), [seal, later], 'a partial overlap is refused');
  const merged = { ...seal, through: 8, revision: 4 };
  putItem(store, merged);
  assert.deepEqual(sorted(store), [merged]);
  assert.equal(store.after, 8, 'a cursor inside the extended range advances through the seal');
  assert.equal(store.shapes.has(6), false);
});

test('full and compact mixed work keep the same prose keys, timing, abort and failure', () => {
  const raw: FullItem = { kind: 'assistant', seq: 4, revision: 1, at: 100, final: true, stop: 'aborted', error: '', blocks: [
    { type: 'thinking', text: 'Attempt', started: 100, ended: 2100 }, { type: 'text', text: 'Response' },
    { type: 'tool', name: 'read', id: 'read', args: { text: '{}', cut: 0 }, state: { type: 'done', error: true, result: { text: 'error', cut: 0, images: [] } } },
  ] };
  const compact: Work = { kind: 'work', seq: 4, revision: 2, at: 100, final: true, through: 4, id: 2, role: 'mixed', parts: [
    { type: 'work', index: 0, summary: { span: { start: 100, end: 2100 }, failed: false, aborted: false } }, { type: 'text', index: 1, text: 'Response' },
    { type: 'work', index: 2, summary: { span: { start: 100, end: 100 }, failed: true, aborted: true } },
  ] };
  const facts = (item: WireItem) => agentView([item]).rows.map(row => row.kind === 'run' ? { key: row.key, ...row.summary } : row.key);
  assert.deepEqual(facts(compact), facts(raw));
  assert.deepEqual(facts(compact), [
    { key: 'r4', span: { start: 100, end: 2100 }, failed: false, aborted: false }, 't4.1', { key: 'r4.2', span: { start: 100, end: 100 }, failed: true, aborted: true }, 'end',
  ]);
});

test('a digest opens a run after prose and joins it after work without loading its body', () => {
  const standalone: Digest = { kind: 'digest', seq: 0, revision: 1, at: 20, final: true, source: 'branch', lead: 'Branch lead' };
  const moment: Work = { kind: 'work', seq: 1, through: 1, id: 0, revision: 1, at: 30, final: true, role: 'work',
    summary: { span: { start: 30, end: 30 }, failed: false, aborted: false } };
  const embedded: Digest = { ...standalone, seq: 2, at: 40, source: 'compaction' };
  const prose = assistant([text('Before the branch')]);
  const branch = { ...standalone, seq: 1 }, work = { ...moment, seq: 2, through: 2 }, compaction = { ...embedded, seq: 3 };
  const { rows } = agentView([prose, branch, work, compaction]);
  assert.deepEqual(rows.map(row => row.key), ['t0.0', 'r1', 'end']);
  const row = rows[1]; assert.equal(row.kind, 'run');
  assert.deepEqual(row.refs, [{ seq: 1, revision: 1 }, { seq: 2, revision: 1 }, { seq: 3, revision: 1 }]);
  assert.deepEqual(row.summary.span, { start: 20, end: 40 });
  const failed: WireItem = { ...base, seq: 1, kind: 'command', result: { type: 'compaction', state: { type: 'failed', message: 'Failed' } } };
  const summary: WireItem = { ...base, kind: 'summary', source: 'compaction', text: 'Saved context' };
  assert.deepEqual(agentView([summary, failed, work]).rows.map(row => row.key), ['r0', 'n1', 'r2', 'end']);
  const post: FullItem = { kind: 'assistant', seq: 3, at: 100, revision: 1, final: true, stop: 'stop', error: '',
    topic: trailingTopic, post: { call: 'post' }, blocks: [{ type: 'text', text: 'Reply' }] };
  assert.deepEqual(agentView([moment, embedded, post]).rows.find(row => row.kind === 'run')?.summary.span, { start: 30, end: 100 });
});

function topicId(value: string) { const id = parseTopicId(value); assert.ok(id); return id; }
const timedWork = (seq: number, start: number, end: number) => ({ kind: 'work', seq, through: seq, id: seq, revision: 1,
  at: start, final: true, role: 'terminal', summary: { span: { start, end }, failed: false, aborted: false } } satisfies Work);

test('run timing stops at a later run and includes only its own closing post', () => {
  const topic = topicId('aaaaaaaa');
  const input: Work = { ...timedWork(3, 10_000, 11_000), role: 'input' };
  const later: FullItem = { kind: 'assistant', seq: 4, revision: 1, at: 12_000, ended: 13_000, final: true, stop: 'toolUse', error: '',
    blocks: [{ type: 'thinking', text: 'Work before the post', started: 12_000, ended: 13_000 }] };
  const post: FullItem = { ...later, seq: 5, at: 30_000, ended: 31_000, topic, post: { call: 'post' }, blocks: [{ type: 'text', text: 'Reply' }] };
  const view = agentView([timedWork(1, 100, 800), { ...timedWork(2, 1000, 1800), role: 'input' }, input, later, post],
    { scope: { type: 'topic', topic }, first: true, warnings: new Set([1, 2]) });
  assert.deepEqual(view.rows.flatMap(row => row.kind === 'run' ? [[row.key, row.summary.span]] : []), [
    ['r1', { start: 100, end: 800 }], ['r2', { start: 1000, end: 1800 }], ['r3', { start: 10_000, end: 30_000 }],
  ]);
});

test('projecting a closing post does not alter the stored work time', () => {
  const work = timedWork(1, 100, 800);
  const post: FullItem = { kind: 'assistant', seq: 2, at: 3000, revision: 1, final: true, stop: 'stop', error: '',
    topic: trailingTopic, post: { call: 'post' }, blocks: [{ type: 'text', text: 'Reply' }] };
  assert.equal(agentView([work, post]).rows.find(row => row.kind === 'run')?.summary.span?.end, 3000);
  assert.equal(agentView([work]).rows.find(row => row.kind === 'run')?.summary.span?.end, 800);
});

test('adjacent work rows share a key, sources, lazy refs and the union of their time', () => {
  const topic = topicId('aaaaaaaa'), other = topicId('bbbbbbbb');
  const first: Work = { ...timedWork(1, 100, 900), topic, role: 'report' };
  const failed = timedWork(3, 700, 1100), aborted = timedWork(5, 5000, 5400);
  const second: Work = { ...failed, topic, role: 'report', summary: { ...failed.summary, failed: true } };
  const third: Work = { ...aborted, topic, role: 'report', summary: { ...aborted.summary, aborted: true } };
  const hidden = (seq: number): WireItem => ({ kind: 'user', seq, revision: 1, at: seq, final: true, topic: other, text: 'Other topic', images: [], attachments: [] });
  const scope = { type: 'topic', topic } as const;
  const view = agentView([first, hidden(2), second, hidden(4), third], { scope });
  assert.deepEqual(view.rows.map(row => row.key), ['r1', 'end']);
  const row = view.rows[0]; assert.equal(row.kind, 'run');
  assert.deepEqual(row.steps.map(sourceKey), ['1:item', '3:item', '5:item']);
  assert.deepEqual(row.refs, [1, 3, 5].map(seq => ({ seq, revision: 1 })));
  assert.deepEqual(row.summary, { elapsed: 1400, failed: true, aborted: true });
  assert.deepEqual([...view.owners.values()].map(sourceKey), ['1:item', '1:item', '1:item']);
  assert.deepEqual(agentView([first, hidden(2), second], { scope, warnings: new Set([1]) }).rows.map(row => row.key), ['r1', 'w1', 'r3', 'end']);
  assert.deepEqual(agentView([first, third]).rows.map(row => row.key), ['r1', 'r5', 'end']);
  const start = agentView([first, { ...second, role: 'start' }, { ...third, seq: 4, through: 4 }], { scope });
  assert.deepEqual(start.rows.flatMap(row => row.kind === 'run' ? [row.steps.map(sourceKey)] : []), [['1:item', '3:item', '4:item']]);
});

test('eleven unfiled work records fold into one row before the final prose', () => {
  const records = Array.from({ length: 11 }, (_, i) => timedWork(i + 1, i * 1000, i * 1000 + 500));
  const prose: FullItem = { kind: 'assistant', seq: 12, revision: 1, at: 12_000, final: true, stop: 'stop', error: '',
    blocks: [{ type: 'text', text: 'Done' }] };
  assert.deepEqual(agentView([...records, prose]).rows.map(row => row.key), ['r1', 't12.0', 'end']);
});

test('post buckets open work only in projections that hide their destination', () => {
  const A = topicId('aaaaaaaa'), B = topicId('bbbbbbbb');
  const work: Work = { kind: 'work', seq: 1, through: 1, id: 0, revision: 1, at: 1, final: true, role: 'work',
    posts: [{ topic: A, span: { start: 10, end: 20 } }, { topic: B, span: { start: 30, end: 50 } }] };
  const run = (topics: ReadonlySet<TopicId>) => agentView([shownInTopic(work, topics)]).rows.find(row => row.kind === 'run');
  assert.equal(run(new Set([A, B])), undefined);
  assert.deepEqual(run(new Set([A]))?.summary.span, { start: 30, end: 50 });
  assert.deepEqual(run(new Set([B]))?.summary.span, { start: 10, end: 20 });
  assert.deepEqual(run(new Set())?.summary.span, { start: 10, end: 50 });
});

test('untimed output uses its item time before and after sealing', () => {
  const item: FullItem = { kind: 'assistant', seq: 1, revision: 1, at: 1234, final: true, stop: 'stop', error: '',
    blocks: [{ type: 'output', text: 'Work before the post' }] };
  const fact = assistantRange(item);
  assert.ok(fact && fact.role !== 'body');
  const compact = work(fact, { id: 0, seq: 1, at: 1234, revision: 1 }, undefined, topic => topic);
  const post: FullItem = { ...item, seq: 2, at: 3234, topic: topicId('aaaaaaaa'), post: { call: 'post' },
    blocks: [{ type: 'text', text: 'Reply' }] };
  for (const row of [item, compact]) {
    const run: Extract<Row, { kind: 'run' }> | undefined = agentView([row, post]).rows.find(entry => entry.kind === 'run');
    assert.deepEqual(run?.summary.span, { start: 1234, end: 1234 });
  }
});

test('a conditional post step and its error keep separate sources but one address', () => {
  const A = topicId('aaaaaaaa'), B = topicId('bbbbbbbb');
  const work: Work = { kind: 'work', seq: 1, through: 1, id: 0, revision: 1, at: 1, final: true, role: 'terminal',
    posts: [{ topic: A }], error: 'Provider failed' };
  const visible = agentView([shownInTopic(work, B)]).rows[0];
  assert.equal(visible.kind, 'run');
  assert.deepEqual(visible.steps.map(sourceKey), ['1:0', '1:item']);
  assert.deepEqual(visible.refs, [{ seq: 1, revision: 1 }]);
  assert.equal(visible.summary.failed, true);
  const hidden = shownInTopic(work, A), visibleItem = shownInTopic(work, B);
  assert.deepEqual(agentView([hidden]).rows.map(row => row.key), ['n1', 'end']);
  const context = { fold: 15, cwd: '/tmp', topicName: () => 'Topic' };
  const segments = (item: WireItem) => shownView([item], { type: 'agent' }).rows.flatMap(row => rowSegments(row, context)).map(part => part.text);
  assert.deepEqual(segments(hidden), ['Provider failed']);
  assert.deepEqual(segments(visibleItem), []);
  const mixed: Work = { ...work, role: 'mixed', parts: [{ type: 'text', index: 0, text: 'Reply' }], error: 'Mixed failure' };
  assert.deepEqual(segments(mixed), ['Reply', 'Mixed failure']);
});

test('a compact tail keeps its run and detail address before the post', () => {
  const [user, post] = trailingRows('only');
  const tail: Work = { kind: 'work', seq: 2, through: 2, id: 0, revision: 1, at: 3, final: true, role: 'terminal',
    summary: { failed: false, aborted: false } };
  const view = agentView([user, post, tail]);
  assert.deepEqual(view.rows.map(row => row.kind), ['user', 'run', 'text', 'ending']);
  assert.deepEqual(view.rows.find(row => row.kind === 'run')?.refs, [{ seq: 2, revision: 1 }]);
});

test('tail-only work joins a preceding report before the plain post', () => {
  const [user, post, tail] = trailingRows('only');
  const report: Work = { ...timedWork(1, 1000, 1500), role: 'report', topic: trailingTopic };
  const view = agentView([user, report, { ...post, seq: 2 }, { ...tail, seq: 3 }]);
  assert.deepEqual(view.rows.map(row => row.key), ['u0', 'r1', 't2.0', 'end']);
  assert.deepEqual(view.rows.find(row => row.kind === 'run')?.steps.map(sourceKey), ['1:item', '3:0']);
});

test('sealing stops the live suffix without dropping a tool that still runs', () => {
  const active: FullItem = { kind: 'assistant', seq: 0, at: 1, revision: 1, final: false, stop: 'toolUse', error: '', blocks: [
    { type: 'tool', name: 'read', id: 'late', args: { text: '{}', cut: 0 }, state: { type: 'running' } }, { type: 'thinking', text: 'Ended', ended: 4 },
  ] };
  const seal: Work = { kind: 'work', seq: 1, through: 2, id: 1, at: 4, revision: 1, final: true, role: 'terminal', summary: { failed: false, aborted: false } };
  const current: FullItem = { ...active, seq: 3, blocks: [{ type: 'thinking', text: 'Current' }] };
  const opened = openWork([active, seal, current], 0);
  assert.deepEqual(opened.steps.map(sourceKey), ['0:0', '3:0']);
  assert.deepEqual([...opened.open], ['3:0']);
});

for (const kind of ['work', 'only', 'tool', 'two-posts', 'error', 'running'] as const) test(`trailing ${kind} work joins only after the turn ends`, () => {
  const rows = trailingRows(kind), filing = fileSegments(rows);
  const trailing = rows.at(-1); assert.ok(trailing);
  if (kind === 'running') assert.notEqual(filing.segments.get(trailing.seq), filing.segments.get(1));
  else {
    const first = rows.find(row => row.kind === 'assistant' && !row.topic); assert.ok(first);
    assert.equal(filing.segments.get(trailing.seq), filing.segments.get(first.seq));
    assert.deepEqual(runOwner(rows, { kind: 'block', seq: trailing.seq, index: 0 }, new Set(), filing), kind === 'only' || kind === 'error' ? { kind: 'item', seq: 1 } : { kind: 'block', seq: 1, index: 0 });
    if (kind === 'two-posts') {
      assert.deepEqual(selectTopicRows(rows, () => undefined, trailingOther).map(row => row.seq), [1, 3, 4]);
    }
  }
});
test('tail-only work stands before the last closing post visible in each chat', () => {
  const [user, first, tail] = trailingRows('only');
  const items = [user, first, { ...first, seq: 2, topic: trailingOther }, { ...tail, seq: 3 }];
  for (const [scope, expected] of [
    [{ type: 'topic', topic: trailingTopic }, [['run', 1], ['text', 1]]],
    [{ type: 'topic', topic: trailingOther }, [['run', 2], ['text', 2]]],
    [{ type: 'agent' }, [['text', 1], ['run', 2], ['text', 2]]],
  ] as const) {
    const view = agentView(items, { scope });
    assert.deepEqual(view.rows.filter(row => row.kind === 'run' || row.kind === 'text').map(row => [row.kind, row.seq]), expected, scope.type === 'topic' ? scope.topic : 'all');
    assert.deepEqual(view.owners.get('3:0'), { kind: 'item', seq: scope.type === 'topic' && scope.topic === trailingTopic ? 1 : 2 });
  }
});
test('a joined report after a post stays outside the folded tail', () => {
  const [user, post, tail] = trailingRows('only');
  for (const topic of [trailingOther, trailingTopic]) {
    const items: WireItem[] = [user, timedWork(1, 1000, 1500), { ...post, seq: 2 },
      { ...timedWork(3, 1600, 1700), role: 'report', topic }, { ...tail, seq: 4 }];
    const turn = new Set<TopicId>(), state = startFiling(turn);
    for (const row of items) fileStep(state, { seq: row.seq, topic: 'topic' in row ? row.topic : undefined }, filingRole(row), () => {}, () => {}, () => {});
    assert.deepEqual([...turn], topic === trailingTopic ? [trailingTopic] : [trailingTopic, trailingOther]);
    const filing = fileSegments(items);
    assert.equal(filing.segments.get(4), filing.segments.get(1));
    assert.equal(filing.segments.has(3), false);
    const own = agentView(items, { scope: { type: 'topic', topic: trailingTopic } });
    const other = agentView(items, { scope: { type: 'topic', topic: trailingOther } });
    const steps = (view: typeof own) => view.rows.flatMap(row => row.kind === 'run' || row.kind === 'text' ? [[row.kind, row.seq]] : []);
    assert.deepEqual(steps(own), topic === trailingTopic ? [['run', 1], ['text', 2], ['run', 3]] : [['run', 1], ['text', 2]]);
    assert.deepEqual(steps(other), topic === trailingTopic ? [] : [['run', 3]]);
    assert.deepEqual(own.owners.get('4:0'), { kind: 'item', seq: 1 });
    assert.equal(other.owners.has('4:0'), false);
  }
});
test('a late delivery in display order does not hide trailing work', () => {
  const rows = trailingRows('only'), [user, post, tail] = rows;
  if (user.kind !== 'user') throw Error('Expected the user row');
  const delivered = { ...user, seq: 3, sendId: 'placed' };
  const filing = fileSegments([...rows, delivered]);
  assert.deepEqual(runs([user, post, delivered, tail], new Set(), filing).owners.get('2:0'), { kind: 'item', seq: 1 });
});
test('demo-shaped trailing work has one shared segment for each turn', () => {
  const filing = fileSegments(trailingDemo);
  assert.equal(new Set([...filing.segments].filter(([seq]) => trailingDemo.find(row => row.seq === seq)?.kind === 'assistant').map(([, segment]) => segment)).size, 7);
});
test('unit3 next-work metadata uses the last post while closed work stays with the first', () => {
  const A=parseTopicId('aaaaaaaa'),B=parseTopicId('bbbbbbbb');assert.ok(A&&B);
  const rows=[{seq:0,kind:'user' as const,topic:A},{seq:1,kind:'assistant' as const,blocks:[{type:'thinking' as const,text:'work'}]},{seq:2,kind:'assistant' as const,topic:A,blocks:[{type:'text' as const,text:'A post'}]},{seq:3,kind:'assistant' as const,topic:B,blocks:[{type:'text' as const,text:'B post'}]}];
  const filing=fileSegments(rows);
  assert.deepEqual(filing.nextWork,{seq:3,topic:B});

});
test('unit3 root selection defaults to all and survives topic changes', () => {
  const A = topicId('aaaaaaaa'), B = topicId('bbbbbbbb');
  const topics = createTopics({ changed() {} });
  topics.state('s', [{ id: A, colour: 0, archived: false, at: 1 }], []);
  assert.deepEqual(topics.shown(), { type: 'all' });
  topics.state('s', [{ id: B, colour: 1, archived: false, at: 2 }], [[A, B]]);
  assert.deepEqual(topics.shown(), { type: 'all' });
});
test('Inbox projects one thread per live topic with only its latest user and unread posts', () => {
  const A = topicId('aaaaaaaa'), B = topicId('bbbbbbbb'), C = topicId('cccccccc'), D = topicId('dddddddd');
  const user = (seq: number, topic?: TopicId): WireItem => ({ kind: 'user', seq, topic, revision: 1, at: seq, final: true, text: 'message', images: [], attachments: [] });
  const reply = (seq: number, topic: TopicId): WireItem => ({ kind: 'assistant', seq, topic, revision: 1, at: seq, final: true, stop: 'stop', error: '', post: { call: 'p' + seq }, blocks: [{ type: 'text', text: 'post' }] });
  const rows = [user(0, B), user(1, A), user(2, D), reply(3, A), reply(4, B), reply(5, A), user(6, A), reply(7, A), user(8), reply(9, B)];
  const view = agentView(rows, { scope: { type: 'inbox', topics: [{ id: B, unread: 0 }, { id: C, unread: 0 }, { id: A, unread: 2 }],
    unread: item => item.seq === 5 || item.seq === 7, waiting: new Set() }, covered: 6, line: 5 });
  assert.deepEqual(view.rows.map(row => row.key), [
    'title:' + B, 'u0', 't9.0', 'reply:' + B,
    'title:' + C, 'reply:' + C,
    'title:' + A, 't5.0', 'u6', 't7.0', 'reply:' + A,
  ]);
  assert.deepEqual([...view.items.keys()], [0, 9, 5, 6, 7]);
  const read = agentView(rows.slice(0, 7), { scope: { type: 'inbox', topics: [A, B].map(id => ({ id, unread: 0 })), unread: () => false, waiting: new Set() },
    });
  assert.deepEqual(read.rows.map(row => row.key), [
    'title:' + A, 'u6', 'reply:' + A,
    'title:' + B, 'u0', 't4.0', 'reply:' + B,
  ], 'Only a read reply newer than its last user message remains');
});

test('root history selections have distinct all and topic codecs', () => {
  const A = topicId('aaaaaaaa');
  assert.deepEqual(parseRootSelection('all'), { type: 'all' });
  assert.deepEqual(parseRootSelection(A), { type: 'topic', topic: A });
  assert.equal(parseTopicId('all'), undefined);
  assert.equal(parseRootSelection('invalid'), undefined);
});
test('Inbox does not request history and a canceled topic page cannot change its cursor', async () => {
  const topic = topicId('aaaaaaaa'), scope = { type: 'topic', topic } as const, model = createRowModel();
  let selected: RowScope | undefined, calls = 0;
  let release: (reply: RowsPage) => void = () => {};
  const history = createTranscriptHistory({ model: () => model, binding: () => ({ sessionId: 's' }), scope: () => selected,
    page: () => { calls++; return new Promise(resolve => { release = resolve; }); },
    viewport: () => ({ scrollHeight: 100, clientHeight: 100, scrollTop: 0 }),
    rendered: async () => {}, error(error) { throw error; }, changed() {}, failed() {} });
  applyRows(model, { type: 'reset', epoch: 'e', version: 0, through: 200, lists: [{ scope, from: 200, more: true, rows: [] }], threads: [], work: [] });
  history.fill();
  assert.equal(calls, 0);
  selected = scope;
  const canceled = history.earlier();
  history.cancel();
  release({ type: 'page', epoch: 'e', version: 0, from: 50, before: 200, more: false, change: { scope, from: 50, rows: [] } });
  await canceled;
  assert.equal(history.covered, 200);
});

test('topic projection starts at its first own row, hides other posts and shares model steps', () => {
  const A = topicId('aaaaaaaa'), B = topicId('bbbbbbbb');
  const rows: WireItem[] = [
    { kind: 'notify', seq: 0, revision: 1, at: 0, final: true, level: 'info', text: { text: 'before', cut: 0 } },
    { kind: 'user', seq: 1, revision: 1, at: 1, final: true, topic: A, text: 'A', images: [], attachments: [] },
    { kind: 'user', seq: 2, revision: 1, at: 2, final: true, topic: B, text: 'B', images: [], attachments: [] },
    { kind: 'notify', seq: 3, revision: 1, at: 3, final: true, level: 'info', text: { text: 'after', cut: 0 } },
    { kind: 'assistant', seq: 4, revision: 1, at: 4, final: true, post: { call: 'post' }, topic: B, blocks: [{ type: 'text', text: 'private B' }], stop: 'error', error: 'failed B' },
    { kind: 'retopic', seq: 5, revision: 1, at: 5, final: true, topic: A, ranges: [[2, 2]] },
    { kind: 'assistant', seq: 6, revision: 1, at: 6, final: true, blocks: [{ type: 'output', text: 'session work' }], stop: 'error', error: 'model failed' },
  ];
  const projected = selectTopicRows(rows, row => row.kind === 'annotations' ? row.reply.seq : undefined, A);
  assert.deepEqual(projected.map(row => row.seq), [1, 3]);
  assert.deepEqual(selectTopicRows(rows, () => undefined, B).map(row => row.seq), [2, 3, 4, 6]);
  assert.deepEqual(placeInTopic(rows[5], A), 'none');
  assert.deepEqual(selectTopicRows(rows, row => row.kind === 'annotations' ? row.reply.seq : undefined, topicId('cccccccc')), []);
  assert.deepEqual(selectTopicRows(rows.filter(row => row.seq >= 2), row => row.kind === 'annotations' ? row.reply.seq : undefined, A), []);
});
test('work steps file into the topics of the posts that follow them', () => {
  const A = topicId('aaaaaaaa'), B = topicId('bbbbbbbb'), C = topicId('cccccccc');
  const user = (seq: number, topic?: TopicId): WireItem => ({ kind: 'user', seq, revision: 1, at: seq, final: true, ...(topic ? { topic } : {}), text: 'u', images: [], attachments: [] });
  const work = (seq: number, final = true): WireItem => ({ kind: 'assistant', seq, revision: 1, at: seq, final, stop: '', error: '', blocks: [{ type: 'thinking', text: 'step', redacted: false }] });
  const post = (seq: number, topic: TopicId): WireItem => ({ kind: 'assistant', seq, revision: 1, at: seq, final: true, stop: 'stop', error: '', topic, post: { call: 'c' + seq }, blocks: [{ type: 'text', text: 'p' }] });
  const seqs = (rows: WireItem[], topic: TopicId) => selectTopicRows(rows, () => undefined, topic, 0).map(row => row.seq);
  const filed = [user(0, A), work(1), post(2, B)];
  assert.deepEqual([seqs(filed, A), seqs(filed, B)], [[0], [1, 2]], 'a post after work files the segment');
  const both = [user(0, A), work(1), post(2, B), post(3, C), work(4), post(5, A)];
  assert.deepEqual([seqs(both, A), seqs(both, B), seqs(both, C)], [[0, 4, 5], [1, 2], [1, 3]], 'several posts file the segment in each of their topics');
  const running = [user(0, A), work(1), post(2, B), work(3, false)];
  assert.deepEqual([seqs(running, A), seqs(running, B), seqs(running, C)], [[0, 3], [1, 2, 3], [3]], 'an open segment after a post stays session-wide');
  const peer = [user(0), work(1)];
  assert.deepEqual(seqs(peer, C), [0, 1], 'a segment after a message with no topic stays session-wide');
  const steer = [user(0, A), work(1), user(2, B), work(3), post(4, A)];
  assert.deepEqual([seqs(steer, A), seqs(steer, B)], [[0, 1, 3, 4], [2]], 'a steer ends the segment, which goes to the topic that started it');
  const unposted = [user(0, A), work(1), user(2, B)];
  assert.deepEqual([seqs(unposted, A), seqs(unposted, B)], [[0, 1], [2]], 'an unposted turn goes to its start topic when a new message comes');
  const loose = [user(0), work(1), user(2, B)];
  assert.deepEqual([seqs(loose, A), seqs(loose, B)], [[0, 1], [0, 1, 2]], 'a segment with a topic-less start stays session-wide');
  const afterPost = [user(0, A), work(1), post(2, A), work(3), user(4, B)];
  assert.deepEqual([seqs(afterPost, A), seqs(afterPost, B)], [[0, 1, 2, 3], [4]], 'a segment that a post started belongs to that post when a message ends it');
  const emptied: WireItem[] = [user(0, A), work(1), { kind: 'assistant', seq: 2, revision: 1, at: 2, final: true, stop: 'stop', error: '', topic: B, post: { call: 'c2' }, blocks: [{ type: 'text', text: '' }] }, work(3)];
  assert.deepEqual([seqs(emptied, A), seqs(emptied, B)], [[0, 1, 3], [1, 2, 3]], 'an emptied post cuts nothing, so open work stays session-wide');
  const prompted = [user(0), work(1), post(2, B)];
  assert.deepEqual([seqs(prompted, A), seqs(prompted, B)], [[], [0, 1, 2]], 'a topic-less input goes with the segment it starts');
  assert.deepEqual(seqs([user(0, C), work(1), user(2, B)], C), [0, 1], 'a moved starting message takes its segment');
  const message: WireItem = { kind: 'agent', seq: 2, revision: 1, at: 2, final: true, direction: 'in', from: { name: 'other' }, text: { text: 'hi', cut: 0 }, inbound: { form: 'message', relation: 'sibling' } };
  const peered = [user(0, A), work(1), message, work(3), post(4, B)];
  assert.deepEqual([seqs(peered, A), seqs(peered, B)], [[0, 1], [2, 3, 4]], 'a topic-less agent message cuts and goes with the segment it starts');
  const report: WireItem = { kind: 'agent', seq: 2, revision: 1, at: 2, final: true, direction: 'in', from: { name: 'kid' }, text: { text: 'done', cut: 0 }, inbound: { form: 'report', relation: 'child' } };
  const reported = [user(0, A), work(1), report, post(3, B)];
  assert.deepEqual([seqs(reported, A), seqs(reported, B), seqs(reported, C)], [[0], [1, 2, 3], []], 'a report with no topic stays in its segment and cuts nothing');
  assert.deepEqual(seqs([user(0, A), work(1), { ...report, topic: A }, post(3, B)], A), [0, 2], 'a report with a topic shows in that topic');
  const moved = [user(0, A), work(1), { ...post(2, B), topic: C }];
  assert.deepEqual([seqs(moved, B), seqs(moved, C)], [[], [1, 2]], 'a moved post takes its segment with it');
});
test('a post call is hidden only where its message stands, not when it failed or did not run', () => {
  const A = topicId('aaaaaaaa');
  for (const state of [{ type: 'pending' }, { type: 'running' }, { type: 'done', error: false }, { type: 'done', error: true }, { type: 'not_run' }] as const) {
    const item: WireItem = { kind: 'assistant', seq: 0, revision: 0, at: 1, final: true, stop: 'stop', error: '', blocks: [{ type: 'tool', id: 'post', name: 'post_message', post: { type: 'topic', topic: A }, args: { text: '{}', cut: 0 }, state: state.type === 'done' ? { ...state, result: { text: 'result', cut: 0, images: [] } } : state }] };
    const row = shownInTopic(item, A); assert.ok(row.kind === 'assistant');
    assert.equal(row.blocks[0].type, state.type === 'not_run' || state.type === 'done' && state.error ? 'tool' : 'text');
  }
});
test('topic child rows show depth, names, status and the working child clock', () => {
  const topic = topicId('aaaaaaaa');
  const children: TopicChild[] = [
    { id: 'parent-record', view: 'parent-view', kind: 'agent', name: 'parent', topic, state: 'done', started: 100 },
    { id: 'kid-record', view: 'kid-view', kind: 'agent', name: 'kid', parent: 'parent-record', topic, state: 'working', started: 200 },
  ];
  assert.deepEqual(topicKids(children, id => id, () => '').get(topic)?.map(row => [row.id, row.name, row.depth, row.status, row.clock]), [['parent-view', '@parent', 0, 'ended', undefined], ['kid-view', '@kid', 1, 'works', 200]]);
});

test('topic child rows put live subtrees first in sibling order', () => {
  const topic = topicId('aaaaaaaa');
  const ended = Array.from({ length: 6 }, (_, index): TopicChild => ({
    id: `ended${index}`, view: `ended${index}`, kind: 'agent', name: `ended${index}`, topic, state: 'done',
  }));
  const children: TopicChild[] = [
    ...ended,
    { ...ended[0], id: 'live', view: 'live', state: 'blocked' },
    { ...ended[0], id: 'parent', view: 'parent' },
    { ...ended[0], id: 'ended-child', view: 'ended-child', parent: 'parent' },
    { ...ended[0], id: 'live-child', view: 'live-child', parent: 'parent', state: 'error' },
    { ...ended[0], id: 'unfiled-ended', view: 'unfiled-ended', topic: undefined },
    { ...ended[0], id: 'unfiled-live', view: 'unfiled-live', topic: undefined, state: 'idle' },
  ];
  const groups = topicKids(children, id => id, () => '');
  assert.deepEqual(groups.get(topic)?.map(row => [row.id, row.depth]), [
    ['live', 0], ['parent', 0], ['live-child', 1], ['ended-child', 1], ...ended.map(child => [child.id, 0]),
  ]);
  assert.deepEqual([...groups.keys()], [topic]);
});

test('Inbox holds live topic order until the next visit', () => {
  const A = topicId('aaaaaaaa'), B = topicId('bbbbbbbb'), C = topicId('cccccccc');
  const topics = createTopics({ changed() {} });
  const row = (id: TopicId, at: number, archived = false) => ({ id, at, archived, colour: 0 as const });
  assert.deepEqual(topics.inbox([row(A, 1), row(B, 2)]), [B, A]);
  assert.deepEqual(topics.inbox([row(A, 5), row(B, 2), row(C, 3)]), [B, A, C]);
  assert.deepEqual(topics.inbox([row(A, 5), row(B, 6), row(C, 3, true)]), [B, A]);
  topics.leaveInbox();
  assert.deepEqual(topics.inbox([row(A, 5), row(B, 2)]), [A, B]);
});

test('Inbox inserts restored topics by time and new topics at the end of their day', () => {
  const topics = createTopics({ changed() {} }), now = new Date(2026, 11, 11, 15);
  const row = (id: string, day: number, hour: number, archived = false) => ({
    id: topicId(id), at: new Date(2026, 11, day, hour).getTime(), archived, colour: 0 as const,
  });
  const today = row('aaaaaaaa', 11, 9), late = row('bbbbbbbb', 10, 15), early = row('cccccccc', 10, 8);
  const restored = row('dddddddd', 10, 12, true), added = row('eeeeeeee', 10, 16), older = row('ffffffff', 8, 12);
  assert.deepEqual(topics.inbox([early, restored, today, late, older], now), [today.id, late.id, early.id, older.id]);
  const update = [early, { ...restored, archived: false }, added, today, late, older];
  const expected = [today.id, late.id, restored.id, early.id, added.id, older.id];
  assert.deepEqual(topics.inbox(update, now), expected);
  assert.deepEqual(topics.inbox(update, now), expected);
});

test('Inbox regroups at midnight without releasing its held order', () => {
  const topics = createTopics({ changed() {} });
  const before = new Date(2026, 11, 20, 23, 59), after = new Date(2026, 11, 21, 0, 1);
  const [late, early, undated, today] = [before.getTime(), before.getTime() - 1000, undefined, after.getTime()]
    .map((at, index) => ({ id: topicId(`aaaaaaa${index}`), at, archived: false, colour: 0 as const }));
  assert.deepEqual(topics.inbox([early, late, undated], before), [late.id, early.id, undated.id]);
  const update = [today, { ...early, at: before.getTime() + 1000 }, late, undated];
  assert.deepEqual(topics.inbox(update, after), [undated.id, today.id, late.id, early.id]);
});

test('topic selection remembers sessions and resolves merged or dropped choices', () => {
  const A = topicId('aaaaaaaa'), B = topicId('bbbbbbbb');
  const topics = createTopics({ changed() {} });
  const rows = [A, B].map((id, at) => ({ id, colour: 0 as const, archived: false, at }));
  topics.state('one', rows, []);
  assert.deepEqual(topics.shown(), { type: 'all' });
  const undated = { id: topicId('cccccccc'), name: 'Child only', colour: 0 as const, archived: false };
  assert.equal(topicMark({ ...undated, type: 'listed', waiting: false, queued: false, unread: 0, kids: [] }, new Date()), undefined);
  assert.deepEqual(topics.inbox([undated, ...rows]), [undated.id, B, A]);
  topics.show({ type: 'topic', topic: A });
  topics.state('two', rows, []);
  assert.deepEqual(topics.shown(), { type: 'all' });
  topics.state('one', rows, []);
  assert.deepEqual(topics.shown(), { type: 'topic', topic: A });
  assert.deepEqual(topics.state('one', rows.slice(1), [[A, B]]), { selection: { from: { type: 'topic', topic: A }, to: { type: 'topic', topic: B } }, moves: [{ from: A, to: B }] });
  assert.deepEqual(topics.memory(), [['one', { type: 'topic', topic: B }], ['two', { type: 'all' }]]);
  assert.deepEqual(topics.state('one', [], []), { selection: { from: { type: 'topic', topic: B }, to: { type: 'all' } }, moves: [{ from: B, to: undefined }] });
});
for (const fails of [true, false]) test(`automatic history stops at a failed or stalled cursor (${fails})`, async () => {
  const scope = { type: 'topic', topic: topicId('aaaaaaaa') } as const, model = createRowModel();
  let calls = 0, failures = 0;
  const history = createTranscriptHistory({ model: () => model, binding: () => ({ sessionId: 's' }), scope: () => scope,
    page: async () => {
      calls++;
      if (fails) throw Error('failed');
      return { type: 'page', epoch: 'e', version: 0, from: 10, before: 10, more: true, change: { scope, from: 10, rows: [] } };
    },
    viewport: () => ({ scrollHeight: 100, clientHeight: 100, scrollTop: 0 }),
    rendered: async () => {}, error() { failures++; }, changed() {}, failed() {} });
  applyRows(model, { type: 'reset', epoch: 'e', version: 0, through: 10, lists: [{ scope, from: 10, more: true, rows: [] }], threads: [], work: [] });
  await history.earlier(); history.fill();
  assert.deepEqual([calls, failures, history.stopped], [1, 1, true]);
});
test('a failed top refresh waits for a new stale event or visit', async () => {
  const scope = { type: 'topic', topic: topicId('aaaaaaaa') } as const, model = createRowModel();
  let calls = 0, failed = 0;
  const history = createTranscriptHistory({
    model: () => model, scope: () => scope, binding: () => ({ sessionId: 's' }),
    page: async request => { assert.equal(request.type, 'top'); calls++; throw Error('failed'); },
    viewport: () => ({ scrollHeight: 500, clientHeight: 100, scrollTop: 120 }),
    rendered: async () => {}, error() { failed++; }, changed() {}, failed() {},
  });
  const stale = (version: number) => {
    const scopes = [{ scope, history: { type: 'stale', from: 10 } }] as const;
    applyRows(model, { type: 'rows', version, through: 10, scopes: [...scopes], changes: [] });
    history.update(model, { sessionId: 's' }, scopes);
    return history.earlier();
  };
  applyRows(model, { type: 'reset', epoch: 'e', version: 0, through: 10, lists: [{ scope, from: 10, more: true, rows: [] }], threads: [], work: [] });
  await stale(1);
  history.fill(); history.fill();
  assert.deepEqual([calls, failed], [1, 1]);
  await stale(2);
  assert.deepEqual([calls, failed], [2, 2]);
  history.cancel(); history.fill(); await history.earlier();
  assert.deepEqual([calls, failed], [3, 3]);
});

test('typed notifications own their topic and raw wide notices need an own row or live since', () => {
  const A=topicId('aaaaaaaa'),B=topicId('bbbbbbbb');
  const rows:WireItem[]=[{kind:'notify',topic:A,seq:0,revision:0,at:1,final:true,level:'info',text:{text:'typed',cut:0}},{kind:'command',topic:A,seq:1,revision:0,at:1,final:true,result:{type:'export',path:'/tmp/file'}},{kind:'notify',seq:2,revision:0,at:1,final:true,level:'info',text:{text:'wide',cut:0}}];
  assert.deepEqual(selectTopicRows(rows,()=>undefined,B),[]);
  assert.deepEqual(selectTopicRows(rows,()=>undefined,A).map(row=>row.seq),[0,1,2]);
  assert.deepEqual(selectTopicRows(rows.slice(2),()=>undefined,B),[]);
  assert.deepEqual(selectTopicRows(rows.slice(2),()=>undefined,B,2).map(row=>row.seq),[2]);
});
test('topic history reopens at the feed floor without changing another topic', async () => {
  const A = topicId('aaaaaaaa'), B = topicId('bbbbbbbb'), model = createRowModel();
  let selected: RowScope = { type: 'topic', topic: B };
  const requests: RowsRequest[] = [];
  const history = createTranscriptHistory({ model: () => model, binding: () => ({ sessionId: 's' }), scope: () => selected,
    page: async request => {
      if (request.type !== 'page') throw Error('Expected a page request');
      requests.push(request);
      const from = requests.length === 1 ? 199 : 10;
      return { type: 'page', epoch: 'e', version: model.version, from, before: request.before, more: false, change: { scope: request.scope, from, rows: [] } };
    },
    viewport: () => ({ scrollHeight: 100, clientHeight: 100, scrollTop: 0 }),
    rendered: async () => {}, error(error) { throw error; }, changed() {}, failed() {} });
  applyRows(model, { type: 'reset', epoch: 'e', version: 0, through: 200,
    lists: [A, B].map(topic => ({ scope: { type: 'topic', topic }, from: 200, more: true, rows: [] })), threads: [], work: [] });
  await history.earlier();
  assert.equal(history.covered, 199);
  applyRows(model, { type: 'rows', version: 1, through: 200, changes: [], scopes: [{ scope: selected, history: { type: 'reopen', from: 200, more: true } }] });
  await history.earlier();
  assert.equal(history.covered, 10);
  assert.deepEqual(requests.map(request => request.type === 'page' && request.before), [200, 200]);
  selected = { type: 'topic', topic: A };
  assert.equal(history.covered, 200);
});
test('Markdown previews strip first-line syntax and use the first fenced code line', () => {
  for (const [source, expected] of [
    ['**bold**', 'bold'],
    ['`code`', 'code'],
    ['[link](https://example.com)', 'link'],
    ['# Heading', 'Heading'],
    ['- Bullet', 'Bullet'],
    ['> Quote', 'Quote'],
    ['2) Numbered', 'Numbered'],
    ['## **Ready** with `code`, _emphasis_ and ~~old~~ [link](https://example.com).\nNot shown', 'Ready with code, emphasis and old link.'],
    ['> - [ ] Review ![the image](https://example.com/image.png)  now', 'Review the image now'],
    ['1. __First__\r\nSecond', 'First'],
    ['```ts\nconst x = a * b;\n```', 'const x = a * b;'],
    ['_x_ __bold__ snake_case file_name.ts `a*b` and `file_name.ts`', 'x bold snake_case file_name.ts a*b and file_name.ts'],
    ['[nested](https://example.com/a_(b)) and [reference][id]\n\n[id]: https://example.com', 'nested and reference'],
    ['~~~\n  first   code line\n~~~', 'first code line'],
    ['```ts', ''],
    ['```inline```', 'inline'],
    ['```\n```', ''],
    ['>foo', 'foo'],
    ['>> foo', 'foo'],
    ['> > foo', 'foo'],
    ['', ''],
  ]) assert.equal(markdownLine(source), expected);
});

test('question answers follow the TUI quote, append, replace and empty-answer rules', () => {
  let overlapping = answer('', 'First\nSecond', 'long answer', false);
  overlapping = answer(overlapping, 'First', 'one', false);
  overlapping = answer(overlapping, 'First', 'two', false);
  assert.equal(overlapping, '> First\n> Second\n\nlong answer\n\n> First\n\ntwo');
  assert.equal(current(overlapping, 'First'), 'two');
  const database = quote('Which database should we use: **PostgreSQL**, SQLite or MySQL?');
  const migration = 'Should I continue with the migration?';
  let text = answer('', database, 'SQLite', false);
  assert.equal(text, '> Which database should we use: PostgreSQL, SQLite or MySQL?\n\nSQLite');
  text = answer(text, migration, 'Yes', false);
  assert.equal(text, '> Which database should we use: PostgreSQL, SQLite or MySQL?\n\nSQLite\n\n> Should I continue with the migration?\n\nYes');
  text = answer(text, migration, 'No', false);
  assert.equal(text, '> Which database should we use: PostgreSQL, SQLite or MySQL?\n\nSQLite\n\n> Should I continue with the migration?\n\nNo');
  assert.equal(answer(text, database, 'MySQL', false), '> Which database should we use: PostgreSQL, SQLite or MySQL?\n\nMySQL\n\n> Should I continue with the migration?\n\nNo');
  assert.equal(answer(text, migration, '', true), '> Which database should we use: PostgreSQL, SQLite or MySQL?\n\nSQLite\n\n> Should I continue with the migration?\n\n');
  assert.equal(current('> Shorter\n\nold', 'Short'), undefined);
  assert.equal(current('> First\n> Second\n\nedited\nanswer', 'First\nSecond'), 'edited\nanswer');
  assert.equal(answer('> Short\n\nold\nanswer\n\n> Next\n\nyes', 'Short', 'new', false), '> Short\n\nnew\n\n> Next\n\nyes');
  assert.equal(current('> Short\n> More\n\nold', 'Short'), undefined);
  assert.equal(current('> Short\n\nuser edit\nsecond line', 'Short'), 'user edit\nsecond line');
  assert.equal(answer('> Short\n\nuser edit\nsecond line', 'Short', 'new', true), '> Short\n\nnew');
  const open = 'What should the new service be called?';
  const empty = answer('', open, '', false);
  assert.equal(empty, '> What should the new service be called?\n\n');
  assert.equal(answer(empty + 'Food', open, '', false), empty + 'Food');
  assert.equal(quote('  Is dropping the `cache` **acceptable**, or is it too risky?\n\n  2. __Plan__: Is there a [plan](https://example.com) to ship the ~~docs~~ next week?  '), 'Is dropping the cache acceptable, or is it too risky?\n2. Plan: Is there a plan to ship the docs next week?');
  assert.equal(answer('draft', open, '', false), 'draft\n\n' + empty);
  assert.equal(current('not a boundary ' + empty + 'old', open), undefined);
  assert.equal(current(empty + 'Food', open), 'Food');
  assert.equal(current(empty, open), '');
  assert.equal(current('draft\n\n' + empty + 'Food\n\n> Next\n\nYes', open), 'Food');
  assert.equal(answer('not a boundary ' + empty + 'old', open, 'new', false), 'not a boundary ' + empty + 'old\n\n' + empty + 'new');
});

const full = (source: string, final = false) => {
  const parser = new Marked();
  parser.use({ renderer: { link(token) { return /^(https?:\/\/[^/\s]+|mailto:.+)/.test(token.href) ? false : parser.Parser.parseInline(token.tokens, parser.defaults); } } });
  const tokens = parser.lexer(source);
  const tail = tokens.at(-1);
  if (!final && tail) tokens.splice(-1, 1, ...parser.lexer(remend(tail.raw, { linkMode: 'text-only' })));
  return parser.parser(tokens);
};

test("the built page contains one inline module and its matching build ID", () => {
  const { build, document, script, style } = builtPage();
  assert.ok(style.includes('.ko-'));
  assert.equal(document.match(/<script type="module">/g)?.length, 1);
  assert.ok(script.startsWith('const __APP_BUILD__ = ' + JSON.stringify(build)));
  assert.doesNotMatch(script, /\bimport\s|\bexport\s/);
  new Script(script);
});

test("incremental markdown matches a fresh render after each patch and preserves finished blocks", () => {
  for (const source of fixtures.slice(0, 4)) {
    const update = markdown();
    for (let end = 1; end <= source.length; end++) {
      const part = source.slice(0, end);
      assert.equal(update(part).map(block => block.html).join(''), full(part), part);
    }
    assert.equal(update(source, true).map(block => block.html).join(''), full(source, true));
  }
  const update = markdown();
  const first = update('Finished.\n\nTail');
  assert.equal(update('Finished.\n\nTail grows')[0], first[0]);
  const edited = 'Edited **earlier**.\n\nTail grows';
  assert.equal(update(edited).map(block => block.html).join(''), full(edited));
});

test("an earlier edit regenerates consumed HTML in later blocks", () => {
  const update = markdown();
  const first = update('First.\n\nKept.\n\nTail');
  for (const block of first) if (!block.streaming) delete block.html;
  const edited = 'Changed.\n\nKept.\n\nTail';
  assert.equal(update(edited).map(block => block.html).join(''), full(edited));
});

test("finished markdown blocks do not retain slices of earlier message versions", () => {
  const update = markdown();
  const first = update('Finished paragraph.\n\nTail');
  delete first[0].html;
  for (let length = 1; length <= 50; length++) {
    const blocks = update('Finished paragraph.\n\n' + 'tail '.repeat(length));
    assert.equal(blocks[0], first[0]);
    assert.deepEqual(Object.keys(blocks[0]), ['start', 'streaming', 'marks']);
  }
});

test('markdown marks use source UTF-16 offsets, token boundaries, CRLF and safe literal sentinels', () => {
  const render = markdown(), source = '😀 Choose `one`?\n\n- Pick **two**?\n\nTail';
  const first = render(source, true);
  const marks: Mark[] = [
    { offset: source.indexOf('`'), side: 'open', mark: '\uE0100\uE010' },
    { offset: source.indexOf('`?') + 1, side: 'close', mark: '\uE011' },
    { offset: source.indexOf('**'), side: 'open', mark: '\uE0101\uE010' },
    { offset: source.indexOf('**?') + 2, side: 'close', mark: '\uE011' },
    { offset: source.indexOf('Tail'), side: 'open', mark: '\uE0102\uE010' },
    { offset: source.indexOf('**?') + 3, side: 'close', mark: '\uE0121\uE012' },
  ];
  const next = render(source, true, marks), html = next.map(block => block.html).join('');
  assert.match(html, /😀 Choose \uE0100\uE010<code>one<\/code>\uE011/);
  assert.match(html, /<li>Pick \uE0101\uE010<strong>two<\/strong>\uE011/);
  assert.match(html, /<p>\uE0102\uE010Tail<\/p>/);
  assert.match(html, /two<\/strong>\uE011\?\uE0121\uE012<\/li>/);
  assert.notEqual(next[1], first[1]);
  assert.deepEqual(render(source, true, marks), next);
  const reference = 'Use [one][id]?\n\n[id]: https://example.com';
  const linked = markdown()(reference, true, [{ offset: 4, side: 'open', mark: '\uE0100\uE010' }, { offset: 13, side: 'close', mark: '\uE011' }]);
  assert.match(linked.map(block => block.html).join(''), /<a href="https:\/\/example.com">one<\/a>/);
  const crlf = 'First.\r\n\r\nPick one?';
  const normalized = markdown()(crlf, true, [
    { offset: crlf.indexOf('one'), side: 'open', mark: '\uE0100\uE010' },
    { offset: crlf.indexOf('?'), side: 'close', mark: '\uE011' },
    { offset: crlf.length, side: 'close', mark: '\uE0120\uE012' },
  ]).map(block => block.html).join('');
  assert.equal(normalized, '<p>First.</p>\n<p>Pick \uE0100\uE010one\uE011?\uE0120\uE012</p>\n');
  assert.equal(markdown()('Literal \uE012999;x\uE012 and \uE0100;x\uE010 forged\uE011.', true).map(block => block.html).join(''), '<p>Literal �999;x� and �0;x� forged�.</p>\n');
});

test("streaming tails heal emphasis, inline code, links and fences; raw HTML stays text", () => {
  const render = (source: string, final = false) => markdown()(source, final).map(block => block.html).join('');
  assert.match(render('**bold'), /<strong>bold<\/strong>/);
  assert.match(render('`code'), /<code>code<\/code>/);
  assert.doesNotMatch(render('[link]('), /\[link\]\(/);
  assert.match(render('```js\nconst x'), /<pre><code class="language-js">const x/);
  assert.match(render('<script>alert(1)</script>', true), /&lt;script&gt;/);
  assert.match(render('hello <img src=x onerror=alert(1)>', true), /&lt;img/);
  assert.doesNotMatch(render('[bad](javascript:alert%281%29)', true), /href=/);
  assert.match(render('[good](https://example.com)', true), /href="https:\/\/example.com"/);
  assert.doesNotMatch(render('[relative](/queue/clear)', true), /href=/);
});

test('composer answers have no quote highlighting', () => {
  const text = '> q\nanswer\nsecond line\n\n> next\nYes', spans: [number, number, string][] = [];
  highlightTree(composerLanguage.parser.parse(text), HighlightStyle.define([{ tag: tags.quote, class: 'cm-quote' }]), (from, to, classes) => spans.push([from, to, classes]));
  assert.ok(spans.some(([from, to, classes]) => from <= 2 && to > 2 && classes.includes('cm-quote')));
  for (const at of [4, 11, text.lastIndexOf('Yes')]) assert.ok(!spans.some(([from, to, classes]) => from <= at && to > at && classes.includes('cm-quote')), JSON.stringify(spans));
});

test('user quotes end before answers; assistant quotes keep lazy continuation', () => {
  const render = (user: boolean, source = '> q\nanswer') => markdown(user)(source, true).map(block => block.html).join('');
  assert.equal(render(true), '<blockquote>\n<p>q</p>\n</blockquote>\n<p>answer</p>\n');
  assert.equal(render(false), '<blockquote>\n<p>q\nanswer</p>\n</blockquote>\n');
  assert.equal(render(true, '> q\n  answer'), '<blockquote>\n<p>q</p>\n</blockquote>\n<p>  answer</p>\n');
  assert.match(render(true, '[link][id]\n\n[id]: https://example.com'), /href="https:\/\/example.com"/);
  for (const source of ['- ```\n  > q\n  answer\n  ```', '    ```\n\n> q\nanswer', '```invalid`opener\n> q\nanswer']) {
    if (source.startsWith('- ')) assert.equal(render(true, source), render(false, source));
    else assert.match(render(true, source), /<\/blockquote>\n<p>answer<\/p>/);
  }
  assert.equal(render(true, '```\n> q\nanswer\n```'), '<pre><code>&gt; q\nanswer\n</code></pre>\n');
});

test('the tail is the whole last token with its start, healed in one piece', () => {
  const tail = markdown()('Intro.\n\n**aa bb').at(-1);
  assert.equal(tail?.tail?.start, 8);
  assert.equal(tail?.tail?.token.raw, '**aa bb');
  assert.match(tail?.html ?? '', /<strong>aa bb<\/strong>/);
  assert.equal(markdown()('Intro.\n\ndone', true).at(-1)?.tail, undefined);
});

test('revealHeight shows the last complete unit above the clip once the hidden height or the time asks for it', () => {
  const unit = (bottom: number, complete = true): Unit => ({ bottom, complete });
  const lines = [unit(20), unit(40), unit(60), unit(80, false)];
  assert.equal(revealHeight(lines, 0, 100, false), undefined, 'the hidden height is under the cap');
  assert.equal(revealHeight(lines, 0, 80, false), 60, 'the cap reserves the unfinished last unit');
  assert.equal(revealHeight(lines, 0, 1000, true), 60, 'the time reveals the same units');
  assert.equal(revealHeight(lines, 60, 1000, true), undefined, 'nothing complete lies above the clip');
  assert.equal(revealHeight(lines, 20, 50, false), 60, 'the hidden height counts from the clip');
  assert.equal(revealHeight([unit(20, false)], 0, 10, true), undefined, 'a lone unfinished unit never shows');
  assert.equal(revealHeight([], 0, 0, true), undefined);
  assert.equal(revealHeight([unit(18), unit(50), unit(53)], 0, 40, false), 53, 'unequal heights');
  assert.equal(revealHeight([unit(20), unit(40)], 0, 30, false), 40, 'complete trailing code lines show whole');
  assert.equal(revealHeight([unit(20), unit(40, false)], 60, 1000, false), 20, 'a widened paragraph snaps the clip down to its last whole line');
  assert.equal(revealHeight([unit(20), unit(40), unit(60), unit(80, false)], 45, 1000, false), 60, 'a patch that rewraps rounds up to a complete line boundary');
  assert.equal(revealHeight([unit(20), unit(40), unit(60, false)], 40.2, 1000, false), undefined, 'a clip on a boundary stays');
  assert.equal(revealHeight([unit(20, false)], 20, 1000, false), 0, 'no whole line left');
});

test('the per-frame following monitor detects downward rows and bottom gaps but rebases on a landing', () => {
  const sample: FollowSample = {scope:'root',viewport:300,width:700,dock:220,following:true,covered:false,max:900,rows:[{key:'1:0',top:30,bottom:100}],bottomSpace:22};
  const down=followMonitor();down(sample);
  assert.throws(()=>down({...sample,rows:[{key:'1:0',top:32,bottom:102}]}),/row 1:0 moved down/);
  const gap=followMonitor();gap(sample);
  assert.throws(()=>gap({...sample,bottomSpace:25}),/bottom space changed/);
  const landing=followMonitor();landing(sample);landing({...sample,scope:'other',rows:[{key:'1:0',top:80,bottom:150}],bottomSpace:30});
});

test('streaming links render their formatted label as text before the destination exists', () => {
  assert.match(markdown()('[**hello').map(block => block.html).join(''), /<strong>hello<\/strong>/);
});

test('a streaming table has no reveal frontier before a non-table line follows', () => {
  const tail = markdown()('| a | b |\n| - | - |\n| c | d |\n')[0].tail;
  assert.deepEqual(tail && Reflect.get(tail, 'frontier'), { kind: 'closed' });
});

test('the reveal frontier holds a candidate table header and counts only decided fence body lines', () => {
  const render = markdown();
  assert.deepEqual(render('| a | b |')[0].tail?.frontier, { kind: 'closed' });
  assert.deepEqual(render('| a | b |\nnot a delimiter')[0].tail?.frontier, { kind: 'visual' });
  for (const [source, count] of [['```\nalpha',0],['```\nalpha\n',1],['```\nalpha\n``',1],['```\nalpha\n```',1],['```\nalpha\n```x',1],['```\nalpha\n```x\n',2]] as const) {
    assert.deepEqual(markdown()(source)[0].tail?.frontier, {kind:'lines',count}, source);
  }
  assert.equal(markdown()('| a | b |\n| - | - |\n| c | d |\n\nAfter')[0].tail, undefined);
});

test('a revised reveal rounds up to a complete boundary without exposing an unfinished unit', () => {
  assert.equal(revealHeight([{ bottom: 20, complete: true }, { bottom: 50, complete: true }, { bottom: 70, complete: false }], 40, 1000, false), 50);
  assert.equal(revealHeight([{ bottom: 20, complete: true }, { bottom: 70, complete: false }], 40, 1000, false), 20);
});

test('an append re-lexes only the tail of a long document', () => {
  const lex = Lexer.prototype.lex, inputs: number[] = [];
  Lexer.prototype.lex = function (this: Lexer, source: string) { inputs.push(source.length); return lex.call(this, source); };
  try {
    const render = markdown(), prefix = Array.from({ length: 200 }, (_, index) => `Paragraph ${index} with **bold** words.`).join('\n\n') + '\n\n';
    const first = render(prefix + 'Tail');
    inputs.length = 0;
    const grown = prefix + 'Tail grows';
    const blocks = render(grown, false, [], prefix.length + 4), html = blocks.map(block => block.html).join('');
    assert.equal(blocks[0], first[0]);
    assert.ok(Math.max(...inputs) < 500, `document lex input of ${Math.max(...inputs)} code units`);
    assert.equal(html, markdown()(grown).map(block => block.html).join(''));
  } finally { Lexer.prototype.lex = lex; }
});

test('a nested reference definition in the re-lexed suffix does not keep a stale URL', () => {
  const old = '[x][id]\n\nA\n\nB\n\nC\n\n> [id]: https://a', render = markdown();
  render(old);
  const grown = old + 'b\n';
  assert.equal(render(grown, false, [], old.length).map(block => block.html).join(''), markdown()(grown).map(block => block.html).join(''));
});

const fixtures = [
  'First **paragraph**.\n\nSecond `code`.\n\n- one\n- two', '| a | b |\n| - | - |\n| c | d |', 'A [reference][id].\n\n[id]: https://example.com', '```ts\nconst x = 1;\n```\n\nDone.',
  '😀 Choose `one`?\n\n- Pick **two**?\n\nTail', 'Use [one][id]?\n\n[id]: https://example.com', 'First.\r\n\r\nPick one?\r\n\r\nLast\r\n', 'Literal 999;x and 0;x forged.',
  '> q\nanswer', '> q\n  answer', '[link][id]\n\n[id]: https://example.com', '- ```\n  > q\n  answer\n  ```', '    ```\n\n> q\nanswer', '```invalid`opener\n> q\nanswer', '```\n> q\nanswer\n```',
  'Intro.\n\naa bb cc dd ee ff gg', '```ts\r\na\r\nb\r\nc', '| a | b |\n| - | - |\n| 1 | 2 |\n| 3 |', '- one\n  ```\n  x\n  ```\n- two', '> q\n> ```\n> x', '- outer\n  - inner\n\n    ```js\n    a\n    b\n    ```\n- last',
  '### Heading\n\nSetext\n===\n\n---', 'Intro.\n\n[id]: https://x.test\n\n- [one][id]\n- two\n- th', '**aa bb cc dd**', 'Done.\n\n- one\n- two\n- thr', '[x][id]\n\nA\n\nB\n\nC\n\n> [id]: https://a\n\nD\n\nE', '1. a\n2. b\n\n3. c\n\n<div>html</div>\n\ntrailing\r',
];

test('incremental markdown matches a fresh render after random chunks, replacements and cuts', () => {
  let seed = 12345;
  const random = (max: number) => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % max; };
  const html = (blocks: { html?: string }[]) => blocks.map(block => block.html).join('');
  for (const user of [false, true]) {
    const render = markdown(user);
    for (const [index, fixture] of fixtures.entries()) for (const round of [0, 1]) {
      let source = '';
      const lengths = [0], context = () => JSON.stringify({ user, index, round, source });
      const step = (next: string, changed: number, final = false) => {
        source = next;
        const marks: Mark[] = random(3) ? [] : [{ offset: random(source.length + 1), side: 'open', mark: '0' }, { offset: source.length, side: 'close', mark: '' }];
        marks.sort((a, b) => a.offset - b.offset);
        const blocks = render(source, final, marks, changed);
        assert.equal(html(blocks), html(markdown(user)(source, final, marks)), context());
        return blocks;
      };
      while (source.length < fixture.length) {
        const end = Math.min(fixture.length, source.length + 1 + random(round ? 25 : 4));
        step(fixture.slice(0, end), random(3) ? lengths.at(-1) ?? 0 : lengths[random(lengths.length)]);
        lengths.push(source.length);
      }
      const other = fixtures[random(fixtures.length)], keep = random(source.length + 1);
      step(source.slice(0, keep) + other.slice(random(other.length)), keep);
      step(source, 0, true);
      step(fixture, 0);
      step(fixture + '\n\nmore', fixture.length);
      step('', 0, true);
    }
  }
  const split = markdown(), before = 'A\r\n\r\nB\r\n\r\nC\r\n\r\nD\r';
  split(before);
  assert.equal(html(split(before + '\nE', false, [], before.length)), html(markdown()(before + '\nE')));
});

test('the composer foot has no status cell and the job foot has its dot and word', async () => {
  const root = fileURLToPath(new URL('.', import.meta.url));
  const compiled = await build({
    stdin: { contents: `
      import { mountDock } from './page/dock.tsx';
      import { WorkChip, LatestChip } from './page/work-chip.tsx';
      import { jsx } from 'react/jsx-runtime';
      import { createRoot } from 'react-dom/client';
      const job = {};
      const host = {ownerDocument:{createElement:()=>job}};
      const render = mountDock(host, {}, {});
      render({view:'root',draftOff:false,picking:undefined,sessions:undefined,bar:'none',chips:undefined,cwd:['',''],foot:{model:'model',thinking:'high',tokens:'',percent:'',part:0,high:false,extras:[]},job:undefined,alert:'',drop:false,editing:undefined});
      const composer = host.html;
      render.job({word:'running',tone:'rest',dot:true,time:'1s',count:'863 B',act:'Stop'});
      const chip = {};
      const chipRoot = createRoot(chip);
      const topics = ['Same', 'Same', 'Third', 'Fourth'].map((name, id) => ({ id: 'id' + id, name, colour: String(id) }));
      const props = { since: 0, steps: () => [{ name: 'bash', summary: 'hidden command' }] };
      const work = (data, expanded) => {
        chipRoot.render(jsx(WorkChip, { work: { ...props, ...data }, time: '5s', expanded, onToggle() {} }));
        return chip.html;
      };
      const many = work({ type: 'turn', topics }, true);
      const three = work({ type: 'turn', topics: ['Alpha', 'Beta', 'Gamma'].map((name, index) => ({ ...topics[index], name })) }, false);
      const none = work({ type: 'command', topics: [] }, false);
      const compaction = work({ type: 'compaction' }, false);
      chipRoot.render(jsx(LatestChip, { unread: 12, onClick() {} }));
      globalThis.markup = {composer,job:job.html,many,three,none,compaction,latest:chip.html};
    `, resolveDir: root },
    bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
    alias: { react: root + '../webview/ui/node_modules/react', 'react-dom': root + '../webview/ui/node_modules/react-dom' },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'static-roots', setup(builder) {
      builder.onLoad({ filter: /react-dom\/client\.js$/ }, () => ({
        contents: "import {renderToStaticMarkup} from 'react-dom/server';export const createRoot=host=>({render:tree=>{host.html=renderToStaticMarkup(tree)}})",
        resolveDir: root,
      }));
    } }],
  });
  const result: { composer: string; job: string; many: string; three: string; none: string; compaction: string; latest: string } = new Script(compiled.outputFiles[0].text + ';markup').runInNewContext({ require: createRequire(import.meta.url), process, TextEncoder, TextDecoder, queueMicrotask, setImmediate, clearImmediate, setTimeout, clearTimeout, Buffer });
  assert.doesNotMatch(result.composer, /data-cell="(?:status|state)"|koa-job-state|ko-dot/);
  assert.match(result.composer, /id="model-cell"/);
  assert.match(result.job, /class="ko-dot ko-dot-running"/);
  assert.match(result.job, /running<\/span>/);
  assert.match(result.job, /863 B/);
  assert.match(result.many, /aria-label="Working on Same, Same, Third, Fourth, 5s" aria-expanded="true"/);
  assert.match(result.many, /data-topic-colour="0">Same<.*data-topic-colour="1">Same<.*koa-chip-more">\+2</);
  assert.doesNotMatch(result.many, /data-topic-colour="[23]"|hidden command|koa-work-step/);
  assert.match(result.three, /aria-label="Working on Alpha, Beta, Gamma, 5s"/);
  assert.match(result.three, />Alpha<.*>Beta<.*koa-chip-more">\+1</);
  assert.match(result.none, /aria-label="Working, 5s" aria-expanded="false"/);
  assert.doesNotMatch(result.none, /koa-chip-topics/);
  assert.match(result.compaction, /koa-chip-word">compacting</);
  assert.match(result.latest, /aria-label="12 new messages".*class="ko-count">12<\/span> new/);
});

test('only the transcript permits elastic overscroll without scroll chaining', async () => {
  const css = await readFile(new URL('page/page.css', import.meta.url), 'utf8');
  assert.match(css, /html,body\{overflow:hidden;overscroll-behavior:none\}/);
  const transcript = await readFile(new URL('page/transcript.css', import.meta.url), 'utf8');
  assert.match(transcript, /#scroll\{[^}]*overscroll-behavior:contain[;}]/);
});

test('the page keeps no content-visibility rule and no estimate property', async () => {
  const css = await readFile(new URL('page/page.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /content-visibility|--estimate/);
});

const base = { seq: 0, revision: 0, at: 1, final: true };
const body = { text: 'x', cut: 0 };
const text = (value: string): Block => ({ type: 'text', text: value });
const step = (name: string): Extract<Block, { type: 'tool' }> => ({ type: 'tool', id: name, name, args: body, state: { type: 'pending' } });
const card = (): Block => ({ ...step('message'), agent: { direction: 'out', to: { name: 'a' }, text: body, call: { tool: 'message', mode: 'message' } } });
const assistant = (blocks: Block[], error = ''): WireItem => ({ ...base, kind: 'assistant', blocks, stop: '', error });
const job: JobRef = { id: 'j', name: 'j', service: false, log: '', command: '', startedAt: 0, place: { type: 'mac' } };

test('local sends stay in display order when pi delivers them out of order', () => {
  const a = topicId('aaaaaaaa'), b = topicId('bbbbbbbb');
  const prompt = (id: string) => ({ id, topic: a, text: id, attachments: [] });
  const user = (seq: number, topic: TopicId, sendId?: string): WireItem => ({ ...base, seq, kind: 'user', topic, sendId, text: 'message',
    images: [], attachments: [] });
  const items = [user(0, b), user(1, b)];
  const placements = new Map([['follow', { after: 0, work: [] }], ['steer', { after: 0, work: [] }]]);
  const queue = { steering: [prompt('steer')], followUp: [prompt('follow')] };
  const root: Partial<Projection> = { scope: { type: 'inbox', topics: [a, b].map(id => ({ id, unread: 0 })), unread: () => false, waiting: new Set() },
    placements, queue };
  const waiting = agentView(items, root);
  assert.deepEqual(waiting.rows.map(row => row.key), ['title:' + a, 'sfollow', 'ssteer', 'reply:' + a, 'title:' + b, 'u1', 'reply:' + b]);
  const delivered = agentView([...items, user(2, a, 'steer'), user(3, a, 'follow')], { ...root,
    scope: { type: 'inbox', topics: [a, b].map(id => ({ id, unread: 0 })), unread: () => false, waiting: new Set() } });
  assert.deepEqual([...delivered.messages], [[2, ['ssteer']], [1, ['u1']]]);
  const without = agentView(items, { ...root, queue: { steering: [prompt('steer')], followUp: [] } });
  assert.deepEqual(without.rows.filter(row => row.kind === 'waiting').map(row => row.key), ['ssteer']);
  const onlyA = agentView(items, { ...root, scope: { type: 'topic', topic: a } });
  assert.deepEqual(onlyA.rows.map(row => row.key), ['sfollow', 'ssteer', 'end']);
  assert.deepEqual(agentView([], { queue, job: true }).rows, []);
});

test('a run that closes after a send appears below it', () => {
  const work = { ...assistant([step('bash')]), stop: 'toolUse' };
  const items = [work, { ...assistant([text('The check is running.')]), seq: 1 }, { ...assistant([text('Done.')]), seq: 2 }];
  const placements = new Map([['placed', { after: 1, work: [{ kind: 'block' as const, seq: 0, index: 0 }] }]]);
  const view = agentView(items, { placements, queue: { steering: [{ id: 'placed', text: 'Also check the logs', attachments: [] }], followUp: [] } });
  assert.deepEqual(view.rows.map(row => row.key), ['t1.0', 'splaced', 'r0', 't2.0', 'end']);
  assert.deepEqual(agentView(items, { placements }).rows.map(row => row.key), ['t1.0', 'r0', 't2.0', 'end']);
});
test('closed work goes with its filed topic after a send to another topic', () => {
  const [user, work, post] = trailingRows('work');
  const view = agentView([user, work, post], {
    scope: { type: 'topic', topic: trailingTopic },
    placements: new Map([['placed', { after: 1, work: [{ kind: 'block', seq: 1, index: 0 }] }]]),
    queue: { steering: [{ id: 'placed', topic: trailingOther, text: 'Also check the logs', attachments: [] }], followUp: [] },
  });
  const keys = view.rows.map(row => row.key);
  assert.deepEqual(keys, ['u0', 'r1', 't2.0', 'end']);
});
test('the projection gives every item kind its rows', () => {
  const cases: [string, WireItem, string[]][] = [
    ['user', { ...base, kind: 'user', text: 'a\nb\nc', images: [], attachments: [] }, ['user']],
    ['annotations', { ...base, kind: 'annotations', reply: { seq: 0, block: 0 }, annotations: [] }, []],
    ['assistant text', assistant([text('one\ntwo')]), ['text']],
    ['assistant empty text', assistant([text(' \n ')]), []],
    ['assistant run', assistant([step('read'), { type: 'thinking', text: 'x' }, step('bash')]), ['run']],
    ['assistant text between runs', assistant([step('read'), text('hi'), step('bash')]), ['run', 'text', 'run']],
    ['assistant agent step joins a run', assistant([step('read'), card(), step('bash')]), ['run']],
    ['assistant error', assistant([text('x')], 'boom'), ['text', 'notice']],
    ['assistant joined run', { ...assistant([step('read'), text('x')]), seq: 1 }, ['text']],
    ['agent', { ...base, kind: 'agent', direction: 'in', from: { name: 'a' }, text: body, inbound: { form: 'notice' } }, ['run']],
    ['job', { ...base, kind: 'job', job, event: { type: 'stream', batch: body, omitted: 0, cut: false } }, ['run']],
    ['joined agent', { ...base, seq: 1, kind: 'agent', direction: 'in', from: { name: 'a' }, text: body, inbound: { form: 'notice' } }, []],
    ['joined job', { ...base, seq: 1, kind: 'job', job, event: { type: 'stream', batch: body, omitted: 0, cut: false } }, []],
    ['info notify', { ...base, kind: 'notify', level: 'info', text: body }, ['run']],
    ['warning notify', { ...base, kind: 'notify', level: 'warning', text: body }, ['notice']],
    ['command', { ...base, kind: 'command', result: { type: 'export', path: '/tmp/session.html' } }, ['notice']],
    ['notice', { ...base, kind: 'notice', customType: '', from: '', text: 'x' }, ['run']],
    ['bash', { ...base, kind: 'bash', command: 'ls', excludeFromContext: false, result: { output: body, cancelled: false, truncated: false } }, ['bash']],
    ['summary', { ...base, kind: 'summary', source: 'branch', text: 'x' }, ['run']],
  ];
  for (const [name, item, expected] of cases) {
    const view = agentView(item.seq ? [assistant([step('before')]), item] : [item]);
    assert.deepEqual(view.rows.filter(row => row.seq === item.seq).map(row => row.kind), expected, name);
  }
});

test('run ownership joins steps across items', () => {
  const sources: WireItem[] = [
    assistant([{ type: 'thinking', text: 'before' }, step('bash')]),
    { ...base, seq: 1, kind: 'job', job, event: { type: 'stream', batch: body, omitted: 0, cut: false } },
    { ...assistant([{ type: 'thinking', text: 'after' }, step('codemode')]), seq: 2 },
    { ...assistant([{ ...step('same'), }, { ...step('different'), }]), seq: 3 },
  ];
  const owner = { kind: 'block', seq: 0, index: 0 };
  assert.deepEqual(runOwner(sources, { kind: 'item', seq: 1 }), owner);
  assert.deepEqual(runOwner(sources, { kind: 'block', seq: 2, index: 1 }), owner);
  assert.equal(agentView(sources.slice(0, 3)).rows.filter(row => row.kind === 'run').length, 1, 'one run row');
  assert.deepEqual(runOwner(sources, { kind: 'block', seq: 3, index: 0 }), owner);
  assert.deepEqual(runOwner(sources, { kind: 'block', seq: 3, index: 1 }), owner);
});

test('warnings and errors join only an existing run and keep their own rows otherwise', () => {
  const notice = (seq: number): WireItem => ({ ...base, seq, kind: 'notify', level: 'warning', text: body });
  const sources: WireItem[] = [notice(0), { ...assistant([step('bash')], 'error'), seq: 1 }, notice(2), { ...assistant([text('done')]), seq: 3 }, notice(4)];
  assert.equal(ownerOf(sources, { kind: 'item', seq: 0 }), undefined);
  assert.deepEqual(ownerOf(sources, { kind: 'item', seq: 1 }), { kind: 'block', seq: 1, index: 0 });
  assert.deepEqual(ownerOf(sources, { kind: 'item', seq: 2 }), { kind: 'block', seq: 1, index: 0 });
  assert.equal(ownerOf(sources, { kind: 'item', seq: 4 }), undefined);
  assert.deepEqual(agentView(sources).rows.filter(row => row.kind !== 'ending').map(row => row.kind + row.seq), ['notice0', 'run1', 'text3', 'notice4']);
  sources.push({ ...assistant([step('next')]), seq: 5 });
  assert.deepEqual(runOwner(sources, { kind: 'block', seq: 5, index: 0 }), { kind: 'block', seq: 5, index: 0 });
  assert.equal(ownerOf(sources, { kind: 'item', seq: 4 }), undefined);
  sources[4] = { ...base, seq: 4, kind: 'notify', level: 'info', text: body };
  assert.deepEqual(runOwner(sources, { kind: 'block', seq: 5, index: 0 }), { kind: 'item', seq: 4 });
  assert.deepEqual(agentView(sources).rows.filter(row => row.kind !== 'ending').map(row => row.kind + row.seq), ['notice0', 'run1', 'text3', 'run4']);
});

test('run ownership of a long item and of followers after a boundary change', () => {
  const blocks = Array.from({ length: 200 }, (_, index) => step(String(index)));
  const sources: WireItem[] = [assistant(blocks), { ...assistant([text('boundary'), step('next')]), seq: 1 }, { ...assistant([step('follower')]), seq: 2 }];
  for (let index = 0; index < blocks.length; index++) assert.deepEqual(runOwner(sources, { kind: 'block', seq: 0, index }), { kind: 'block', seq: 0, index: 0 });
  assert.deepEqual(runOwner(sources, { kind: 'block', seq: 2, index: 0 }), { kind: 'block', seq: 1, index: 1 });
  sources[0] = assistant([text('new boundary'), ...blocks]);
  assert.deepEqual(runOwner(sources, { kind: 'block', seq: 2, index: 0 }), { kind: 'block', seq: 1, index: 1 });
  assert.deepEqual(runOwner(sources, { kind: 'block', seq: 0, index: 200 }), { kind: 'block', seq: 0, index: 1 });
});

test('ownership crosses a transparent item and follows a changed boundary', () => {
  const sources: WireItem[] = [assistant([step('first')]), { ...base, seq: 1, kind: 'annotations', reply: { seq: 0, block: 0 }, annotations: [] }, { ...assistant([step('last')]), seq: 2 }];
  assert.deepEqual(runOwner(sources, { kind: 'block', seq: 2, index: 0 }), { kind: 'block', seq: 0, index: 0 });
  sources[0] = assistant([text('boundary'), step('first')]);
  assert.deepEqual(runOwner(sources, { kind: 'block', seq: 2, index: 0 }), { kind: 'block', seq: 0, index: 1 });
});

const layoutOf = (sizes: number[]): Layout => { const tops = new Float64Array(sizes.length), heights = Float64Array.from(sizes); let y = 0; sizes.forEach((size, at) => { tops[at] = y; y += size; }); return { tops, heights, total: y }; };

test('span covers the viewport and its overscan', () => {
  const layout = layoutOf([50, 0, 50, 50, 50, 50, 50, 50]);
  assert.deepEqual(span(layout, 0, 10, 0), [0, 0]);
  assert.deepEqual(span(layout, 100, 50, 0), [3, 4], 'a row that ends at the top is out, one that starts at the bottom is in');
  assert.deepEqual(span(layout, 110, 20, 0), [3, 3]);
  assert.deepEqual(span(layout, 110, 20, 40), [2, 4], 'the overscan widens both ends');
  assert.deepEqual(span(layout, 9999, 100, 100), [7, 7], 'beyond the end is the last row');
  assert.deepEqual(span(layout, -500, 10, 0), [0, 0]);
});

test('span includes every row that the range overlaps and no other', () => {
  let seed = 7;
  const random = (limit: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % limit; };
  for (let round = 0; round < 200; round++) {
    const sizes = Array.from({ length: 1 + random(30) }, () => 1 + random(4) * 25), layout = layoutOf(sizes);
    const top = random(1500) - 200, viewport = random(200), overscan = random(150);
    const [from, to] = span(layout, top, viewport, overscan), low = top - overscan, high = top + viewport + overscan;
    sizes.forEach((size, at) => { if (layout.tops[at] + size > low && layout.tops[at] <= high) assert.ok(at >= from && at <= to, 'row ' + at); });
    assert.ok(from >= 0 && to < sizes.length && from <= to);
  }
});

test('arrange keeps measured heights by row key across projections', () => {
  const A = topicId('aaaaaaaa');
  const items: WireItem[] = [{ kind: 'user', seq: 0, topic: A, revision: 0, at: 0, final: true, text: 'a', images: [], attachments: [] }, { ...assistant([text('reply')]), seq: 1 }, { ...assistant([text('more')]), seq: 2 }];
  const spacing = { block: 14, compact: 2, title: 16, reply: 8, lead: 14 };
  const heights = new Map([['u0', { px: 30, exact: true }], ['t1.0', { px: 20, exact: true }]]);
  const first = arrange(shownView(items.slice(0, 2), { type: 'agent' }), heights, () => 99, spacing, () => false);
  const second = arrange(shownView(items, { type: 'agent' }), heights, () => 99, spacing, () => false);
  assert.deepEqual([...first.tops.slice(0, 2)], [...second.tops.slice(0, 2)], 'a new row below moves no row above');
  assert.equal(second.tops[2], 30 + 14 + 20 + 14, 'the unmeasured row starts after the measured rows and their gaps');
});

test('plain search suppresses shell, slash and mention completion requests', async t => {
  const f = await feedbackFixture(t);
  f.enabled(false);
  f.key('Tab');
  for (const text of ['!ls', '/model', '@agent']) {
    f.dispatch({ changes: { from: 0, to: f.state().doc.length, insert: text }, selection: { anchor: text.length } });
    f.prompt();
  }
  await settle();
  assert.equal(f.replies.length, 0);
  assert.deepEqual(f.widgets(), []);
  assert.deepEqual(f.tooltips(), []);
});

test('shell Tab shows the dots after the caret once the wait passes 150 ms and drops them with the reply', async t => {
  const f = await feedbackFixture(t);
  f.key('Tab');
  t.mock.timers.tick(149);
  assert.deepEqual(f.widgets(), []);
  t.mock.timers.tick(1);
  assert.deepEqual(f.widgets(), [{ from: 3, side: 1, className: 'ko-dots', label: 'working' }]);
  f.replies[0](shellReply([{ label: 'a', insert: 'a' }, { label: 'b', insert: 'b' }]));
  await settle();
  assert.deepEqual(f.widgets(), []);
});

test('a pending request in an open popup is the last row of the list, not an inline mark', async t => {
  const f = await feedbackFixture(t);
  const list = new Fake(), more = new Fake();
  more.className = 'row more'; list.append(more);
  if (f.layer) f.layer.list = list;
  f.open(true);
  f.key('Tab');
  t.mock.timers.tick(150);
  assert.deepEqual(f.widgets(), []);
  assert.deepEqual(list.children.map(child => child.className), ['row more', 'row pending ko-row-group']);
  assert.equal(list.children.at(-1)?.attributes.get('role'), 'presentation');
  assert.equal(list.children.at(-1)?.children[0]?.className, 'ko-dots');
  f.key('Escape');
  assert.deepEqual(list.children.map(child => child.className), ['row more']);
});

test('no completions shows in a tooltip from the reply until 1500 ms and goes with a caret move or Escape', async t => {
  const f = await feedbackFixture(t);
  const empty = async () => { f.key('Tab'); f.replies.at(-1)?.(shellReply([])); await settle(); };
  await empty();
  assert.deepEqual(f.tooltips(), [{ className: 'cm-tooltip-autocomplete koa-complete ko-row-group empty', text: 'no completions' }]);
  assert.deepEqual(f.widgets(), []);
  t.mock.timers.tick(1499);
  assert.equal(f.tooltips().length, 1);
  t.mock.timers.tick(1);
  assert.deepEqual(f.tooltips(), []);
  await empty();
  assert.equal(f.tooltips().length, 1);
  f.dispatch({ selection: { anchor: 1 } });
  assert.deepEqual(f.tooltips(), []);
  f.dispatch({ selection: { anchor: 3 } });
  await empty();
  f.key('Escape');
  assert.deepEqual(f.tooltips(), []);
});

test('a cancelled request leaves no feedback when its reply arrives late', async t => {
  const f = await feedbackFixture(t);
  f.key('Tab');
  t.mock.timers.tick(150);
  assert.equal(f.widgets().length, 1);
  f.key('Escape');
  assert.deepEqual(f.widgets(), []);
  f.replies[0](shellReply([]));
  await settle();
  assert.deepEqual(f.widgets(), []);
  assert.deepEqual(f.tooltips(), []);
  f.key('Tab');
  t.mock.timers.tick(150);
  f.dispatch({ changes: { from: 3, insert: 'x' }, selection: { anchor: 4 } });
  assert.deepEqual(f.widgets(), []);
});

test('completion releases Tab in prose but keeps it for a possible token', async t => {
  const f = await feedbackFixture(t);
  f.dispatch({ changes: { from: 0, to: 3, insert: 'ls' }, selection: { anchor: 2 } });
  assert.equal(f.key('Tab'), false);
  assert.equal(f.key('Shift-Tab'), false);
  f.dispatch({ changes: { from: 0, to: 2, insert: '@fi' }, selection: { anchor: 3 } });
  assert.equal(f.key('Tab'), true);
  assert.equal(f.key('Shift-Tab'), true);
});

test('a prompt request shows the dots after 150 ms and an aborted one leaves none', async t => {
  const f = await feedbackFixture(t);
  f.dispatch({ changes: { from: 0, to: 3, insert: '@a' } });
  const cancel = f.prompt();
  t.mock.timers.tick(149);
  assert.deepEqual(f.widgets(), []);
  t.mock.timers.tick(1);
  assert.equal(f.widgets().length, 1);
  cancel();
  f.dispatch({ changes: { from: 2, insert: 'b' }, selection: { anchor: 3 } });
  assert.deepEqual(f.widgets(), []);
  const aborted = f.prompt();
  t.mock.timers.tick(100);
  aborted();
  f.dispatch({ changes: { from: 3, insert: 'c' }, selection: { anchor: 4 } });
  t.mock.timers.tick(100);
  assert.deepEqual(f.widgets(), []);
});

test('session-wide steps join across a hidden user and a changed boundary invalidates their owner', () => {
  const A = topicId('aaaaaaaa'), B = topicId('bbbbbbbb');
  const all: WireItem[] = [
    { kind: 'assistant', seq: 0, revision: 1, at: 0, final: true, blocks: [{ type: 'thinking', text: 'first' }], stop: 'stop', error: '' },
    { kind: 'user', seq: 1, revision: 1, at: 1, final: true, topic: B, text: 'hidden boundary', images: [], attachments: [] },
    { kind: 'assistant', seq: 2, revision: 1, at: 2, final: true, blocks: [{ type: 'thinking', text: 'second' }], stop: 'stop', error: '' },
    { kind: 'assistant', seq: 3, revision: 1, at: 3, final: true, topic: A, post: { call: 'post-a' }, blocks: [{ type: 'text', text: 'answer' }], stop: 'stop', error: '' },
  ];
  const rows = selectTopicRows(all, () => undefined, A, 0);
  assert.deepEqual(rows.map(row => row.seq), [0, 2, 3]);
  assert.deepEqual(runOwner(rows, { kind: 'block', seq: 2, index: 0 }), { kind: 'block', seq: 0, index: 0 });
  const changed: WireItem[] = [{ ...all[0], kind: 'assistant', blocks: [{ type: 'text', text: 'prose boundary' }], stop: 'stop', error: '' }, rows[1]];
  assert.deepEqual(runOwner(changed, { kind: 'block', seq: 2, index: 0 }), { kind: 'block', seq: 2, index: 0 });
});

const workItem = (seq: number, blocks: Block[], final = false, topic?: TopicId): WireItem => ({ ...base, seq, kind: 'assistant', blocks, stop: final ? 'stop' : '', error: '', final, ...(topic ? { topic } : {}) });
const workUser = (seq: number, topic?: TopicId): WireItem => ({ ...base, seq, kind: 'user', text: 'go', images: [], attachments: [], ...(topic ? { topic } : {}) });
const thinking = (text: string, ended?: number): Block => ({ type: 'thinking', text, started: 1, ...(ended === undefined ? {} : { ended }) });
test('the open segment of a turn leaves the chat and enters it as one run row when prose closes it', () => {
  const steps = [workUser(0), workItem(1, [thinking('plan', 2), { ...step('bash'), state: { type: 'running' } }])];
  const open = agentView(steps, { turn: 0 });
  assert.deepEqual(open.rows.map(row => row.key), ['u0', 'end'], 'no run row while the segment is open');
  assert.deepEqual(open.work?.steps, [{ kind: 'block', seq: 1, index: 0 }, { kind: 'block', seq: 1, index: 1 }]);
  const closed = agentView([...steps, workItem(2, [{ type: 'text', text: 'Found it' }])], { turn: 0 });
  assert.deepEqual(closed.rows.map(row => row.key), ['u0', 'r1', 't2.0', 'end'], 'prose closes the segment');
  assert.deepEqual(closed.work?.steps, [{ kind: 'block', seq: 1, index: 1 }], 'a parallel step that still runs stays in the work line');
  assert.deepEqual(closed.rows.find(row => row.kind === 'run')?.steps, [{ kind: 'block', seq: 1, index: 0 }, { kind: 'block', seq: 1, index: 1 }], 'the closed segment has its row at once; the live step joins it');
  const ended = agentView(steps);
  assert.deepEqual([ended.rows.map(row => row.key), ended.work], [['u0', 'r1', 'end'], undefined], 'the end of the turn closes the segment');
});
test('a new turn does not reopen the last turn\'s tail before its input arrives', () => {
  const rows = [workUser(0), workItem(1, [thinking('old', 2)], true)];
  const view = agentView(rows, { turn: 2 });
  assert.deepEqual([view.rows.map(row => row.key), view.work?.steps], [['u0', 'r1', 'end'], []]);
});
test('a notice inside the open segment goes to the work line with its steps', () => {
  const rows = [workUser(0), workItem(1, [thinking('plan')]), { ...base, seq: 2, kind: 'notify', level: 'info', text: { text: 'note', cut: 0 } } satisfies WireItem];
  const view = agentView(rows, { turn: 0 });
  assert.deepEqual([view.rows.map(row => row.key), view.work?.steps.map(sourceKey)], [['u0', 'end'], ['1:0', '2:item']]);
});
test('an info line gives no time to the run that it joins', () => {
  const step = (seq: number, started: number, ended: number, more: Partial<Extract<WireItem, { kind: 'assistant' }>> = {}): WireItem => ({ ...base, seq, at: started, kind: 'assistant', stop: 'stop', error: '', ended: ended + 500, blocks: [{ type: 'thinking', text: 'plan', started, ended }], ...more });
  const times = (items: readonly WireItem[], turn?: number) => agentView(items, { turn }).rows.flatMap(row => row.kind === 'run' ? [[row.steps.length, row.summary.span ?? row.summary.elapsed]] : []);
  const info = (seq: number, at: number): WireItem => ({ ...base, seq, at, kind: 'notify', level: 'info', text: body }), done = [workUser(0), step(1, 1000, 4000)];
  assert.deepEqual(times(done), [[1, { start: 1000, end: 4500 }]]);
  assert.deepEqual(times([...done, info(2, 900000)]), [[2, { start: 1000, end: 4500 }]]);
  assert.deepEqual(times([...done, info(2, 900000), { ...workUser(3), at: 900001 }, step(4, 900002, 900003)], 3), [[2, { start: 1000, end: 4500 }]], 'while a later turn works');
  assert.deepEqual(times([info(0, 0), step(1, 1000, 4000)]), [[2, { start: 1000, end: 4500 }]], 'above the first step');
  assert.deepEqual(times([workUser(0), info(1, 900000)]), [[1, undefined]], 'alone');
});
function shownView(items: readonly WireItem[], scope: RowScope, line?: number) {
  const projection = agentView(items, { scope, first: true });
  const model = createRowModel(), encoded = encodeRows(projection, new Map(), 0);
  applyRows(model, { type: 'reset', epoch: 'e', version: 0, through: items.at(-1)?.seq ?? -1, threads: [], work: [],
    lists: [{ scope, from: 0, more: false, rows: encoded.rows }] });
  return present(model, scope, { type: 'child', unread: new Set() }, [], line, () => undefined, { waiting: new Set(), users: new Map() }, undefined, new Map());
}

test('Inbox keeps the earlier user preview until the next visit when a queue entry lands', () => {
  const topic = topicId('aaaaaaaa'), model = createRowModel(), scope = { type: 'inbox', topics: [{ id: topic, unread: 0 }] } as const;
  const prompt = { id: 'later', text: 'Next', attachments: [], topic };
  const old: Extract<WireRow, { kind: 'user' }> = { kind: 'user', seq: 1, item: 1, key: 'u1', at: 1, text: 'Previous', attachments: [], images: [], counted: true, topic };
  const deliver = { ...old, key: 'slater', seq: 2, item: 2, sendId: prompt.id, text: prompt.text };
  const read = (visit: InboxVisit) => present(model, scope, { type: 'child', unread: new Set() }, [], undefined, () => undefined, visit, undefined, new Map())
    .rows.map(row => row.key);
  const visit = { waiting: new Set<string>(), users: new Map() };
  applyRows(model, { type: 'threads', version: 1, threads: [{ topic, rows: [old, { kind: 'waiting', key: 'slater', seq: 1, prompt, mode: 'steer' }] }] });
  assert.deepEqual(read(visit), ['title:' + topic, 'u1', 'slater', 'reply:' + topic]);
  applyRows(model, { type: 'threads', version: 2, threads: [{ topic, rows: [deliver] }] });
  assert.deepEqual(read(visit), ['title:' + topic, 'u1', 'reply:' + topic]);
  assert.deepEqual(read({ waiting: new Set(), users: new Map() }), ['title:' + topic, 'slater', 'reply:' + topic]);
});

test('a pending send keeps known keys above it through acknowledgement and delivery', () => {
  const scope = { type: 'agent' } as const, model = createRowModel();
  const run: Extract<WireRow, { kind: 'run' }> = { kind: 'run', key: 'r1', seq: 1, parts: [], sends: [], summary: { failed: false, aborted: false } };
  const earlier: WireRow = { kind: 'notice', seq: 0, item: 0, key: 'n0', notice: { key: 'n0', at: 0, name: 'note', content: { type: 'text', text: 'New' } } };
  const waiting = { keys: new Set(['r1']), from: 0, type: 'local', local: { kind: 'local-user', at: 5, prompt: { id: 'id', text: 'Hi', attachments: [] } } } satisfies SendPlacement;
  applyRows(model, { type: 'reset', epoch: 'e', version: 0, through: 1, threads: [], work: [],
    lists: [{ scope, from: 0, more: false, rows: [run] }] });
  applyRows(model, { type: 'rows', version: 1, through: 4, scopes: [], changes: [{ scope, from: 0,
    rows: [earlier, { ...run, summary: { time: { type: 'elapsed', ms: 8 }, failed: false, aborted: false } }] }] });
  const read = (placement: SendPlacement = waiting) => present(model, scope, { type: 'child', unread: new Set() }, [placement], undefined,
    () => undefined, { waiting: new Set(), users: new Map() }, undefined, new Map());
  const host: SendPlacement = { type: 'host', keys: waiting.keys, from: 0, id: 'id' };
  assert.deepEqual(read().rows.map(row => row.key), ['r1', 'sid', 'n0', 'end']);
  applyRows(model, { type: 'rows', version: 2, through: 4, scopes: [], changes: [{ scope, from: 4,
    rows: [{ kind: 'waiting', seq: 4, key: 'sid', mode: 'steer', prompt: waiting.local.prompt }] }] });
  assert.deepEqual(read(host).rows.map(row => [row.key, row.kind]), [['r1', 'run'], ['sid', 'waiting'], ['n0', 'notice'], ['end', 'ending']]);
  applyRows(model, { type: 'rows', version: 3, through: 5, scopes: [], changes: [{ scope, from: 4,
    rows: [{ kind: 'user', seq: 5, item: 5, key: 'sid', sendId: 'id', at: 5, text: 'Hi', attachments: [], images: [], counted: true }] }] });
  assert.deepEqual(read(host).rows.map(row => [row.key, row.kind]), [['r1', 'run'], ['sid', 'user'], ['n0', 'notice'], ['end', 'ending']]);
});

test('an older history page that lands after a send stays above the sent row', () => {
  const topic = topicId('aaaaaaaa'), scope = { type: 'topic', topic } as const, model = createRowModel();
  const user = (seq: number, text: string, sendId?: string): Extract<WireRow, { kind: 'user' }> =>
    ({ kind: 'user', seq, item: seq, key: sendId ? 's' + sendId : 'u' + seq, sendId, at: seq, text, attachments: [], images: [], counted: true, topic });
  applyRows(model, { type: 'reset', epoch: 'e', version: 0, through: 20, threads: [], work: [],
    lists: [{ scope, from: 20, more: true, rows: [user(20, 'Recent')] }] });
  const prompt = { id: 'om', text: 'Switch the memory model', attachments: [], topic };
  const host: SendPlacement = { type: 'host', keys: new Set(['u20']), from: 20, id: 'om' };
  applyRows(model, { type: 'rows', version: 1, through: 30, scopes: [], changes: [{ scope, from: 30, rows: [user(30, prompt.text, 'om')] }] });
  const id = beginPage(model, { type: 'page', scope, before: 20 });
  assert.ok(applyPage(model, id, { type: 'page', before: 20, epoch: 'e', version: 1, from: 10, more: false,
    change: { scope, from: 10, to: 20, rows: [user(10, 'Current status?')] } }));
  const read = () => present(model, scope, { type: 'child', unread: new Set() }, [host], undefined, () => undefined,
    { waiting: new Set(), users: new Map() }, undefined, new Map()).rows.map(row => row.key);
  assert.deepEqual(read(), ['u10', 'u20', 'som', 'end']);
});

const steerFixture = () => {
  const topic = topicId('aaaaaaaa'), scope = { type: 'topic', topic } as const, model = createRowModel();
  const user = (seq: number, text: string, sendId?: string): Extract<WireRow, { kind: 'user' }> =>
    ({ kind: 'user', seq, item: seq, key: sendId ? 's' + sendId : 'u' + seq, sendId, at: seq, text, attachments: [], images: [], counted: true, topic });
  const run = (seq: number): WireRow => ({ kind: 'run', key: 'r' + seq, seq, parts: [], sends: [], summary: { failed: false, aborted: false } });
  const prompt = { id: 'ok', text: 'ok', attachments: [], topic };
  applyRows(model, { type: 'reset', epoch: 'e', version: 0, through: 15, threads: [], work: [],
    lists: [{ scope, from: 3, more: true, rows: [user(3, 'Earlier')] }] });
  const host: SendPlacement = { type: 'host', keys: new Set(['u3']), from: 3, id: 'ok' };
  let view: View['index'] = new Map();
  const read = () => {
    const next = present(model, scope, { type: 'child', unread: new Set() }, [host], undefined, () => undefined,
      { waiting: new Set(), users: new Map() }, undefined, view);
    view = next.index;
    return next.rows.map(row => row.key);
  };
  applyRows(model, { type: 'rows', version: 1, through: 16, scopes: [], changes: [{ scope, from: 16,
    rows: [{ kind: 'waiting', seq: 16, key: 'sok', mode: 'steer', prompt }] }] });
  assert.deepEqual(read(), ['u3', 'sok', 'end']);
  return { model, scope, user, run, read };
};

test('a steer that cuts open work keeps the sealed run above the sent row', () => {
  const { model, scope, user, run, read } = steerFixture();
  applyRows(model, { type: 'rows', version: 2, through: 16, scopes: [], changes: [{ scope, from: 13, rows: [run(13), user(15, 'ok', 'ok')] }] });
  assert.deepEqual(read(), ['u3', 'r13', 'sok', 'end']);
  applyRows(model, { type: 'rows', version: 3, through: 20, scopes: [], changes: [{ scope, from: 16, rows: [run(16), user(19, 'Later')] }] });
  assert.deepEqual(read(), ['u3', 'r13', 'sok', 'r16', 'u19', 'end']);
});

test('a run that the page showed under a waiting send stays under it after delivery', () => {
  const { model, scope, user, run, read } = steerFixture();
  applyRows(model, { type: 'rows', version: 2, through: 17, scopes: [], changes: [{ scope, from: 13,
    rows: [run(13), { kind: 'waiting', seq: 17, key: 'sok', mode: 'steer', prompt: { id: 'ok', text: 'ok', attachments: [], topic: topicId('aaaaaaaa') } }] }] });
  assert.deepEqual(read(), ['u3', 'sok', 'r13', 'end']);
  applyRows(model, { type: 'rows', version: 3, through: 17, scopes: [], changes: [{ scope, from: 13, rows: [run(13), user(15, 'ok', 'ok')] }] });
  assert.deepEqual(read(), ['u3', 'sok', 'r13', 'end']);
});

test('the new-messages line has no height and sits in the middle of the gap', () => {
  const A = topicId('aaaaaaaa'), spacing = { block: 14, compact: 2, title: 16, reply: 8, lead: 14 };
  const items: WireItem[] = [workUser(0, A), workItem(1, [{ type: 'text', text: 'one' }], true, A), workItem(2, [{ type: 'text', text: 'two' }], true, A)];
  const scope = { type: 'topic', topic: A } as const;
  const heights = new Map(), plain = arrange(shownView(items, scope), heights, () => 40, spacing, () => false);
  const lined = shownView(items, scope, 2), layout = arrange(lined, heights, () => 40, spacing, () => false), at = lined.index.get('new') ?? -1;
  assert.equal(layout.total, plain.total);
  assert.deepEqual([...layout.tops].filter((_, index) => index !== at), [...plain.tops]);
  assert.equal(layout.heights[at], 0);
  const next = lined.index.get('t2.0') ?? -1;
  assert.equal(layout.tops[at], (layout.tops[next - 1 === at ? next - 2 : next - 1] + 40 + layout.tops[next]) / 2);
});
test('a late parallel step joins its segment row under the same key when it ends', () => {
  const tool = (state: 'running' | 'done') => ({ ...step('bash'), started: 5, state: state === 'running' ? { type: 'running' as const } : { type: 'done' as const, error: false, result: { text: '', cut: 0, images: [] } } });
  const rows = (state: 'running' | 'done') => [workUser(0), workItem(1, [thinking('plan', 2), tool(state), { type: 'text', text: 'While it runs' }], true)];
  const before = agentView(rows('running'), { turn: 0 }), after = agentView(rows('done'), { turn: 0 });
  assert.deepEqual(before.rows.map(row => row.key), after.rows.map(row => row.key));
  assert.deepEqual([before.work?.steps.map(sourceKey), after.work?.steps], [['1:1'], []]);
  assert.deepEqual(after.rows.find(row => row.kind === 'run')?.steps.map(sourceKey), ['1:0', '1:1']);
});
test('a running compaction is a live step of the work line, and a finished command closes the ended steps before it', () => {
  const compaction = { ...base, seq: 1, final: false, kind: 'command', result: { type: 'compaction', state: { type: 'running' } } } satisfies WireItem;
  const view = agentView([workUser(0), compaction], { turn: 1 });
  assert.deepEqual([view.rows.map(row => row.key), view.work?.steps.map(sourceKey)], [['u0', 'end'], ['1:item']]);
  const card = { id: 'c', command: 'ls', excludeFromContext: false, started: 3, phase: 'completed' as const, ended: 4, result: { output: { text: '', cut: 0 }, cancelled: false, truncated: false } };
  const steps = [workUser(0), workItem(1, [thinking('before', 2)], true), workItem(2, [{ ...thinking('after'), started: 6 }])];
  const split = agentView(steps, { turn: 0, cards: [card] });
  assert.deepEqual([split.rows.map(row => row.key), split.work?.steps.map(sourceKey)], [['u0', 'r1', 'cc', 'end'], ['2:0']]);
});
test('C1 a report after a folded trailing output joins the existing run row', () => {
  const rows = [...trailingRows('work'), { ...base, seq: 4, kind: 'agent', direction: 'in', from: { name: 'worker' }, inbound: { form: 'report', relation: 'child' }, text: { text: 'Late report', cut: 0 } } satisfies WireItem];
  const view = agentView(rows), run = view.rows.find(row => row.kind === 'run');
  assert.deepEqual(run?.steps.map(sourceKey), ['1:0', '3:0', '4:item']);
});
test('C2 a segment whose only step still runs when a post closes it has its row at once, and the post stays in place', () => {
  const tool = (state: 'running' | 'done') => ({ ...step('bash'), started: 5, state: state === 'running' ? { type: 'running' as const } : { type: 'done' as const, error: false, result: { text: '', cut: 0, images: [] } } });
  const rows = (state: 'running' | 'done') => [workUser(0), workItem(1, [tool(state), { type: 'text', text: 'While it runs' }], state === 'done')];
  const before = agentView(rows('running'), { turn: 0 }), after = agentView(rows('done'), { turn: 0 });
  assert.deepEqual(before.rows.map(row => row.key), ['u0', 'r1', 't1.1', 'end']);
  assert.deepEqual(after.rows.map(row => row.key), before.rows.map(row => row.key));
});
test('C3 a finished command is an ordered boundary: work, then !, then prose, then work', () => {
  const card = { id: 'c', command: 'ls', excludeFromContext: false, started: 3, phase: 'completed' as const, ended: 4, result: { output: { text: '', cut: 0 }, cancelled: false, truncated: false } };
  const done = (id: string, from: number, to: number) => ({ ...step(id), started: from, ended: to, state: { type: 'done' as const, error: false, result: { text: '', cut: 0, images: [] } } });
  const items = [workUser(0), { ...workItem(1, [done('a', 1, 2)], true), at: 1 }, { ...workItem(2, [{ type: 'text', text: 'After the command' }], true), at: 5 }, { ...workItem(3, [done('b', 6, 7)], true), at: 6 }];
  assert.deepEqual(agentView(items, { cards: [card] }).rows.map(row => row.key), ['u0', 'r1', 'cc', 't2.0', 'r3', 'end']);
  const handed: WireItem = { ...base, seq: 2, at: 4, kind: 'bash', command: 'ls', excludeFromContext: false, result: card.result };
  const renumbered = [items[0], items[1], handed, { ...items[2], seq: 3 }, { ...items[3], seq: 4 }];
  assert.deepEqual(agentView(renumbered).rows.map(row => row.key), ['u0', 'r1', 'b2', 't3.0', 'r4', 'end'], 'the same order after the handoff');
});
