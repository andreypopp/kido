import type { Digest, FullItem, Summary, Work } from './koa-records.ts';
import type { TopicId } from './records.ts';
import { combine, isInputForm, mergePostBuckets, runParts, summarize, terminalStop, visibleText, type Source } from './runs.ts';

export function digest(item: Extract<FullItem, { kind: 'summary' }>): Digest {
  const { text, ...header } = item, lf = text.indexOf('\n');
  return { ...header, kind: 'digest', final: true, lead: lf < 0 ? text : text.slice(0, lf) };
}

export function work(item: FullItem, id: number, topic: (id: TopicId) => TopicId): Work | undefined {
  if (!item.final) return;
  const header = { kind: 'work' as const, id, seq: item.seq, through: item.seq, at: item.at, revision: item.revision, final: true as const };
  const summary = (sources: readonly Source[]) => summarize(() => item, sources);
  if (item.kind === 'agent' || item.kind === 'job') {
    const fact = summary([{ kind: 'item', seq: item.seq }]);
    const role = item.starts ? 'start' : item.kind === 'agent' && isInputForm(item.inbound.form) ? 'input' : item.topic ? 'report' : 'work';
    if (role === 'work') return { ...header, role, summary: fact };
    return { ...header, role, ...(item.topic && { topic: item.topic }), summary: fact };
  }
  if (item.kind !== 'assistant' || item.post) return;
  const sources = runParts(item).flatMap(part => part.kind === 'step' ? [part.source] : []);
  const text = item.blocks.some(visibleText);
  if (text) {
    if (!sources.length) return;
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
    return { ...header, role: 'mixed', parts, ...(!tail.length && item.error && { error: item.error }), ended: item.ended };
  }
  const posts: { topic: TopicId; span?: Summary['span'] }[] = [], common: Source[] = [];
  for (const source of sources) {
    const block = source.kind === 'block' ? item.blocks[source.index] : undefined;
    if (block?.type === 'tool' && block.post?.type === 'topic' && block.state.type === 'done' && !block.state.error) {
      posts.push({ topic: block.post.topic, span: summary([source]).span });
    } else common.push(source);
  }
  const failed = !!item.error;
  const fact = common.length ? { ...summary(common), ...(failed && { failed }) } : undefined;
  return { ...header, role: terminalStop(item.stop) ? 'terminal' : 'work', ...(fact && { summary: fact }),
    ...(posts.length && { posts: mergePostBuckets(posts, topic) }), ...(failed && !fact && { error: item.error }), ended: item.ended };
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
