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
import { through, type PageRecord, type Patch, type RowFeedRecord, type RowList, type RowRecord, type RowScope, type RowsPage, type RowsTop, type RootState, type State, type WireItem, type WireRow, type Work } from './koa-records.ts';
import type { items } from './koa-api.ts';
import type { RootSelection } from './records.ts';

type Snapshot = Extract<PageRecord, { type: 'reset' }>;
type Coverage = { covered: number; more: boolean; stopped?: number };
type HistoryScope = RootSelection | { type: 'agent' };
const scopeKey = (scope: HistoryScope) => scope.type === 'topic' ? 'topic:' + scope.topic : scope.type;
export type HistoryCoverage = { base: Coverage; byKey: Map<string, Coverage>; inboxLoaded: boolean };
export const historyCoverage = (snapshot?: Snapshot): HistoryCoverage => ({
  base: { covered: snapshot?.items.length ? snapshot.items.reduce((lowest, item) => Math.min(lowest, item.seq), Infinity) : 0, more: !!snapshot?.items.length && snapshot.more },
  byKey: new Map(), inboxLoaded: false,
});
export const coveredHistory = (coverage: HistoryCoverage, scope: HistoryScope): Coverage => coverage.byKey.get(scopeKey(scope)) ?? coverage.base;
export function extendHistory(coverage: HistoryCoverage, scope: HistoryScope, result: Awaited<ReturnType<typeof items>>, before: number) {
  coverage.byKey.set(scopeKey(scope), { covered: result.from, more: result.more, ...(result.more && result.from >= before ? { stopped: result.from } : {}) });
}
export function reopenHistory(coverage: HistoryCoverage, destination?: TopicId) {
  coverage.inboxLoaded = false;
  if (destination) coverage.byKey.delete('topic:' + destination);
}
import { canonicalItem, canonicalize, createStore, installStore, patchStore, putItem, retopic, sorted } from './row-store.ts';
import { createStage } from './row-stage.ts';
import { applyPage, applyRows, beginPage, createRowModel, threadRows, workOf, type RowModel } from './row-client.ts';
import { encodeRows, endRow, liveKey, rowCut, rowScopeKey, userRow, type ListKey } from './row-wire.ts';
import { parseTopicId, type TopicId } from './records.ts';
import { lastWorkTopic, project, type Done } from './rows.ts';
import { fileSegments, postTopic, type Filing } from './runs.ts';
import { stepsOf, workStep } from './steps.ts';
import { present } from './page/transcript/view.ts';
import { resolveMark } from './page/transcript/mark.ts';
import { movedTurn } from './testdata/row-harness.ts';
import { stateIdle } from './testdata/scenario-parts.ts';
import type { Scenarios } from './testdata/scenario.ts';
import { seededPicker } from './testdata/seeded-picker.ts';
import { trailingRows, trailingTopic, trailingOther } from './testdata/trailing.ts';

const rowModel = createRowModel;
const empty = { steering: [], followUp: [] };
const A = trailingTopic, B = trailingOther;
const rootState = (dir: string): RootState & { type: 'state' } => ({ ...stateIdle(dir), topics: [{ id: A, archived: false, colour: 0 }, { id: B, archived: false, colour: 1 }], first: A });
function reduceRecord(model: RowModel, record: RowFeedRecord) {
  switch (record.type) {
    case 'reset': case 'rows': case 'text': case 'threads': case 'work': case 'resume': applyRows(model, record); break;
  }
}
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

type Entry = Pick<Extract<SessionEntry, { type: 'custom' }>, 'type' | 'customType' | 'data'> | Pick<Extract<SessionEntry, { type: 'message' }>, 'type' | 'message'>;
function sessionEntry(entries: SessionEntry[], entry: Entry): SessionEntry {
  const at = entries.length + 1;
  const next = { ...entry, id: at.toString(16).padStart(8, '0'), parentId: entries.at(-1)?.id ?? null, timestamp: new Date(at).toISOString() };
  entries.push(next);
  return next;
}

function reference() {
  const store = createStore();
  let state: State | undefined, coverage = historyCoverage(), unread: Extract<PageRecord, { type: 'unread' }> | undefined;
  let sessionStart = false;
  let waiting = new Set<string>(), aliases = new Map<TopicId, TopicId>(), inbox: readonly WireItem[] = [];
  const accepted = { inbox: 0, inboxFiling: 0, inboxFull: 0, filing: 0, fullOwn: 0, fullOther: 0, fullWhole: 0, inboxScopes: new Set<string>() };
  let paged: RowScope | undefined;
  const loaded = new Set<ListKey>();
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
      case 'reset': {
        installStore(store, record.epoch, record.items);
        coverage = historyCoverage(record);
        let next = 0;
        sessionStart = !record.more && sorted(store).every(item => {
          if (item.seq !== next) return false;
          next = through(item) + 1;
          return true;
        });
        buffered.length = 0; waiting = new Set(); inbox = []; paged = undefined; loaded.clear();
        break;
      }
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
    apply, accepted, store,
    page(scope: RowScope, page: { epoch: string; from: number; more: boolean; items: WireItem[] }, before: number) {
      paged = scope; loaded.add(rowScopeKey(scope));
      extendHistory(coverage, scope, page, before);
      for (const item of page.items) accept(item);
      for (const record of buffered) if (record.type === 'item') accept(record.item); else patchStore(store, record);
    },
    inbox(items: WireItem[]) { inbox = items; },
    compare(model: RowModel, label: string, pending?: number, indexed?: (seqs: Iterable<number>) => Filing | undefined,
      full?: (scope: RowScope, from: number) => ReturnType<typeof encodeRows>, only?: TopicId) {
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
        if (only && (scope.type !== 'topic' || scope.topic !== only)) continue;
        const key = rowScopeKey(scope), covered = coveredHistory(coverage, scope).covered;
        const cards = state?.bash.filter((card): card is Done => card.phase === 'completed' && (scope.type === 'agent' || card.topic === scope.topic)) ?? [];
        const input = { ...base, scope, covered: scope.type === 'agent' ? 0 : covered, cards, first: scope.type === 'topic' && root?.first === scope.topic };
        const view = project(input);
        const encoded = encodeRows(view, store.annotations, covered), entry = model.scopes.get(key), list = entry?.list;
        const floor = coverage.base.covered;
        const window = items.filter(item => through(item) >= floor);
        const windowRows = full?.(scope, floor).rows ?? encodeRows(project({ ...input, items: window, covered: floor }), store.annotations, floor).rows;
        const cut = windowRows.find((_row, at) => rowCut(windowRows, at));
        const last = window.at(-1), end = last ? through(last) + 1 : floor;
        const from = loaded.has(key) ? covered : sessionStart ? 0 : cut?.seq ?? end;
        const published = (encoded: ReturnType<typeof encodeRows>) => {
          const rows = encoded.rows.flatMap(row => row.seq >= from ? [row]
            : row.kind === 'waiting' || row.kind === 'card' ? [{ ...row, seq: from }] : []);
          return { rows, live: rows.find(row => row.key === encoded.live)?.key };
        };
        const actual = (list?.rows ?? []).map(row => row.kind === 'waiting' || row.kind === 'card' ? { ...row, seq: Math.max(from, row.seq) } : row);
        const { rows: expected } = published(encoded);
        const currentLive = liveKey(model, scope);
        const liveMatches = (projection: ReturnType<typeof encodeRows>) => currentLive === projection.live || entry !== undefined
          && currentLive === undefined && !actual.some(row => row.seq < entry.owned && !endRow(row))
          && projection.rows.some(row => row.key === projection.live && row.seq < entry.owned);
        const beforeMatches = json(actual) === json(expected) && liveMatches(encoded);
        let filedMatches = false, fullMatches = false;
        if (!beforeMatches) {
          const filing = indexed?.(store.items.keys());
          const indexedView = filing ? encodeRows(project({ ...input, filing }), store.annotations, covered) : encoded;
          const other = published(indexedView);
          filedMatches = json(actual) === json(other.rows) && liveMatches(indexedView);
          if (full && paged) {
            const projection = full(scope, from), expected = published(projection);
            if (cut) {
              sameRows(actual.filter(row => row.seq < cut.seq), expected.rows.filter(row => row.seq < cut.seq), `${label} ${key} condition T leading`);
              sameRows(actual.filter(row => row.seq >= cut.seq), expected.rows.filter(row => row.seq >= cut.seq), `${label} ${key} condition T suffix`);
            } else sameRows(actual, expected.rows, `${label} ${key} condition T whole`);
            assert.ok(liveMatches(projection), `${label} ${key} condition T live: ${json(list?.live)} resolves ${currentLive ?? '-'}, expected ${projection.live ?? '-'}`);
            fullMatches = true;
            if (!cut) accepted.fullWhole++;
            if (rowScopeKey(paged) === key) accepted.fullOwn++; else accepted.fullOther++;
            if (filedMatches) accepted.filing++;
          } else {
            sameRows(actual, other.rows, `${label} ${key} from ${covered}`);
            assert.ok(liveMatches(indexedView), `${label} ${key} live: ${json(list?.live)} resolves ${currentLive ?? '-'}, expected ${indexedView.live ?? '-'}`);
            accepted.filing++;
          }
        }
        if (overlay !== store) {
          const projected = encodeRows(project({ ...input, items: sorted(overlay) }), overlay.annotations, covered), after = published(projected);
          if (json(actual) !== json(after.rows) || !liveMatches(projected)) {
            assert.equal(beforeMatches || filedMatches || fullMatches, true, `${label} ${key} differs with and without Inbox history, even with index filing`);
            if (beforeMatches) accepted.inbox++;
            else if (filedMatches) accepted.inboxFiling++;
            else accepted.inboxFull++;
            accepted.inboxScopes.add(key);
          }
        }
        const work = workOf(model, scope);
        const expectedWork = view.work;
        assert.equal(!!work, !!expectedWork, `${label} ${key} work presence`);
        assert.equal(work?.topic, expectedWork?.topic, `${label} ${key} work topic`);
        const steps = stepsOf(seq => store.items.get(seq), expectedWork?.steps ?? []).flatMap(step => {
          const item = store.items.get(step.source.seq);
          return item ? [workStep(step, item.revision)] : [];
        });
        assert.equal(json(work?.steps ?? []), json(steps), `${label} ${key} work`);
        count += expected.length;
      }
      if (root && !only) {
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
        assert.equal(workOf(model, { type: 'inbox' })?.topic, base.turn === undefined ? undefined : lastWorkTopic(items), `${label} Inbox work`);
      }
      return count;
    },
  };
}

type VectorStep = { record: RowRecord } | { top: RowsTop } | { page: { request: { scope: RowScope; before: number }; answer: RowsPage } };
type Vector = { name: string; steps: VectorStep[]; lists: RowList[][] };
function pair(name: string) {
  const ref = reference(), stage = createStage({ verify: true }), model = rowModel();
  const vector: Vector = { name, steps: [], lists: [] };
  const record = (value: RowRecord) => {
    applyRows(model, value);
    vector.steps.push({ record: value }); vector.lists.push([...model.scopes.values()].map(({ list }) => list));
  };
  return { vector, model, compare: ref.compare,
    step(value: PageRecord, pending?: number, inbox?: WireItem[]) {
      if (value.type !== 'reset' && value.type !== 'item' && value.type !== 'patch' && value.type !== 'unread' && value.type !== 'state') return;
      const moved = movedTurn(value, seq => ref.store.items.get(seq));
      const invalid = ref.apply(value);
      if (invalid) {
        assert.throws(() => stage.apply(value), new RegExp(`Row stage patch ${invalid}`));
        return invalid;
      }
      stage.apply(value);
      if (inbox) { ref.inbox(inbox); stage.threads(inbox); }
      const records = stage.flush(undefined, undefined, { moved });
      if (value.type === 'reset') record(stage.reset());
      if (value.type !== 'reset') for (const next of records) record(next);
      ref.compare(model, `${name} ${value.type}`, pending);
      return true;
    },
    history(request: { scope: RowScope; before: number }, window: { items: WireItem[]; from: number; more: boolean }) {
      const id = beginPage(model, { type: 'page', ...request });
      const { answer: page } = stage.page(request.scope, request.before, window);
      const answer = { epoch: stage.epoch, ...page };
      ref.page(request.scope, { epoch: stage.epoch, ...window }, request.before);
      applyPage(model, id, answer);
      vector.steps.push({ page: { request, answer } }); vector.lists.push([...model.scopes.values()].map(({ list }) => list));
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
  const snapshot = (items: WireItem[], more = false): Extract<PageRecord, { type: 'reset' }> => ({ type: 'reset', epoch: 'rows-vectors', items, more });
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
  const wide: WireItem = { kind: 'notify', seq: 4, revision: 1, final: true, at: 6000, level: 'warning', text: { text: 'Wide notice', cut: 0 } };
  add('wide notice after a folded post', [snapshot([user, work, post, tail]), { type: 'item', item: wide }]);
  assert.throws(() => applyRows(rowModel(), { type: 'rows', version: 1, through: 2, scopes: [],
    changes: [{ scope: { type: 'topic', topic: B }, from: 1, rows: [] }] }), /Row change has no list/);
  const moved = pair('retopic into a new list with history');
  moved.step({ ...state, topics: state.topics.filter(topic => topic.id === A) });
  moved.step(snapshot([report, post], true));
  moved.step(state);
  assert.deepEqual(moved.model.scopes.get(rowScopeKey({ type: 'topic', topic: B }))?.list,
    { scope: { type: 'topic', topic: B }, from: 3, more: true, rows: [], live: undefined });
  moved.step({ type: 'item', item: { kind: 'retopic', seq: 3, at: 4000, final: true, revision: 1, topic: B, ranges: [[2, 2]] } });
  moved.step({ ...state, topics: state.topics.filter(topic => topic.id === A), merged: [[B, A]] });
  assert.equal(moved.model.scopes.has(rowScopeKey({ type: 'topic', topic: B })), false);
  vectors.push(moved.vector);
  const paging = pair('history restates a run');
  paging.step(state);
  paging.step(snapshot([report, post, tail], true), undefined, [user, post]);
  vectors.push(paging.vector);
  const before = paging.model.scopes.get(A)?.list?.from; assert.ok(before);
  paging.history({ scope: { type: 'topic', topic: A }, before }, { items: [user, report, post, tail], from: 0, more: false });
  assert.equal(user.kind, 'user');
  const nextUser = { ...user, seq: 4, at: 4000 };
  const hidden = { ...user, seq: 2, at: 1700, topic: B };
  const boundaries = pair('history elapsed across a hidden input');
  boundaries.step(state);
  boundaries.step(snapshot([nextUser], true), undefined, [hidden]);
  vectors.push(boundaries.vector);
  const laterWork: Work = { ...report, seq: 3, through: 3, at: 2100, summary: { ...summary, span: { start: 2000, end: 2600 } } };
  boundaries.history({ scope: { type: 'topic', topic: A }, before: 4 }, { items: [report, hidden, laterWork, nextUser], from: 1, more: false });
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
  const stage = createStage({ verify: true }), model = rowModel(), scope: RowScope = { type: 'topic', topic: A };
  const leading: Vector = { name: 'top extends the run in a scope with no cut', steps: [], lists: [] };
  const record = (value: RowRecord) => {
    applyRows(model, value);
    leading.steps.push({ record: value }); leading.lists.push([...model.scopes.values()].map(({ list }) => list));
  };
  const digest = (seq: number): WireItem => ({ kind: 'digest', seq, at: seq + 10, revision: 1, final: true, source: 'compaction', lead: 'Digest' });
  const old = [{ ...user, seq: 0 }, digest(1)], current = { ...user, seq: 2, topic: B }, appended = digest(3);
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

test('a wide warning gives a no-cut first topic its cut without projection', () => {
  const stage = createStage({ verify: true });
  stage.apply({ ...rootState('/tmp/window-warning'), first: A });
  stage.apply({ type: 'reset', epoch: 'warning', more: true, items: [] });
  stage.flush();
  assert.deepEqual(stage.reset().lists.find(list => rowScopeKey(list.scope) === A)?.rows, []);
  stage.apply({ type: 'item', item: { kind: 'notify', seq: 1, at: 2, revision: 1, final: true, level: 'warning', text: { text: 'Warning', cut: 0 } } });
  stage.flush();
  const list = stage.reset().lists.find(list => rowScopeKey(list.scope) === A);
  assert.equal(list?.from, 1);
  assert.deepEqual(list.rows.map(row => row.key), ['n1']);
  assert.equal(stage.projectedScopes, 0);
});

test('a wide warning can join a leading run instead of opening a cut', () => {
  const stage = createStage({ verify: true });
  stage.apply({ ...rootState('/tmp/window-warning-run'), first: A });
  const work: WireItem = { kind: 'assistant', seq: 0, at: 1, revision: 1, final: true, stop: 'toolUse', error: '',
    blocks: [{ type: 'thinking', text: 'Work', started: 1, ended: 2 }] };
  stage.apply({ type: 'reset', epoch: 'warning-run', more: true, items: [work] });
  stage.flush();
  stage.apply({ type: 'item', item: { kind: 'notify', seq: 1, at: 3, revision: 1, final: true, level: 'warning', text: { text: 'Warning', cut: 0 } } });
  stage.flush();
  assert.deepEqual(stage.reset().lists.find(list => rowScopeKey(list.scope) === A)?.rows, []);
  assert.equal(stage.projectedScopes, 1);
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
  const digest: WireItem = { kind: 'digest', seq: 4, revision: 1, final: true, at: 4000, source: 'compaction', lead: 'Digest' };
  const stage = createStage({ verify: true });
  const items = [current, tail, hidden, digest];
  stage.apply({ ...rootState('/tmp/window-inbox'), first: B });
  stage.apply({ type: 'reset', epoch: 'inbox', items, more: true }); stage.threads([old]); stage.flush(() => fileSegments(items));
  const reset = stage.reset();
  assert.deepEqual(reset.lists.find(list => list.scope.type === 'topic' && list.scope.topic === A)?.rows, [], 'The joined page files the wide digest r4 into A');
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
    stage.apply({ type: 'item', item: { kind: 'notify', seq: at + 2, at: 4000, final: true, revision: 1, level: 'warning', text: { text: 'Wide', cut: 0 } } });
    stage.flush();
    const rows = stage.reset().lists.find(list => list.scope.type === 'topic' && list.scope.topic === A)?.rows ?? [];
    assert.deepEqual(rows.slice(0, 3).map(row => row.key), ['u' + (at - 3), 'r' + (at - 2), 't' + at + '.0']);
  }
});

test('a tail cut preserves prior topic membership for wide notices', () => {
  const stage = createStage({ verify: true }), state = rootState('/tmp/tail-membership');
  const [user] = trailingRows('only'); assert.equal(user.kind, 'user');
  const notice = (seq: number): WireItem => ({ kind: 'notify', seq, at: seq + 1000, revision: 1, final: true, level: 'warning', text: { text: 'Wide', cut: 0 } });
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

test('a leading digest opens history in an empty scope', () => {
  const stage = createStage({ verify: true }), state = rootState('/tmp/leading-digest');
  stage.apply(state); stage.apply({ type: 'reset', epoch: 'digest', items: [], more: true }); stage.flush();
  stage.apply({ type: 'item', item: { kind: 'digest', seq: 0, at: 1, revision: 1, final: true, source: 'compaction', lead: 'Digest' } });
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
  stage.apply({ type: 'item', item: { kind: 'digest', seq: 1, at: 1001, revision: 1, final: true, source: 'compaction', lead: 'Wide work' } });
  stage.apply({ type: 'item', item: { ...post, seq: 2, topic: B } });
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
  const live = () => { const model = rowModel(); applyRows(model, stage.reset()); return liveKey(model, { type: 'topic', topic: B }); };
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
  const stage = createStage({ verify: true }), model = rowModel(), state = rootState('/tmp/window-waiting');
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
  let itemBytes = 0, rowBytes = 0, count = 0, currentState: State | undefined;
  let history: { store: ReturnType<typeof createStore>; projections: Map<string, { from: number; result: ReturnType<typeof encodeRows> }> } | undefined;
  const drain = () => {
    for (const record of items.drain()) {
      if (record.type === 'reset' || record.type === 'item' || record.type === 'patch' || record.type === 'state') history = undefined;
      if (record.type === 'state') currentState = record;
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
      for (const { list, stale } of model.scopes.values()) {
        if (!stale) continue;
        const id = beginPage(model, { type: 'top', scope: list.scope });
        applyPage(model, id, host.rowsTop(list.scope));
      }
    }
  };
  const full = (scope: RowScope, from: number) => {
    if (!history) {
      const feed = captureFeed(host, (raw): PageRecord => JSON.parse(raw), { epoch: host.epoch, after: -1 }, 'root'), store = createStore(host.epoch);
      for (const record of feed.drain()) if (record.type === 'item') putItem(store, record.item);
      feed.close(); history = { store, projections: new Map() };
    }
    const key = rowScopeKey(scope), known = history.projections.get(key);
    if (known?.from === from) return known.result;
    const items = sorted(history.store).filter(item => item.seq >= from);
    const filing = host.filing(items.map(item => item.seq));
    const view = project({ items, filing, scope, covered: from, first: scope.type === 'topic' && scope.topic === firstTopic(topics),
      queue: currentState?.queue ?? empty, cards: currentState?.bash.filter((card): card is Done => card.phase === 'completed') ?? [],
      warnings: new Set(), line: undefined, turn: currentState?.turn?.from, job: false });
    const result = encodeRows(view, history.store.annotations, from);
    history.projections.set(key, { from, result });
    return result;
  };
  const compare = (label: string, only?: TopicId) => {
    drain();
    const timings = host.metrics?.rowTimes;
    const snapshot = timings && Object.values(timings).map(bucket => ({ ...bucket, samples: bucket.samples.slice() }));
    try { count += ref.compare(model, `${name} ${label}`, undefined, host.filing, full, only); }
    finally { if (timings && snapshot) Object.values(timings).forEach((bucket, i) => Object.assign(bucket, snapshot[i])); }
  };
  const allHistory = () => {
    for (const { id } of topicList(topics)) {
      const scope: RowScope = { type: 'topic', topic: id }, key = rowScopeKey(scope);
      for (let list = model.scopes.get(key)?.list; list?.more; list = model.scopes.get(key)?.list) {
        const before = list.from;
        const request = beginPage(model, { type: 'page', scope, before });
        const page = host.page(before, id), answer = host.rowsPage(scope, before);
        ref.page(scope, page, before); applyPage(model, request, answer);
        compare(`${id} before ${before}`);
        assert.equal(answer.more, page.more, `${name} ${id} history more`);
        assert.equal(answer.from, page.from, `${name} ${id} history start`);
        assert.ok(!answer.more || answer.from < before, `${name} ${id} history must advance`);
        if (!answer.more) {
          const final = model.scopes.get(key)?.list; assert.ok(final);
          sameRows(final.rows, full(scope, 0).rows, `${name} ${id} history complete`);
          break;
        }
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

test('a history answer replays a newer change to its newly loaded rows', () => {
  const scope: RowScope = { type: 'agent' }, model = rowModel();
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
    { waiting: new Set(), users: new Map() }, undefined);
  const before = view(), mark = { key: 'slater', seq: 0 };
  assert.deepEqual(resolveMark(before, mark, before), mark);
  stage.apply({ ...working, dialogs: [{ method: 'confirm', id: 'open', title: 'Continue', message: 'Continue?' }] });
  stage.flush().forEach(record => applyRows(model, record));
  assert.deepEqual(resolveMark(view(), mark, before), mark);
});

test('standalone compaction publishes the open work of the root', () => {
  const stage = createStage({ verify: true });
  const state = rootState('/tmp/standalone-compaction');
  const user: WireItem = { kind: 'user', seq: 0, at: 1, revision: 1, final: true, topic: A, text: 'Compact', images: [], attachments: [] };
  const command: WireItem = { kind: 'command', seq: 1, at: 1234, revision: 1, final: false,
    result: { type: 'compaction', state: { type: 'running' } } };
  stage.apply({ ...state, compaction: 'running', turn: { since: 1234, from: 1, topics: [] } });
  stage.apply({ type: 'reset', epoch: 'standalone', items: [user, command], more: false });
  stage.flush();
  const reset = stage.reset(), scope = { type: 'session' } as const;
  assert.deepEqual(reset.work.flatMap(work => work.steps.map(step => [work.scope, step.name, step.revision])), [[scope, 'compacting', 1]]);
  const detail = stage.workDetails(scope, ['1:item']);
  assert.deepEqual([detail?.version, detail?.steps[0]?.source], [reset.version, { kind: 'item', seq: 1 }]);
  assert.equal(stage.workDetails(scope, ['unknown']), undefined);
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
  const digest: WireItem = { kind: 'digest', seq: 1, at: 1, revision: 1, final: true, source: 'compaction', lead: 'Work' };
  const text: WireRow = { key: 't2.0', kind: 'text', seq: 2, item: 2, index: 0, at: 2, text: 'Owned', first: true, final: false, counted: true, annotations: [] };
  for (const [item, kind] of [[work, 'step'], [digest, 'ref']] as const) {
    const model = rowModel();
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
  const digest = (seq: number): WireItem => ({ kind: 'digest', seq, at: seq, revision: 1, final: true, source: 'compaction', lead: 'Digest' });
  const old = [user(0, A), digest(1)];
  for (const [label, input, sealed, expected] of [['hidden', user(2, B), undefined, undefined], ['sealed', user(2, B), digest(3), undefined],
    ['past', undefined, undefined, undefined], ['own', user(2, A), undefined, undefined]] as const) {
    const stage = createStage({ verify: true }), model = rowModel();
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

test('a topic history projection keeps hidden input boundaries from the full transcript', t => {
  const entries: SessionEntry[] = [];
  const append = (entry: Entry) => sessionEntry(entries, entry);
  const user = (topic: TopicId, at: number) => {
    append({ type: 'custom', customType: MESSAGE, data: { type: 'user', topic, at, index: 0 } });
    append({ type: 'message', message: { role: 'user', content: 'Input', timestamp: at } });
  };
  const report = (at: number) => append({ type: 'message', message: { role: 'custom', customType: 'koa.notice', content: 'Work', display: true, timestamp: at,
    details: { agent: { name: 'child' }, body: 'Work', topic: A, inbound: { form: 'report', relation: 'child' } } } });
  for (const topic of [A, B]) append({ type: 'custom', customType: TOPIC, data: { topic, change: { type: 'made' } } });
  user(A, 1); report(10); user(B, 40); report(100);
  const { host } = livePair(t, entries, 'hidden history input');
  const scope: RowScope = { type: 'topic', topic: A }, before = host.items().length;
  const all = host.page(before, 'all').items, filing = host.filing(all.map(item => item.seq));
  const input = { items: all, filing, scope, first: true, covered: 0, queue: empty, cards: [], warnings: new Set<number>(), line: undefined, turn: undefined, job: false };
  const expected = encodeRows(project(input), new Map(), 0).rows.find(row => row.kind === 'run');
  assert.ok(expected);
  assert.deepEqual(expected.summary.time, { type: 'elapsed', ms: 0 });
  const answer = host.rowsPage(scope, before);
  assert.deepEqual(answer.change.rows.find(row => row.kind === 'run')?.summary.time, expected.summary.time, 'the scoped history run must use the full transcript’s elapsed union');
});

test('a real history answer preserves a waiting prompt in a no-cut topic', t => {
  const entries: SessionEntry[] = [], path = dir(t);
  const push = (entry: Entry) => sessionEntry(entries, entry);
  for (const topic of [A, B]) push({ type: 'custom', customType: TOPIC, data: { topic, change: { type: 'made' } } });
  for (let at = 1; at <= 130; at++) {
    push({ type: 'custom', customType: MESSAGE, data: { type: 'user', topic: at === 1 ? A : B, at, index: 0 } });
    push({ type: 'message', message: { role: 'user', content: 'Input', timestamp: at } });
  }
  const topics = foldTopics(entries), host = transcript({ dir: path, flushMs: 1, sessionEntryToContextMessages, topics: () => topics });
  t.after(() => host.close());
  host.rebuild(entries, 'wait-page');
  host.state({ ...stateIdle(path), ...topicSnapshot(topics), queue: { steering: [], followUp: [{ id: 'later', text: 'Later', topic: A, attachments: [] }] } });
  const stream = captureFeed({ open: host.openRows }, (raw): RowFeedRecord => JSON.parse(raw)); t.after(stream.close);
  const model = rowModel(), scope: RowScope = { type: 'topic', topic: A };
  for (const event of stream.drain()) reduceRecord(model, event);
  const list = model.scopes.get(A)?.list; assert.ok(list);
  assert.deepEqual(list.rows.map(row => row.key), ['slater']);
  applyPage(model, beginPage(model, { type: 'page', scope, before: list.from }), host.rowsPage(scope, list.from));
  assert.deepEqual(model.scopes.get(A)?.list?.rows.map(row => row.key), ['u0', 'slater']);
});

test('a move below loaded history corrects its source, or reopens it after rewindow when no suffix remains', t => {
  const C = parseTopicId('cccccccc'); assert.ok(C);
  const path = dir(t), entries: SessionEntry[] = [], topics = foldTopics([]);
  const host = transcript({ dir: path, flushMs: 1, metrics: true, sessionEntryToContextMessages, topics: () => topics, verifyRows: true });
  t.after(() => host.close());
  const add = (entry: Entry) => {
    const next = sessionEntry(entries, entry); stepTopics(topics, next);
    return next;
  };
  const assign = (topic: TopicId, at: number) => add({ type: 'custom', customType: MESSAGE, data: { type: 'user', topic, at, index: 0 } });
  const users = new Map<number, TopicId>();
  const addUser = (topic: TopicId, seq: number, live = false) => {
    const at = seq + 1;
    users.set(live ? host.items().length : seq, topic); assign(topic, at);
    const entry = add({ type: 'message', message: { role: 'user', content: 'Message ' + seq, timestamp: at } });
    if (live) host.appendEntry(entry);
  };
  for (const topic of [A, B, C]) add({ type: 'custom', customType: TOPIC, data: { topic, change: { type: 'made' } } });
  for (let seq = 0; seq < 130; seq++) addUser(seq === 2 ? C : seq % 7 === 0 ? B : A, seq);
  host.rebuild(entries, 'moves'); host.state({ ...stateIdle(path), ...topicSnapshot(topics) });
  const stream = captureFeed({ open: host.openRows }, (raw): RowFeedRecord => JSON.parse(raw));
  t.after(stream.close);
  const model = rowModel(), drain = () => {
    const records = stream.drain();
    for (const record of records) reduceRecord(model, record);
    return records.flatMap(record => record.type === 'rows' && record.moved ? [record.moved] : []);
  };
  drain();
  const initial = model.scopes.get(A)?.list?.from; assert.ok(initial && initial > 2);
  for (const topic of [A, B, C]) {
    const scope = { type: 'topic' as const, topic };
    for (let list = model.scopes.get(topic)?.list; list?.more; list = model.scopes.get(topic)?.list) {
      const id = beginPage(model, { type: 'page', scope, before: list.from });
      const answer = host.rowsPage(scope, list.from); applyPage(model, id, answer);
      if (answer.from >= list.from) break;
    }
  }
  const keys = (topic: TopicId, from = 0) => [...users].filter(([seq, owner]) => seq >= from && owner === topic).map(([seq]) => 'u' + seq);
  const actual = (topic: TopicId) => model.scopes.get(topic)?.list?.rows.map(row => row.key);
  for (const topic of [A, B, C]) assert.deepEqual(actual(topic), keys(topic));
  host.retopic(129, B, () => { assign(B, 130); }); users.set(129, B);
  assert.deepEqual(drain(), [{ from: A, to: B, seq: 129 }]);
  host.retopic(3, B, () => { assign(B, 4); }); users.set(3, B);
  assert.deepEqual(drain(), [{ from: A, to: B, seq: 3 }]);
  assert.deepEqual(actual(A), keys(A));
  assert.deepEqual(actual(B), keys(B, initial));
  assert.deepEqual(host.metrics?.rowMoves, { corrected: 1, reopened: 0 });
  for (let seq = 130; seq < 250; seq++) { addUser(B, seq, true); host.page(seq, 'all'); drain(); }
  const later = captureFeed({ open: host.openRows }, (raw): RowFeedRecord => JSON.parse(raw));
  const fresh = later.drain().find(record => record.type === 'reset'); later.close();
  const floor = fresh?.lists.find(list => list.scope.type === 'topic' && list.scope.topic === A)?.from;
  assert.ok(floor && floor > initial);
  host.retopic(2, B, () => { assign(B, 3); }); users.set(2, B); drain();
  assert.deepEqual(actual(C), []);
  const bFloor = fresh?.lists.find(list => list.scope.type === 'topic' && list.scope.topic === B)?.from;
  assert.ok(bFloor);
  assert.deepEqual(actual(B), keys(B, bFloor));
  assert.deepEqual(host.metrics?.rowMoves, { corrected: 1, reopened: 1 });
  t.diagnostic('bounded old moves: corrected=1 reopened=1');
  add({ type: 'custom', customType: TOPIC, data: { topic: B, change: { type: 'merge', into: A } } });
  host.state({ ...stateIdle(path), ...topicSnapshot(topics) }); drain();
  assert.equal(model.scopes.has(B), false);
  assert.equal(model.scopes.get(A)?.list?.from, bFloor);
  assert.deepEqual(actual(A), [...users.keys()].filter(seq => seq >= bFloor).map(seq => 'u' + seq));
});

test('moving an old closing post reopens the third topic in its folded segment', t => {
  const C = parseTopicId('cccccccc'); assert.ok(C);
  const entries: SessionEntry[] = [], path = dir(t);
  const add = (entry: Entry) => sessionEntry(entries, entry);
  for (const topic of [A, B, C]) add({ type: 'custom', customType: TOPIC, data: { topic, change: { type: 'made' } } });
  const topics = foldTopics(entries), host = transcript({ dir: path, flushMs: 1, sessionEntryToContextMessages, topics: () => topics }); t.after(() => host.close());
  host.rebuild(entries, 'third-topic'); host.state({ ...stateIdle(path), ...topicSnapshot(topics) });
  host.message(assistant([{ type: 'thinking', thinking: 'Before' }], 2), 'end');
  for (const [index, topic] of [A, C].entries()) {
    const call = 'post-' + index, at = index + 10;
    stepTopics(topics, add({ type: 'custom', customType: MESSAGE, data: { type: 'post', call, topic, at } }));
    host.post(call, topic, 'Post ' + index, at);
  }
  host.message({ ...assistant([{ type: 'thinking', thinking: 'Done' }], 20), stopReason: 'stop' }, 'end');
  for (let at = 21; at < 155; at++) {
    stepTopics(topics, add({ type: 'custom', customType: MESSAGE, data: { type: 'user', topic: C, at, index: 0 } }));
    host.message({ role: 'user', content: 'Input', timestamp: at }, 'end');
  }
  host.state({ ...stateIdle(path), ...topicSnapshot(topics) });
  const stream = captureFeed({ open: host.openRows }, (raw): RowFeedRecord => JSON.parse(raw)); t.after(stream.close);
  const post = host.items().find(item => item.kind === 'assistant' && item.post?.call === 'post-0'); assert.ok(post);
  const initial = stream.drain().find(event => event.type === 'reset');
  assert.ok(initial?.lists.some(list => rowScopeKey(list.scope) === C && list.from > post.seq), json({ seq: post.seq, lists: initial?.lists.map(list => [rowScopeKey(list.scope), list.from, list.rows.length]), items: host.items().length }));
  assert.ok([...host.filing(host.items().map(item => item.seq))?.folded ?? []].some(segment => segment.end.type === 'posts' && segment.end.messages.map(edge => edge.topic).join() === [A, C].join()));
  const model = rowModel(), scope = { type: 'topic', topic: C } as const;
  assert.ok(initial); applyRows(model, initial);
  const before = model.scopes.get(C)?.list.from; assert.notEqual(before, undefined);
  if (before === undefined) throw Error('Missing list for third topic');
  const page = { type: 'page', scope, before } as const;
  applyPage(model, beginPage(model, page), host.rowsPage(scope, before));
  assert.ok(model.scopes.get(C)?.list.rows.some(row => row.seq < before));
  const pending = beginPage(model, page);
  host.retopic(post.seq, B, () => stepTopics(topics, add({ type: 'custom', customType: MESSAGE, data: { type: 'post', call: 'post-0', topic: B, at: 10 } })));
  const records = stream.drain();
  records.forEach(record => reduceRecord(model, record));
  const reopened = records.flatMap(event => event.type === 'rows' ? event.scopes.flatMap(entry => entry.history.type === 'reopen' ? [rowScopeKey(entry.scope)] : []) : []);
  assert.ok(reopened.includes(C), 'the third topic must reopen');
  assert.equal(model.scopes.get(C)?.list.from, before);
  assert.equal(model.scopes.get(C)?.list.rows.some(row => row.seq < before), false);
  assert.equal(applyPage(model, pending, host.rowsPage(scope, before)), false);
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

test('a late result below the stage floor reopens that scope and cancels its pending page', t => {
  const host = transcript({ dir: dir(t), flushMs: 1, sessionEntryToContextMessages, verifyRows: true });
  t.after(() => host.close());
  const scope: RowScope = { type: 'agent' };
  host.message(assistant([{ type: 'toolCall', id: 'old', name: 'read', arguments: { path: '/tmp/old' } }], 1), 'start');
  for (let at = 2; at <= 105; at++) host.message({ role: 'user', content: 'Message ' + at, timestamp: at }, 'end');
  const stream = captureFeed({ open: host.openRows }, (raw): RowFeedRecord => JSON.parse(raw));
  t.after(stream.close);
  const model = rowModel();
  for (const record of stream.drain()) reduceRecord(model, record);
  const floor = model.scopes.get('agent')?.list?.from;
  assert.ok(floor && floor > 0);
  applyPage(model, beginPage(model, { type: 'page', scope, before: floor }), host.rowsPage(scope, floor));
  assert.equal(model.scopes.get('agent')?.list?.from, 0);
  const id = beginPage(model, { type: 'page', scope, before: 0 });
  const pending = host.rowsPage(scope, 0);
  host.toolDone('old', [{ type: 'text', text: 'Late result' }], false, 200);
  const records = stream.drain();
  assert.deepEqual(records.flatMap(record => record.type === 'rows' ? record.scopes.filter(entry => entry.history.type === 'reopen') : []), [{ scope, history: { type: 'reopen', from: floor, more: true } }]);
  for (const record of records) reduceRecord(model, record);
  applyPage(model, id, pending);
  assert.equal([...model.scopes.values()].filter(scope => scope.pending).length, 0);
  assert.equal(model.scopes.get('agent')?.list?.from, floor);
  const reference = host.page(host.items().length);
  const view = project({ items: reference.items, scope, first: false, covered: 0, queue: empty, cards: [], warnings: new Set(), line: undefined, turn: undefined, job: false });
  sameRows(model.scopes.get('agent')?.list?.rows ?? [], encodeRows(view, new Map(), floor).rows, 'late result intersection at the stage floor');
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
  const append = (entry: Entry) => {
    const next = sessionEntry(entries, entry);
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
  const page = await app.call('rows', { type: 'page', scope: { type: 'topic', topic: A }, before: reset.through + 1 });
  assert.equal(page.status, 200);
  assert.equal((await page.json()).epoch, reset.epoch);
});

const scopeTimings = (scopes: NonNullable<NonNullable<ReturnType<typeof transcript>['metrics']>['rowTimes']>['changed']['maxScopes']) => scopes.toSorted((a, b) => b.ms - a.ms)
  .map(({ scope, rows, ms, cut }) => `${rowScopeKey(scope)}:${rows}:${ms.toFixed(3)}:${cut ?? 'full'}`).join(' ');

const realDirectory = process.env.KOA_PARITY_SESSIONS;
test('copied sessions agree through history and an appended turn', { skip: !realDirectory }, async t => {
  if (!realDirectory) return;
  for (const file of readdirSync(realDirectory).filter(file => file.endsWith('.jsonl')).sort()) await t.test(file, t => {
    const entries = SessionManager.open(join(realDirectory, file)).getBranch();
    const pair = livePair(t, entries, file);
    let differences = 0;
    const compare = (label: string, only?: TopicId) => {
      if (differences) return;
      try { pair.compare(label, only); }
      catch (error) { differences++; process.stdout.write(`${file}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}\n`); }
    };
    try { pair.compare('reset'); pair.allHistory(); }
    catch (error) { differences++; process.stdout.write(`${file}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}\n`); }
    const count = topicList(pair.topics).length, topic = firstTopic(pair.topics);
    const from = pair.host.items().length, at = Date.now();
    pair.state({ since: at, from, topics: topic ? [topic] : [] });
    compare('turn start');
    const timings = pair.host.metrics?.rowTimes;
    if (timings) for (const set of Object.values(timings)) { set.count = 0; set.max = 0; set.samples.length = 0; set.maxScopes = []; }
    if (topic) {
      const post = assistant([{ type: 'toolCall', id: 'parity-post', name: 'post_message', arguments: { topic, message: 'First' } }], at);
      pair.host.message(post, 'start'); compare('post start');
      for (let i = 1; i <= 400; i++) { pair.host.post('parity-post', topic, 'First' + ' chunk'.repeat(i), at); pair.drain(); compare('post chunk ' + i, topic); }
      pair.host.message(post, 'end');
      pair.host.message({ role: 'toolResult', toolCallId: 'parity-post', toolName: 'post_message', content: [], isError: false, timestamp: at + 1 }, 'end');
      compare('post end');
    }
    for (let i = 0; i < 40; i++) {
      const id = 'parity-tool-' + i, call = assistant([{ type: 'toolCall', id, name: 'read', arguments: { path: '/tmp/parity' } }], at + 2 + i);
      pair.host.message(call, 'start'); pair.host.message(call, 'end');
      pair.host.message({ role: 'toolResult', toolCallId: id, toolName: 'read', content: [{ type: 'text', text: 'Result' }], isError: false, timestamp: at + 3 + i }, 'end'); pair.drain(); compare('tool ' + i);
    }
    const peakBeforeIdle = timings?.changed.max;
    pair.state(); pair.drain();
    if (timings && count > 1) process.stdout.write(`${file}: changed peak before idle=${peakBeforeIdle?.toFixed(3)} after idle=${timings.changed.max.toFixed(3)} ms\n`);
    const metrics = Object.entries(timings ?? {}).map(([kind, bucket]) => {
      const samples = bucket.samples.map(sample => sample.ms).toSorted((a, b) => a - b);
      const percentile = (q: number) => samples[Math.max(0, Math.ceil(samples.length * q) - 1)]?.toFixed(3) ?? '-';
      const projected = new Set(bucket.samples.map(sample => sample.scopes));
      return `${kind} n=${bucket.count} p50=${percentile(.5)} p99=${percentile(.99)} max=${bucket.max.toFixed(3)} ms projected=${[...projected].sort((a,b) => a-b).join(',')}`;
    }).join('; ');
    if (timings && timings.changed.max > 8) process.stdout.write(`${file}: slow projections ${scopeTimings(timings.changed.maxScopes)}\n`);
    try { pair.compare('appended turn'); }
    catch (error) { differences++; process.stdout.write(`${file}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}\n`); }
    process.stdout.write(`${file}: rows=${pair.count} differences=${differences} item=${pair.itemBytes} row=${pair.rowBytes} scopes=${count} correctedMoves=${pair.host.metrics?.rowMoves?.corrected ?? 0} reopenedMoves=${pair.host.metrics?.rowMoves?.reopened ?? 0} acceptedInbox=${pair.accepted.inbox} acceptedInboxFiling=${pair.accepted.inboxFiling} acceptedInboxT=${pair.accepted.inboxFull} acceptedFiling=${pair.accepted.filing} acceptedTOwn=${pair.accepted.fullOwn} acceptedTOther=${pair.accepted.fullOther} acceptedTWhole=${pair.accepted.fullWhole} acceptedInboxScopes=${[...pair.accepted.inboxScopes].join(',') || '-'} ${metrics}\n`);
    if (timings && count > 1) {
      timings.changed.max = 0; timings.changed.maxScopes = [];
      pair.host.notify('Wide warning', 'warning'); pair.drain();
      process.stdout.write(`${file}: wide warning ms=${timings.changed.max.toFixed(3)} projections ${scopeTimings(timings.changed.maxScopes)}\n`);
      pair.compare('wide warning');
    }
    assert.equal(differences, 0, 'See the first difference above');
  });
});
