import type { ItemRow } from './koa-contract.ts';
import type { Digest, FullItem, Summary, Work } from './koa-records.ts';
import { parseTopicId, type TopicId } from './records.ts';
import { combine, mergePostBuckets, runParts, summarize, terminalStop, visibleText, type Source } from './runs.ts';

type Posts = NonNullable<Extract<Work, { role: 'work' | 'terminal' }>['posts']>;
// `body`: the compact form of the item needs its text.
export type RangeFact = { role: 'body' } | { role: 'start' | 'input' | 'report'; summary: Summary } | { role: 'work' | 'terminal'; summary?: Summary; posts: Posts; error?: string; ended?: number };

type Said = Extract<FullItem, { kind: 'assistant' }>;
const itemSummary = (item: Said, sources: readonly Source[]) => summarize(() => item, sources);
const steps = (item: Said) => runParts(item).flatMap(part => part.kind === 'step' ? [part.source] : []);
export function assistantRange(item: Said): RangeFact | undefined {
  const sources = steps(item), posts: Posts = [], common: Source[] = [];
  if (item.blocks.some(visibleText)) return sources.length ? { role: 'body' } : undefined;
  for (const source of sources) {
    const block = source.kind === 'block' ? item.blocks[source.index] : undefined;
    if (block?.type === 'tool' && block.post?.type === 'topic' && block.state.type === 'done' && !block.state.error) posts.push({ topic: block.post.topic, span: itemSummary(item, [source]).span });
    else common.push(source);
  }
  const failed = !!item.error;
  return { role: terminalStop(item.stop) ? 'terminal' : 'work', posts, ended: item.ended,
    ...(common.length ? { summary: { ...itemSummary(item, common), ...(failed && { failed }) } } : failed && { error: item.error }) };
}
export function rowRange(row: ItemRow, root: boolean, posts: readonly ItemRow[]): RangeFact | undefined {
  const { start, end } = row;
  switch (row.kind) {
    case 'summary': return { role: 'body' };
    case 'agent': case 'job': {
      const summary = { span: { start: row.at, end: row.at }, failed: row.failed, aborted: false };
      if (root && row.movable) return;
      if (root && row.starts) return { role: 'start', summary };
      if (row.input) return { role: 'input', summary };
      return root && row.topic !== undefined ? { role: 'report', summary } : { role: 'work', summary, posts: [] };
    }
    case 'assistant':
      if (row.cut) return { role: 'work', posts: [] };
      if (!root && row.shown) return { role: 'body' };
      return { role: row.role === 'terminal' ? 'terminal' : 'work',
        posts: posts.flatMap(({ topic, start, end, failed }) => { const id = parseTopicId(topic); return id && start !== undefined && end !== undefined && !failed ? [{ topic: id, span: { start, end } }] : []; }),
        ...(start !== undefined && end !== undefined ? { summary: { span: { start, end }, failed: row.failed, aborted: row.aborted } } : row.error !== undefined && { error: row.error }) };
  }
}

type Header = Pick<Work, 'id' | 'seq' | 'at' | 'revision'>;
export function work(fact: Exclude<RangeFact, { role: 'body' }>, header: Header, topic: TopicId | undefined, resolve: (id: TopicId) => TopicId): Work {
  const range = { ...header, kind: 'work' as const, through: header.seq, final: true as const };
  if (!('posts' in fact)) return { ...range, role: fact.role, ...(topic && { topic }), summary: fact.summary };
  const { posts, ...rest } = fact;
  return { ...range, ...rest, ...(posts.length && { posts: mergePostBuckets(posts, resolve) }) };
}
export function bodyRange(item: FullItem, id: number | undefined): Digest | Work | undefined {
  if (item.kind === 'summary') {
    const { text, ...header } = item, lf = text.indexOf('\n');
    return { ...header, kind: 'digest', final: true, lead: lf < 0 ? text : text.slice(0, lf) };
  }
  if (item.kind !== 'assistant' || id === undefined) return;
  const summary = (sources: readonly Source[]) => summarize(() => item, sources);
  const sources = runParts(item).flatMap(part => part.kind === 'step' ? [part.source] : []);
  if (!sources.length || !item.blocks.some(visibleText)) return;
  const parts: Extract<Work, { role: 'mixed' }>['parts'] = [];
  let index = 0, cursor = 0;
  const take = (before: number) => {
    const start = cursor;
    let source = sources[cursor];
    while (source?.kind === 'block' && source.index < before) source = sources[++cursor];
    return sources.slice(start, cursor);
  };
  for (const [at, block] of item.blocks.entries()) {
    if (block.type !== 'text' || !visibleText(block)) continue;
    const stretch = take(at);
    if (stretch.length) parts.push({ type: 'work', index, summary: summary(stretch) });
    parts.push({ type: 'text', index: at, text: block.text });
    index = at + 1;
  }
  const tail = take(item.blocks.length);
  if (tail.length) {
    const fact = summary(tail); fact.failed ||= !!item.error;
    parts.push({ type: 'work', index, summary: fact });
  }
  return { kind: 'work', id, seq: item.seq, through: item.seq, at: item.at, revision: item.revision, final: true, role: 'mixed', parts, ...(!tail.length && item.error && { error: item.error }), ended: item.ended };
}
export function extendWork(first: Work, next: Work): Work | undefined {
  if (first.through + 1 !== next.seq || first.role === 'terminal' || first.role === 'input' || next.role === 'input' || first.role === 'start' || next.role === 'start'
    || first.role === 'mixed' || next.role === 'mixed' || 'error' in first && first.error) return;
  if (first.role === 'report' || next.role === 'report') {
    if (first.role !== 'report' || next.role !== 'report' || first.topic !== next.topic) return;
    return { ...first, through: next.through, summary: combine(first.summary, next.summary) };
  }
  if (first.role !== 'work' || next.role !== 'work' && next.role !== 'terminal') return;
  const summary = first.summary && next.summary ? combine(first.summary, next.summary) : first.summary ?? next.summary;
  const posts = mergePostBuckets([...first.posts ?? [], ...next.posts ?? []]);
  const ended = first.ended !== undefined && next.ended !== undefined ? Math.max(first.ended, next.ended) : next.ended ?? first.ended;
  return { ...first, role: next.role, through: next.through, summary, ended, error: next.error,
    posts: posts.length ? posts : undefined };
}
