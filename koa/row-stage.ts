import { lowerBound } from './seq-index.ts';
import { through, type PageRecord, type MovedTurn, type RowChange, type RowList, type RowLive, type RowRecord, type RowScope, type RowWorkScope, type ScopeHistory, type RowsPage, type RowWork, type RootState, type State, type Thread, type WireItem, type WireRow, type WorkStep } from './koa-records.ts';
import type { TopicId } from './records.ts';
import { type ItemPatch, canonicalItem, canonicalize, createStore, installStore, patchStore, putItem, retopic, sorted } from './row-store.ts';
import { appendText, encodeRows, endRow, highestSource, noticeRow, rowCut, rowScopeKey, textRows, userRow, waitingRow, type ListKey, type RowCache } from './row-wire.ts';
import { lastWorkTopic, movingItem, noticeKey, project, queuedRows, textKey, threadCandidates, type Done } from './rows.ts';
import { filedPlacement, fileSegments, filingRole, firstRunPart, openWork, postTopic, runParts, topicMembership, visibleText, type Filing, type Open, type Segment } from './runs.ts';
import { sourceKey } from './row-wire.ts';
import { workOf } from './row-client.ts';
import { stepsOf, workStep } from './steps.ts';

type StageState = Pick<State, 'queue' | 'bash'> & Partial<Pick<RootState, 'topics' | 'first'>> & { turn?: { from: number; topics: TopicId[] } };
export type StageInput = Extract<PageRecord, { type: 'unread' | 'state' }>
  | { type: 'reset'; epoch: string; more: boolean; items: WireItem[] }
  | { type: 'item'; item: WireItem }
  | ItemPatch;
type Window = { items: readonly WireItem[]; more: boolean };
type PageWindow = Window & { from: number; filing?: Filing };
type LiveKeys = { idle?: string; busy?: string };
type Past = (scope: RowScope, before: number) => number | undefined;
const emptyQueue: State['queue'] = { steering: [], followUp: [] };
const base = { queue: emptyQueue, cards: [], turn: undefined, line: undefined, warnings: new Set<number>(), job: false };

const itemTopic = (item: WireItem | undefined) => item && 'topic' in item ? item.topic : undefined;

function change(old: RowList | undefined, next: RowList, cache: RowCache = new Map(), start = 0): RowChange | undefined {
  if (!old) return { scope: next.scope, from: next.from, rows: next.rows, live: next.live };
  const previous = old.rows, current = next.rows;
  let first = start, oldEnd = previous.length, end = current.length;
  const json = (row: WireRow) => {
    const cached = cache.get(row.key);
    return cached?.row === row ? (cached.json ??= JSON.stringify(row)) : JSON.stringify(row);
  };
  const same = (a: WireRow, b: WireRow) => a === b || json(a) === json(b);
  while (first < oldEnd && first < end && same(previous[first], current[first])) first++;
  if (first === oldEnd && first === end) {
    if (!sameLive(old.live, next.live)) return { scope: next.scope, from: next.from, to: next.from, rows: [], live: next.live };
    return;
  }
  while (oldEnd > first && end > first && same(previous[oldEnd - 1], current[end - 1])) { oldEnd--; end--; }
  const from = Math.min(previous[first]?.seq ?? Infinity, current[first]?.seq ?? Infinity);
  while (first > 0 && current[first - 1]?.seq === from) first--;
  while (end < current.length && (current[end].seq === current[end - 1]?.seq || current[end].seq === previous[oldEnd - 1]?.seq)) end++;
  return { scope: next.scope, from, to: current[end]?.seq, rows: current.slice(first, end), live: next.live };
}

function sameLive(a: RowLive | undefined, b: RowLive | undefined): boolean {
  return a?.row === b?.row && a?.history.length === b?.history.length && (a?.history.every((seq, i) => seq === b?.history[i]) ?? true);
}

function owned(list: Omit<RowList, 'live'> & { live?: string }, end: number, sessionStart: boolean): RowList {
  if (sessionStart) return { ...list, from: 0, live: list.live === undefined ? undefined : { row: list.live, history: [] } };
  const cut = list.rows.findIndex((_row, index, rows) => rowCut(rows, index));
  const from = cut < 0 ? end : list.rows[cut].seq;
  const rows = cut < 0 ? list.rows.flatMap(row => endRow(row, from) ?? []) : list.rows.slice(cut);
  return { ...list, from, more: list.more || (cut < 0 ? list.rows.length > rows.length : cut > 0), rows, live: list.live && rows.some(row => row.key === list.live) ? { row: list.live, history: [] } : undefined };
}

const filingKind = (item: WireItem) => {
  const role = filingRole(item);
  return role.type === 'work' && role.terminal ? 'terminal' : role.type;
};

const runOnly = (item: WireItem) => item.kind === 'digest' || item.kind === 'work' && item.role !== 'mixed'
  || item.kind === 'assistant' && !item.error && !item.blocks.some(visibleText);

function commonPageTail(delta: RowChange | undefined, rows: readonly WireRow[]): boolean {
  return rows.some(row => (!delta || delta.to !== undefined && row.seq >= delta.to) && (row.kind === 'user' || row.kind === 'text'));
}

export function createStage({ verify = false, startVersion = 0, measure = false }: { verify?: boolean; startVersion?: number; measure?: boolean } = {}) {
  const store = createStore();
  const lists = new Map<ListKey, { list: RowList; cache: RowCache; leading: boolean; live: LiveKeys; tail?: number; work?: WorkEntry }>();
  let lastWorkScopes = new Set<ListKey>(), workDirty = false, aliasRevision = 0;
  type Fact = { scope: ReturnType<typeof topicMembership>; at: number; stamp: string; open: number };
  let facts = new Map<number, Fact>(), projectedState: StageState | undefined;
  let currentInboxWork: RowWork | undefined;
  type WorkEntry = { value: RowWork; stamp: string; sources: Open['steps'] };
  let sessionWork: WorkEntry | undefined;
  const corrections: RowChange[] = [], reopened = new Set<ListKey>();
  type TextSlot = { type: 'list'; key: ListKey; index: number } | { type: 'thread'; index: number; thread: number };
  const texts = new Map<string, TextSlot[]>();
  let state: StageState = { queue: emptyQueue, bash: [] }, version = startVersion, projectedThrough = -1, more = false, dirty = true;
  let aliases: ReadonlyMap<TopicId, TopicId> = new Map();
  let unread: Extract<PageRecord, { type: 'unread' }> | undefined;
  let candidates: readonly WireItem[] | undefined, threads: Thread[] = [];
  let inputsChanged = true, baseline = new Map<number, { open: boolean; filing: ReturnType<typeof filingKind>; runOnly: boolean; moving: boolean }>(), lastOpen = false;
  let projectedScopes = 0, verifyMs = 0, nextWork: Filing['nextWork'];
  let scopeTimes: { scope: RowScope; ms: number; rows: number; cut?: number }[] = [];
  let suffixes: { item: number; key: string; suffix: string }[] = [], threadsDirty = true;
  const floor = () => store.floor ?? 0;
  let sessionStart = false;
  const handedOff = new Set<string>();
  const handoff = (item: WireItem) => {
    if (item.kind !== 'bash') return;
    const card = state.bash.find(card => card.phase === 'completed' && !handedOff.has(card.id)
      && card.sendId === item.sendId && (item.sendId !== undefined || card.started <= item.at && card.command === item.command));
    if (card) handedOff.add(card.id);
  };
  const install = (epoch: string, window: Window) => {
    installStore(store, epoch, window.items);
    more = store.floor !== undefined && window.more;
    if (window.more || floor() !== 0) sessionStart = false;
    else {
      const items = sorted(store);
      sessionStart = items.every((item, at) => item.seq === (at ? through(items[at - 1]) + 1 : 0));
    }
  };
  const apply = (record: StageInput) => {
    switch (record.type) {
      case 'reset':
        if (record.epoch !== store.epoch) { version = startVersion; projectedThrough = -1; }
        install(record.epoch, record);
        handedOff.clear();
        if (state.bash.some(card => card.phase === 'completed')) for (const item of record.items) handoff(item);
        lists.clear(); facts.clear(); lastWorkScopes.clear(); projectedState = undefined; corrections.length = 0; reopened.clear(); currentInboxWork = undefined; sessionWork = undefined; texts.clear(); threads = []; candidates = undefined; suffixes = []; dirty = true; threadsDirty = true; inputsChanged = true;
        break;
      case 'item':
        if (through(record.item) < floor() && !store.items.has(record.item.seq)) break;
        if (record.item.seq > projectedThrough && !store.items.has(record.item.seq)) handoff(record.item);
        putItem(store, canonicalItem(record.item, aliases));
        if (record.item.kind === 'retopic') retopic(store, record.item);
        dirty = true;
        break;
      case 'patch': {
        if (record.seq < floor() && !store.items.has(record.seq)) break;
        const shape = store.shape, result = patchStore(store, record);
        if (result.type === 'stale') break;
        if (result.type !== 'applied') throw Error('Row stage patch ' + result.type + ' at ' + record.seq);
        const item = result.item;
        if (store.shape === shape && item.kind === 'assistant' && record.blocks.length && record.blocks.every(c => 'suffix' in c && visibleText(item.blocks[c.index]))) {
          for (const c of record.blocks) if ('suffix' in c) suffixes.push({ item: record.seq, key: textKey(record.seq, c.index), suffix: c.suffix });
        } else dirty = true;
        break;
      }
      case 'unread': unread = record; threadsDirty = true; inputsChanged = true; break;
      case 'state': {
        for (const id of handedOff) if (!record.bash.some(card => card.id === id)) handedOff.delete(id);
        const next: StageState = { queue: record.queue, bash: record.bash,
          turn: record.turn && { from: record.turn.from, topics: 'topics' in record ? record.turn.topics : [] },
          ...('topics' in record && { topics: record.topics, first: record.first }) };
        const merged = 'topics' in record ? record.merged : [];
        const resolved = new Map(merged);
        if (aliases.size !== resolved.size || [...aliases].some(([from, to]) => resolved.get(from) !== to)) {
          for (const [from, to] of resolved) if (aliases.get(from) !== to) reopened.add(to);
          aliases = resolved; aliasRevision++;
          canonicalize(store, aliases);
          dirty = true; inputsChanged = true;
          for (const entry of lists.values()) entry.cache.clear();
          projectedState = undefined;
        }
        const same = <T>(a: readonly T[] | undefined, b: readonly T[] | undefined, equal: (a: T, b: T) => boolean) =>
          a === b || a !== undefined && b !== undefined && a.length === b.length && a.every((value, i) => equal(value, b[i]));
        const changed = next.first !== state.first || next.turn?.from !== state.turn?.from
          || !same(next.topics, state.topics, (a, b) => a.id === b.id && a.archived === b.archived)
          || !same(next.bash, state.bash, (a, b) => a === b)
          || !same(next.queue.steering, state.queue.steering, (a, b) => a === b)
          || !same(next.queue.followUp, state.queue.followUp, (a, b) => a === b);
        dirty ||= changed;
        workDirty ||= !same(next.turn?.topics, state.turn?.topics, (a, b) => a === b);
        inputsChanged ||= changed;
        state = next;
        break;
      }
    }
  };
  const encodeThreads = (): Thread[] => {
    if (!state.topics) return [];
    const items = sorted(store);
    const input = candidates?.length ? [...new Map([...candidates.map(item => canonicalItem(item, aliases)), ...items]
      .map(item => [item.seq, item])).values()].sort((a, b) => a.seq - b.seq) : items;
    const seen = new Map(unread?.epoch === store.epoch ? unread.topics.map(row => [row.topic, row.at]) : []);
    const delivered = new Set(input.flatMap(item => item.kind === 'user' && item.sendId ? [item.sendId] : []));
    const queue = queuedRows(state.queue, delivered);
    const display = [...input, ...[...queue.values()].map((local, i) => ({ kind: 'user' as const, seq: -1 - i, topic: local.prompt.topic, local }))];
    const threads = threadCandidates(display, state.topics.filter(topic => !topic.archived).map(({ id }) => id), item => {
      const topic = postTopic(item), at = topic && seen.get(topic);
      return typeof at === 'number' && item.at > at;
    }, queue);
    const source = candidates?.length ? createStore() : store;
    if (source !== store) for (const item of input) if (item.kind === 'annotations') putItem(source, item);
    return [...threads].map(([topic, { user, last, unread, waiting }]) => {
      const posts = [...unread, ...(last && unread.at(-1) !== last ? [last] : [])];
      const rows = [...posts, ...(user ? [user] : [])].sort((a, b) => a.at - b.at).flatMap(({ item }): WireRow[] =>
        item.kind === 'user' ? [userRow(item)] : textRows(item, source.annotations));
      for (const local of waiting) rows.push(waitingRow(local, rows.at(-1)?.seq ?? 0));
      return { topic, rows };
    });
  };
  const scopes = (): RowScope[] => state.topics ? state.topics.map(({ id }) => ({ type: 'topic', topic: id })) : [{ type: 'agent' }];
  const cardsFor = (scope: RowScope) => state.bash.filter((card): card is Done => card.phase === 'completed' && !handedOff.has(card.id) && (scope.type === 'agent' || card.topic === scope.topic));
  const closedAt = (cards: Done[]) => cards.length ? Math.max(...cards.map(card => card.ended)) : undefined;
  const toWorkSteps = (sources: Parameters<typeof stepsOf>[1]) => sources.flatMap(source => {
    const item = store.items.get(source.seq);
    return item ? stepsOf(() => item, [source]).map(step => workStep(step, item.revision)) : [];
  });
  const workKeys = () => new Set<ListKey>(!state.turn ? [] : state.topics ? state.turn.topics : ['agent']);
  const workEntries = (): RowWork[] => [...[...lists.values()].flatMap(({ work }) => work ? [work.value] : []),
    ...(currentInboxWork ? [currentInboxWork] : []), ...(sessionWork ? [sessionWork.value] : [])];
  const projectScope = (scope: RowScope, items: readonly WireItem[], filing: Filing, open?: (closed: number | undefined) => Open, cache?: RowCache,
    prefix?: { list: RowList; cut: number; index: number; live: LiveKeys; ownsBefore: boolean }) => {
    const topic = scope.type === 'topic' ? scope.topic : undefined;
    const cards = cardsFor(scope), from = prefix?.cut ?? floor();
    const low = prefix ? lowerBound(items.length, index => items[index].seq, from) : 0;
    const view = project({ ...base, items: prefix ? items.slice(low) : items, filing, open, scope,
      first: topic !== undefined && state.first === topic, covered: from, queue: state.queue, turn: state.turn?.from, cards, trackLive: true, wideFrom: prefix?.ownsBefore ? from : undefined });
    const tail = encodeRows(view, store.annotations, from, cache, prefix?.list.rows.slice(prefix.index));
    const head = prefix?.list.rows.slice(0, prefix.index) ?? [];
    const priorLive = prefix?.list.live;
    const live = head.some(row => row.key === priorLive?.row) ? priorLive?.row : tail.live;
    const otherAt = view.otherLive;
    const other = otherAt === undefined ? undefined : tail.rows.find(row => (view.index.get(row.key) ?? -1) >= otherAt)?.key;
    const keep = (key: string | undefined) => head.some(row => row.key === key) ? key : undefined;
    const idle = keep(prefix?.live.idle) ?? (view.work ? other : tail.live);
    const busy = keep(prefix?.live.busy) ?? (view.work ? tail.live : other);
    return { live: { idle, busy }, list: { scope, from: floor(), more, rows: [...head, ...tail.rows], ...(live !== undefined && { live }) },
      work: view.work };
  };
  const inboxWork = (items: readonly WireItem[]): RowWork => ({ scope: { type: 'inbox' }, topic: state.turn === undefined ? undefined : lastWorkTopic(items), steps: [] });
  const flush = (indexedFiling?: () => Filing, past?: Past, { rewindow, moved }: { rewindow?: true; moved?: MovedTurn } = {}): RowRecord[] => {
    projectedScopes = 0; verifyMs = 0; scopeTimes = [];
    let filing: Filing | undefined;
    const filingFor = (items: readonly WireItem[]) => indexedFiling?.() ?? fileSegments(items);
    const records: RowRecord[] = [];
    for (const { key: textKey, suffix } of suffixes) {
      const patch = { key: textKey, suffix };
      for (const slot of texts.get(textKey) ?? []) {
        if (slot.type === 'list') {
          const target = lists.get(slot.key);
          if (!target) continue;
          const rows = appendText(target.list.rows, patch, slot.index);
          target.list = { ...target.list, rows };
          const entry = target.cache.get(textKey);
          if (entry) { entry.row = rows[slot.index]; entry.json = undefined; }
        } else {
          const thread = threads[slot.thread];
          threads = threads.with(slot.thread, { ...thread, rows: appendText(thread.rows, patch, slot.index) });
        }
      }
      records.push({ type: 'text', version: ++version, ...patch });
    }
    suffixes = [];
    const history: ScopeHistory[] = [];
    const changes: RowChange[] = corrections.splice(0).map(delta => ({ ...delta, live: lists.get(rowScopeKey(delta.scope))?.list.live }));
    const work: Omit<Extract<RowRecord, { type: 'work' }>, 'type' | 'version'>[] = [], gone: RowScope[] = [];
    let reindex = false, throughChanged = false;
    if (dirty || workDirty) {
      const projectDirty = dirty;
      dirty = false; workDirty = false;
      const items = sorted(store), turn = state.turn?.from;
      const openByEnd = new Map<number | undefined, Open>();
      const open = turn === undefined ? undefined : (closed: number | undefined) => {
        const cached = openByEnd.get(closed);
        if (cached) return cached;
        const value = openWork(items, turn, closed); openByEnd.set(closed, value);
        return value;
      };
      const converted = new Map<Open, WorkStep[]>();
      const workSteps = (value: Open | undefined) => {
        if (!value) return [];
        const old = converted.get(value);
        if (old) return old;
        const steps = toWorkSteps(value.steps);
        converted.set(value, steps);
        return steps;
      };
      const opened = open?.(undefined);
      const allOpen = (item: WireItem | undefined) => {
        if (item?.kind !== 'assistant' || !opened) return false;
        const parts = runParts(item);
        return parts.length > 0 && parts.every(part => (part.kind === 'step' || part.kind === 'notice') && opened.open.has(sourceKey(part.source)));
      };
      const workOnly = !inputsChanged && lastOpen && opened && !state.bash.some(card => card.phase === 'completed')
        && store.changed.size > 0 && [...store.changed].every(seq => {
          const item = store.items.get(seq), prior = baseline.get(seq);
          if (!item || !allOpen(item)) return false;
          const filing = filingKind(item);
          return prior ? prior.open && filing === prior.filing : filing !== 'terminal';
        });
      threadsDirty ||= projectDirty && !workOnly;
      const currentFiling = projectDirty && !workOnly ? filingFor(items) : undefined;
      if (currentFiling) { filing = currentFiling; nextWork = filing.nextWork; }
      const active = currentFiling ? scopes() : [], keys = new Set(active.map(rowScopeKey));
      if (currentFiling) for (const [key, { list }] of lists) if (!keys.has(key)) {
        gone.push(list.scope); lists.delete(key); reindex = true;
      }
      const affected = new Map<ListKey, number>(), decorations = new Set<ListKey>(), turns = new Map<ListKey, number>();
      const changed = [...store.changed];
      const updatesMoving = changed.some(seq => {
        const item = store.items.get(seq), prior = baseline.get(seq);
        return !item || seq > projectedThrough || !prior || movingItem(item) !== prior.moving;
      });
      const liveUpdated = new Set<ListKey>();
      const candidates = new Set<ListKey>(), settled = new Set<ListKey>();
      let wideCandidate = false, wideSettled = false;
      const canCut = (item: WireItem) => !runOnly(item) || item.kind === 'assistant' && baseline.get(item.seq)?.runOnly === false;
      const sameState = projectedState === state;
      const only = store.changed.size === 1 ? store.items.get([...store.changed][0]) : undefined;
      const notice = only && only.seq > projectedThrough && sameState && !opened && !rewindow
        && topicMembership(only) === 'wide' && firstRunPart(only)?.kind === 'notice'
        ? noticeRow(only, noticeKey(only.seq), only.seq) : undefined;
      const own = new Map<TopicId, number>();
      let wide = Infinity, wideDecorations = false;
      const prior = projectedState, changedTurn = prior?.turn?.from !== turn;
      const mark = (key: ListKey, at: number) => affected.set(key, Math.min(affected.get(key) ?? Infinity, at));
      const markFact = ({ scope, at }: Fact) => {
        if (scope === 'wide') wide = Math.min(wide, at);
        else if (scope !== 'none') for (const id of scope) mark(id, at);
      };
      if (currentFiling) {
        const from = floor();
        if (!prior) wide = from;
        else {
          if (changedTurn) {
            const since = Math.min(prior.turn?.from ?? Infinity, turn ?? Infinity);
            for (const key of state.topics ? [...prior.turn?.topics ?? [], ...state.turn?.topics ?? []] : ['agent' as const]) {
              turns.set(key, since);
            }
          }
          if (state.first !== prior.first) {
            if (state.first) mark(state.first, from);
            if (prior.first) mark(prior.first, from);
          }
          const markTopic = (topic: TopicId | undefined) => {
            if (!state.topics) { decorations.add('agent'); mark('agent', from); }
            else if (topic) { decorations.add(topic); mark(topic, from); }
            else { wideDecorations = true; wide = from; }
          };
          const none = new Set<string>(), before = queuedRows(prior.queue, none), after = queuedRows(state.queue, none);
          for (const id of new Set([...before.keys(), ...after.keys()])) {
            const a = before.get(id), b = after.get(id);
            if (a?.mode === b?.mode && a?.prompt.topic === b?.prompt.topic) continue;
            if (a) markTopic(a.prompt.topic);
            if (b) markTopic(b.prompt.topic);
          }
          const priorCards = new Map(prior.bash.filter(card => card.phase === 'completed').map(card => [card.id, card]));
          const cards = new Map(state.bash.filter(card => card.phase === 'completed').map(card => [card.id, card]));
          for (const id of new Set([...priorCards.keys(), ...cards.keys()])) {
            const a = priorCards.get(id), b = cards.get(id);
            if (a?.topic === b?.topic && a?.ended === b?.ended && a?.sendId === b?.sendId) continue;
            if (a) markTopic(a.topic);
            if (b) markTopic(b.topic);
          }
        }
        if (state.topics) {
          const placed = filedPlacement(currentFiling), edges = new Map<Segment, string>(), updated = new Map<number, Fact>();
          for (const item of items) {
            const member = item.kind === 'annotations' ? store.items.get(item.reply.seq) : item;
            if (!member) continue;
            const segment = currentFiling.segments.get(member.seq);
            if (segment && !edges.has(segment)) {
              const closing = segment.end.type === 'posts' ? segment.end.messages[0] : segment.end.type === 'input' ? segment.end.message : undefined;
              edges.set(segment, JSON.stringify([segment.end.type, closing?.seq, closing?.topic, segment.tailFrom]));
            }
            const scope = topicMembership(placed(member));
            if (scope !== 'wide' && scope !== 'none') for (const id of scope) own.set(id, Math.min(member.seq, own.get(id) ?? Infinity));
            if (store.changed.has(item.seq) && canCut(item)) {
              if (scope === 'wide') wideCandidate = true;
              else if (scope !== 'none') for (const id of scope) candidates.add(id);
            }
            const count = opened ? runParts(item).filter(part => part.kind !== 'boundary' && opened.open.has(sourceKey(part.source))).length : 0;
            const stamp = item.revision + ':' + (segment && edges.get(segment) || '') + ':' + scope;
            const post = segment?.end.type === 'posts' && segment.tailFrom !== undefined && member.seq >= segment.tailFrom ? segment.end.messages[0]?.seq : undefined;
            const next = { scope, at: Math.min(member.seq, post ?? member.seq), stamp, open: count }, old = facts.get(item.seq);
            updated.set(item.seq, next);
            if (old && old.open > next.open) {
              if (scope === 'wide') wideSettled = true;
              else if (scope !== 'none') for (const id of scope) settled.add(id);
            }
            if (old?.stamp === next.stamp && old.open === next.open && !store.changed.has(item.seq)) continue;
            if (old) markFact(old);
            markFact(next);
          }
          for (const [seq, fact] of facts) if (!updated.has(seq)) markFact(fact);
          facts = updated;
        } else for (const seq of store.changed) {
          const item = store.items.get(seq);
          if (item && canCut(item)) candidates.add('agent');
          mark('agent', item?.kind === 'annotations' ? item.reply.seq : seq);
        }
        projectedState = state;
      }
      const last = items.at(-1), throughSeq = Math.max(projectedThrough, last ? through(last) : -1), end = throughSeq + 1;
      for (const scope of active) {
        const key = rowScopeKey(scope), old = lists.get(key);
        const noCut = old && !old.list.rows.some(row => !endRow(row));
        const lowest = Math.min(wide, affected.get(key) ?? Infinity, noCut ? Infinity : turns.get(key) ?? Infinity);
        if (!currentFiling) continue;
        if (old && lowest === Infinity) {
          if (changedTurn && !noCut) {
            const live = turn === undefined ? old.live.idle : old.live.busy;
            const next: RowLive | undefined = live && old.list.rows.some(row => row.key === live) ? { row: live, history: [] } : undefined;
            if (!sameLive(old.list.live, next)) {
              old.list = { ...old.list, live: next };
              history.push({ scope, history: { type: 'live', live: next } });
            }
          }
          continue;
        }
        const leading = old && (lowest < old.list.from || !sessionStart && noCut);
        const start = measure ? performance.now() : undefined;
        const stateRowsChanged = wideDecorations || decorations.has(key);
        const onlyRuns = changed.length > 0 && !wideCandidate && !candidates.has(key);
        const onlyTurn = changedTurn && !changed.length && turns.has(key);
        if (old && noCut && !sessionStart && !stateRowsChanged && !rewindow && (onlyRuns || onlyTurn || notice && !old.leading && !cardsFor(scope).length)) {
          const show = notice && (scope.type === 'agent' || scope.topic === state.first || own.has(scope.topic));
          const from = show ? notice.seq : end;
          const rows = old.list.rows.map(row => ({ ...row, seq: from }));
          history.push({ scope, history: { type: 'stale', from } });
          if (show) changes.push({ scope, from, rows: [notice, ...rows] });
          if (start !== undefined) scopeTimes.push({ scope, ms: performance.now() - start, rows: 0 });
          const hasLeading = (onlyRuns || settled.has(key) || wideSettled) && (scope.type === 'agent' || scope.topic === state.first || own.has(scope.topic));
          if (hasLeading && !old.list.more) history.push({ scope, history: { type: 'own', from, more: true } });
          old.list = { ...old.list, from, more: old.list.more || hasLeading, rows: show ? [notice, ...rows] : rows };
          liveUpdated.add(key);
          if (show) old.live = { busy: notice.key };
          old.leading ||= hasLeading;
          continue;
        }
        projectedScopes++; reindex = true;
        const cache: RowCache = old?.cache ?? new Map();
        const cut = !cardsFor(scope).length && old?.list.rows.findLast((row, index, rows) => row.seq < lowest && rowCut(rows, index, run => {
          const known = cache.get(run.key);
          return known?.row === run ? known.highest : highestSource(run);
        }))?.seq;
        const prefix = old && typeof cut === 'number' && cut > floor() ? { list: old.list, cut, index: lowerBound(old.list.rows.length, i => old.list.rows[i].seq, cut), live: old.live, ownsBefore: scope.type === 'topic' && (own.get(scope.topic) ?? Infinity) < cut } : undefined;
        const { list: projected, live } = projectScope(scope, items, currentFiling, open, cache, prefix);
        const list = owned(projected, end, sessionStart);
        const historical = old?.list.live?.history;
        if (historical?.length) list.live = { row: list.live?.row, history: historical };
        liveUpdated.add(key);
        if (!old || (!leading && old.list.from !== list.from) || old.list.more !== list.more) history.push({ scope, history: { type: 'own', from: list.from, more: list.more } });
        if (leading) history.push({ scope, history: { type: 'stale', from: list.from } });
        const previous = prefix && !rewindow && list.from === old?.list.from ? old.list : old && { ...old.list, rows: old.list.rows.flatMap(row =>
          endRow(row, list.from) ?? (row.seq >= list.from || !rewindow ? [row] : [])) };
        const delta = change(previous, list, cache, previous === old?.list ? prefix?.index : undefined);
        if (delta) changes.push(delta);
        if (start !== undefined) scopeTimes.push({ scope, ms: performance.now() - start, rows: prefix ? projected.rows.filter(row => row.seq >= prefix.cut).length : projected.rows.length, cut: prefix?.cut });
        lists.set(key, { list, cache, live, tail: old?.tail, leading: projected.rows.some(row => row.seq < list.from && !endRow(row)), work: old?.work });
      }
      if (changedTurn || liveUpdated.size || updatesMoving) {
        const moving = items.filter(movingItem), place = filedPlacement(currentFiling ?? filingFor(items));
        for (const [key, entry] of lists) {
          const { list } = entry, { scope } = list;
          if (!changedTurn && !updatesMoving && !liveUpdated.has(key)) continue;
          if (state.turn || cardsFor(scope).length) {
            if (past) entry.tail = past(scope, end);
            else {
              entry.tail = items.findLast(item => {
                if (scope.type === 'agent') return true;
                const membership = topicMembership(place(item));
                return membership === 'wide' ? state.first === scope.topic || (own.get(scope.topic) ?? Infinity) <= item.seq
                  : membership !== 'none' && membership.includes(scope.topic);
              })?.seq;
            }
          } else entry.tail = undefined;
          const historical = moving.flatMap(item => {
            if (item.seq >= list.from) return [];
            if (past) return past(scope, item.seq + 1) === item.seq ? [item.seq] : [];
            if (scope.type === 'agent') return [item.seq];
            const membership = topicMembership(place(item));
            return (membership === 'wide' ? state.first === scope.topic || (own.get(scope.topic) ?? Infinity) <= item.seq
              : membership !== 'none' && membership.includes(scope.topic)) ? [item.seq] : [];
          });
          if (entry.tail !== undefined && entry.tail < list.from && !list.rows.some(row => row.kind === 'waiting') && !historical.includes(entry.tail)) historical.push(entry.tail);
          const row = list.live?.row;
          const live = row !== undefined || historical.length ? { row, history: historical } : undefined;
          if (!sameLive(list.live, live)) {
            entry.list = { ...list, live };
            history.push({ scope, history: { type: 'live', live } });
          }
        }
      }
      if (currentFiling) {
        baseline = new Map(items.map(item => [item.seq, { open: allOpen(item), filing: filingKind(item), runOnly: runOnly(item), moving: movingItem(item) }]));
        lastOpen = allOpen(items.at(-1));
        inputsChanged = false;
      }
      const interests = workKeys(), currentWorkScopes = new Set<ListKey>();
      const readWork = (scope: RowWorkScope, opened: Open, stamp: string, previous: WorkEntry | undefined): WorkEntry => {
        if (previous?.stamp === stamp) return previous;
        const value = { topic: nextWork?.topic, steps: workSteps(opened) };
        work.push({ scope, value });
        return { value: { scope, ...value }, stamp, sources: opened.steps };
      };
      const stamp = (value: Open) => aliasRevision + ':' + nextWork?.topic + ':' + value.steps.map(source =>
        sourceKey(source) + ':' + store.items.get(source.seq)?.revision).join(';');
      const common = opened && stamp(opened);
      if (opened && common !== undefined && state.topics) sessionWork = readWork({ type: 'session' }, opened, common, sessionWork);
      else if (sessionWork) { work.push({ scope: sessionWork.value.scope }); sessionWork = undefined; }
      if (open) {
        const candidates = new Set(interests);
        for (const card of state.bash) if (card.phase === 'completed' && card.topic) candidates.add(card.topic);
        for (const key of candidates) {
          const entry = lists.get(key);
          if (!entry) continue;
          const scope = entry.list.scope, scoped = open(closedAt(cardsFor(scope))), signature = scoped === opened && common !== undefined ? common : stamp(scoped);
          if (!interests.has(key) && signature === sessionWork?.stamp) continue;
          entry.work = readWork(scope, scoped, signature, entry.work);
          currentWorkScopes.add(key);
        }
      }
      for (const key of lastWorkScopes) if (!currentWorkScopes.has(key)) {
        const old = lists.get(key);
        if (old?.work) { work.push({ scope: old.list.scope }); old.work = undefined; }
      }
      lastWorkScopes = currentWorkScopes;
      const inbox = state.topics && state.turn ? !currentFiling && currentInboxWork ? currentInboxWork : inboxWork(items) : undefined;
      if (!!inbox !== !!currentInboxWork || inbox?.topic !== currentInboxWork?.topic) {
        if (inbox) work.push({ scope: inbox.scope, value: { topic: inbox.topic, steps: inbox.steps } });
        else if (currentInboxWork) work.push({ scope: currentInboxWork.scope });
      }
      currentInboxWork = inbox;
      throughChanged = throughSeq !== projectedThrough;
      projectedThrough = throughSeq;
    }
    const lifecycle: ScopeHistory[] = gone.map(scope => ({ scope, history: { type: 'gone' } }));
    for (const key of reopened) {
      const list = lists.get(key)?.list;
      if (list) lifecycle.push({ scope: list.scope, history: { type: 'reopen', from: list.from, more: list.more } });
    }
    reopened.clear();
    lifecycle.push(...history);
    if (changes.length || lifecycle.length || throughChanged || moved)
      records.push({ type: 'rows', version: ++version, through: projectedThrough, changes: changes.map(delta => ({ ...delta, live: lists.get(rowScopeKey(delta.scope))?.list.live })),
        scopes: lifecycle, ...(moved && { moved }) });
    for (const next of work) records.push({ type: 'work', ...next, version: ++version });
    if (threadsDirty) {
      threadsDirty = false;
      const next = encodeThreads();
      if (JSON.stringify(threads) !== JSON.stringify(next)) {
        threads = next; reindex = true;
        records.push({ type: 'threads', version: ++version, threads });
      }
    }
    if (reindex) {
      texts.clear();
      const addText = (row: WireRow, slot: TextSlot) => {
        if (row.kind !== 'text') return;
        const known = texts.get(row.key);
        if (known) known.push(slot); else texts.set(row.key, [slot]);
      };
      for (const [key, { list }] of lists) list.rows.forEach((row, index) => addText(row, { type: 'list', key, index }));
      threads.forEach(({ rows }, thread) => rows.forEach((row, index) => addText(row, { type: 'thread', index, thread })));
    }
    if (verify && (filing || records.length || store.changed.size)) {
      const start = performance.now(), items = sorted(store);
      filing ??= filingFor(items);
      const subject = { work: new Map(workEntries().map(entry => [rowScopeKey(entry.scope), entry])) };
      for (const scope of scopes()) {
        const key = rowScopeKey(scope), expected = projectScope(scope, items, filing);
        const actual = lists.get(key)?.list;
        const expectedList = owned(expected.list, actual?.from ?? projectedThrough + 1, sessionStart);
        if (actual?.live?.history.length) expectedList.live = { row: expectedList.live?.row, history: actual.live.history };
        if (JSON.stringify(actual) !== JSON.stringify(expectedList)) {
          const first = expectedList.rows.findIndex((row, i) => JSON.stringify(actual?.rows[i]) !== JSON.stringify(row));
          throw Error(`Row stage list differs at ${key}: row ${first} ${actual?.rows[first]?.key ?? '-'} -> ${expectedList.rows[first]?.key ?? '-'}, lengths ${actual?.rows.length ?? 0}/${expectedList.rows.length}, live ${actual?.live?.row ?? '-'} -> ${expectedList.live?.row ?? '-'}, coverage ${actual?.from}/${actual?.more} -> ${expectedList.from}/${expectedList.more}, changed ${[...store.changed].slice(0, 8).join(',')}, projected ${projectedScopes}`);
        }
        const current = workOf(subject, scope);
        const facts = current && { topic: current.topic, steps: current.steps };
        const target = expected.work && { topic: expected.work.topic, steps: toWorkSteps(expected.work.steps) };
        if (JSON.stringify(facts) !== JSON.stringify(target)) throw Error('Row stage work differs at ' + key);
      }
      const inbox = state.topics && state.turn ? inboxWork(items) : undefined;
      if (JSON.stringify(currentInboxWork) !== JSON.stringify(inbox)) throw Error('Row stage Inbox work differs');
      if (JSON.stringify(threads) !== JSON.stringify(encodeThreads())) throw Error('Row stage threads differ');
      verifyMs = performance.now() - start;
    }
    store.changed.clear();
    return records;
  };
  const historyProjection = (scope: RowScope, window: PageWindow) => {
    const temp = createStore();
    installStore(temp, store.epoch, window.items);
    const all = sorted(temp);
    return (from: number): RowList => {
      const items = scope.type === 'agent' ? all.filter(item => through(item) >= from) : all;
      const view = project({ ...base, items, turn: state.turn?.from, filing: window.filing, scope, first: scope.type === 'topic' && state.first === scope.topic, covered: from });
      const encoded = encodeRows(view, temp.annotations, from);
      return { scope, from, more: window.more, rows: encoded.rows, live: encoded.live ? { row: encoded.live, history: [] } : undefined };
    };
  };
  const historyList = (scope: RowScope, window: PageWindow) => historyProjection(scope, window)(window.from);
  return {
    get epoch() { return store.epoch; }, get version() { return version; }, get verifyMs() { return verifyMs; }, get scopeTimes() { return scopeTimes; }, get projectedScopes() { return projectedScopes; }, get size() { return store.items.size; }, get floor() { return floor(); }, scopes, seqs: () => store.items.keys(),
    apply, correct(before: RowList, window: PageWindow): 'corrected' | 'reopened' | undefined {
      const after = historyList(before.scope, window), delta = change(before, after);
      if (!delta) return;
      if (commonPageTail(delta, after.rows)) { corrections.push(delta); return 'corrected'; }
      reopened.add(rowScopeKey(before.scope)); return 'reopened';
    },
    reopen(scope: RowScope) { reopened.add(rowScopeKey(scope)); },
    threads(items: readonly WireItem[]) {
      threadsDirty ||= items.length !== candidates?.length || items.some((item, index) => {
        const previous = candidates?.[index];
        return item.seq !== previous?.seq || itemTopic(item) !== itemTopic(previous)
          || item.revision !== previous.revision && !suffixes.some(suffix => suffix.item === item.seq);
      });
      candidates = items;
    }, flush,
    reset(): Extract<RowRecord, { type: 'reset' }> { return { type: 'reset', epoch: store.epoch, version, through: projectedThrough, lists: [...lists.values()].map(({ list }) => list), threads,
      work: workEntries() }; },
    workDetails(scope: RowWorkScope, keys: readonly string[]) {
      const key = rowScopeKey(scope);
      const entry = key === 'session' ? sessionWork : key !== 'inbox' ? lists.get(key)?.work ?? sessionWork : undefined;
      if (!entry) return;
      const available = new Map(stepsOf(seq => store.items.get(seq), entry.sources).map(step => [step.key, step]));
      const steps = keys.flatMap(key => available.get(key) ?? []);
      if (steps.length === keys.length) return { version, steps };
    },
    historyList, ownedFrom: (scope: RowScope) => lists.get(rowScopeKey(scope))?.list.from,
    top(scope: RowScope, window: PageWindow, before: number, atStart = window.from === 0) {
      const list = historyList(scope, window);
      const cut = list.rows.findLast((row, i, rows) => row.seq < before && rowCut(rows, i));
      if (!cut && !atStart) return;
      const from = cut?.seq ?? window.from;
      return { type: 'top' as const, epoch: store.epoch, version, change: { scope, from, to: before, rows: list.rows.filter(row => row.seq >= from && row.seq < before) } };
    },
    page(scope: RowScope, before: number, b: PageWindow): { answer: Omit<RowsPage, 'epoch'>; common: boolean } {
      const projection = historyProjection(scope, b), previous = projection(before), current = projection(b.from);
      const delta = change(previous, current);
      const common = commonPageTail(delta, current.rows);
      return { answer: { type: 'page', before, version, from: b.from, more: b.more, change: delta ?? { scope, from: b.from, to: b.from, rows: [] } }, common };
    },
    rewindow(window: Window, indexedFiling?: () => Filing, inbox?: (floor: number) => readonly WireItem[], past?: Past) {
      install(store.epoch, window);
      if (inbox) candidates = inbox(floor());
      dirty = true; inputsChanged = true;
      projectedState = undefined;
      for (const entry of lists.values()) entry.cache.clear();
      return flush(indexedFiling, past, { rewindow: true });
    },
  };
}
