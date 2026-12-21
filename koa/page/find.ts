import { runFold, runKey } from '../row-wire.ts';
import { markdownLine } from '../markdown-line.ts';
import { markdownPlain } from './markdown.ts';
export { FOLD } from './markdown.ts';
import { noticeText, sessionFields } from '../steps.ts';
import type { TopicId } from '../records.ts';
import type { NoticeData, Step } from '../koa-records.ts';

export const postPrefix = 'post to ';

export type Segment = { text: string; lowered: string; folds: string[]; fences: string[]; lazy?: string; step?: string };
export type FindContext = { fold: number; cwd: string; topicName(id: TopicId): string };

export function lowered(text: string) {
  let result = '';
  for (let at = 0; at < text.length; at++) { const unit = text[at], lower = unit.toLowerCase(); result += lower.length === 1 ? lower : unit; }
  return result;
}

const makeSegment = (text: string, folds: string[] = [], fences: string[] = [], lazy?: string): Segment => ({ text, lowered: lowered(text), folds, fences, lazy });
export const plainSegments = (text: string, ...folds: string[]): Segment[] => text ? [makeSegment(text, folds)] : [];
export const proseSegments = (context: FindContext, source: string, key: string, folds: string[], user = false, lazy?: string): Segment[] =>
  markdownPlain(source, context.fold, user).map(part => makeSegment(part.text, folds, part.fence ? [key + ':' + part.fence.block + '.' + part.fence.ordinal] : [], lazy));
const headSegments = (text: string, key: string): Segment[] => { const [first, ...rest] = text.split('\n'); return [...plainSegments(first), ...plainSegments(rest.join('\n'), key)]; };

export function noticeSegments(notice: NoticeData, context: FindContext): Segment[] {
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

export function stepSegments(step: Step, context: FindContext, operation: 'find' | 'copy' = 'find', run = runFold(runKey(step.source))): Segment[] {
  const { key, post, label, name, agent, body, detail } = step;
  const folds = [run, key];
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

export function matchesIn(segment: Segment, needle: string): number[] {
  const starts: number[] = [];
  for (let at = needle ? segment.lowered.indexOf(needle) : -1; at >= 0; at = segment.lowered.indexOf(needle, at + needle.length)) starts.push(at);
  return starts;
}
