import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RowScope, RowsPage, RootState, WireItem, WireRow, Work } from './koa-records.ts';
import { createStage } from './row-stage.ts';
import { applyPage, applyRows, beginPage, createRowModel, workOf } from './row-client.ts';
import { encodeRows, liveKey, rowScopeKey, userRow } from './row-wire.ts';
import type { TopicId } from './records.ts';
import { project } from './rows.ts';
import { present } from './page/transcript/view.ts';
import { resolveMark } from './page/transcript/mark.ts';
import { fileSegments } from './runs.ts';
import { stateIdle } from './testdata/scenario-parts.ts';
import { trailingRows, trailingTopic, trailingOther } from './testdata/trailing.ts';



const rowModel = createRowModel;
const A = trailingTopic, B = trailingOther;
const empty = { steering: [], followUp: [] };
const rootState = (dir: string): RootState & { type: 'state' } => ({ ...stateIdle(dir), topics: [{ id: A, archived: false, colour: 0 }, { id: B, archived: false, colour: 1 }], first: A });

test('the session start is a cut even when its first row is a run', () => {
  const stage = createStage({ verify: true });
  const work: WireItem = { kind: 'assistant', seq: 0, at: 1, revision: 1, final: true, stop: 'toolUse', error: '',
    blocks: [{ type: 'thinking', text: 'Work' }] };
  stage.apply(rootState('/tmp/window-start'));
  stage.apply({ type: 'reset', epoch: 'start', more: false, items: [work] });
  stage.flush();
  assert.deepEqual(stage.reset().lists.find(list => rowScopeKey(list.scope) === A)?.rows.map(row => row.key), ['r0']);
  stage.apply({ type: 'reset', epoch: 'partial', more: true, items: [{ ...work, seq: 10 }] });
  stage.flush();
  assert.deepEqual(stage.reset().lists.find(list => rowScopeKey(list.scope) === A)?.rows, []);
});

test('a warning answer with no topic gives a no-cut first topic its cut', () => {
  const stage = createStage({ verify: true });
  stage.apply({ ...rootState('/tmp/window-warning'), first: A });
  stage.apply({ type: 'reset', epoch: 'warning', more: true, items: [] });
  stage.flush();
  assert.deepEqual(stage.reset().lists.find(list => rowScopeKey(list.scope) === A)?.rows, []);
  stage.apply({ type: 'item', item: { kind: 'command', seq: 1, at: 2, revision: 1, final: true, result: { type: 'text', level: 'warning', text: { text: 'Warning', cut: 0 } } } });
  stage.flush();
  const list = stage.reset().lists.find(list => rowScopeKey(list.scope) === A);
  assert.equal(list?.from, 1);
  assert.deepEqual(list.rows.map(row => row.key), ['n1']);
  assert.equal(stage.projectedScopes, 2);
});

test('indexed filing keeps a steer out of a topic when its owning post is outside the window', () => {
  const state = rootState('/tmp/window-filing'), steer = (seq: number): WireItem => ({ kind: 'agent', direction: 'in', seq, at: seq + 10,
    revision: 1, final: true, from: { name: 'child' }, text: { text: 'Steer', cut: 0 }, inbound: { form: 'steer', relation: 'child' } });
  const [, posted] = trailingRows('only');
  assert.equal(posted.kind, 'assistant');
  const user: WireItem = { kind: 'user', seq: 3, at: 13, revision: 1, final: true, topic: A, text: 'A input', images: [], attachments: [] };
  const [first, second] = [steer(0), steer(1)], items = [first, second, user], full = [first, second, { ...posted, seq: 2, topic: B }, user];
  const stage = createStage({ verify: true });
  stage.apply(state); stage.apply({ type: 'reset', epoch: 'filing', items, more: false });
  stage.flush(() => fileSegments(full));
  const rows = stage.reset().lists.find(list => list.scope.type === 'topic' && list.scope.topic === A)?.rows;
  assert.deepEqual(rows?.map(row => row.key), ['u3'], 'The leading run belongs to history');
  const b = { items, from: 0, more: false, filing: fileSegments(full) };
  const { answer: page } = stage.page({ type: 'topic', topic: A }, 3, b);
  const older = page.change.rows.find(row => row.kind === 'run');
  assert.deepEqual(older?.parts.map(part => part.type === 'step' ? part.step.source.seq : part.ref.seq), [0], 'the history run should contain only steer 0');
  assert.deepEqual(older?.summary.time, { type: 'span', start: 10, end: 10 });
});

test('loading a preview post does not widen a topic list in the stage', () => {
  const [, posted] = trailingRows('only');
  assert.equal(posted.kind, 'assistant');
  const old = { ...posted, seq: 0, topic: A }, current = { ...posted, seq: 1, topic: B };
  const tail: Work = { kind: 'work', seq: 2, revision: 1, final: true, at: 3000, id: 2, through: 2, role: 'terminal', summary: { failed: false, aborted: false } };
  const hidden: WireItem = { kind: 'user', seq: 3, at: 3500, revision: 1, final: true, topic: B, text: 'Next', attachments: [], images: [] };
  const sealed: WireItem = { kind: 'work', id: 900, through: 4, role: 'work', summary: { failed: false, aborted: false }, seq: 4, revision: 1, final: true, at: 4000 };
  const stage = createStage({ verify: true });
  const items = [current, tail, hidden, sealed];
  stage.apply({ ...rootState('/tmp/window-inbox'), first: B });
  stage.apply({ type: 'reset', epoch: 'inbox', items, more: true }); stage.threads([old]); stage.flush(() => fileSegments(items));
  const reset = stage.reset();
  assert.deepEqual(reset.lists.find(list => list.scope.type === 'topic' && list.scope.topic === A)?.rows, [], 'The joined page files the wide work r4 into A');
  assert.equal(reset.threads.find(thread => thread.topic === A)?.rows[0]?.key, 't0.0');
});

test('a text cut whose preceding run contains a later tail is not a cut', () => {
  const [, posted] = trailingRows('only'); assert.equal(posted.kind, 'assistant');
  {
    const at = 8909;
    const stage = createStage({ verify: true });
    const first: WireItem = { kind: 'user', seq: at - 3, at: 1000, revision: 1, final: true, topic: A, text: 'Question', images: [], attachments: [] };
    const work: Work = { kind: 'work', seq: at - 2, through: at - 2, id: 1, at: 1100, revision: 1, final: true, role: 'work',
      summary: { failed: false, aborted: false, span: { start: 1100, end: 1400 } } };
    const post = { ...posted, seq: at, at: 2000 }, tail: Work = { ...work, seq: at + 1, through: at + 1, id: 2, at: 3000, role: 'terminal' };
    stage.apply(rootState('/tmp/window-cut'));
    stage.apply({ type: 'reset', epoch: 'window-cut', items: [first, work, post, tail], more: false });
    stage.flush();
    stage.apply({ type: 'item', item: { kind: 'command', seq: at + 2, at: 4000, final: true, revision: 1, result: { type: 'text', level: 'warning', text: { text: 'Wide', cut: 0 } } } });
    stage.flush();
    const rows = stage.reset().lists.find(list => list.scope.type === 'topic' && list.scope.topic === A)?.rows ?? [];
    assert.deepEqual(rows.slice(0, 3).map(row => row.key), ['u' + (at - 3), 'r' + (at - 2), 't' + at + '.0']);
  }
});

test('a run before an answer that holds a later tail makes the post after the answer no cut', () => {
  const [, posted] = trailingRows('only'); assert.equal(posted.kind, 'assistant');
  const stage = createStage({ verify: true });
  const first: WireItem = { kind: 'user', seq: 0, at: 1000, revision: 1, final: true, topic: A, text: 'Question', images: [], attachments: [] };
  const work: Work = { kind: 'work', seq: 1, through: 1, id: 1, at: 1100, revision: 1, final: true, role: 'work',
    summary: { failed: false, aborted: false, span: { start: 1100, end: 1400 } } };
  const answer: WireItem = { kind: 'command', seq: 2, at: 1500, revision: 1, final: true, topic: A, result: { type: 'text', level: 'info', text: { text: 'Answer', cut: 0 } } };
  const post = { ...posted, seq: 3, at: 2000 }, tail: Work = { ...work, seq: 4, through: 4, id: 2, at: 3000, role: 'terminal' };
  stage.apply(rootState('/tmp/answer-cut'));
  stage.apply({ type: 'reset', epoch: 'answer-cut', items: [first, work, answer, post, tail], more: false });
  stage.flush();
  stage.apply({ type: 'item', item: { ...answer, seq: 5, at: 4000, topic: undefined } });
  stage.flush();
  const rows = stage.reset().lists.find(list => rowScopeKey(list.scope) === A)?.rows ?? [];
  assert.deepEqual(rows.slice(0, 4).map(row => row.key), ['u0', 'r1', 'n2', 't3.0']);
});

test('a run that joins a failure is failed, with its work in full and sealed', () => {
  const user: WireItem = { kind: 'user', seq: 0, at: 1000, revision: 1, final: true, topic: A, text: 'Question', images: [], attachments: [] };
  const full: WireItem = { kind: 'assistant', seq: 1, at: 1100, revision: 1, final: true, stop: 'toolUse', error: '', blocks: [{ type: 'thinking', text: 'Work', started: 1100, ended: 1200 }] };
  const sealed: WireItem = { kind: 'work', id: 900, seq: 1, through: 1, at: 1100, revision: 1, final: true, role: 'work', summary: { failed: false, aborted: false, span: { start: 1100, end: 1200 } } };
  const failure: WireItem = { kind: 'failure', seq: 2, at: 1300, revision: 1, final: true, topic: A, text: { text: 'Broke', cut: 0 } };
  for (const work of [full, sealed]) {
    const stage = createStage({ verify: true });
    stage.apply(rootState('/tmp/failed-run'));
    stage.apply({ type: 'reset', epoch: 'failed-run', items: [user, work, failure], more: false });
    stage.flush();
    const rows = stage.reset().lists.find(list => rowScopeKey(list.scope) === A)?.rows ?? [];
    assert.deepEqual(rows.flatMap(row => row.kind === 'run' ? [row.summary.failed] : []), [true], work.kind);
  }
});

test('a tail cut preserves prior topic membership for wide notices', () => {
  const stage = createStage({ verify: true }), state = rootState('/tmp/tail-membership');
  const [user] = trailingRows('only'); assert.equal(user.kind, 'user');
  const notice = (seq: number): WireItem => ({ kind: 'failure', seq, at: seq + 1000, revision: 1, final: true, text: { text: 'Wide', cut: 0 } });
  stage.apply(state); stage.apply({ type: 'reset', epoch: 'tail', items: [{ ...user, topic: B }, notice(1), notice(2)], more: false });
  stage.flush(); stage.apply({ type: 'item', item: notice(3) }); stage.flush();
  assert.deepEqual(stage.reset().lists.find(list => rowScopeKey(list.scope) === B)?.rows.map(row => row.key), ['u0', 'n1', 'n2', 'n3']);
});

test('ending an A-only turn restates wide steps in B', () => {
  const stage = createStage({ verify: true }), state = rootState('/tmp/turn-open');
  const [user] = trailingRows('only'); assert.equal(user.kind, 'user');
  const work: WireItem = { kind: 'assistant', seq: 1, at: 1100, revision: 1, final: false, stop: '', error: '',
    blocks: [{ type: 'thinking', text: 'Work', started: 1100 }] };
  stage.apply({ ...state, turn: { from: 1, since: 1100, topics: [A] } });
  stage.apply({ type: 'reset', epoch: 'turn', items: [{ ...user, topic: B }, work], more: false });
  stage.flush(); stage.apply(state); stage.flush();
  assert.deepEqual(stage.reset().lists.find(list => rowScopeKey(list.scope) === B)?.rows.map(row => row.key), ['u0', 'r1']);
});

test('leading work opens history in an empty scope', () => {
  const stage = createStage({ verify: true }), state = rootState('/tmp/leading-work');
  stage.apply(state); stage.apply({ type: 'reset', epoch: 'leading', items: [], more: true }); stage.flush();
  stage.apply({ type: 'item', item: { kind: 'work', id: 900, through: 0, role: 'work', summary: { failed: false, aborted: false }, seq: 0, at: 1, revision: 1, final: true } });
  stage.flush();
  const list = stage.reset().lists.find(list => rowScopeKey(list.scope) === A);
  assert.deepEqual([list?.from, list?.more, list?.rows], [1, true, []]);
});

test('a scoped post does not widen a simultaneous run change into quiet projections', () => {
  const stage = createStage({ verify: true }), state = rootState('/tmp/scoped-cut');
  const [user, post] = trailingRows('only');
  assert.equal(user.kind, 'user'); assert.equal(post.kind, 'assistant');
  stage.apply({ ...state, first: B });
  stage.apply({ type: 'reset', epoch: 'scoped-cut', more: true, items: [{ ...user, topic: B }] });
  stage.flush();
  stage.apply({ type: 'item', item: { ...post, seq: 1, topic: B } });
  stage.apply({ type: 'item', item: { kind: 'work', id: 900, through: 2, role: 'work', summary: { failed: false, aborted: false }, seq: 2, at: 1001, revision: 1, final: true } });
  const rows = stage.flush().find(value => value.type === 'rows');
  assert.ok(rows?.scopes.some(({ scope, history }) => history.type === 'stale' && rowScopeKey(scope) === A));
  assert.equal(stage.projectedScopes, 1);
});

test('turn changes update quiet live keys without projecting quiet scopes', () => {
  const stage = createStage({ verify: true }), state = rootState('/tmp/quiet-live');
  const [user] = trailingRows('only');
  assert.equal(user.kind, 'user');
  stage.apply(state);
  stage.apply({ type: 'reset', epoch: 'quiet-live', items: [{ ...user, topic: A }], more: false });
  stage.flush();
  const live = () => stage.reset().lists.find(list => rowScopeKey(list.scope) === A)?.live;
  assert.equal(live(), undefined);
  stage.apply({ ...state, turn: { from: 1, since: 2, topics: [B] } }); stage.flush();
  assert.deepEqual(live(), { row: 'u0', history: [] });
  assert.equal(stage.projectedScopes, 0);
  stage.apply(state); stage.flush();
  assert.equal(live(), undefined);
  assert.equal(stage.projectedScopes, 0);
});

test('a terminal open step changes filing and moves the other topic’s live key', () => {
  const [user, post] = trailingRows('only');
  assert.equal(user.kind, 'user');
  const stage = createStage({ verify: true });
  const work: WireItem = { kind: 'assistant', seq: 2, at: 2400, revision: 1, final: false, stop: '', error: '',
    blocks: [{ type: 'thinking', text: 'Open', started: 2400 }] };
  stage.apply({ ...rootState('/tmp/window-terminal'), turn: { from: 0, since: 1000, topics: [A, B] } });
  stage.apply({ type: 'reset', epoch: 'terminal', items: [{ ...user, topic: B }, post, work], more: false });
  stage.flush();
  const live = () => { const model = createRowModel(); applyRows(model, stage.reset()); return liveKey(model, { type: 'topic', topic: B }); };
  assert.equal(live(), undefined);
  stage.apply({ type: 'patch', seq: 2, baseRevision: 1, revision: 2, final: true, stop: 'stop', error: '', blocks: [] });
  stage.flush();
  assert.equal(live(), 'u0');
});

test('removing the first post changes the other topic’s run summary', () => {
  const [, posted] = trailingRows('only');
  assert.equal(posted.kind, 'assistant');
  const stage = createStage({ verify: true });
  const work: WireItem = { kind: 'assistant', seq: 0, at: 1200, revision: 1, final: true, stop: 'toolUse', error: '',
    blocks: [{ type: 'thinking', text: 'Check', started: 1000, ended: 1500 }] };
  const first = { ...posted, seq: 1, revision: 1, at: 2000, topic: B }, last = { ...posted, seq: 2, at: 3000, topic: A };
  stage.apply(rootState('/tmp/window-closing-post'));
  stage.apply({ type: 'reset', epoch: 'closing-post', items: [work, first, last], more: false });
  stage.flush();
  const time = (items: WireItem[]) => stage.historyList({ type: 'topic', topic: A }, { items, from: 0, more: false }).rows
    .find(row => row.kind === 'run')?.summary.time;
  assert.deepEqual(time([work, first, last]), { type: 'span', start: 1000, end: 1500 });
  stage.apply({ type: 'patch', seq: 1, baseRevision: 1, revision: 2, final: true, stop: '', error: '', blocks: [{ index: 0, block: { type: 'text', text: '' } }] });
  const records = stage.flush();
  const updated = records.flatMap(record => record.type === 'rows' ? record.changes : []).find(change => rowScopeKey(change.scope) === A);
  const run = updated?.rows.find(row => row.kind === 'run');
  assert.deepEqual(run?.summary.time, { type: 'span', start: 1000, end: 3000 });
  assert.deepEqual(time([work, { ...first, blocks: [{ type: 'text', text: '' }] }, last]), { type: 'span', start: 1000, end: 3000 });
});

test('rewindow relocates a wait without dropping history, so a later queue update removes it', () => {
  const stage = createStage({ verify: true }), model = createRowModel(), state = rootState('/tmp/window-waiting');
  const prompt = { id: 'later', text: 'Later', topic: A, attachments: [] };
  const user: WireItem = { kind: 'user', seq: 0, at: 1000, revision: 1, final: true, topic: A, text: 'Before', images: [], attachments: [] };
  const later = [{ ...user, topic: B, seq: 1 }, { ...user, topic: B, seq: 2 }];
  stage.apply({ ...state, queue: { steering: [prompt], followUp: [] } });
  stage.apply({ type: 'reset', epoch: 'waiting', items: [user, ...later], more: false });
  stage.flush(); applyRows(model, stage.reset());
  const rows = () => model.scopes.get(A)?.list?.rows.map(row => [row.key, row.seq]);
  assert.deepEqual(rows(), [['u0', 0], ['slater', 0]]);
  for (const record of stage.rewindow({ items: later, more: true })) applyRows(model, record);
  assert.deepEqual(rows(), [['u0', 0], ['slater', 3]]);
  stage.apply(state);
  for (const record of stage.flush()) applyRows(model, record);
  assert.deepEqual(rows(), [['u0', 0]]);
});

test('a rewindow projects again before a late tool result above its floor', () => {
  const stage = createStage({ verify: true }), [, posted] = trailingRows('only');
  const user: WireItem = { kind: 'user', seq: 0, at: 0, final: true, revision: 1, text: 'Before', images: [], attachments: [] };
  assert.equal(posted.kind, 'assistant');
  const tool = { type: 'tool' as const, id: 'tool', name: 'read', args: { text: '{}', cut: 0 }, state: { type: 'running' as const } };
  const work = { ...posted, seq: 3, topic: undefined, post: undefined, revision: 1, final: false, blocks: [tool] };
  stage.apply({ type: 'reset', epoch: 'rewindow', items: [user, { ...user, seq: 2 }, work], more: false });
  stage.flush();
  const version = stage.version;
  stage.rewindow({ items: [{ ...user, seq: 2 }, work], more: true });
  assert.equal(stage.version, version + 1);
  assert.equal(stage.reset().lists[0]?.from, 2);
  stage.apply({ type: 'patch', seq: 3, baseRevision: 1, revision: 2, final: true, stop: '', error: '',
    blocks: [{ index: 0, block: { ...tool, state: { type: 'done', error: true, result: { text: 'Failed', cut: 0, images: [] } } } }] });
  assert.equal(stage.flush().some(record => record.type === 'rows' && record.changes.some(change => change.rows.some(row => row.kind === 'run' && row.summary.failed))), true);
});

test('a history answer replays a newer change to its newly loaded rows', () => {
  const scope: RowScope = { type: 'agent' }, model = createRowModel();
  const user: Extract<WireItem, { kind: 'user' }> = { kind: 'user', seq: 0, at: 1000, revision: 1, final: true, text: 'Original', images: [], attachments: [] };
  const old = userRow(user), tail = userRow({ ...user, seq: 2, text: 'Tail' }), changed = userRow({ ...user, revision: 2, text: 'Corrected' });
  applyRows(model, { type: 'reset', epoch: 'race', version: 4, through: 2, lists: [{ scope, from: 2, more: true, rows: [tail] }], threads: [], work: [] });
  const id = beginPage(model, { type: 'page', scope, before: 2 });
  applyRows(model, { type: 'rows', version: 5, through: 2, scopes: [], changes: [{ scope, from: 0, to: 2, rows: [changed] }] });
  assert.deepEqual(model.scopes.get('agent')?.list?.rows, [tail]);
  applyPage(model, id, { type: 'page', before: 2, epoch: 'race', version: 4, from: 0, more: false, change: { scope, from: 0, to: 2, rows: [old] } });
  assert.deepEqual(model.scopes.get('agent')?.list?.rows, [changed, tail]);
  assert.equal([...model.scopes.values()].filter(scope => scope.pending).length, 0);
});

test('a pending page replays text suffixes on the returned rows', () => {
  const model = rowModel(), scope: RowScope = { type: 'agent' };
  const text: WireRow = { key: 't0.0', kind: 'text', seq: 0, item: 0, index: 0, at: 1, text: 'Old', first: true, final: false, counted: false, annotations: [] };
  applyRows(model, { type: 'reset', epoch: 'race', version: 4, through: 2, lists: [{ scope, from: 2, more: true, rows: [] }], threads: [], work: [] });
  const id = beginPage(model, { type: 'page', scope, before: 2 });
  applyRows(model, { type: 'text', version: 5, key: text.key, suffix: ' text' });
  applyPage(model, id, { type: 'page', before: 2, epoch: 'race', version: 4, from: 0, more: false, change: { scope, from: 0, to: 2, rows: [text] } });
  assert.deepEqual(model.scopes.get('agent')?.list?.rows, [{ ...text, text: 'Old text' }]);
});

test('a page ahead of the stream includes the suffix only once', () => {
  const model = rowModel(), scope: RowScope = { type: 'agent' };
  const row: WireRow = { key: 't0.0', kind: 'text', seq: 0, item: 0, index: 0, at: 1, text: 'abc', first: true, final: false, counted: false, annotations: [] };
  applyRows(model, { type: 'reset', epoch: 'race', version: 4, through: 2, lists: [{ scope, from: 2, more: true, rows: [] }], threads: [], work: [] });
  const id = beginPage(model, { type: 'page', scope, before: 2 });
  applyPage(model, id, { type: 'page', before: 2, epoch: 'race', version: 5, from: 0, more: false, change: { scope, from: 0, to: 2, rows: [row] } });
  applyRows(model, { type: 'text', version: 5, key: row.key, suffix: 'c' });
  assert.deepEqual(model.scopes.get('agent')?.list.rows, [row]);
});

test('a bash row owns its cut and only hands off one completed card', () => {
  const stage = createStage({ verify: true }), state = rootState('/tmp/bash-cut');
  const scope = { type: 'topic', topic: A } as const;
  const result = { exit: 0, cancelled: false, truncated: false, output: { text: 'ok', cut: 0 } };
  const bash = ['one', 'two'].map((id, index) => ({ id, phase: 'completed' as const, topic: A, command: id, started: index,
    ended: index + 1, excludeFromContext: false, result }));
  stage.apply({ ...state, bash });
  stage.apply({ type: 'reset', epoch: 'bash-cut', items: [], more: false });
  stage.flush();
  const keys = () => stage.reset().lists.find(list => rowScopeKey(list.scope) === rowScopeKey(scope))?.rows.map(row => row.key);
  assert.deepEqual(keys(), ['cone', 'ctwo']);
  const item: WireItem = { kind: 'bash', topic: A, seq: 0, revision: 1, at: 1, final: true, command: 'one', excludeFromContext: false, result };
  stage.apply({ type: 'item', item }); stage.flush();
  assert.deepEqual(keys(), ['b0', 'ctwo']);
  stage.apply({ type: 'item', item: { ...item, revision: 2 } }); stage.flush();
  assert.deepEqual(keys(), ['b0', 'ctwo']);
});

test('a topic outside the turn uses the session work', () => {
  const stage = createStage({ verify: true }), state = rootState('/tmp/work-fallback');
  const user: WireItem = { kind: 'user', seq: 0, at: 1, revision: 1, final: true, topic: A, text: 'Start', images: [], attachments: [] };
  const thinking: WireItem = { kind: 'assistant', seq: 1, at: 2, revision: 1, final: false, stop: '', error: '', blocks: [{ type: 'thinking', text: 'Plan' }] };
  const prompt = { id: 'later', text: 'Next', attachments: [], topic: A };
  const working: RootState & { type: 'state' } = { ...state, turn: { since: 1, from: 0, topics: [A] }, queue: { steering: [prompt], followUp: [] } };
  const scopeA = { type: 'topic', topic: A } as const, scopeB = { type: 'topic', topic: B } as const;
  stage.apply(working);
  stage.apply({ type: 'reset', epoch: 'session-work', items: [user], more: false });
  stage.flush();
  const model = rowModel();
  applyRows(model, stage.reset());
  assert.deepEqual(workOf(model, scopeB)?.steps, []);
  stage.apply({ type: 'item', item: thinking });
  stage.flush().forEach(record => applyRows(model, record));
  assert.deepEqual(workOf(model, scopeB)?.steps.map(step => step.key), ['1:0']);
  const view = () => present(model, scopeA, { type: 'child', unread: new Set() }, [], undefined, () => undefined,
    { waiting: new Set(), users: new Map() }, undefined, new Map());
  const before = view(), mark = { key: 'slater', seq: 0 };
  assert.deepEqual(resolveMark(before, mark, before), mark);
  stage.apply({ ...working, dialogs: [{ method: 'confirm', id: 'open', title: 'Continue', message: 'Continue?' }] });
  stage.flush().forEach(record => applyRows(model, record));
  assert.deepEqual(resolveMark(view(), mark, before), mark);
});


test('an answer from a reset epoch cannot satisfy a new page', () => {
  const model = rowModel(), scope: RowScope = { type: 'agent' };
  const reset = (epoch: string) => applyRows(model, { type: 'reset', epoch, version: 4, through: 2, lists: [{ scope, from: 2, more: true, rows: [] }], threads: [], work: [] });
  reset('old'); const id = beginPage(model, { type: 'page', scope, before: 2 });
  reset('new'); beginPage(model, { type: 'page', scope, before: 2 });
  applyPage(model, id, { type: 'page', before: 2, epoch: 'old', version: 4, from: 0, more: false, change: { scope, from: 0, to: 2, rows: [] } });
  assert.equal(model.scopes.get('agent')?.list?.from, 2);
  assert.equal([...model.scopes.values()].filter(scope => scope.pending).length, 1);
});

test('a stale frontier received during a page applies to its newly loaded rows', () => {
  const model = rowModel(), scope: RowScope = { type: 'agent' };
  const user: WireRow = { key: 'u0', kind: 'user', seq: 0, item: 0, at: 1, text: 'Old', images: [], attachments: [], counted: true };
  applyRows(model, { type: 'reset', epoch: 'race', version: 4, through: 2, lists: [{ scope, from: 3, more: true, rows: [] }], threads: [], work: [] });
  const id = beginPage(model, { type: 'page', scope, before: 3 });
  applyRows(model, { type: 'rows', version: 5, through: 3, changes: [], scopes: [{ scope, history: { type: 'stale', from: 4 } }] });
  const answer: RowsPage = { type: 'page', before: 3, epoch: 'race', version: 4, from: 0, more: false, change: { scope, from: 0, to: 3, rows: [user] } };
  applyPage(model, id, { ...answer, before: 2 });
  assert.equal(model.scopes.get('agent')?.list.from, 4);
  applyPage(model, id, answer);
  assert.deepEqual(model.scopes.get('agent')?.list.rows, [user]);
  assert.equal(model.scopes.get('agent')?.owned, 4);
  assert.equal(model.scopes.get('agent')?.stale, true);
});

test('history live resolves an old message or run, but does not choose a waiting row', () => {
  const model = rowModel(), scope: RowScope = { type: 'agent' };
  const user: WireRow = { key: 'u0', kind: 'user', seq: 0, item: 0, at: 1, text: 'Old', images: [], attachments: [], counted: true };
  const wait: WireRow = { key: 'slater', kind: 'waiting', seq: 2, mode: 'follow-up', prompt: { id: 'later', text: 'Later', attachments: [] } };
  applyRows(model, { type: 'reset', epoch: 'history-live', version: 1, through: 1,
    lists: [{ scope, from: 2, more: true, rows: [wait], live: { history: [0] } }], threads: [], work: [] });
  assert.equal(liveKey(model, scope), undefined);
  applyPage(model, beginPage(model, { type: 'page', scope, before: 2 }),
    { type: 'page', before: 2, epoch: 'history-live', version: 1, from: 0, more: false, change: { scope, from: 0, to: 2, rows: [user] } });
  assert.equal(liveKey(model, scope), 'u0');
  applyRows(model, { type: 'rows', version: 2, through: 1, changes: [], scopes: [{ scope, history: { type: 'live', live: { history: [1] } } }] });
  assert.equal(liveKey(model, scope), undefined);
});

test('a moving history ref or ready step takes precedence over an owned live row', () => {
  const scope: RowScope = { type: 'topic', topic: A };
  const work: WireItem = { kind: 'assistant', seq: 1, at: 1, revision: 1, final: false, stop: '', error: '',
    blocks: [{ type: 'thinking', text: 'Work', started: 1 }] };
  const sealed: WireItem = { kind: 'work', id: 900, through: 1, role: 'work', summary: { failed: false, aborted: false }, seq: 1, at: 1, revision: 1, final: true };
  const text: WireRow = { key: 't2.0', kind: 'text', seq: 2, item: 2, index: 0, at: 2, text: 'Owned', first: true, final: false, counted: true, annotations: [] };
  for (const [item, kind] of [[work, 'step'], [sealed, 'ref']] as const) {
    const model = createRowModel();
    const projected = project({ items: [item], scope, covered: 0, queue: empty, cards: [], first: true, job: false, turn: undefined, line: undefined, warnings: new Set() });
    const run = encodeRows(projected, new Map(), 0).rows.find(row => row.kind === 'run');
    assert.ok(run); assert.equal(run.parts[0]?.type, kind);
    applyRows(model, { type: 'reset', epoch: kind, version: 1, through: 2,
      lists: [{ scope, from: 2, more: true, rows: [text], live: { row: text.key, history: [1] } }], threads: [], work: [] });
    assert.equal(liveKey(model, scope), text.key);
    applyPage(model, beginPage(model, { type: 'page', scope, before: 2 }),
      { type: 'page', before: 2, epoch: kind, version: 1, from: 1, more: false, change: { scope, from: 1, to: 2, rows: [run] } });
    assert.equal(liveKey(model, scope), run.key);
  }
});

test('zero steps mark the indexed history tail of a quiet scope moving', () => {
  const stage = createStage({ verify: true });
  const [user] = trailingRows('only'); assert.equal(user.kind, 'user');
  const state = { ...rootState('/tmp/history-zero-live'), first: B };
  stage.apply(state); stage.apply({ type: 'reset', epoch: 'zero', items: [{ ...user, seq: 2, topic: B }], more: true });
  stage.flush();
  stage.apply({ ...state, turn: { from: 3, since: 3, topics: [B] } });
  const events = stage.flush(undefined, scope => rowScopeKey(scope) === A ? 1 : 2);
  assert.ok(events.some(record => record.type === 'rows' && record.scopes.some(entry => rowScopeKey(entry.scope) === A && entry.history.type === 'live')));
  assert.deepEqual(stage.reset().lists.find(list => rowScopeKey(list.scope) === A)?.live, { row: undefined, history: [1] });
});

test('history run live does not cross an input without a later sealed item', () => {
  const scope: RowScope = { type: 'topic', topic: A };
  const user = (seq: number, topic: TopicId): WireItem => ({ kind: 'user', seq, topic, at: seq, revision: 1, final: true, text: 'Input', images: [], attachments: [] });
  const stretch = (seq: number): WireItem => ({ kind: 'work', id: 900, through: seq, role: 'work', summary: { failed: false, aborted: false }, seq, at: seq, revision: 1, final: true });
  const old = [user(0, A), stretch(1)];
  for (const [label, input, sealed, expected] of [['hidden', user(2, B), undefined, undefined], ['sealed', user(2, B), stretch(3), undefined],
    ['past', undefined, undefined, undefined], ['own', user(2, A), undefined, undefined]] as const) {
    const stage = createStage({ verify: true }), model = createRowModel();
    const at = sealed ? 4 : input ? 3 : 2;
    const state = { ...rootState('/tmp/history-live-boundary'), first: B, turn: { from: at, since: at, topics: [B] } };
    const open: WireItem = { kind: 'assistant', seq: at, at, revision: 1, final: false, stop: '', error: '',
      blocks: [{ type: 'thinking', text: 'Wide', started: at }] };
    const items = input ? [input] : [open];
    const past = (scope: RowScope, before: number) => {
      const messages = [...old, ...input ? [input] : [], ...sealed ? [sealed] : [], open];
      return messages.findLast(item => item.seq < before && (!('topic' in item) || scope.type === 'topic' && item.topic === scope.topic))?.seq;
    };
    stage.apply(state); stage.apply({ type: 'reset', epoch: label, items, more: true }); stage.flush(undefined, past);
    applyRows(model, stage.reset());
    const before = model.scopes.get(A)?.list.from; assert.ok(before !== undefined);
    const { answer } = stage.page(scope, before, { items: [...old, ...items], from: 0, more: false });
    applyPage(model, beginPage(model, { type: 'page', scope, before }), { ...answer, epoch: label });
    if (sealed) {
      stage.apply({ type: 'item', item: sealed });
      const updates = stage.flush(undefined, past);
      assert.ok(updates.some(record => record.type === 'rows' && record.scopes.some(entry => rowScopeKey(entry.scope) === A && entry.history.type === 'stale' && entry.history.from === 4)));
      for (const update of updates) applyRows(model, update);
    }
    if (input) {
      stage.apply({ type: 'item', item: open }); for (const update of stage.flush(undefined, past)) applyRows(model, update);
    }
    if (sealed) {
      const top = stage.top(scope, { items: [...old, input, sealed, open], from: 0, more: false }, 5);
      assert.ok(top);
      applyPage(model, beginPage(model, { type: 'top', scope }), top);
      const run = model.scopes.get(A)?.list.rows.find(row => row.kind === 'run');
      assert.deepEqual(run?.parts.map(part => part.type === 'ref' ? part.ref.seq : part.step.source.seq), [1, 3]);
    }
    assert.equal(liveKey(model, scope), expected, label);
  }
});

test('a top refresh preserves a queued prompt across a no-cut frontier move', () => {
  const model = rowModel(), scope: RowScope = { type: 'topic', topic: A };
  const user: WireRow = { key: 'u0', kind: 'user', seq: 0, item: 0, at: 0, text: 'Old', images: [], attachments: [], counted: true };
  const wait: WireRow = { key: 'snext', kind: 'waiting', seq: 3, mode: 'follow-up', prompt: { id: 'next', text: 'Next', attachments: [] } };
  const run: WireRow = { key: 'r1', kind: 'run', seq: 1, summary: { time: { type: 'elapsed', ms: 10 }, failed: false, aborted: false }, parts: [{ type: 'ref', ref: { seq: 1, revision: 1 } }], sends: [] };
  applyRows(model, { type: 'reset', epoch: 'top', version: 1, through: 2, lists: [{ scope, from: 3, more: true, rows: [wait] }], threads: [], work: [] });
  const id = beginPage(model, { type: 'page', scope, before: 3 });
  applyPage(model, id, { type: 'page', before: 3, epoch: 'top', version: 1, from: 0, more: false, change: { scope, from: 0, to: 3, rows: [user, run] } });
  applyRows(model, { type: 'rows', version: 2, through: 3, scopes: [{ scope, history: { type: 'stale', from: 4 } }], changes: [] });
  assert.equal(model.scopes.get(A)?.stale, true);
  const top = beginPage(model, { type: 'top', scope });
  const next = { ...run, summary: { ...run.summary, time: { type: 'elapsed' as const, ms: 20 } }, parts: [...run.parts, { type: 'ref' as const, ref: { seq: 3, revision: 1 } }] };
  applyPage(model, top, { type: 'top', epoch: 'top', version: 2, change: { scope, from: 0, to: 4, rows: [user, next] } });
  assert.deepEqual(model.scopes.get(A)?.list?.rows, [user, next, { ...wait, seq: 4 }]);
  assert.equal(model.scopes.get(A)?.stale, false);
});
