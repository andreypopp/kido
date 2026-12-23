import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Annotation, BashResult, WireItem, Work } from './koa-records.ts';
import { createStore, installStore } from './row-store.ts';
import { stepsForItem } from './steps.ts';
import { encodeRows, textRows } from './row-wire.ts';
import { project, type Projection, type SendPlacement } from './rows.ts';
import { trailingRows, trailingTopic } from './testdata/trailing.ts';

const topic = trailingTopic;
const projection: Omit<Projection, 'items'> = { queue: { steering: [], followUp: [] }, scope: { type: 'agent' }, first: false,
  covered: 0, cards: [], line: undefined, warnings: new Set(), turn: undefined, job: false };
const summary = { span: { start: 1000, end: 1500 }, failed: false, aborted: false };
const result: BashResult = { output: { text: 'ok', cut: 0 }, exit: 0, cancelled: false, truncated: false };

test('wire rows carry item content, ready work and sealed references in display order', () => {
  const base = { revision: 1, final: true, at: 1000 } as const;
  const annotations: Annotation[] = [{ type: 'question', kind: 'open', range: [0, 5] }];
  const items: WireItem[] = [
    { ...base, seq: 0, kind: 'user', topic, text: 'Go', images: [], attachments: [], sendId: 'go' },
    { ...base, seq: 1, kind: 'work', role: 'work', id: 1, through: 2, summary },
    { ...base, seq: 3, kind: 'digest', source: 'compaction', lead: 'Earlier work', sendId: 'digest' },
    { ...base, seq: 4, kind: 'notice', customType: 'note', from: 'test', text: 'Remember this', sendId: 'note' },
    { ...base, seq: 5, at: 1800, kind: 'assistant', topic, post: { call: 'post-a' }, stop: '', error: '', final: false,
      blocks: [{ type: 'thinking', text: 'Check', started: 1600, ended: 1700 }, { type: 'text', text: 'Ready' }] },
    { ...base, seq: 6, kind: 'annotations', reply: { seq: 5, block: 1 }, annotations },
    { ...base, seq: 7, kind: 'notify', level: 'error', text: { text: 'Error', cut: 0 }, sendId: 'notify' },
    { ...base, seq: 8, kind: 'bash', topic, command: 'true', excludeFromContext: true, result, sendId: 'bash' },
  ];
  const store = createStore();
  installStore(store, 'epoch', items);
  const prompt = { id: 'later', text: 'Later', attachments: [], topic };
  const view = project({ ...projection, items, warnings: new Set([5]), queue: { steering: [prompt], followUp: [] },
    cards: [{ id: 'before', phase: 'completed', started: 1, ended: 2, command: 'true', excludeFromContext: false, result },
      { id: 'after', sendId: 'card', phase: 'completed', started: 2000, ended: 2100, command: 'true', excludeFromContext: false, result }] });
  const { rows, live } = encodeRows(view, store.annotations, -1);
  const [before, user, run, text, notice, bash, waiting, after] = rows;
  assert.equal(rows.length, 8);
  assert.equal(live, 'cbefore');
  assert.deepEqual(before, { kind: 'card', key: 'cbefore', seq: -1, id: 'before', sendId: undefined });
  assert.deepEqual(user, { kind: 'user', key: 'sgo', seq: 0, item: 0, at: 1000, text: 'Go', images: [], attachments: [], topic, sendId: 'go', counted: true });
  assert.equal(run.kind, 'run');
  assert.deepEqual([run.key, run.seq, run.summary, run.sends], ['r1', 1,
    { time: { type: 'span', start: 1000, end: 1700 }, failed: false, aborted: false }, ['digest', 'note']]);
  assert.deepEqual(run.parts.map(part => part.type === 'ref' ? part.ref : [part.step.kind, part.step.source, part.step.detail, part.step.live]), [
    { seq: 1, revision: 1 }, { seq: 3, revision: 1 }, { seq: 4, revision: 1 },
    ['thinking', { kind: 'block', seq: 5, index: 0 }, 'Check', false],
  ]);
  assert.deepEqual(text, { kind: 'text', key: 't5.1', seq: 5, item: 5, index: 1, at: 1800, text: 'Ready', first: true, final: false, topic, post: { at: 1800 }, counted: true, annotations });
  assert.deepEqual(notice, { kind: 'notice', key: 'n7', seq: 7, item: 7, sendId: 'notify', notice: { key: 'notice:7', at: 1000, name: 'notify', level: 'error', content: { type: 'text', text: 'Error' } } });
  assert.deepEqual(bash, { kind: 'bash', key: 'sbash', seq: 8, item: 8, at: 1000, command: 'true', excludeFromContext: true, result, topic, sendId: 'bash' });
  assert.deepEqual(waiting, { kind: 'waiting', key: 'slater', seq: 8, prompt, mode: 'steer' });
  assert.deepEqual(after, { kind: 'card', key: 'scard', seq: 8, id: 'after', sendId: 'card' });
});

test('prose keeps the item timestamp on its first visible block and finalizes earlier blocks', () => {
  const item: Extract<WireItem, { kind: 'assistant' }> = { kind: 'assistant', seq: 2, at: 1, revision: 1, final: false, stop: '', error: '',
    blocks: [{ type: 'text', text: ' ' }, { type: 'text', text: 'First' }, { type: 'text', text: 'Last' }] };
  const flags = (row: typeof item) => textRows(row, new Map()).map(({ index, first, final }) => [index, first, final]);
  assert.deepEqual(flags(item), [[1, true, true], [2, false, false]]);
  assert.deepEqual(flags({ ...item, final: true }), [[1, true, true], [2, false, true]]);
  assert.deepEqual(textRows(item, new Map(), 2, 2).map(row => row.first), [false]);
});

test('a final agent step is a ref and an unfinished agent step stays ready', () => {
  const agent: WireItem = { kind: 'agent', direction: 'in', seq: 0, at: 1000, revision: 1, final: true,
    from: { name: 'child' }, text: { text: 'Result', cut: 0 }, inbound: { form: 'message', relation: 'child' }, movable: true, topic };
  const view = project({ ...projection, items: [agent, { ...agent, seq: 1, final: false }] });
  const row = encodeRows(view, new Map(), 0).rows[0];
  assert.equal(row?.kind, 'run');
  assert.deepEqual(row.parts.map(part => part.type === 'ref' ? part : { type: part.type, kind: part.step.kind, final: part.step.final, move: part.step.move }),
    [{ type: 'ref', ref: { seq: 0, revision: 1 } }, { type: 'step', kind: 'agent', final: false, move: { topic } }]);
  assert.deepEqual(stepsForItem(agent)[0]?.move, { topic });
});

test('a moved message keeps its item address and takes the preceding place', () => {
  const base = { revision: 1, final: true, at: 1000 };
  const local = { id: 'local', text: 'Not yet delivered', attachments: [] };
  const view = project({ ...projection, items: [
    { ...base, seq: 1, kind: 'user', text: 'Delivered late', images: [], attachments: [], sendId: 'moved' },
    { ...base, seq: 2, kind: 'bash', command: 'true', excludeFromContext: false, result },
  ], placements: new Map<string, SendPlacement>([
    ['local', { after: 2, work: [], local: { kind: 'local-user', prompt: local, at: 1001 } }],
    ['moved', { after: 2, work: [] }],
  ]) });
  assert.deepEqual(view.rows.map(row => row.key), ['b2', 'slocal', 'smoved', 'end']);
  const encoded = encodeRows({ ...view, live: 1 }, new Map(), 0);
  assert.deepEqual(encoded.rows.map(row => [row.key, row.seq, 'item' in row && row.item]), [['b2', 2, 2], ['smoved', 2, 1]]);
  assert.equal(encoded.live, 'smoved');
  assert.equal(encodeRows({ ...view, live: 3 }, new Map(), 0).live, undefined);
});

test('an early placement does not hide the source addresses of later rows', () => {
  const [user, post] = trailingRows('only');
  assert.equal(user.kind, 'user');
  const view = project({ ...projection, items: [user, post, { ...post, seq: 2 },
    { ...user, seq: 3, sendId: 'early' },
    { kind: 'notify', seq: 4, revision: 1, at: 3000, final: true, level: 'error', text: { text: 'Error', cut: 0 } },
  ], placements: new Map([['early', { after: 0, work: [] }]]) });
  const { rows } = encodeRows(view, new Map(), 0);
  assert.deepEqual(rows.map(row => [row.key, row.seq, 'item' in row && row.item]),
    [['u0', 0, 0], ['searly', 3, 3], ['t1.0', 3, 1], ['t2.0', 3, 2], ['n4', 4, 4]]);
});

test('a merged trailing run encodes the two runs shown around the unread line', () => {
  const [user, post] = trailingRows('only');
  const report: Work = { kind: 'work', role: 'report', seq: 1, through: 1, id: 1, revision: 1, final: true, at: 1000, topic, summary };
  const tail: Work = { kind: 'work', role: 'terminal', seq: 3, through: 3, id: 3, revision: 1, final: true, at: 5000,
    summary: { ...summary, span: { start: 4000, end: 5000 } } };
  const items = [user, report, { ...post, seq: 2 }, tail];
  const input: Projection = { ...projection, items, turn: 0, scope: { type: 'topic', topic } };
  const encoded = encodeRows(project(input), new Map(), 0);
  assert.equal(encoded.live, 'r1');
  assert.deepEqual(encoded.rows.map(row => row.key), ['u0', 'r1', 't2.0']);
  const merged = encoded.rows[1];
  assert.equal(merged.kind, 'run');
  assert.deepEqual(merged.summary, { time: { type: 'elapsed', ms: 1500 }, failed: false, aborted: false });
  const reopened = encodeRows(project({ ...input, items: [...items, { kind: 'notify', seq: 4, revision: 1, at: 900000, final: true, level: 'info', text: { text: 'reopened', cut: 0 } }] }), new Map(), 0).rows[1];
  assert.ok(reopened.kind === 'run' && reopened.parts.length === merged.parts.length + 1);
  assert.deepEqual(reopened.summary, merged.summary, 'an info line gives no time');
  const lined = project({ ...input, line: 2 });
  assert.deepEqual(lined.rows.map(row => row.key), ['u0', 'r1', 'new', 'r2', 't2.0', 'end']);
  const splitView = encodeRows(lined, new Map(), 0);
  assert.equal(splitView.live, 'r2');
  const runs = splitView.rows.flatMap(row => {
    if (row.kind !== 'run') return [];
    const { kind: _kind, ...run } = row;
    return [run];
  });
  assert.deepEqual(merged.split, { at: 2, rows: runs, live: splitView.live });
});
