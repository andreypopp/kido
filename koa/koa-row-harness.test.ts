import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import type { RootState, RowList, RowRecord, RowScope, RowsPage, RowsTop, WireItem, Work } from './koa-records.ts';
import { createStage, type StageInput } from './row-stage.ts';
import { applyPage, applyRows, beginPage, createRowModel } from './row-client.ts';
import { rowScopeKey } from './row-wire.ts';
import { movedTurn } from './testdata/row-harness.ts';
import { stateIdle } from './testdata/scenario-parts.ts';
import { trailingRows, trailingTopic, trailingOther } from './testdata/trailing.ts';

const A = trailingTopic, B = trailingOther;
const rootState = (dir: string): RootState & { type: 'state' } => ({ ...stateIdle(dir), topics: [{ id: A, archived: false, colour: 0 }, { id: B, archived: false, colour: 1 }], first: A });

type VectorStep = { record: RowRecord } | { top: RowsTop } | { page: { request: { scope: RowScope; before: number }; answer: RowsPage } };
type Vector = { name: string; steps: VectorStep[]; lists: RowList[][] };
function vectorFor(name: string) {
  const items = new Map<number, WireItem>(), stage = createStage({ verify: true }), model = createRowModel();
  const vector: Vector = { name, steps: [], lists: [] };
  const record = (value: RowRecord) => {
    applyRows(model, value);
    vector.steps.push({ record: value }); vector.lists.push([...model.scopes.values()].map(({ list }) => list));
  };
  return { vector, model,
    step(value: StageInput, inbox?: WireItem[]) {
      const moved = movedTurn(value, seq => items.get(seq));
      if (value.type === 'reset') { items.clear(); for (const item of value.items) items.set(item.seq, item); }
      if (value.type === 'item') items.set(value.item.seq, value.item);
      stage.apply(value);
      if (inbox) { stage.threads(inbox); }
      const records = stage.flush(undefined, undefined, { moved });
      if (value.type === 'reset') record(stage.reset());
      if (value.type !== 'reset') for (const next of records) record(next);
    },
    history(request: { scope: RowScope; before: number }, window: { items: WireItem[]; from: number; more: boolean }) {
      const id = beginPage(model, { type: 'page', ...request });
      const { answer: page } = stage.page(request.scope, request.before, window);
      const answer = { epoch: stage.epoch, ...page };
      applyPage(model, id, answer);
      vector.steps.push({ page: { request, answer } }); vector.lists.push([...model.scopes.values()].map(({ list }) => list));
    },
  };
}


test('row protocol vectors', () => {
  const state = rootState('/tmp/rows-vectors');
  const [user, work, post, tail] = trailingRows('work');
  assert.equal(post.kind, 'assistant');
  const stream: WireItem = { ...post, final: false, blocks: [{ type: 'text', text: 'Ready' }] };
  const snapshot = (items: WireItem[], more = false): Extract<StageInput, { type: 'reset' }> => ({ type: 'reset', epoch: 'rows-vectors', items, more });
  const summary = { failed: false, aborted: false, span: { start: 1000, end: 2000 } };
  const sealed: Work = { kind: 'work', role: 'work', seq: 1, through: 1, id: 1, revision: 1, final: true, at: 1000, summary };
  const report: Work = { ...sealed, role: 'report', topic: A, summary };
  const vectors: Vector[] = [];
  const add = (name: string, records: StageInput[]) => {
    const p = vectorFor(name);
    p.step(state);
    for (const record of records) p.step(record);
    vectors.push(p.vector);
    return p;
  };
  const streamed = add('streamed post', [snapshot([user, stream]), { type: 'patch', seq: stream.seq, baseRevision: 0, revision: 1,
    blocks: [{ index: 0, suffix: ' now.' }], final: false, stop: '', error: '' }]);
  assert.equal(streamed.vector.steps.some(step => 'record' in step && step.record.type === 'text'), true);
  const sealing = add('run seals', [{ ...state, turn: { from: 0, since: 1000, topics: [A] } }, snapshot([user, work]),
    { type: 'item', item: sealed }, { type: 'item', item: post }]);
  assert.equal(sealing.vector.steps.some(step => 'record' in step && step.record.type === 'reset' && step.record.work.some(work => work.steps.length)), true);
  add('adjacent runs merge', [snapshot([user, report, post]), { type: 'item', item: tail }]);
  add('tail-only split', [snapshot([user, report, post, tail])]);
  const compaction: WireItem = { kind: 'unshown', seq: 2, revision: 1, final: true, at: 1600 };
  add('a compaction inside a turn keeps one run', [{ ...state, turn: { from: 0, since: 1000, topics: [A] } }, snapshot([user, work]),
    { type: 'item', item: compaction }, { type: 'item', item: { ...work, seq: 3 } }, state]);
  assert.throws(() => applyRows(createRowModel(), { type: 'rows', version: 1, through: 2, scopes: [],
    changes: [{ scope: { type: 'topic', topic: B }, from: 1, rows: [] }] }), /Row change has no list/);
  const moved = vectorFor('retopic into a new list with history');
  moved.step({ ...state, topics: state.topics.filter(topic => topic.id === A) });
  moved.step(snapshot([report, post], true));
  moved.step(state);
  assert.deepEqual(moved.model.scopes.get(rowScopeKey({ type: 'topic', topic: B }))?.list,
    { scope: { type: 'topic', topic: B }, from: 3, more: true, rows: [], live: undefined });
  moved.step({ type: 'item', item: { kind: 'retopic', seq: 3, at: 4000, final: true, revision: 1, topic: B, ranges: [[2, 2]] } });
  moved.step({ ...state, topics: state.topics.filter(topic => topic.id === A), merged: [[B, A]] });
  assert.equal(moved.model.scopes.has(rowScopeKey({ type: 'topic', topic: B })), false);
  vectors.push(moved.vector);
  const paging = vectorFor('history restates a run');
  paging.step(state);
  paging.step(snapshot([report, post, tail], true), [user, post]);
  vectors.push(paging.vector);
  const before = paging.model.scopes.get(A)?.list?.from; assert.ok(before);
  paging.history({ scope: { type: 'topic', topic: A }, before }, { items: [user, report, post, tail], from: 0, more: false });
  assert.equal(user.kind, 'user');
  const nextUser = { ...user, seq: 4, at: 4000 };
  const hidden = { ...user, seq: 2, at: 1700, topic: B };
  const boundaries = vectorFor('history elapsed across a hidden input');
  boundaries.step(state);
  boundaries.step(snapshot([nextUser], true), [hidden]);
  vectors.push(boundaries.vector);
  const laterWork: Work = { ...report, seq: 3, through: 3, at: 2100, summary: { ...summary, span: { start: 2000, end: 2600 } } };
  boundaries.history({ scope: { type: 'topic', topic: A }, before: 4 }, { items: [report, hidden, laterWork, nextUser], from: 1, more: false });
  const pending = vectorFor('pending read removes the older unread post');
  const latest = { ...post, seq: 3, at: post.at + 1 };
  const annotation: WireItem = { kind: 'annotations', seq: 4, revision: 1, at: 4000, final: true, reply: { seq: 3, block: 0 },
    annotations: [{ type: 'question', kind: 'open', range: [0, 3] }] };
  pending.step(state);
  const other: WireItem = { kind: 'user', seq: 5, revision: 1, at: 5000, final: true, text: 'Other topic', topic: B, images: [], attachments: [] };
  pending.step(snapshot([other], true), [user, post, latest, annotation, other]);
  pending.step({ type: 'unread', epoch: 'rows-vectors', topics: [{ topic: A, at: 0, count: 2, first: 2, newest: latest.at }] }, [user, post, latest, annotation, other]);
  vectors.push(pending.vector);
  add('waiting prompt', [snapshot([user]), { ...state, queue: { steering: [{ id: 'later', text: 'Later', topic: A, attachments: [] }], followUp: [] } }]);
  const people = [{ login: 'olga', name: 'Olga Öst', owner: true }, { login: 'ana', name: 'Ana Lind', owner: false }];
  add('two people write', [snapshot([{ ...user, ...(user.kind === 'user' && { person: people[1] }) }]),
    { ...state, people, queue: { steering: [{ id: 'later', text: 'Later', topic: A, attachments: [], person: people[1] }], followUp: [] } }]);
  const stage = createStage({ verify: true }), model = createRowModel(), scope: RowScope = { type: 'topic', topic: A };
  const leading: Vector = { name: 'top extends the run in a scope with no cut', steps: [], lists: [] };
  const record = (value: RowRecord) => {
    applyRows(model, value);
    leading.steps.push({ record: value }); leading.lists.push([...model.scopes.values()].map(({ list }) => list));
  };
  const stretch = (seq: number): WireItem => ({ kind: 'work', id: 900, through: seq, role: 'work', summary: { failed: false, aborted: false, span: { start: seq + 10, end: seq + 10 } }, seq, at: seq + 10, revision: 1, final: true });
  const old = [{ ...user, seq: 0 }, stretch(1)], current = { ...user, seq: 2, topic: B }, appended = stretch(3);
  stage.apply({ ...state, first: B }); stage.apply(snapshot([current], true)); stage.flush();
  record(stage.reset());
  assert.deepEqual(model.scopes.get(A)?.list?.rows, []);
  const request = { scope, before: 3 }, window = { items: [...old, current], from: 0, more: false };
  const { answer: older } = stage.page(scope, 3, window);
  const answer = { epoch: stage.epoch, ...older };
  applyPage(model, beginPage(model, { type: 'page', scope, before: answer.before }), answer);
  leading.steps.push({ page: { request, answer } }); leading.lists.push([...model.scopes.values()].map(({ list }) => list));
  stage.apply({ type: 'item', item: appended });
  const update = stage.flush().find(value => value.type === 'rows');
  assert.ok(update);
  assert.deepEqual(update.scopes, [{ scope, history: { type: 'stale', from: 4 } }]);
  assert.ok(update.changes.every(change => rowScopeKey(change.scope) !== A));
  assert.equal(stage.projectedScopes, 1);
  record(update);
  const top = stage.top(scope, { ...window, items: [...window.items, appended] }, 4);
  assert.ok(top);
  assert.equal(top.change.from, 0);
  applyPage(model, beginPage(model, { type: 'top', scope }), top);
  leading.steps.push({ top }); leading.lists.push([...model.scopes.values()].map(({ list }) => list));
  assert.deepEqual(model.scopes.get(A)?.list?.rows.map(row => row.key), ['u0', 'r1']);
  const run = model.scopes.get(A)?.list?.rows.find(row => row.kind === 'run');
  assert.deepEqual(run?.parts.map(part => part.type === 'ref' ? part.ref.seq : part.step.source.seq), [1, 3]);
  vectors.push(leading);
  const file = new URL('./testdata/rows-vectors.json', import.meta.url), output = JSON.stringify(vectors, null, 2) + '\n';
  if (process.env.KOA_UPDATE_VECTORS === '1') writeFileSync(file, output);
  else assert.equal(readFileSync(file, 'utf8'), output);
});


