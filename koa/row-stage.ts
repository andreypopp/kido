import { through, type PageRecord, type RowChange, type RowList, type RowRecord, type RowScope, type RowsPage, type RowWork, type RootState, type State, type Thread, type WireItem, type WireRow, type WorkStep } from './koa-records.ts';
import type { TopicId } from './records.ts';
import { canonicalItem, canonicalize, createStore, installStore, patchStore, putItem, retopic, sorted } from './row-store.ts';
import { appendText, encodeRows, rowScopeKey, textRows, userRow, waitingRow, type ListKey, type RowCache } from './row-wire.ts';
import { lastWorkTopic, project, queuedRows, textKey, threadCandidates, type Done } from './rows.ts';
import { filedPlacement, fileSegments, filingRole, openWork, postTopic, runParts, sourceKey, topicMembership, visibleText, type Filing, type Open, type Segment } from './runs.ts';
import { stepsOf, workStep } from './steps.ts';

type StageState = Pick<State, 'queue' | 'bash' | 'turn'> & Partial<Pick<RootState, 'topics' | 'first'>>;
type Input = Extract<PageRecord, { type: 'reset' | 'item' | 'patch' | 'unread' | 'state' }>;
type Window = { items: readonly WireItem[]; more: boolean };
const emptyQueue: State['queue'] = { steering: [], followUp: [] };
const base = { queue: emptyQueue, cards: [], turn: undefined, line: undefined, warnings: new Set<number>(), job: false };

const itemTopic = (item: WireItem | undefined) => item && 'topic' in item ? item.topic : undefined;

function change(old: RowList | undefined, next: RowList, cache: RowCache): RowChange | undefined {
  if (!old) return { scope: next.scope, from: next.from, more: next.more, rows: next.rows, live: next.live };
  const previous = old.rows, current = next.rows;
  let first = 0, oldEnd = previous.length, end = current.length;
  const json = (row: WireRow) => {
    const cached = cache.get(row.key);
    return cached?.row === row ? (cached.json ??= JSON.stringify(row)) : JSON.stringify(row);
  };
  const same = (a: WireRow, b: WireRow) => a === b || json(a) === json(b);
  while (first < oldEnd && first < end && same(previous[first], current[first])) first++;
  if (first === oldEnd && first === end) {
    if (old.live !== next.live) return { scope: next.scope, from: next.from, to: next.from, rows: [], live: next.live };
    return;
  }
  while (oldEnd > first && end > first && same(previous[oldEnd - 1], current[end - 1])) { oldEnd--; end--; }
  const from = Math.min(previous[first]?.seq ?? Infinity, current[first]?.seq ?? Infinity);
  while (first > 0 && current[first - 1]?.seq === from) first--;
  while (end < current.length && (current[end].seq === current[end - 1]?.seq || current[end].seq === previous[oldEnd - 1]?.seq)) end++;
  return { scope: next.scope, from, to: current[end]?.seq, rows: current.slice(first, end), live: next.live };
}

const filingKind = (item: WireItem) => {
  const role = filingRole(item);
  return role.type === 'work' && role.terminal ? 'terminal' : role.type;
};

export function createStage({ verify = false, startVersion = 0 }: { verify?: boolean; startVersion?: number } = {}) {
  const store = createStore();
  const lists = new Map<ListKey, { list: RowList; cache: RowCache; signature?: string; work: RowWork }>();
  let currentInboxWork: RowWork | undefined;
  type TextSlot = { type: 'list'; key: ListKey; index: number } | { type: 'thread'; index: number; thread: number };
  const texts = new Map<string, TextSlot[]>();
  let state: StageState = { queue: emptyQueue, bash: [] }, version = startVersion, projectedThrough = -1, more = false, dirty = true;
  let aliases: ReadonlyMap<TopicId, TopicId> = new Map();
  let unread: Extract<PageRecord, { type: 'unread' }> | undefined;
  let candidates: readonly WireItem[] | undefined, threads: Thread[] = [];
  let inputsChanged = true, baseline = new Map<number, { open: boolean; filing: ReturnType<typeof filingKind> }>(), lastOpen = false;
  let projectedScopes = 0, verifyMs = 0, nextWork: Filing['nextWork'];
  let suffixes: { item: number; key: string; suffix: string }[] = [], threadsDirty = true;
  const floor = () => store.floor ?? 0;
  const install = (epoch: string, window: Window) => {
    installStore(store, epoch, aliases.size ? window.items.map(item => canonicalItem(item, aliases)) : window.items);
    more = store.floor !== undefined && window.more;
  };
  const apply = (record: Input) => {
    switch (record.type) {
      case 'reset':
        if (record.epoch !== store.epoch) { version = startVersion; projectedThrough = -1; }
        install(record.epoch, record);
        lists.clear(); currentInboxWork = undefined; texts.clear(); threads = []; candidates = undefined; suffixes = []; dirty = true; threadsDirty = true; inputsChanged = true;
        break;
      case 'item':
        if (through(record.item) < floor() && !store.items.has(record.item.seq)) break;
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
        const next: StageState = { queue: record.queue, bash: record.bash, turn: record.turn,
          ...('topics' in record && { topics: record.topics, first: record.first }) };
        const merged = 'topics' in record ? record.merged : [];
        const resolved = new Map(merged);
        if (aliases.size !== resolved.size || [...aliases].some(([from, to]) => resolved.get(from) !== to)) {
          aliases = resolved;
          canonicalize(store, aliases);
          dirty = true; inputsChanged = true;
          for (const entry of lists.values()) { entry.signature = undefined; entry.cache.clear(); }
        }
        const same = <T>(a: readonly T[] | undefined, b: readonly T[] | undefined, equal: (a: T, b: T) => boolean) =>
          a === b || a !== undefined && b !== undefined && a.length === b.length && a.every((value, i) => equal(value, b[i]));
        const changed = next.first !== state.first || next.turn?.from !== state.turn?.from
          || !same(next.topics, state.topics, (a, b) => a.id === b.id && a.archived === b.archived)
          || !same(next.bash, state.bash, (a, b) => a === b)
          || !same(next.queue.steering, state.queue.steering, (a, b) => a === b)
          || !same(next.queue.followUp, state.queue.followUp, (a, b) => a === b);
        dirty ||= changed;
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
  const cardsFor = (scope: RowScope) => state.bash.filter((card): card is Done => card.phase === 'completed' && (scope.type === 'agent' || card.topic === scope.topic));
  const closedAt = (cards: Done[]) => cards.length ? Math.max(...cards.map(card => card.ended)) : undefined;
  const toWorkSteps = (steps: Parameters<typeof stepsOf>[1]) => stepsOf(seq => store.items.get(seq), steps).map(workStep);
  const projectScope = (scope: RowScope, items: readonly WireItem[], filing: Filing, open?: (closed: number | undefined) => Open, cache?: RowCache,
    converted?: (open: Open | undefined) => WorkStep[]) => {
    const topic = scope.type === 'topic' ? scope.topic : undefined;
    const cards = cardsFor(scope);
    const view = project({ ...base, items, filing, open, scope, first: topic !== undefined && state.first === topic, covered: floor(), queue: state.queue, turn: state.turn?.from,
      cards });
    return { list: { scope, from: floor(), more, ...encodeRows(view, store.annotations, floor(), cache) },
      work: { scope, topic: view.work?.topic, steps: converted ? converted(open?.(closedAt(cards))) : toWorkSteps(view.work?.steps ?? []) } };
  };
  const inboxWork = (items: readonly WireItem[]): RowWork => ({ scope: { type: 'inbox' }, topic: state.turn === undefined ? undefined : lastWorkTopic(items), steps: [] });
  const flush = (indexedFiling?: () => Filing): RowRecord[] => {
    projectedScopes = 0; verifyMs = 0;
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
    let reindex = false;
    if (dirty) {
      dirty = false;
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
      threadsDirty ||= !workOnly;
      const changes: RowChange[] = [], work: RowWork[] = [], gone: RowScope[] = [];
      const active = scopes(), keys = new Set(active.map(rowScopeKey));
      for (const [key, { list }] of lists) if (!keys.has(key)) {
        gone.push(list.scope); lists.delete(key); reindex = true;
      }
      const currentFiling = workOnly ? undefined : filingFor(items);
      if (currentFiling) { filing = currentFiling; nextWork = filing.nextWork; }
      const hashes = new Map<TopicId, number>(), edges = new Map<Segment, string>();
      let wide = 2166136261;
      const hash = (value: number, fact: string) => {
        for (let i = 0; i < fact.length; i++) value = Math.imul(value ^ fact.charCodeAt(i), 16777619);
        return value;
      };
      if (currentFiling && state.topics) {
        const placed = filedPlacement(currentFiling);
        for (const item of items) {
          const member = item.kind === 'annotations' ? store.items.get(item.reply.seq) : item;
          if (!member) continue;
          const segment = currentFiling.segments.get(member.seq);
          if (segment && !edges.has(segment)) {
            const closing = segment.end.type === 'posts' ? segment.end.messages[0] : segment.end.type === 'input' ? segment.end.message : undefined;
            edges.set(segment, JSON.stringify([segment.end.type, closing?.seq, closing?.topic, segment.tailFrom]));
          }
          const membership = topicMembership(placed(member));
          const count = opened ? runParts(item).filter(part => part.kind !== 'boundary' && opened.open.has(sourceKey(part.source))).length : 0;
          const fact = item.seq + ':' + item.revision + ':' + count + ':' + (segment && edges.get(segment) || '') + ';';
          if (membership === 'wide') wide = hash(wide, fact);
          else if (membership !== 'none') for (const id of membership) hashes.set(id, hash(hashes.get(id) ?? 2166136261, fact));
        }
      }
      for (const scope of active) {
        const key = rowScopeKey(scope), old = lists.get(key), cards = cardsFor(scope);
        let signature = old?.signature;
        if (currentFiling && scope.type === 'topic') {
          const topic = scope.topic, prompts = (queue: State['queue']['steering']) => queue.filter(prompt => prompt.topic === topic).map(prompt => prompt.id);
          signature = JSON.stringify([hashes.get(topic), wide, prompts(state.queue.steering), prompts(state.queue.followUp),
            cards.map(({ id, sendId, ended }) => [id, sendId, ended]), state.first === topic, floor(), turn]);
        }
        let current: RowWork;
        if (currentFiling && (!old || scope.type === 'agent' || old.signature !== signature)) {
          projectedScopes++; reindex = true;
          const cache: RowCache = old?.cache ?? new Map();
          const { list, work: updated } = projectScope(scope, items, currentFiling, open, cache, workSteps);
          let retained = list;
          if (old && list.from > old.list.from) {
            const keys = new Set(list.rows.map(row => row.key));
            retained = { ...list, rows: [...old.list.rows.filter(row => row.seq < list.from && !keys.has(row.key)), ...list.rows] };
          }
          const delta = change(old?.list, retained, cache);
          if (delta) changes.push(delta);
          lists.set(key, { list, cache, signature, work: updated });
          current = updated;
        } else {
          const opened = open?.(closedAt(cards));
          current = { scope, topic: opened && nextWork?.topic, steps: workSteps(opened) };
          if (old) lists.set(key, { ...old, work: current });
        }
        if (JSON.stringify(old?.work) !== JSON.stringify(current)) work.push(current);
      }
      if (!workOnly && projectedScopes) {
        baseline = new Map(items.map(item => [item.seq, { open: allOpen(item), filing: filingKind(item) }]));
        lastOpen = allOpen(items.at(-1));
        inputsChanged = false;
      }
      const inbox = state.topics ? inboxWork(items) : undefined;
      if (inbox && JSON.stringify(currentInboxWork) !== JSON.stringify(inbox)) work.push(inbox);
      currentInboxWork = inbox;
      const last = items.at(-1), throughSeq = Math.max(projectedThrough, last ? through(last) : -1);
      if (changes.length || gone.length || throughSeq !== projectedThrough) records.push({ type: 'rows', version: ++version, through: throughSeq, changes, gone });
      projectedThrough = throughSeq;
      for (const next of work) records.push({ type: 'work', ...next, version: ++version });
    }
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
    if (verify) {
      const start = performance.now(), items = sorted(store);
      filing ??= filingFor(items);
      for (const scope of scopes()) {
        const key = rowScopeKey(scope), expected = projectScope(scope, items, filing);
        const actual = lists.get(key)?.list;
        if (JSON.stringify(actual) !== JSON.stringify(expected.list)) {
          const first = expected.list.rows.findIndex((row, i) => JSON.stringify(actual?.rows[i]) !== JSON.stringify(row));
          throw Error(`Row stage list differs at ${key}: row ${first} ${actual?.rows[first]?.key ?? '-'} -> ${expected.list.rows[first]?.key ?? '-'}, lengths ${actual?.rows.length ?? 0}/${expected.list.rows.length}, live ${actual?.live ?? '-'} -> ${expected.list.live ?? '-'}, changed ${[...store.changed].slice(0, 8).join(',')}, projected ${projectedScopes}`);
        }
        if (JSON.stringify(lists.get(key)?.work) !== JSON.stringify(expected.work)) throw Error('Row stage work differs at ' + key);
      }
      if (state.topics && JSON.stringify(currentInboxWork) !== JSON.stringify(inboxWork(items))) throw Error('Row stage Inbox work differs');
      if (JSON.stringify(threads) !== JSON.stringify(encodeThreads())) throw Error('Row stage threads differ');
      verifyMs = performance.now() - start;
    }
    store.changed.clear();
    return records;
  };
  return {
    get epoch() { return store.epoch; }, get version() { return version; }, get verifyMs() { return verifyMs; }, get projectedScopes() { return projectedScopes; }, get size() { return store.items.size; }, get floor() { return floor(); }, seqs: () => store.items.keys(),
    apply, threads(items: readonly WireItem[]) {
      threadsDirty ||= items.length !== candidates?.length || items.some((item, index) => {
        const previous = candidates?.[index];
        return item.seq !== previous?.seq || itemTopic(item) !== itemTopic(previous)
          || item.revision !== previous.revision && !suffixes.some(suffix => suffix.item === item.seq);
      });
      candidates = items;
    }, flush,
    reset(): Extract<RowRecord, { type: 'reset' }> { return { type: 'reset', epoch: store.epoch, version, through: projectedThrough, lists: [...lists.values()].map(({ list }) => list), threads,
      work: [...[...lists.values()].map(({ work }) => work), ...(currentInboxWork ? [currentInboxWork] : [])] }; },
    page(scope: RowScope, window: Window & { from: number }, until: number | undefined): Omit<RowsPage, 'epoch'> {
      const temp = createStore();
      installStore(temp, store.epoch, window.items);
      const view = project({ ...base, items: sorted(temp), scope, first: scope.type === 'topic' && state.first === scope.topic, covered: window.from });
      const { rows } = encodeRows(view, temp.annotations, window.from);
      return { version, more: window.more, change: { scope, from: window.from, to: until, rows: rows.filter(row => row.seq >= window.from && (until === undefined || row.seq < until)) } };
    },
    rewindow(window: Window, indexedFiling?: () => Filing, inbox?: (floor: number) => readonly WireItem[]) {
      install(store.epoch, window);
      if (inbox) candidates = inbox(floor());
      dirty = true; inputsChanged = true;
      for (const entry of lists.values()) { entry.signature = undefined; entry.cache.clear(); }
      return flush(indexedFiling);
    },
  };
}
