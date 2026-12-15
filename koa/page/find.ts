import { sourceKey, visibleText, type Source } from '../runs.ts';
import { markdownLine } from '../markdown-line.ts';
import { markdownPlain } from './markdown.ts';
export { FOLD } from './markdown.ts';
import { agentBody, noticeOf, noticeText, sessionFields, stepInfo, stepParts, toolArgs } from './steps.ts';
import type { TopicId } from '../records.ts';
import type { WireItem } from '../koa-records.ts';

export type Segment = { text: string; lowered: string; folds: string[]; fences: string[]; lazy?: string; step?: string; block?: number; notice?: true };
type FindContext = { owners: ReadonlyMap<string, Source>; fold: number; cwd: string; topicName(id: TopicId): string; hiddenRun?(source: Source): boolean; open?(source: Source): boolean };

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

function blockSegments(item: Extract<WireItem, { kind: 'assistant' }>, at: number, context: FindContext, offset = 0): Segment[] {
  const block = item.blocks[at], index = at + offset, key = sourceKey({ kind: 'block', seq: item.seq, index });
  if (block.type === 'text') return visibleText(block) ? proseSegments(context, block.text, key, []) : [];
  if (context.open?.({ kind: 'block', seq: item.seq, index })) return [];
  const owner = ownerOf(context, { kind: 'block', seq: item.seq, index });
  if (context.hiddenRun?.(owner)) return [];
  const run = 'run:' + sourceKey(owner), folds = [run, key];
  const step = { kind: 'block' as const, block, item, index, args: block.type === 'tool' ? toolArgs(block) : {} }, info = stepInfo(step, context.topicName);
  if (block.type === 'tool' && block.agent) return [...plainSegments(info.label, run), ...proseSegments(context, agentBody(block.agent), key, folds)];
  const thinking = block.type === 'thinking' && !block.redacted;
  const labels = [...block.type === 'tool' && (block.name === 'bash' || info.labelClass === 'path') ? plainSegments(block.name, run) : [], ...plainSegments(info.label, run), ...thinking ? [] : plainSegments(info.detail, run)];
  if (block.type === 'output') return [...plainSegments(info.label, run), ...proseSegments(context, block.text, key, folds, false, key)];
  if (thinking && block.type === 'thinking') return [...labels, ...proseSegments(context, block.text, key, folds, false, key)];
  return [...labels, ...stepParts(step, info, context.cwd, false).flatMap(part => part.kind === 'notice' ? [] : part.kind === 'prose' ? proseSegments(context, part.text, key + ':post', folds) : plainSegments(part.text, ...folds))];
}

export function findSegments(item: WireItem, context: FindContext, offset = 0): Segment[] {
  if (item.kind === 'digest') return [];
  const itemOwner = context.owners.get(sourceKey({ kind: 'item', seq: item.seq })), open = !!context.open?.({ kind: 'item', seq: item.seq });
  if (itemOwner && context.hiddenRun?.(itemOwner) || open && item.kind !== 'assistant') return [];
  const notice = open || item.kind === 'work' && itemOwner ? undefined : noticeOf(item), owner = notice && itemOwner;
  let noticeSegments: Segment[] = [];
  if (notice) {
    const content = notice.content;
    if (content.type === 'markdown') {
      const [head, ...rest] = content.text.split(/\r\n?|\n/);
      noticeSegments = [...plainSegments(markdownLine(head)), ...proseSegments(context, rest.join('\n'), notice.key, [notice.key])];
    } else noticeSegments = headSegments(content.type === 'summary' ? content.text : noticeText(notice), notice.key);
    if (content.type === 'command' && content.result.type === 'session') noticeSegments.push(...sessionFields(content.result).flatMap(([name, value]) => plainSegments(name + ' ' + value, notice.key)));
    if (owner) noticeSegments = noticeSegments.map(segment => ({ ...segment, folds: ['run:' + sourceKey(owner), ...segment.folds.map(() => sourceKey({ kind: 'item', seq: item.seq }))], step: sourceKey({ kind: 'item', seq: item.seq }) }));
    if (!owner) noticeSegments = noticeSegments.map(segment => ({ ...segment, notice: true }));
    if (item.kind !== 'assistant' && item.kind !== 'work') return noticeSegments;
  }
  switch (item.kind) {
    case 'user': return proseSegments(context, item.text, item.seq + ':user', [], true);
    case 'annotations': case 'retopic': return [];
    case 'assistant': return [...item.blocks.flatMap((block, at) => {
      const index = at + offset;
      return blockSegments(item, at, context, offset).map(segment => block.type === 'text' ? { ...segment, block: index }
        : { ...segment, step: sourceKey({ kind: 'block', seq: item.seq, index }) });
    }), ...noticeSegments];
    case 'work': return [...(item.role === 'mixed' ? item.parts.flatMap(part => part.type === 'text'
      ? proseSegments(context, part.text, sourceKey({ kind: 'block', seq: item.seq, index: part.index }), []).map(segment => ({ ...segment, block: part.index }))
      : []) : []), ...noticeSegments];
    case 'agent': {
      const key = sourceKey({ kind: 'item', seq: item.seq }), run = 'run:' + sourceKey(ownerOf(context, { kind: 'item', seq: item.seq }));
      return [...plainSegments(stepInfo({ kind: 'agent', item, args: {} }).label, run), ...proseSegments(context, agentBody(item), key, [run, key])].map(segment => ({ ...segment, step: key }));
    }
    case 'job': {
      const key = sourceKey({ kind: 'item', seq: item.seq }), run = 'run:' + sourceKey(ownerOf(context, { kind: 'item', seq: item.seq }));
      const step = { kind: 'job' as const, item, args: {} }, info = stepInfo(step);
      return [...plainSegments(info.label, run), ...plainSegments(info.detail, run), ...stepParts(step, info, context.cwd, false).flatMap(part => part.kind === 'notice' ? [] : plainSegments(part.text, run, key))].map(segment => ({ ...segment, step: key }));
    }
    case 'notify': case 'command': case 'notice': case 'summary': return noticeSegments;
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
    : blockSegments(item, index, context).map(part => ({ text: part.text, step: item.seq + ':' + index }))),
    ...item.error && !context.open?.({ kind: 'item', seq: item.seq }) ? [{ text: item.error }] : []];
}

export function matchesIn(segment: Segment, needle: string): number[] {
  const starts: number[] = [];
  for (let at = needle ? segment.lowered.indexOf(needle) : -1; at >= 0; at = segment.lowered.indexOf(needle, at + needle.length)) starts.push(at);
  return starts;
}
