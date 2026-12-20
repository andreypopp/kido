import type { RunPart, RunTime, WireRow, WireRun } from './koa-records.ts';
import type { Store } from './row-store.ts';
import { indexedProse, mergeRuns, refKey, rowIsMoving, runSends, sourceRef, type RunRow, type View } from './rows.ts';
import { countedMessage, postTopic } from './runs.ts';
import { noticeOf, stepsOf } from './steps.ts';

export function encodeRows(view: View, annotations: Store['annotations'], from: number): { rows: WireRow[]; live?: string } {
  const lookup = (seq: number) => view.items.get(seq);
  const run = ({ key, seq, summary, steps }: RunRow): WireRun => {
    const parts: RunPart[] = [];
    for (const source of steps) {
      const ref = sourceRef(lookup(source.seq), source);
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
    switch (kind) {
      case 'user': if (item?.kind === 'user') {
        const { at, text, images, attachments, topic } = item;
        rows.push({ kind, key, seq, item: item.seq, at, text, images, attachments, topic, sendId, counted: countedMessage(item) });
      } break;
      case 'waiting': rows.push({ kind, key, seq, prompt: row.prompt, mode: row.mode }); break;
      case 'text': if (item) {
        const { index } = row, text = indexedProse(item, index);
        if (text === undefined) break;
        const { at, final } = item, topic = 'topic' in item ? item.topic : undefined;
        rows.push({ kind, key, seq, item: item.seq, index, at, text, final, topic, ...(postTopic(item) && { post: { at } }),
          counted: countedMessage(item), annotations: annotations.get(item.seq)?.get(index)?.annotations ?? [] });
      } break;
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
        const notice = noticeOf(item);
        if (notice) rows.push({ kind, key, seq, item: item.seq, notice, sendId });
      } break;
      case 'bash': if (item?.kind === 'bash') {
        const { at, command, excludeFromContext, result, topic } = item;
        rows.push({ kind, key, seq, item: item.seq, at, command, excludeFromContext, result, topic, sendId });
      } break;
      case 'card': rows.push({ kind, key, seq, id: row.id, sendId: row.sendId }); break;
      case 'local-user': case 'title': case 'reply': case 'unread': case 'ending': case 'log': break;
    }
    if (index >= view.live && rows.length !== length) live ??= key;
  }
  return { rows, ...(live !== undefined && { live }) };
}
