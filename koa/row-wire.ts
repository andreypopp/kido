import type { RowModel } from './row-client.ts';
import type { Ref, RowScope, RowWork, RunPart, RunTime, WireItem, WireRow, WireRun } from './koa-records.ts';
import type { TopicId } from './records.ts';
import type { Store } from './row-store.ts';
import { indexedProse, mergeRuns, rowIsMoving, runSends, sourceRef, textKey, type Row, type RunRow, type View } from './rows.ts';
import { countedMessage, finalItemRef, postTopic, visibleText, type Source } from './runs.ts';
import { noticeOf, stepsOf } from './steps.ts';

export const keyForSend = (id: string) => 's' + id;
export const userKey = (seq: number, sendId?: string) => sendId ? keyForSend(sendId) : 'u' + seq;
export const replyKey = (topic: TopicId) => 'reply:' + topic;
export const runKey = (source: Source) => 'r' + source.seq + (source.kind === 'block' ? '.' + source.index : '');
export const runFold = (key: string) => 'run:' + (key.includes('.') ? key.slice(1).replace('.', ':') : key.slice(1) + ':item');
export const refKey = (ref: Ref) => ref.seq + ':' + ref.revision + ':' + (ref.part ?? 'all');
export const decoration = (row: { kind: Row['kind'] | 'warning' }): row is { kind: 'title' | 'reply' | 'unread' | 'ending' } =>
  row.kind === 'title' || row.kind === 'reply' || row.kind === 'unread' || row.kind === 'ending';
export const sourceKey = (source: Source) => source.seq + ':' + (source.kind === 'block' ? source.index : 'item');

export function userRow(item: Extract<WireItem, { kind: 'user' }>, seq = item.seq): Extract<WireRow, { kind: 'user' }> {
  const { at, text, images, attachments, topic, sendId, spoken, person } = item;
  return { kind: 'user', key: userKey(item.seq, sendId), seq, item: item.seq, at, text, images, attachments, topic, sendId, ...(spoken && { spoken }), ...(person && { person }), counted: countedMessage(item) };
}

export function textRows(item: WireItem, annotations: Store['annotations'], seq = item.seq, index?: number): Extract<WireRow, { kind: 'text' }>[] {
  const indexes = index !== undefined ? [index] : item.kind === 'assistant' ? item.blocks.flatMap((block, i) => visibleText(block) ? [i] : []) : [];
  const { at } = item, topic = 'topic' in item ? item.topic : undefined;
  const firstText = item.kind === 'assistant' ? item.blocks.findIndex(visibleText)
    : item.kind === 'work' && item.role === 'mixed' ? item.parts.find(part => part.type === 'text')?.index : undefined;
  return indexes.flatMap(index => {
    const text = indexedProse(item, index), final = item.final || item.kind === 'assistant' && index < item.blocks.length - 1;
    return text === undefined ? [] : [{ kind: 'text', key: textKey(item.seq, index), seq, item: item.seq, index, at, text, first: firstText === undefined || index === firstText, final, topic,
      ...(postTopic(item) && { post: { at } }), counted: countedMessage(item), annotations: annotations.get(item.seq)?.get(index)?.annotations ?? [] }];
  });
}

export function waitingRow({ prompt, mode }: Pick<Extract<WireRow, { kind: 'waiting' }>, 'prompt' | 'mode'>, seq: number): Extract<WireRow, { kind: 'waiting' }> {
  return { kind: 'waiting', key: keyForSend(prompt.id), seq, prompt, mode };
}

export type RowCache = Map<string, { sig: string; json?: string; row: WireRow; highest?: number }>;

export function highestSource(row: Extract<WireRow, { kind: 'run' }>): number | undefined {
  let highest: number | undefined;
  for (const part of row.parts) {
    const seq = part.type === 'ref' ? part.ref.seq : part.step.source.seq;
    highest = highest === undefined ? seq : Math.max(highest, seq);
  }
  return highest;
}

export function rowCut(rows: readonly WireRow[], index: number, highest = highestSource): boolean {
  const row = rows[index];
  if (row?.kind !== 'user' && row?.kind !== 'text' && row?.kind !== 'notice' && row?.kind !== 'bash') return false;
  for (let at = index - 1; at >= 0; at--) {
    const prior = rows[at];
    if (prior.kind === 'run' && (highest(prior) ?? -1) >= row.seq) return false;
  }
  return true;
}

export function liveKey(model: RowModel, scope: RowScope): string | undefined {
  const entry = model.scopes.get(rowScopeKey(scope)), live = entry?.list.live;
  if (!entry || !live) return;
  const moving = new Set(live.history);
  return entry.list.rows.find(row => row.seq < entry.owned && ('item' in row && moving.has(row.item)
    || row.kind === 'run' && row.parts.some(part => moving.has(part.type === 'ref' ? part.ref.seq : part.step.source.seq))))?.key ?? live.row;
}

export function endRow(row: WireRow, from = row.seq): Extract<WireRow, { kind: 'waiting' | 'card' }> | undefined {
  return row.kind === 'waiting' || row.kind === 'card' ? row.seq < from ? { ...row, seq: from } : row : undefined;
}

function noticeRow(item: WireItem, key: string, seq: number): Extract<WireRow, { kind: 'notice' }> | undefined {
  const notice = noticeOf(item);
  return notice && { kind: 'notice', key, seq, item: item.seq, notice, sendId: 'sendId' in item ? item.sendId : undefined };
}

export function encodeRows(view: View, annotations: Store['annotations'], from: number, cache?: RowCache, displaced?: readonly WireRow[]): { rows: WireRow[]; live?: string } {
  const lookup = (seq: number) => view.items.get(seq);
  const run = ({ key, seq, summary, steps }: RunRow): WireRun => {
    const parts: RunPart[] = [];
    for (const source of steps) {
      const item = lookup(source.seq), ref = sourceRef(item, source) ?? (source.kind === 'item' ? finalItemRef(item) : undefined);
      if (ref) {
        const last = parts.at(-1);
        if (last?.type !== 'ref' || refKey(last.ref) !== refKey(ref)) parts.push({ type: 'ref', ref });
      } else for (const step of stepsOf(lookup, [source])) parts.push({ type: 'step', step });
    }
    const { elapsed, span, failed, aborted } = summary;
    const time: RunTime | undefined = elapsed !== undefined ? { type: 'elapsed', ms: elapsed } : span && { type: 'span', ...span };
    return { key, seq, summary: { ...(time && { time }), failed, aborted }, parts, sends: [...runSends(view.items, steps)] };
  };
  const rows: WireRow[] = [];
  let positions: Map<number, number> | undefined;
  let live: string | undefined;
  for (const [index, row] of view.rows.entries()) {
    const { key, kind } = row, length = rows.length, previous = rows.at(-1)?.seq ?? from;
    const seq = Math.max(row.seq ?? previous, previous);
    const item = row.seq === undefined ? undefined : lookup(row.seq);
    const sendId = item && 'sendId' in item ? item.sendId : undefined;
    const signature = (row: Row) => {
      const parts = (run: RunRow) => run.steps.map(source => [source.kind, source.kind === 'block' ? source.index : undefined, source.seq, lookup(source.seq)?.revision]);
      switch (row.kind) {
        case 'run': return JSON.stringify([kind, seq, row.summary, parts(row), row.refs, row.merged?.map(member => [member.key, member.tailOf,
          member.summary, parts(member), rowIsMoving(member, view.moving)]), index < view.live, index === view.live, live]);
        case 'user': case 'bash': return JSON.stringify([kind, seq, item?.seq, item?.revision]);
        case 'text': return JSON.stringify([kind, seq, item?.seq, item?.revision, row.seq, row.index, annotations.get(row.seq)?.get(row.index)?.seq]);
        case 'waiting': return JSON.stringify([kind, seq, row.mode, row.prompt]);
        case 'notice': return row.warning ? undefined : JSON.stringify([kind, seq, item?.seq, item?.revision]);
        case 'card': return JSON.stringify([kind, seq, row.id, row.sendId]);
        case 'local-user': case 'title': case 'reply': case 'unread': case 'ending': case 'log': return undefined;
      }
    };
    const sig = cache && signature(row), prior = sig !== undefined ? cache?.get(key) : undefined;
    if (prior && prior.sig === sig) rows.push(prior.row);
    else switch (kind) {
      case 'user': if (item?.kind === 'user') rows.push(userRow(item, seq)); break;
      case 'waiting': rows.push(waitingRow(row, seq)); break;
      case 'text': if (item) rows.push(...textRows(item, annotations, seq, row.index)); break;
      case 'run': {
        const last = row.merged?.at(-1);
        const [first, ...middle] = row.merged?.slice(0, -1) ?? [];
        const encoded: WireRow = { kind, ...run(row), seq };
        if (first && last?.tailOf !== undefined) {
          positions ??= new Map([...view.items.keys()].map((seq, index) => [seq, index]));
          const prefix = mergeRuns([first, ...middle], view.items, positions);
          const splitLive = live === undefined && index <= view.live
            ? rowIsMoving(prefix, view.moving) ? prefix.key : rowIsMoving(last, view.moving) ? last.key : undefined
            : undefined;
          encoded.split = { at: last.tailOf, rows: [
            { ...run(prefix), seq },
            { ...run(last), seq: Math.max(seq, last.seq) },
          ], ...(splitLive !== undefined && (index < view.live || splitLive !== key) && { live: splitLive }) };
        }
        rows.push(encoded);
        break;
      }
      case 'notice': if (item && !row.warning) {
        const encoded = noticeRow(item, key, seq);
        if (encoded) rows.push(encoded);
      } break;
      case 'bash': if (item?.kind === 'bash') {
        const { at, command, excludeFromContext, result, topic } = item;
        rows.push({ kind, key, seq, item: item.seq, at, command, excludeFromContext, result, topic, sendId });
      } break;
      case 'card': rows.push({ kind, key, seq, id: row.id, sendId: row.sendId }); break;
      case 'local-user': case 'title': case 'reply': case 'unread': case 'ending': case 'log': break;
    }
    if (rows.length !== length) {
      if (index >= view.live) live ??= key;
      const encoded = rows[length];
      if (sig !== undefined && prior?.row !== encoded) cache?.set(key, { sig, json: JSON.stringify(encoded), row: encoded,
        highest: encoded.kind === 'run' ? highestSource(encoded) : undefined });
    }
  }
  if (cache && displaced) {
    for (const row of displaced) if (!view.index.has(row.key)) cache.delete(row.key);
  } else if (cache && cache.size > rows.length) for (const key of cache.keys()) if (!view.index.has(key)) cache.delete(key);
  return { rows, ...(live !== undefined && { live }) };
}

export type ListKey = TopicId | 'agent';
export type ScopeKey = ListKey | 'inbox' | 'session';
export function rowScopeKey(scope: RowScope): ListKey;
export function rowScopeKey(scope: RowWork['scope']): ScopeKey;
export function rowScopeKey(scope: RowWork['scope']): ScopeKey { return scope.type === 'topic' ? scope.topic : scope.type; }

export function appendText(rows: WireRow[], { key, suffix }: { key: string; suffix: string }, index = rows.findIndex(row => row.key === key && row.kind === 'text')): WireRow[] {
  const row = rows[index];
  return row?.kind === 'text' ? rows.with(index, { ...row, text: row.text + suffix }) : rows;
}
