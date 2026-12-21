import type { RowChange, RowList, RowRecord, RowsPage, RowsRequest, RowsTop, ScopeHistory, RowWork, Thread, WireRow } from './koa-records.ts';
import type { TopicId } from './records.ts';
import { appendText, endRow, rowScopeKey, type ListKey, type ScopeKey } from './row-wire.ts';

export function threadRows(thread: Thread, unread: (row: Extract<WireRow, { kind: 'text' }>) => boolean): WireRow[] {
  const user = thread.rows.findLastIndex(row => row.kind === 'user');
  const selected = new Set<number>();
  let last: number | undefined;
  for (const [index, row] of thread.rows.entries()) if (row.kind === 'text' && row.post) {
    if (index > user) last = row.item;
    if (unread(row)) selected.add(row.item);
  }
  if (!selected.size && last !== undefined) selected.add(last);
  return thread.rows.filter(row => row.kind !== 'text' || selected.has(row.item));
}

type Event = { type: 'change'; change: RowChange } | ScopeHistory['history'] | Extract<RowRecord, { type: 'text' }>;
type Scope = { list: RowList; owned: number; stale: boolean };
type Pending = { id: number; request: RowsRequest; version: number; initial: Scope; events: { version: number; event: Event }[] };
export type RowModel = {
  scopes: Map<ListKey, Scope & { pending?: Pending }>;
  threads: Map<TopicId, Thread>;
  work: Map<ScopeKey, RowWork>;
  epoch?: string;
  version: number;
  nextRequest: number;
};

export function beginPage(model: RowModel, request: RowsRequest): number {
  const scope = model.scopes.get(rowScopeKey(request.scope)), id = ++model.nextRequest;
  if (scope) {
    const { list, owned, stale } = scope;
    scope.pending = { id, request, version: model.version, initial: { list, owned, stale }, events: [] };
  }
  return id;
}

function replace(rows: WireRow[], change: RowChange, from: number): WireRow[] {
  const { to } = change;
  return [...rows.filter(row => row.seq < from), ...change.rows.filter(row => row.seq >= from), ...(to === undefined ? [] : rows.filter(row => row.seq >= to))];
}

function applyEvent(scope: Scope, event: Event): void {
  const { list, owned } = scope;
  switch (event.type) {
    case 'gone': case 'reopen': break;
    case 'live': scope.list = { ...list, live: event.live }; break;
    case 'text': scope.list = { ...list, rows: appendText(list.rows, event) }; break;
    case 'change': {
      const { change } = event;
      if (change.to !== undefined && change.to <= list.from && change.from < list.from) break;
      const rows = replace(list.rows, change, Math.max(list.from, change.from));
      scope.list = { ...list, rows, live: change.live,
        from: list.from < owned && !rows.some(row => row.seq < owned) ? owned : list.from };
      break;
    }
    case 'own': case 'stale': {
      const rows = list.rows.map(row => endRow(row, event.from) ?? row);
      scope.owned = event.from;
      scope.list = { ...list, rows, from: list.from === owned ? Math.min(event.from, rows[0]?.seq ?? event.from) : list.from,
        more: list.from === owned && event.type === 'own' ? event.more : list.more };
      if (event.type === 'stale') scope.stale ||= rows.some(row => row.seq < event.from);
      break;
    }
  }
}

export function applyRows(model: RowModel, record: RowRecord): void {
  model.version = record.version;
  const update = (key: ListKey, event: Event) => {
    const scope = model.scopes.get(key);
    if (!scope) return;
    scope.pending?.events.push({ version: record.version, event });
    applyEvent(scope, event);
  };
  switch (record.type) {
    case 'reset':
      model.epoch = record.epoch;
      model.scopes.clear(); model.work.clear(); model.threads.clear();
      for (const list of record.lists) model.scopes.set(rowScopeKey(list.scope), { list, owned: list.from, stale: false });
      for (const thread of record.threads) model.threads.set(thread.topic, thread);
      for (const work of record.work) model.work.set(rowScopeKey(work.scope), work);
      break;
    case 'rows':
      for (const { scope, history } of record.scopes) {
        const key = rowScopeKey(scope), old = model.scopes.get(key);
        switch (history.type) {
          case 'gone': model.scopes.delete(key); model.work.delete(key); break;
          case 'reopen': if (old) model.scopes.set(key, { owned: history.from, stale: false,
            list: { ...old.list, from: history.from, more: history.more, rows: old.list.rows.filter(row => row.seq >= history.from) } }); break;
          case 'own':
            if (!old) model.scopes.set(key, { owned: history.from, stale: false,
              list: { scope, from: history.from, more: history.more, rows: [] } });
            else update(key, history);
            break;
          case 'stale': case 'live': update(key, history); break;
        }
      }
      for (const change of record.changes) {
        const key = rowScopeKey(change.scope);
        if (!model.scopes.has(key)) throw Error('Row change has no list for ' + key);
        update(key, { type: 'change', change });
      }
      break;
    case 'text':
      for (const key of model.scopes.keys()) update(key, record);
      for (const [topic, thread] of model.threads) model.threads.set(topic, { ...thread, rows: appendText(thread.rows, record) });
      break;
    case 'threads':
      model.threads.clear();
      for (const thread of record.threads) model.threads.set(thread.topic, thread);
      break;
    case 'work': {
      const key = rowScopeKey(record.scope);
      if (record.topic === undefined && !record.steps.length) model.work.delete(key);
      else model.work.set(key, record);
      break;
    }
    case 'resume': break;
  }
}

export function applyPage(model: RowModel, id: number, answer: RowsPage | RowsTop): void {
  const { version, change } = answer, key = rowScopeKey(change.scope), pending = model.scopes.get(key)?.pending;
  if (!pending || pending.id !== id || answer.epoch !== model.epoch || version < pending.version || answer.type !== pending.request.type
    || answer.type === 'page' && (pending.request.type !== 'page' || answer.before !== pending.request.before)) return;
  const scope = { ...pending.initial };
  for (const buffered of pending.events) if (buffered.version <= version) applyEvent(scope, buffered.event);
  const { list } = scope;
  const from = answer.type === 'page' ? answer.from : list.from;
  const itemRows = list.rows.filter(row => !endRow(row));
  const rows = replace(itemRows, change, Math.max(from, change.from));
  rows.push(...list.rows.flatMap(row => endRow(row, rows.at(-1)?.seq ?? scope.owned) ?? []));
  scope.list = { ...list, from, more: answer.type === 'page' ? answer.more : list.more, rows };
  if (answer.type === 'top') scope.stale = false;
  else for (const buffered of pending.events) if (buffered.version <= version && buffered.event.type === 'stale') {
    scope.stale ||= rows.some(row => row.seq < scope.owned);
  }
  for (const buffered of pending.events) if (buffered.version > version) applyEvent(scope, buffered.event);
  model.scopes.set(key, scope);
}
