import type { NoticeData, QueuedPrompt, Ref, RowScope, Step, WireRow } from '../../koa-records.ts';
import type { TopicId } from '../../records.ts';
import { threadRows, type RowModel } from '../../row-client.ts';
import { liveKey, rowScopeKey } from '../../row-wire.ts';
import type { InboxTopic } from '../../rows.ts';
import { keyForSend, replyKey, runKey } from '../../row-wire.ts';
import { isUnread, type Ledger } from './unread.ts';

export type RowKey = string;
type Preview = { topic: TopicId; type: 'user' | 'read' | 'unread' };
export type LocalSend = { kind: 'local-user'; prompt: QueuedPrompt; at: number }
  | Pick<Extract<WireRow, { kind: 'waiting' }>, 'kind' | 'prompt' | 'mode'>;
export type Row = WireRow & { preview?: Preview }
  | ((LocalSend | { kind: 'title'; topic: TopicId; unread: number } | { kind: 'reply'; topic: TopicId } | { kind: 'ending' })
    & { key: RowKey; seq?: undefined; preview?: Preview })
  | (({ kind: 'unread' } | { kind: 'log' } | { kind: 'warning'; notice: NoticeData }) & { key: RowKey; seq: number });
export type View = {
  rows: readonly Row[];
  index: ReadonlyMap<RowKey, number>;
  sends: ReadonlyMap<string, RowKey>;
  messages: ReadonlyMap<number, readonly RowKey[]>;
  posts: ReadonlyMap<number, Extract<WireRow, { kind: 'text' }>>;
  threads?: readonly { title: number; reply: number; topic: TopicId }[];
  live: number;
};
export type ViewScope = RowScope | { type: 'inbox'; topics: readonly InboxTopic[] };
export type SendPlacement = { keys: ReadonlySet<RowKey>; from: number } & ({ type: 'local'; local: LocalSend } | { type: 'host'; id: string });
export type InboxVisit = { waiting: Set<string>; users: Map<TopicId, Extract<WireRow, { kind: 'user' }>> };
export const sourceSeq = (row: Row) => 'item' in row ? row.item : row.kind === 'waiting' || row.kind === 'card' ? undefined : row.seq;
export const refsOf = (row: Extract<WireRow, { kind: 'run' }>): Ref[] => row.parts.flatMap(part => part.type === 'ref' ? [part.ref] : []);
export const runSteps = (row: Extract<WireRow, { kind: 'run' }>, details: (ref: Ref) => readonly Step[] | undefined): Step[] =>
  row.parts.flatMap(part => part.type === 'step' ? [part.step] : details(part.ref) ?? []);

export function sendIds(row: Row): readonly string[] {
  if (row.kind === 'waiting' || row.kind === 'local-user') return [row.prompt.id];
  if (row.kind === 'run') return row.sends;
  return 'sendId' in row && row.sendId ? [row.sendId] : [];
}

export function present(model: RowModel, scope: ViewScope, ledger: Ledger, placements: readonly SendPlacement[], line: number | undefined,
  warning: (seq: number) => string | undefined, visit: InboxVisit, held: string | undefined, previous: View['index']): View {
  const rows: Row[] = [], sends = new Map<string, RowKey>(), messages = new Map<number, RowKey[]>();
  const posts = new Map<number, Extract<WireRow, { kind: 'text' }>>();
  let live: string | undefined;
  let threads: { title: number; reply: number; topic: TopicId }[] | undefined;
  const unread = (row: Extract<WireRow, { kind: 'text' }>) => isUnread(ledger, model.epoch ?? '', row);
  const shown = (row: WireRow) => held === undefined || !sendIds(row).includes(held);
  if (scope.type === 'inbox') {
    threads = [];
    for (const { id: topic, unread: count } of scope.topics) {
      const title = rows.length, thread = model.threads.get(topic);
      rows.push({ kind: 'title', key: 'title:' + topic, topic, unread: count });
      if (thread) {
        for (const row of thread.rows) if (row.kind === 'waiting') visit.waiting.add(row.prompt.id);
        const candidates = thread.rows.filter(shown);
        const at = candidates.findIndex(row => row.kind === 'user'), user = candidates[at];
        if (user?.kind === 'user') {
          if (!user.sendId || !visit.waiting.has(user.sendId)) visit.users.set(topic, user);
          else {
            candidates.splice(at, 1);
            const prior = visit.users.get(topic);
            if (prior) {
              const next = candidates.findIndex(row => row.kind === 'waiting' || row.seq > prior.seq);
              candidates.splice(next < 0 ? candidates.length : next, 0, prior);
            }
          }
        }
        for (const row of threadRows({ topic, rows: candidates }, unread)) {
          rows.push({ ...row, preview: { topic, type: row.kind !== 'text' ? 'user' : unread(row) ? 'unread' : 'read' } });
        }
      }
      threads.push({ title, reply: rows.length, topic });
      rows.push({ kind: 'reply', key: replyKey(topic), topic });
    }
  } else {
    const list = model.scopes.get(rowScopeKey(scope))?.list;
    const original = list?.rows ?? [];
    const visible = held === undefined ? original : original.filter(shown);
    let sequence: readonly Row[] = visible;
    live = liveKey(model, scope);
    if (placements.length) {
      let remaining = visible;
      const placed: Row[] = [];
      for (const placement of placements) {
        const local = placement.type === 'local' ? placement.local : undefined;
        const id = placement.type === 'host' ? placement.id : placement.local.prompt.id;
        if (id === held) continue;
        const host = remaining.find(row => row.kind !== 'waiting' && sendIds(row).includes(id))
          ?? remaining.find(row => row.kind === 'waiting' && row.prompt.id === id);
        const send = host ?? (local && (scope.type === 'agent' || local.prompt.topic === scope.topic) ? { ...local, key: keyForSend(id) } : undefined);
        if (!send) continue;
        const matching: WireRow[] = [], later: WireRow[] = [];
        const prior = host && host.kind !== 'waiting' ? visible[visible.indexOf(host) - 1] : undefined, at = prior && previous.get(prior.key);
        const before = prior?.kind === 'run' && (at === undefined || at < (previous.get(send.key) ?? Infinity)) ? prior : undefined;
        for (const row of remaining) if (row !== host && !(row.kind === 'waiting' && row.prompt.id === id)) {
          (placement.keys.has(row.key) || row.seq < placement.from || row === before ? matching : later).push(row);
        }
        placed.push(...matching, send);
        remaining = later;
      }
      sequence = placed.concat(remaining);
    }
    let lineShown = false;
    const putLine = () => { if (!lineShown && line !== undefined) { rows.push({ kind: 'unread', key: 'new', seq: line }); lineShown = true; } };
    for (const [at, row] of sequence.entries()) {
      if (row.kind === 'local-user' && (!live || !rows.some(row => row.key === live))) live = row.key;
      if (row.kind === 'run' && row.split && row.split.at === line) {
        const [prefix, tail] = row.split.rows;
        if (row.split.live) live = row.split.live;
        rows.push({ ...prefix, kind: 'run' }); putLine(); rows.push({ ...tail, kind: 'run' });
      } else {
        if (line !== undefined && (row.kind === 'text' && row.item === line
          || row.kind === 'run' && row.key === runKey({ kind: 'item', seq: line }))) putLine();
        rows.push(row);
      }
      if ('item' in row) {
        const next = sequence[at + 1], text = next && 'item' in next && next.item === row.item ? undefined : warning(row.item);
        if (text !== undefined) rows.push({ kind: 'warning', key: 'w' + row.item, seq: row.seq, notice: { key: 'path:' + row.item,
          at: row.kind === 'notice' ? row.notice.at : row.at, name: 'notify', level: 'warning', content: { type: 'text', text } } });
      }
    }
    rows.push({ kind: 'ending', key: 'end' });
  }
  const index = new Map<string, number>();
  for (const [at, row] of rows.entries()) {
    index.set(row.key, at);
    for (const id of sendIds(row)) sends.set(id, row.key);
    if ((row.kind === 'text' || row.kind === 'user') && (row.counted || threads)) {
      const keys = messages.get(row.item) ?? [];
      keys.push(row.key); messages.set(row.item, keys);
      if (row.kind === 'text' && !posts.has(row.item)) posts.set(row.item, row);
    }
  }
  return { rows, index, sends, messages, posts, threads, live: live === undefined ? rows.length : index.get(live) ?? rows.length };
}
