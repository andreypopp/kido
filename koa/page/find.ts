import { sourceKey, visibleText, type Source } from '../runs.ts';
import { markdownLine } from '../markdown-line.ts';
import { markdownPlain } from './markdown.ts';
export { FOLD } from './markdown.ts';
import { noticeOf, noticeText, sessionFields, stepsOf } from '../steps.ts';
import type { TopicId } from '../records.ts';
import type { NoticeData, Step, WireItem } from '../koa-records.ts';

export const postPrefix = 'post to ';

export type Segment = { text: string; lowered: string; folds: string[]; fences: string[]; lazy?: string; step?: string; block?: number; notice?: true };
type FindContext = { owners: ReadonlyMap<string, Source>; fold: number; cwd: string; topicName(id: TopicId): string; open?(source: Source): boolean };

const ownerOf = (context: FindContext, source: Source) => context.owners.get(sourceKey(source)) ?? source;

export function lowered(text: string) {
  let result = '';
  for (let at = 0; at < text.length; at++) { const unit = text[at], lower = unit.toLowerCase(); result += lower.length === 1 ? lower : unit; }
  return result;
}

const makeSegment = (text: string, folds: string[] = [], fences: string[] = [], lazy?: string): Segment => ({ text, lowered: lowered(text), folds, fences, lazy });
const plainSegments = (text: string, ...folds: string[]): Segment[] => text ? [makeSegment(text, folds)] : [];
const proseSegments = (context: FindContext, source: string, key: string, folds: string[], user = false, lazy?: string): Segment[] =>
  markdownPlain(source, context.fold, user).map(part => makeSegment(part.text, folds, part.fence ? [key + ':' + part.fence.block + '.' + part.fence.ordinal] : [], lazy));
const headSegments = (text: string, key: string): Segment[] => { const [first, ...rest] = text.split('\n'); return [...plainSegments(first), ...plainSegments(rest.join('\n'), key)]; };

function noticeSegments(notice: NoticeData, context: FindContext): Segment[] {
  const content = notice.content;
  if (content.type === 'markdown') {
    const [head, ...rest] = content.text.split(/\r\n?|\n/);
    return [...plainSegments(markdownLine(head)), ...proseSegments(context, rest.join('\n'), notice.key, [notice.key])];
  }
  const segments = headSegments(content.type === 'summary' ? content.text : noticeText(notice), notice.key);
  if (content.type === 'command' && content.result.type === 'session') segments.push(...sessionFields(content.result).flatMap(([name, value]) =>
    plainSegments(name + ' ' + value, notice.key)));
  return segments;
}

export function stepSegments(step: Step, context: FindContext, operation: 'find' | 'copy' = 'find'): Segment[] {
  const { key, source, post, label, name, agent, body, detail } = step;
  const run = 'run:' + sourceKey(ownerOf(context, source)), folds = [run, key];
  const parts = step.parts.flatMap(part => {
    switch (part.kind) {
      case 'notice': return operation === 'copy' && part.row.name === 'error'
        ? plainSegments(noticeText(part.row)) : noticeSegments(part.row, context).map(segment =>
          ({ ...segment, folds: [run, ...segment.folds.map(() => key)] }));
      case 'agent': return proseSegments(context, part.text, key, folds);
      case 'prose': return proseSegments(context, part.text, key + ':post', folds);
      case 'cwd': return plainSegments('cwd ' + context.cwd, ...folds);
      case 'log': return plainSegments('log: ' + part.job.log, ...folds);
      default: return plainSegments(part.text, ...folds);
    }
  });
  const title = post ? postPrefix + (post.type === 'name' ? post.name : context.topicName(post.topic)) : label;
  return [...step.kind === 'notice' ? [] : [
    ...name ? plainSegments(name, run) : [],
    ...plainSegments(title, run),
    ...agent || body ? [] : plainSegments(detail, run),
  ], ...body ? proseSegments(context, body.text, key, folds, false, key) : parts].map(segment => ({ ...segment, step: key }));
}

function blockSegments(item: Extract<WireItem, { kind: 'assistant' }>, index: number, context: FindContext, operation?: 'copy'): Segment[] {
  const block = item.blocks[index], source: Source = { kind: 'block', seq: item.seq, index };
  if (block.type === 'text') return visibleText(block) ? proseSegments(context, block.text, sourceKey(source), []).map(segment =>
    ({ ...segment, block: index })) : [];
  return context.open?.(source) ? [] : stepsOf(() => item, [source]).flatMap(step => stepSegments(step, context, operation));
}

export function findSegments(item: WireItem, context: FindContext): Segment[] {
  if (item.kind === 'digest') return [];
  const source: Source = { kind: 'item', seq: item.seq }, open = context.open?.(source), itemOwner = context.owners.get(sourceKey(source));
  if (open && item.kind !== 'assistant') return [];
  const notice = open || item.kind === 'work' && itemOwner ? undefined : noticeOf(item);
  const notices = !notice ? [] : itemOwner ? stepsOf(() => item, [source]).flatMap(step => stepSegments(step, context))
    : noticeSegments(notice, context).map(segment => ({ ...segment, notice: true as const }));
  switch (item.kind) {
    case 'user': return proseSegments(context, item.text, item.seq + ':user', [], true);
    case 'annotations': case 'retopic': return [];
    case 'assistant': return [...item.blocks.flatMap((_, index) => blockSegments(item, index, context)), ...notices];
    case 'work': return [...(item.role === 'mixed' ? item.parts.flatMap(part => part.type === 'text'
      ? proseSegments(context, part.text, sourceKey({ kind: 'block', seq: item.seq, index: part.index }), []).map(segment => ({ ...segment, block: part.index }))
      : []) : []), ...notices];
    case 'agent': case 'job': return stepsOf(() => item, [source]).flatMap(step => stepSegments(step, context));
    case 'notify': case 'command': case 'notice': case 'summary': return notices;
    case 'bash': return [...plainSegments(item.command), ...plainSegments(item.result.output.text, 'bash:' + item.seq)];
  }
}

export function exportParts(item: WireItem, context: FindContext): Pick<Segment, 'text' | 'block' | 'step' | 'notice'>[] {
  if (item.kind === 'user') return [{ text: item.text }];
  if (item.kind === 'work' && item.role === 'mixed') return [...item.parts.flatMap(part => part.type === 'text' ? [{ text: part.text, block: part.index }] : []),
    ...(item.error && !context.owners.has(sourceKey({ kind: 'item', seq: item.seq })) ? [{ text: item.error, notice: true as const }] : [])];
  if (item.kind !== 'assistant') return findSegments(item, context);
  return [...item.blocks.flatMap<Pick<Segment, 'text' | 'block' | 'step'>>((block, index) => block.type === 'text' && visibleText(block)
    ? [{ text: block.text, block: index }] : block.type === 'text' ? []
    : blockSegments(item, index, context, 'copy').map(part => ({ text: part.text, step: part.step }))),
    ...item.error && !context.open?.({ kind: 'item', seq: item.seq }) ? [{ text: item.error }] : []];
}

export function matchesIn(segment: Segment, needle: string): number[] {
  const starts: number[] = [];
  for (let at = needle ? segment.lowered.indexOf(needle) : -1; at >= 0; at = segment.lowered.indexOf(needle, at + needle.length)) starts.push(at);
  return starts;
}
