import type { RowChange, RowList, RowRecord, RowsPage, RowWork, Thread, WireRow } from './koa-records.ts';
import type { TopicId } from './records.ts';
import { appendText, rowScopeKey, type ListKey, type ScopeKey } from './row-wire.ts';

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

export type RowModel = {
  lists: Map<ListKey, RowList>;
  threads: Map<TopicId, Thread>;
  work: Map<ScopeKey, RowWork>;
};

function replace(rows: WireRow[], change: RowChange, from: number): WireRow[] {
  const { to } = change;
  return [...rows.filter(row => row.seq < from), ...change.rows.filter(row => row.seq >= from), ...(to === undefined ? [] : rows.filter(row => row.seq >= to))];
}

export function applyRows(model: RowModel, record: RowRecord): void {
  switch (record.type) {
    case 'reset':
      model.lists.clear(); model.work.clear(); model.threads.clear();
      for (const list of record.lists) model.lists.set(rowScopeKey(list.scope), list);
      for (const thread of record.threads) model.threads.set(thread.topic, thread);
      for (const work of record.work) model.work.set(rowScopeKey(work.scope), work);
      break;
    case 'rows': {
      for (const scope of record.gone) {
        const key = rowScopeKey(scope);
        model.lists.delete(key); model.work.delete(key);
      }
      for (const change of record.changes) {
        const key = rowScopeKey(change.scope), list = model.lists.get(key);
        if (!list) {
          if (change.more === undefined) throw Error('Row change has no list for ' + key);
          model.lists.set(key, { scope: change.scope, from: change.from, more: change.more, rows: change.rows, live: change.live });
          continue;
        }
        if (change.to !== undefined && change.to <= list.from && change.from < list.from) continue;
        model.lists.set(key, { ...list, rows: replace(list.rows, change, Math.max(list.from, change.from)), live: change.live });
      }
      break;
    }
    case 'text':
      for (const [key, list] of model.lists) model.lists.set(key, { ...list, rows: appendText(list.rows, record) });
      for (const [topic, thread] of model.threads) model.threads.set(topic, { ...thread, rows: appendText(thread.rows, record) });
      break;
    case 'threads':
      model.threads.clear();
      for (const thread of record.threads) model.threads.set(thread.topic, thread);
      break;
    case 'work': model.work.set(rowScopeKey(record.scope), record); break;
    case 'resume': break;
  }
}

export function applyPage(model: RowModel, answer: Omit<RowsPage, 'epoch'>): void {
  const { change, more } = answer, { scope, from } = change;
  const key = rowScopeKey(scope), old = model.lists.get(key);
  model.lists.set(key, { scope, from, more, rows: replace(old?.rows ?? [], change, from), live: old?.live });
}
