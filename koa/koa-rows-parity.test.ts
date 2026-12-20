import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { SessionManager, sessionEntryToContextMessages, type SessionEntry } from '@earendil-works/pi-coding-agent';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { ofType, sse } from './koa-agent-fixture.ts';
import { posted, realFixture, rpcUrl } from './koa-program-fixture.ts';
import { foldSeen, seenAt } from './koa-seen.ts';
import { captureFeed } from './koa-feed-fixture.ts';
import { transcript } from './koa-transcript.ts';
import { foldTopics, MESSAGE, TOPIC, topicList, firstTopic, stepTopics, topicSnapshot } from './koa-topics.ts';
import { through, type PageRecord, type Patch, type RowFeedRecord, type RowList, type RowRecord, type RowScope, type RowsPage, type RootState, type State, type WireItem, type WireRow, type Work } from './koa-records.ts';
import { coveredHistory, extendHistory, historyCoverage, reopenHistory } from './page/transcript-history.ts';
import { canonicalItem, canonicalize, createStore, installStore, patchStore, putItem, retopic, sorted } from './row-store.ts';
import { createStage } from './row-stage.ts';
import { applyPage, applyRows, threadRows, type RowModel } from './row-client.ts';
import { encodeRows, rowScopeKey } from './row-wire.ts';
import type { TopicId } from './records.ts';
import { lastWorkTopic, project, type Done } from './rows.ts';
import { fileSegments, postTopic, type Filing } from './runs.ts';
import { stepsOf, workStep } from './steps.ts';
import { stateIdle } from './testdata/scenario-parts.ts';
import type { Scenarios } from './testdata/scenario.ts';
import { seededPicker } from './testdata/seeded-picker.ts';
import { trailingRows, trailingTopic, trailingOther } from './testdata/trailing.ts';

const empty = { steering: [], followUp: [] };
const A = trailingTopic, B = trailingOther;
const rootState = (dir: string): RootState & { type: 'state' } => ({ ...stateIdle(dir), topics: [{ id: A, archived: false, colour: 0 }, { id: B, archived: false, colour: 1 }], first: A });
function reduceRecord(model: RowModel, record: RowFeedRecord) {
  switch (record.type) {
    case 'reset': case 'rows': case 'text': case 'threads': case 'work': case 'resume': applyRows(model, record); break;
  }
}
const rowModel = (): RowModel => ({ lists: new Map(), threads: new Map(), work: new Map() });
const json = (value: unknown) => JSON.stringify(value);
function sameRows(actual: readonly WireRow[], expected: readonly WireRow[], label: string) {
  const describe = (row: WireRow | undefined) => row && { key: row.key, kind: row.kind, seq: row.seq,
    item: 'item' in row ? row.item : undefined, annotations: row.kind === 'text' ? row.annotations.length : undefined,
    summary: row.kind === 'run' ? row.summary : undefined, parts: row.kind === 'run' ? row.parts.map(part => part.type === 'ref' ? part.ref : part.step.source) : undefined };
  for (let i = 0; i < Math.max(actual.length, expected.length); i++) {
    const a = actual[i], b = expected[i];
    if (json(a) === json(b)) continue;
    const fields = a && b ? [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(key => json(Reflect.get(a, key)) !== json(Reflect.get(b, key))) : [];
    assert.fail(`${label}: row ${i} of ${actual.length}/${expected.length}, fields ${fields.join(', ')}, actual ${json(describe(a))}, expected ${json(describe(b))}`);
  }
}
const dir = (t: TestContext) => {
  const path = mkdtempSync(join(tmpdir(), 'koa-row-parity-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
};

function reference() {
  const store = createStore();
  let state: State | undefined, coverage = historyCoverage(), unread: Extract<PageRecord, { type: 'unread' }> | undefined;
  let waiting = new Set<string>(), aliases = new Map<TopicId, TopicId>(), inbox: readonly WireItem[] = [];
  const accepted = { inbox: 0, filing: 0, inboxScopes: new Set<string>() };
  const buffered: (Extract<PageRecord, { type: 'item' }> | Patch)[] = [];
  function accept(value: WireItem) {
    const item = canonicalItem(value, aliases);
    const current = store.items.get(item.seq);
    if (current && current.revision >= item.revision) return;
    if (item.kind === 'retopic') retopic(store, item);
    putItem(store, item);
  }
  function apply(record: PageRecord) {
    switch (record.type) {
      case 'state': {
        state = record;
        const previous = aliases;
        aliases = new Map('topics' in state ? state.merged : []);
        canonicalize(store, aliases);
        for (const [from, to] of aliases) if (previous.get(from) !== to) reopenHistory(coverage, to);
        break;
      }
      case 'unread': unread = record; break;
      case 'reset': installStore(store, record.epoch, record.items.map(item => canonicalItem(item, aliases))); coverage = historyCoverage(record); buffered.length = 0; waiting = new Set(); inbox = []; break;
      case 'item':
        if (!store.items.has(record.item.seq) && through(record.item) < coverage.base.covered) buffered.push(record);
        else accept(record.item);
        break;
      case 'patch': {
        const result = patchStore(store, record).type;
        if (result === 'missing') buffered.push(record);
        if (record.seq >= coverage.base.covered && (result === 'gap' || result === 'missing')) return result;
        break;
      }
    }
  }
  const isUnread = (item: WireItem) => {
    const topic = postTopic(item), seen = unread?.epoch === store.epoch && unread.topics.find(row => row.topic === topic);
    return !!seen && item.at > seen.at;
  };
  return {
    apply, accepted,
    page(scope: RowScope, page: { epoch: string; from: number; more: boolean; items: WireItem[] }, before: number) {
      extendHistory(coverage, scope, page, before);
      for (const item of page.items) accept(item);
      for (const record of buffered) if (record.type === 'item') accept(record.item); else patchStore(store, record);
    },
    inbox(items: WireItem[]) { inbox = items; },
    compare(model: RowModel, label: string, pending?: number, indexed?: (seqs: Iterable<number>) => Filing | undefined) {
      if (state?.view.type === 'job') return 0;
      const items = sorted(store), root = state && 'topics' in state ? state : undefined;
      const scopes: RowScope[] = root ? root.topics.map(({ id }) => ({ type: 'topic', topic: id })) : [{ type: 'agent' }];
      const base = { items, queue: state?.queue ?? empty, turn: state?.turn?.from, line: undefined, warnings: new Set<number>(), job: false };
      let count = 0;
      const overlay = inbox.length ? createStore() : store;
      if (overlay !== store) {
        installStore(overlay, store.epoch, items);
        for (const item of inbox) putItem(overlay, canonicalItem(item, aliases));
      }
      for (const scope of scopes) {
        const key = rowScopeKey(scope), covered = coveredHistory(coverage, scope).covered;
        const cards = state?.bash.filter((card): card is Done => card.phase === 'completed' && (scope.type === 'agent' || card.topic === scope.topic)) ?? [];
        const input = { ...base, scope, covered: scope.type === 'agent' ? 0 : covered, cards, first: scope.type === 'topic' && root?.first === scope.topic };
        const view = project(input);
        const encoded = encodeRows(view, store.annotations, covered), list = model.lists.get(key);
        assert.equal(list?.from, covered, `${label} ${key} from`);
        assert.equal(list?.more, coveredHistory(coverage, scope).more, `${label} ${key} more`);
        const actual = list?.rows ?? [], expected = encoded.rows;
        const beforeMatches = json(actual) === json(expected) && list?.live === encoded.live;
        if (!beforeMatches) {
          const filing = indexed?.(store.items.keys());
          const other = filing ? encodeRows(project({ ...input, filing }), store.annotations, covered) : encoded;
          sameRows(actual, other.rows, `${label} ${key} from ${covered}`);
          assert.equal(list?.live, other.live, `${label} ${key} live`);
          accepted.filing++;
        }
        if (overlay !== store) {
          const after = encodeRows(project({ ...input, items: sorted(overlay) }), overlay.annotations, covered);
          if (json(actual) !== json(after.rows) || list?.live !== after.live) {
            assert.equal(beforeMatches, true, `${label} ${key} differs with and without Inbox history`);
            accepted.inbox++; accepted.inboxScopes.add(key);
          }
        }
        const work = model.work.get(key);
        assert.equal(work?.topic, view.work?.topic, `${label} ${key} work topic`);
        assert.equal(json(work?.steps ?? []), json(stepsOf(seq => store.items.get(seq), view.work?.steps ?? []).map(workStep)), `${label} ${key} work`);
        count += expected.length;
      }
      if (root) {
        const topics = root.topics.filter(topic => !topic.archived).map(({ id }) => ({ id, unread: 0 }));
        const unreadHere = (item: WireItem) => isUnread(item) && (pending === undefined || item.at > pending);
        const view = project({ ...base, items: sorted(overlay), scope: { type: 'inbox', topics, unread: unreadHere, waiting }, cards: [], covered: 0, first: false });
        for (const { topic, title, reply } of view.threads ?? []) {
          const expected = encodeRows({ ...view, rows: view.rows.slice(title + 1, reply) }, overlay.annotations, 0).rows;
          const thread = model.threads.get(topic);
          const shown = thread && threadRows(thread, row => {
            const item = overlay.items.get(row.item);
            return item !== undefined && unreadHere(item);
          });
          sameRows(shown ?? [], expected, `${label} Inbox ${topic}`);
          count += expected.length;
        }
        assert.equal(model.work.get('inbox')?.topic, base.turn === undefined ? undefined : lastWorkTopic(items), `${label} Inbox work`);
      }
      return count;
    },
  };
}

type VectorStep = { record: RowRecord } | { page: { request: { scope: RowScope; before: number; until?: number }; answer: RowsPage } };
type Vector = { name: string; steps: VectorStep[]; lists: RowList[][] };
function pair(name: string) {
  const ref = reference(), stage = createStage({ verify: true }), model = rowModel();
  const vector: Vector = { name, steps: [], lists: [] };
  const record = (value: RowRecord) => {
    applyRows(model, value);
    vector.steps.push({ record: value }); vector.lists.push([...model.lists.values()]);
  };
  return { vector, model, compare: ref.compare,
    step(value: PageRecord, pending?: number, inbox?: WireItem[]) {
      if (value.type !== 'reset' && value.type !== 'item' && value.type !== 'patch' && value.type !== 'unread' && value.type !== 'state') return;
      const invalid = ref.apply(value);
      if (invalid) {
        assert.throws(() => stage.apply(value), new RegExp(`Row stage patch ${invalid}`));
        return invalid;
      }
      stage.apply(value);
      if (inbox) { ref.inbox(inbox); stage.threads(inbox); }
      const records = stage.flush();
      if (value.type === 'reset') record(stage.reset());
      if (value.type !== 'reset') for (const next of records) record(next);
      ref.compare(model, `${name} ${value.type}`, pending);
      return true;
    },
    history(request: { scope: RowScope; before: number; until?: number }, window: { items: WireItem[]; from: number; more: boolean }) {
      const answer = { epoch: stage.epoch, ...stage.page(request.scope, window, request.until) };
      ref.page(request.scope, { epoch: stage.epoch, ...window }, request.before);
      applyPage(model, answer);
      vector.steps.push({ page: { request, answer } }); vector.lists.push([...model.lists.values()]);
      ref.compare(model, `${name} history`);
    },
  };
}

test('item-record scenario batches agree with the wire reducer', async t => {
  const path = dir(t), sources = new URL('./testdata/scenarios/', import.meta.url);
  for (const file of readdirSync(sources).sort()) {
    if (!file.endsWith('.ts')) continue;
    const { scenarios }: { scenarios: Scenarios } = await import(new URL(file, sources).href);
    for (const [name, make] of Object.entries(scenarios)) {
      const input = make(path), label = `${file}:${name}`;
      const state = input.open.find(record => record.type === 'state');
      const root = state?.view.id ?? '', views = new Map<string, ReturnType<typeof pair>>();
      let active = root, compared = 0, index = 0;
      const gaps: { record: string; before: number }[] = [];
      const batch = (records: PageRecord[], view: string) => {
        const p = views.get(view) ?? pair(`${label} ${view}`);
        views.set(view, p);
        for (const record of records) {
          index++;
          const result = p.step(record);
          if (result === true) compared++;
          else if (result && record.type === 'patch') gaps.push({ before: compared,
            record: `${index} patch ${record.seq} ${record.baseRevision}->${record.revision} (${result})` });
        }
      };
      batch(input.open, root);
      for (const step of input.steps) {
        if (step.on === 'events') { active = step.view; batch(step.records, active); }
        else if (step.on === 'next') batch(step.records, step.view ?? active);
        else for (const records of [step.before, step.after]) if (Array.isArray(records)) batch(records, active);
      }
      for (const gap of gaps) t.diagnostic(`${label}: ${gap.record}; compared ${gap.before} before, ${compared - gap.before} after`);
    }
  }
});
test('row protocol vectors', () => {
  const state = rootState('/tmp/rows-vectors');
  const [user, work, post, tail] = trailingRows('work');
  assert.equal(post.kind, 'assistant');
  const stream: WireItem = { ...post, final: false, blocks: [{ type: 'text', text: 'Ready' }] };
  const snapshot = (items: WireItem[], more = false): PageRecord => ({ type: 'reset', epoch: 'rows-vectors', items, more });
  const summary = { failed: false, aborted: false, span: { start: 1000, end: 2000 } };
  const sealed: Work = { kind: 'work', role: 'work', seq: 1, through: 1, id: 1, revision: 1, final: true, at: 1000, summary };
  const report: Work = { ...sealed, role: 'report', topic: A, summary };
  const vectors: Vector[] = [];
  const add = (name: string, records: PageRecord[], pending?: number) => {
    const p = pair(name);
    p.step(state);
    for (const record of records) p.step(record, pending);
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
  assert.throws(() => applyRows(rowModel(), { type: 'rows', version: 1, through: 2, gone: [],
    changes: [{ scope: { type: 'topic', topic: B }, from: 1, rows: [] }] }), /Row change has no list/);
  const moved = pair('retopic into a new list with history');
  moved.step({ ...state, topics: state.topics.filter(topic => topic.id === A) });
  moved.step(snapshot([report, post], true));
  moved.step(state);
  assert.deepEqual(moved.model.lists.get(rowScopeKey({ type: 'topic', topic: B })),
    { scope: { type: 'topic', topic: B }, from: 1, more: true, rows: [], live: undefined });
  moved.step({ type: 'item', item: { kind: 'retopic', seq: 3, at: 4000, final: true, revision: 1, topic: B, ranges: [[2, 2]] } });
  moved.step({ ...state, topics: state.topics.filter(topic => topic.id === A), merged: [[B, A]] });
  assert.equal(moved.model.lists.has(rowScopeKey({ type: 'topic', topic: B })), false);
  vectors.push(moved.vector);
  const paging = pair('history restates a run');
  paging.step(state);
  paging.step(snapshot([report, post, tail], true), undefined, [user, post]);
  vectors.push(paging.vector);
  paging.history({ scope: { type: 'topic', topic: A }, before: 1, until: 2 }, { items: [user, report, post, tail], from: 0, more: false });
  const pending = pair('pending read removes the older unread post');
  const latest = { ...post, seq: 3, at: post.at + 1 };
  const annotation: WireItem = { kind: 'annotations', seq: 4, revision: 1, at: 4000, final: true, reply: { seq: 3, block: 0 },
    annotations: [{ type: 'question', kind: 'open', range: [0, 3] }] };
  pending.step(state);
  const other: WireItem = { kind: 'user', seq: 5, revision: 1, at: 5000, final: true, text: 'Other topic', topic: B, images: [], attachments: [] };
  pending.step(snapshot([other], true), undefined, [user, post, latest, annotation, other]);
  pending.step({ type: 'unread', epoch: 'rows-vectors', topics: [{ topic: A, at: 0, count: 2, first: 2 }] }, undefined, [user, post, latest, annotation, other]);
  vectors.push(pending.vector);
  pending.compare(pending.model, 'pending read removes the older unread post', post.at);
  add('waiting prompt', [snapshot([user]), { ...state, queue: { steering: [{ id: 'later', text: 'Later', topic: A, attachments: [] }], followUp: [] } }]);
  const file = new URL('./testdata/rows-vectors.json', import.meta.url), output = JSON.stringify(vectors, null, 2) + '\n';
  if (process.env.KOA_UPDATE_VECTORS === '1') writeFileSync(file, output);
  else assert.equal(readFileSync(file, 'utf8'), output);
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
  const run = rows?.[0];
  assert.equal(run?.kind === 'run' && run.key === 'r0' && run.parts.length, 1, 'Without the missing B post, the page files both steers into r0');
});

test('loading a preview post does not widen a topic list in the stage', () => {
  const [, posted] = trailingRows('only');
  assert.equal(posted.kind, 'assistant');
  const old = { ...posted, seq: 0, topic: A }, current = { ...posted, seq: 1, topic: B };
  const tail: Work = { kind: 'work', seq: 2, revision: 1, final: true, at: 3000, id: 2, through: 2, role: 'terminal', summary: { failed: false, aborted: false } };
  const hidden: WireItem = { kind: 'user', seq: 3, at: 3500, revision: 1, final: true, topic: B, text: 'Next', attachments: [], images: [] };
  const digest: WireItem = { kind: 'digest', seq: 4, revision: 1, final: true, at: 4000, source: 'compaction', lead: 'Digest' };
  const stage = createStage({ verify: true });
  const items = [current, tail, hidden, digest];
  stage.apply({ ...rootState('/tmp/window-inbox'), first: B });
  stage.apply({ type: 'reset', epoch: 'inbox', items, more: true }); stage.threads([old]); stage.flush(() => fileSegments(items));
  const reset = stage.reset();
  assert.deepEqual(reset.lists.find(list => list.scope.type === 'topic' && list.scope.topic === A)?.rows, [], 'The joined page files the wide digest r4 into A');
  assert.equal(reset.threads.find(thread => thread.topic === A)?.rows[0]?.key, 't0.0');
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
  const live = () => stage.reset().lists.find(list => list.scope.type === 'topic' && list.scope.topic === B)?.live;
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
  const time = () => stage.reset().lists.find(list => list.scope.type === 'topic' && list.scope.topic === A)?.rows
    .find(row => row.kind === 'run')?.summary.time;
  assert.deepEqual(time(), { type: 'span', start: 1000, end: 1500 });
  stage.apply({ type: 'patch', seq: 1, baseRevision: 1, revision: 2, final: true, stop: '', error: '', blocks: [{ index: 0, block: { type: 'text', text: '' } }] });
  stage.flush();
  assert.deepEqual(time(), { type: 'span', start: 1000, end: 3000 });
});

test('rewindow relocates a wait without dropping history, so a later queue update removes it', () => {
  const stage = createStage({ verify: true }), model = rowModel(), state = rootState('/tmp/window-waiting');
  const prompt = { id: 'later', text: 'Later', topic: A, attachments: [] };
  const user: WireItem = { kind: 'user', seq: 0, at: 1000, revision: 1, final: true, topic: A, text: 'Before', images: [], attachments: [] };
  const later = [{ ...user, topic: B, seq: 1 }, { ...user, topic: B, seq: 2 }];
  stage.apply({ ...state, queue: { steering: [prompt], followUp: [] } });
  stage.apply({ type: 'reset', epoch: 'waiting', items: [user, ...later], more: false });
  stage.flush(); applyRows(model, stage.reset());
  const rows = () => model.lists.get(A)?.rows.map(row => [row.key, row.seq]);
  assert.deepEqual(rows(), [['u0', 0], ['slater', 0]]);
  for (const record of stage.rewindow({ items: later, more: true })) applyRows(model, record);
  assert.deepEqual(rows(), [['u0', 0], ['slater', 1]]);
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
  assert.equal(stage.version, version);
  assert.equal(stage.reset().lists[0]?.from, 2);
  stage.apply({ type: 'patch', seq: 3, baseRevision: 1, revision: 2, final: true, stop: '', error: '',
    blocks: [{ index: 0, block: { ...tool, state: { type: 'done', error: true, result: { text: 'Failed', cut: 0, images: [] } } } }] });
  assert.equal(stage.flush().some(record => record.type === 'rows' && record.changes.some(change => change.rows.some(row => row.kind === 'run' && row.summary.failed))), true);
});

function livePair(t: TestContext, entries: readonly SessionEntry[], name: string) {
  const path = dir(t), topics = foldTopics(entries), seen = foldSeen(entries), ref = reference(), model = rowModel();
  const host = transcript({ dir: path, flushMs: 1, metrics: true, verifyRows: true, sessionEntryToContextMessages, topics: () => topics, topicSeenAt: topic => seenAt(seen, topics, topic) });
  t.after(() => host.close());
  const state = (turn?: RootState['turn']) => host.state({ ...stateIdle(path), ...topicSnapshot(topics), turn });
  state();
  host.rebuild(entries, name);
  state();
  const items = captureFeed(host, (raw): PageRecord => JSON.parse(raw), undefined, 'root');
  const rows = captureFeed({ open: host.openRows }, (raw): RowFeedRecord => JSON.parse(raw), undefined, 'root');
  t.after(() => { items.close(); rows.close(); });
  let itemBytes = 0, rowBytes = 0, count = 0;
  const drain = () => {
    for (const record of items.drain()) {
      ref.apply(record);
      if (record.type === 'reset') {
        itemBytes = Buffer.byteLength(json(record));
        ref.inbox(host.page(historyCoverage(record).base.covered, 'all', true).items);
        const ranges = record.items.filter(item => item.kind === 'work');
        const filing = host.filing(ranges.flatMap(item => Array.from({ length: item.through - item.seq + 1 }, (_v, i) => item.seq + i)));
        for (const item of ranges) for (let seq = item.seq + 1; seq <= item.through; seq++) {
          assert.equal(filing?.segments.get(seq) === filing?.segments.get(item.seq), true, `${name} range ${item.seq}..${item.through}: member ${seq} has another segment`);
        }
      }
    }
    for (const record of rows.drain()) {
      if (record.type === 'reset') rowBytes = Buffer.byteLength(json(record));
      reduceRecord(model, record);
    }
  };
  const compare = (label: string) => { drain(); count += ref.compare(model, `${name} ${label}`, undefined, host.filing); };
  const allHistory = () => {
    for (const { id } of topicList(topics)) {
      const scope: RowScope = { type: 'topic', topic: id }, key = rowScopeKey(scope);
      for (let list = model.lists.get(key); list?.more; list = model.lists.get(key)) {
        const before = list.from, until = list.rows.find(row => row.kind !== 'run')?.seq;
        const page = host.page(before, id), answer = host.rowsPage(scope, before, until);
        ref.page(scope, page, before); applyPage(model, answer);
        compare(`${id} before ${before} until ${until}`);
        if (answer.change.from >= before) break;
      }
    }
    ref.inbox(host.page(host.items().length, 'all', true).items);
    compare('Inbox');
  };
  return { host, topics, state, compare, allHistory, drain, accepted: ref.accepted, get itemBytes() { return itemBytes; }, get rowBytes() { return rowBytes; }, get count() { return count; } };
}

const assistant = (content: Extract<AgentMessage, { role: 'assistant' }>['content'], timestamp: number): Extract<AgentMessage, { role: 'assistant' }> => ({
  role: 'assistant', content, timestamp, stopReason: 'toolUse', api: 'openai-completions', provider: 'openai', model: 'test',
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});

test('a cursor from a released stage cannot resume another client’s stage', t => {
  const host = transcript({ dir: dir(t), flushMs: 1, sessionEntryToContextMessages });
  t.after(() => host.close());
  const scope: RowScope = { type: 'agent' };
  assert.throws(() => host.rowsPage(scope, 0), { data: { kind: 'stale' } });
  const first = captureFeed({ open: host.openRows }, (raw): RowFeedRecord => JSON.parse(raw));
  const reset = first.drain().find(record => record.type === 'reset');
  assert.ok(reset);
  first.close();
  assert.throws(() => host.rowsPage(scope, 0), { data: { kind: 'stale' } });
  host.message({ role: 'user', content: 'Arrived while disconnected', timestamp: 1000 }, 'end');
  const second = captureFeed({ open: host.openRows }, (raw): RowFeedRecord => JSON.parse(raw));
  t.after(second.close);
  const current = second.drain().find(record => record.type === 'reset');
  assert.ok(current && current.version > reset.version);
  const reconnect = captureFeed({ open: host.openRows }, (raw): RowFeedRecord => JSON.parse(raw), { epoch: reset.epoch, version: reset.version });
  t.after(reconnect.close);
  assert.deepEqual(reconnect.drain().map(record => record.type), ['reset']);
});

test('a transcript feeds both models through topic edits, paging and rewindow', t => {
  const entries: SessionEntry[] = [];
  let live: ReturnType<typeof livePair> | undefined;
  const append = (entry: Pick<Extract<SessionEntry, { type: 'custom' }>, 'type' | 'customType' | 'data'> | Pick<Extract<SessionEntry, { type: 'message' }>, 'type' | 'message'>) => {
    const next = { ...entry, id: (entries.length + 1).toString(16).padStart(8, '0'), parentId: entries.at(-1)?.id ?? null, timestamp: new Date(entries.length + 1).toISOString() };
    entries.push(next);
    if (live) { stepTopics(live.topics, next); live.host.appendEntry(next); }
  };
  const edit = (topic: string, change: object) => append({ type: 'custom', customType: TOPIC, data: { topic, change } });
  const user = (topic: string, at: number) => {
    append({ type: 'custom', customType: MESSAGE, data: { type: 'user', topic, at, index: 0 } });
    const message = { role: 'user' as const, content: 'Message ' + at, timestamp: at };
    append({ type: 'message', message });
  };
  edit(A, { type: 'made' }); edit(B, { type: 'made' });
  for (let i = 1; i < 145; i++) user(i % 4 === 0 ? B : A, i);
  const pair = live = livePair(t, entries, 'seeded history');
  pair.compare('reset'); pair.allHistory();
  const pick = seededPicker(21);
  for (let i = 145; i < 275; i++) {
    const topic = pick(4) ? A : B;
    if (i % 7 === 0) edit(topic, { type: 'name', name: `Renamed ${i}`, by: 'user' });
    else if (i % 13 === 0) append({ type: 'custom', customType: MESSAGE, data: { type: 'user', topic, at: 1 + pick(143), index: 0 } });
    else user(topic, i);
    pair.state(); pair.compare(`edit ${i}`);
  }
});

test('the program serves both feeds and resumes a current row cursor', async t => {
  const app = await realFixture(t, { replies: posted(A, 'Scripted post') });
  const control = new AbortController();
  t.after(() => control.abort());
  const open = async (cursor: { epoch: string; version: number } | null) => {
    const response = await fetch(rpcUrl(app.base, 'koa-events/feed', [null, cursor]),
      { signal: AbortSignal.any([control.signal, AbortSignal.timeout(6000)]) });
    assert.equal(response.status, 200);
    assert.ok(response.body);
    return sse<RowFeedRecord>(Readable.from(response.body));
  };
  const rows = await open(null), model = rowModel(), ref = reference();
  await rows.until(record => record.type === 'reset');
  const prompt = await app.call('prompt', { topic: A, text: 'Write a post', mode: 'prompt', attachments: [] });
  assert.equal(prompt.status, 200);
  await app.until(ofType('state', record => !record.turn && 'topics' in record && record.topics.some(topic => topic.id === A)));
  await rows.until(record => record.type === 'rows' && record.changes.some(change => change.rows.some(row => row.kind === 'text' && row.final && row.text === 'Scripted post')));
  const current = await open(null), reset = await current.until((record): record is Extract<RowRecord, { type: 'reset' }> => record.type === 'reset');
  const resumed = await open({ epoch: reset.epoch, version: reset.version });
  assert.deepEqual(await resumed.until(record => record.type === 'resume'), { type: 'resume', epoch: reset.epoch, version: reset.version });
  await rows.until(record => 'version' in record && record.version >= reset.version);
  const verify = pair('scripted program verification');
  for (const record of app.records()) { ref.apply(record); verify.step(record); }
  for (const record of rows.state.records) reduceRecord(model, record);
  ref.compare(model, 'scripted program');
  const page = await app.call('rows', { scope: { type: 'topic', topic: A }, before: reset.through + 1 });
  assert.equal(page.status, 200);
  assert.equal((await page.json()).epoch, reset.epoch);
});

const realDirectory = process.env.KOA_PARITY_SESSIONS;
test('copied sessions agree through history and an appended turn', { skip: !realDirectory }, async t => {
  if (!realDirectory) return;
  for (const file of readdirSync(realDirectory).filter(file => file.endsWith('.jsonl')).sort()) await t.test(file, t => {
    const entries = SessionManager.open(join(realDirectory, file)).getBranch();
    const pair = livePair(t, entries, file);
    let differences = 0;
    try { pair.compare('reset'); pair.allHistory(); }
    catch (error) { differences++; process.stdout.write(`${file}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}\n`); }
    const count = topicList(pair.topics).length, topic = firstTopic(pair.topics);
    const from = pair.host.items().length, at = Date.now();
    pair.state({ since: at, from, topics: topic ? [topic] : [] });
    const timings = pair.host.metrics?.rowTimes;
    if (timings) for (const set of Object.values(timings)) { set.count = 0; set.max = 0; set.samples.length = 0; }
    if (topic) {
      const post = assistant([{ type: 'toolCall', id: 'parity-post', name: 'post_message', arguments: { topic, message: 'First' } }], at);
      pair.host.message(post, 'start');
      for (let i = 1; i <= 400; i++) { pair.host.post('parity-post', topic, 'First' + ' chunk'.repeat(i), at); pair.drain(); }
      pair.host.message(post, 'end');
      pair.host.message({ role: 'toolResult', toolCallId: 'parity-post', toolName: 'post_message', content: [], isError: false, timestamp: at + 1 }, 'end');
    }
    for (let i = 0; i < 40; i++) {
      const id = 'parity-tool-' + i, call = assistant([{ type: 'toolCall', id, name: 'read', arguments: { path: '/tmp/parity' } }], at + 2 + i);
      pair.host.message(call, 'start'); pair.host.message(call, 'end');
      pair.host.message({ role: 'toolResult', toolCallId: id, toolName: 'read', content: [{ type: 'text', text: 'Result' }], isError: false, timestamp: at + 3 + i }, 'end'); pair.drain();
    }
    pair.state(); pair.drain();
    const metrics = Object.entries(timings ?? {}).map(([kind, bucket]) => {
      const samples = bucket.samples.map(sample => sample.ms).toSorted((a, b) => a - b);
      const percentile = (q: number) => samples[Math.max(0, Math.ceil(samples.length * q) - 1)]?.toFixed(3) ?? '-';
      const projected = new Set(bucket.samples.map(sample => sample.scopes));
      return `${kind} n=${bucket.count} p50=${percentile(.5)} p99=${percentile(.99)} max=${bucket.max.toFixed(3)} ms projected=${[...projected].sort((a,b) => a-b).join(',')}`;
    }).join('; ');
    try { pair.compare('appended turn'); }
    catch (error) { differences++; process.stdout.write(`${file}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}\n`); }
    process.stdout.write(`${file}: rows=${pair.count} differences=${differences} item=${pair.itemBytes} row=${pair.rowBytes} scopes=${count} acceptedInbox=${pair.accepted.inbox} acceptedFiling=${pair.accepted.filing} acceptedInboxScopes=${[...pair.accepted.inboxScopes].join(',') || '-'} ${metrics}\n`);
    assert.equal(differences, 0, 'See the first difference above');
  });
});
