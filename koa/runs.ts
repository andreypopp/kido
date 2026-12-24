import type { Block, FullItem, Item, Ref, Summary, WireAssistant, WireItem, Work } from './koa-records.ts';
import { sourceKey } from './row-wire.ts';
import type { JobEnd, TopicId } from './records.ts';

type Placed = { topic?: TopicId; starts?: boolean; stop?: string; error?: string; final?: boolean; blocks?: readonly Block[]; inbound?: { form: string }; filed?: readonly TopicId[] }
  & ({ kind: 'work'; role: Work['role'] } | { kind: Exclude<WireItem['kind'], 'work'> });
export const isInputForm = (form: string | undefined) => form === 'message' || form === 'steer';
export const terminalStop = (stop: string | undefined) => !!stop && stop !== 'toolUse';
const delivery = (place: Placed) => place.kind === 'agent' || place.kind === 'job' || place.kind === 'notice';
export const isInput = (place: Placed) => place.kind === 'user' || (place.kind === 'work' ? place.role === 'start' || place.role === 'input' && !place.topic
  : delivery(place) && !!place.starts || place.kind === 'agent' && !place.topic && isInputForm(place.inbound?.form));
export const isFilingMessage = (role: Role) => role.type === 'input' || role.type === 'post';
const isWork = (place: Placed) => !place.topic && (place.kind === 'assistant' || place.kind === 'job' || (place.kind === 'agent' || place.kind === 'work') && !isInput(place));
type Edge = { seq: number; topic?: TopicId };
export type Segment = { start?: Edge; joined?: Edge[]; span?: { first: Edge; last: Edge }; tailFrom?: number; end: { type: 'open' } | { type: 'input'; message: Edge } | { type: 'posts'; messages: [Edge, ...Edge[]] } };
export function segmentContext(segment: Segment | undefined): readonly number[] {
  if (!segment) return [];
  const edges = [...(segment.start ? [segment.start] : []), ...segment.joined ?? [], ...(segment.span ? [segment.span.first, segment.span.last] : []), ...(segment.end.type === 'posts' ? segment.end.messages : segment.end.type === 'input' ? [segment.end.message] : [])];
  const seqs = new Set(edges.map(edge => edge.seq));
  if (segment.tailFrom !== undefined && segment.span) for (let seq = segment.span.first.seq; seq <= segment.span.last.seq; seq++) seqs.add(seq);
  return [...seqs];
}
export type Filing = { segments: Map<number, Segment>; folded: Set<Segment>; nextWork?: Edge };
export type Role = { type: 'input' | 'post' | 'joins' | 'inert' } | { type: 'work'; terminal: boolean };
export function filingRole(place: Placed): Role {
  if (isInput(place)) return { type: 'input' };
  if (place.kind === 'assistant' && place.topic && place.blocks?.some(visibleText)) return { type: 'post' };
  if (place.topic && (delivery(place) || place.kind === 'work' && (place.role === 'input' || place.role === 'report'))) return { type: 'joins' };
  if (isWork(place)) return { type: 'work', terminal: place.kind === 'work' ? place.role === 'terminal' : place.kind === 'assistant' && !!place.final && terminalStop(place.stop) };
  return { type: 'inert' };
}
type FilingState = { segment: Segment; closed?: Segment; trailing: number[]; turn?: Set<TopicId> };
export const startFiling = (turn?: Set<TopicId>): FilingState => ({ segment: { end: { type: 'open' } }, trailing: [], turn });
export function fileStep(state: FilingState, edge: Edge, role: Role, member: (segment: Segment, seq: number) => void, change: (segment: Segment, previousOwner: TopicId | undefined, owner: TopicId | undefined, edit: { type: 'add' | 'replace'; topic: TopicId } | undefined) => void, join: (segment: Segment, tail: Segment, seqs: number[]) => void, closing = false): void {
  let { segment, closed, trailing } = state;
  const openAfterPosts = () => {
    if (segment.end.type !== 'posts') return;
    closed = segment; trailing = [];
    segment = { start: segment.end.messages.at(-1), end: { type: 'open' } };
  };
  switch (role.type) {
    case 'input':
      if (segment.end.type === 'open') {
        segment.end = { type: 'input', message: edge };
        const owner = allOwner(undefined, segment);
        for (const topic of segmentTopics(segment) ?? []) change(segment, owner, owner, { type: 'add', topic });
      }
      state.turn?.clear();
      if (edge.topic) state.turn?.add(edge.topic);
      segment = { start: edge, end: { type: 'open' } };
      closed = undefined; trailing = [];
      if (!edge.topic && !closing) member(segment, edge.seq);
      break;
    case 'post': case 'joins': {
      if (role.type === 'joins') openAfterPosts();
      const previousOwner = allOwner(undefined, segment), replace = role.type === 'post' && segment.end.type !== 'posts';
      if (role.type === 'joins') (segment.joined ??= []).push(edge);
      else if (segment.end.type === 'posts') segment.end.messages.push(edge);
      else segment.end = { type: 'posts', messages: [edge] };
      if (edge.topic) {
        state.turn?.add(edge.topic);
        change(segment, previousOwner, allOwner(undefined, segment), role.type === 'joins' ? undefined : { type: replace ? 'replace' : 'add', topic: edge.topic });
      }
      break;
    }
    case 'work':
      openAfterPosts();
      segment.span = { first: segment.span?.first ?? edge, last: edge };
      member(segment, edge.seq);
      if (closed) trailing.push(edge.seq);
      if (closed?.end.type === 'posts' && role.terminal) {
        closed.tailFrom ??= trailing[0];
        closed.span = { first: closed.span?.first ?? segment.span.first, last: edge };
        join(closed, segment, trailing);
        segment = closed; closed = undefined; trailing = [];
      }
      break;
    case 'inert': return;
  }
  state.segment = segment; state.closed = closed; state.trailing = trailing;
}
export function fileSegments(items: Iterable<Placed & { seq: number }>): Filing {
  const segments = new Map<number, Segment>(), folded = new Set<Segment>(), state = startFiling();
  for (const item of items) {
    fileStep(state, { seq: item.seq, topic: item.topic }, filingRole(item), (segment, seq) => segments.set(seq, segment), () => {}, (segment, _tail, seqs) => {
      for (const seq of seqs) segments.set(seq, segment);
      folded.add(segment);
    });
  }
  const { segment } = state;
  return { segments, folded, nextWork: nextWork(segment) };
}
export function nextWork(segment: Segment): Edge | undefined {
  return segment.end.type === 'posts' ? segment.end.messages.at(-1) : firstInputTopic(segment) ?? segment.start;
}
const firstInputTopic = (segment: Segment) => segment.start?.topic ? segment.start : segment.joined?.find(edge => edge.topic);
export const segmentTopics = (segment: Segment | undefined): readonly TopicId[] | undefined => {
  if (!segment || segment.end.type === 'open') return;
  const edges = segment.end.type === 'posts' ? segment.end.messages : [...(segment.start ? [segment.start] : []), ...segment.joined ?? []];
  const topics = [...new Set(edges.flatMap(edge => edge.topic ? [edge.topic] : []))];
  return topics.length ? topics : undefined;
};
export function placeInTopic(item: Placed, topic: TopicId, fresh = false): 'own' | 'wide' | 'none' {
  if (fresh && item.kind !== 'notify' && item.kind !== 'command') return 'none';
  const membership = topicMembership(item);
  return typeof membership === 'string' ? membership : membership.includes(topic) ? 'own' : 'none';
}
export function topicMembership(item: Pick<Placed, 'kind' | 'topic' | 'filed'>): 'none' | 'wide' | readonly TopicId[] {
  switch (item.kind) {
    case 'assistant': case 'user': case 'agent': case 'job': case 'work': return item.topic ? [item.topic] : item.filed ?? 'wide';
    case 'bash': case 'notify': case 'command': case 'notice': return item.topic ? [item.topic] : 'wide';
    case 'summary': case 'digest': return 'wide';
    case 'retopic': case 'annotations': return 'none';
  }
}
export const allOwner = (topic: TopicId | undefined, segment?: Segment) => segment ? segment.end.type === 'posts' ? segment.end.messages[0].topic : firstInputTopic(segment)?.topic : topic;
export function filedPlacement({ segments }: Filing) {
  const topics = new Map<Segment, readonly TopicId[] | undefined>();
  return (item: Placed & { seq: number }): Placed => {
    const segment = segments.get(item.seq);
    if (segment && !topics.has(segment)) topics.set(segment, segmentTopics(segment));
    return { ...item, filed: segment && topics.get(segment) };
  };
}
export function selectTopicRows<T extends Placed & { seq: number }>(items: Iterable<T>, reply: (item: T) => number | undefined, topic: TopicId, since?: number, filing?: Filing): T[] {
  const rows = [...items], placed = filedPlacement(filing ?? fileSegments(rows));
  const own = new Set(rows.filter(item => placeInTopic(placed(item), topic) === 'own').map(item => item.seq));
  const first = rows.findIndex(item => own.has(item.seq));
  return rows.filter((item, at) => {
    const target = reply(item);
    if (target !== undefined) return own.has(target);
    const place = placeInTopic(placed(item), topic);
    return place === 'own' || place === 'wide' && (first >= 0 && at >= first || since !== undefined && item.seq >= since);
  });
}
export type Source = { kind: 'item'; seq: number } | { kind: 'block'; seq: number; index: number };
export function combine(a: Summary, b: Summary): Summary {
  const span = a.span && b.span ? { start: Math.min(a.span.start, b.span.start), end: Math.max(a.span.end, b.span.end) } : a.span ?? b.span;
  return { ...(span && { span }), failed: a.failed || b.failed, aborted: a.aborted || b.aborted };
}

export function mergePostBuckets(posts: Iterable<{ topic: TopicId; span?: Summary['span'] }>, resolve: (topic: TopicId) => TopicId = topic => topic) {
  const buckets = new Map<TopicId, Summary>();
  for (const post of posts) {
    const topic = resolve(post.topic), prior = buckets.get(topic), fact = { span: post.span, failed: false, aborted: false };
    buckets.set(topic, prior ? combine(prior, fact) : fact);
  }
  return [...buckets].map(([topic, { span }]) => ({ topic, span }));
}

// An info line of koa, such as "reloaded", is no work, and can come hours after the run that it joins.
export const isInfoLine = (item: WireItem | undefined) => item?.kind === 'notify' && item.level === 'info';
export function summarize(item: (seq: number) => WireItem | undefined, sources: readonly Source[]): Summary {
  let summary: Summary = { failed: false, aborted: false };
  let abortedItem = -1, lastText = -1;
  const timed = new Set<number>();
  for (const source of sources) if (source.kind === 'block') {
    const row = item(source.seq);
    if (row?.kind === 'assistant' && row.blocks[source.index]?.started !== undefined) timed.add(source.seq);
  }
  const work = sources.filter(source => !isInfoLine(item(source.seq)));
  for (const source of work.length ? work : sources) {
    const row = item(source.seq);
    if (!row) continue;
    if (row.kind === 'work') {
      if (source.kind === 'item' && 'error' in row && row.error) {
        summary = combine(summary, { span: { start: row.at, end: row.at }, failed: true, aborted: false });
      } else {
        const part = row.role === 'mixed' ? row.parts.find(part => source.kind === 'block' && part.index === source.index) : undefined;
        const fact = row.role !== 'mixed' ? row.summary : part?.type === 'work' ? part.summary : undefined;
        if (fact) summary = combine(summary, fact);
        if ('posts' in row) for (const post of row.posts ?? []) summary = combine(summary, { span: post.span, failed: false, aborted: false });
      }
      continue;
    }
    const block = source.kind === 'block' && row.kind === 'assistant' ? row.blocks[source.index] : undefined;
    const moment = block?.ended ?? row.at;
    const span = block?.started === undefined ? (block && (timed.has(row.seq) || block.type === 'tool' && block.state.type === 'not_run')
      ? undefined : { start: moment, end: moment })
      : { start: block.started, end: Math.max(block.started, block.ended ?? (block.type === 'tool' ? block.started + (block.durationMs ?? 0) : block.started),
        row.kind === 'assistant' ? row.ended ?? block.started : block.started) };
    let aborted = false;
    if (source.kind === 'block' && row.kind === 'assistant' && row.stop === 'aborted') {
      if (abortedItem !== row.seq) { abortedItem = row.seq; lastText = row.blocks.findLastIndex(block => block.type === 'text' && !!block.text); }
      aborted = source.index >= lastText;
    }
    summary = combine(summary, { span, failed: failedPart(row, source), aborted });
  }
  return summary;
}

type RunPart = { kind: 'step' | 'aside' | 'notice'; source: Source } | { kind: 'boundary' };
export function shownInTopic(item: WireAssistant, topic: TopicId | ReadonlySet<TopicId>): WireAssistant;
export function shownInTopic(item: FullItem, topic: TopicId | ReadonlySet<TopicId>): FullItem;
export function shownInTopic(item: WireItem, topic: TopicId | ReadonlySet<TopicId>): WireItem;
export function shownInTopic(item: WireItem, topic: TopicId | ReadonlySet<TopicId>): WireItem {
  const hides = (id: TopicId) => typeof topic === 'string' ? id === topic : topic.has(id);
  if (item.kind === 'work' && 'posts' in item && item.posts) {
    const { posts, ...rest } = item;
    let summary = item.summary;
    for (const post of posts) if (!hides(post.topic)) {
      const contribution = { span: post.span, failed: false, aborted: false };
      summary = summary ? combine(summary, contribution) : contribution;
    }
    return { ...rest, summary };
  }
  if (item.kind !== 'assistant') return item;
  const hidden = (block: Block) => block.type === 'tool' && block.post?.type === 'topic' && hides(block.post.topic) && (block.state.type === 'pending' || block.state.type === 'running' || block.state.type === 'done' && !block.state.error);
  return item.blocks.some(hidden) ? { ...item, blocks: item.blocks.map(block => hidden(block) ? { type: 'text', text: '' } : block) } : item;
}
export const visibleText = (block: Block) => block.type === 'text' && block.text.trim() !== '';
export function finalItemRef(item: Item | WireItem | undefined): Ref | undefined {
  if (!item?.final) return;
  switch (item.kind) {
    case 'agent': case 'job': case 'notice': case 'notify': case 'command': case 'summary':
      return { seq: item.seq, revision: item.revision };
  }
}
function* parts(item: WireItem | undefined, final?: boolean): Generator<RunPart> {
  switch (item?.kind) {
    case 'annotations': case 'retopic': return;
    case 'assistant': {
      const seq = item.seq, ended = final ?? item.final;
      for (const [index, block] of item.blocks.entries()) {
        if (block.type === 'text') { if (visibleText(block)) yield { kind: 'boundary' }; }
        else if (!((block.type === 'output' || block.type === 'thinking' && !block.redacted) && !block.text.trim() && (ended || block.ended !== undefined))) yield { kind: 'step', source: { kind: 'block', seq, index } };
      }
      if (item.error) yield { kind: 'notice', source: { kind: 'item', seq } };
      return;
    }
    case 'work': {
      const source = { kind: 'item' as const, seq: item.seq };
      if (item.role === 'mixed') for (const part of item.parts) {
        if (part.type === 'text') yield { kind: 'boundary' };
        else yield { kind: 'step', source: { kind: 'block', seq: item.seq, index: part.index } };
      }
      else if (item.summary || 'posts' in item && item.posts?.length) yield { kind: 'step', source: 'error' in item && item.error
        ? { kind: 'block', seq: item.seq, index: 0 } : source };
      if ('error' in item && item.error) yield { kind: 'notice', source };
      return;
    }
    case 'agent': case 'job': yield { kind: 'step', source: { kind: 'item', seq: item.seq } }; return;
    case 'summary': case 'digest': case 'notice': yield { kind: 'aside', source: { kind: 'item', seq: item.seq } }; return;
    case 'notify': yield { kind: item.level === 'info' ? 'aside' : 'notice', source: { kind: 'item', seq: item.seq } }; return;
    case 'command': yield { kind: 'notice', source: { kind: 'item', seq: item.seq } }; return;
    default: yield { kind: 'boundary' };
  }
}
export const runParts = (item: WireItem | undefined): RunPart[] => [...parts(item)];
export function hasRunStep(item: WireItem): boolean {
  for (const part of parts(item)) if (part.kind === 'step') return true;
  return false;
}
export function firstRunPart(item: WireItem | undefined, final?: boolean): RunPart | undefined {
  const first = parts(item, final).next();
  if (!first.done) return first.value;
}
type Runs = { owners: Map<string, Source>; trailing: Map<number, Source>; steps: Map<string, Source[]> };
export function liveSource(item: WireItem, source: Source): boolean {
  if (item.kind === 'command') return item.result.type === 'compaction' && item.result.state.type === 'running';
  if (item.kind !== 'assistant' || source.kind !== 'block' || item.stop === 'aborted') return false;
  const block = item.blocks[source.index];
  return block.type === 'tool' ? block.state.type === 'running' || block.state.type === 'pending' : block.type !== 'text' && !item.final && block.ended === undefined;
}
const endOf = (item: WireItem, source: Source) => { const block = item.kind === 'assistant' && source.kind === 'block' ? item.blocks[source.index] : undefined;
  return block && block.type !== 'text' ? block.ended ?? (block.type === 'tool' && block.started !== undefined && block.durationMs !== undefined
    ? block.started + block.durationMs : item.at) : item.at; };
export type Open = { steps: Source[]; open: ReadonlySet<string> };
export function openWork(items: readonly WireItem[], from: number, closedAt?: number): Open {
  const live: Source[] = [];
  let suffix: { item: WireItem; source: Source }[] = [];
  for (const item of items) {
    if (item.seq < from) continue;
    if (item.kind === 'work' || item.kind === 'digest') { live.push(...suffix.filter(step => liveSource(step.item, step.source)).map(step => step.source)); suffix = []; continue; }
    for (const part of runParts(item)) {
      if (part.kind === 'boundary') { live.push(...suffix.filter(step => liveSource(step.item, step.source)).map(step => step.source)); suffix = []; }
      else if (part.kind === 'step' || suffix.length || liveSource(item, part.source)) suffix.push({ item, source: part.source });
    }
  }
  const open = suffix.filter(step => closedAt === undefined || liveSource(step.item, step.source) || endOf(step.item, step.source) > closedAt)
    .map(step => step.source);
  return { steps: [...live, ...open], open: new Set(open.map(sourceKey)) };
}
export function runs(list: readonly WireItem[], breaks: ReadonlySet<number>, filing?: Filing, open: ReadonlySet<string> = new Set()): Runs {
  const owners = new Map<string, Source>(), trailing = new Map<number, Source>(), order: (Source | undefined)[] = [];
  let tail: { owner: Source; hasStep: boolean } | undefined;
  for (const item of list) {
    if (breaks.has(item.seq)) tail = undefined;
    for (const part of runParts(item)) {
      if (part.kind === 'boundary') { order.push(undefined); tail = undefined; continue; }
      const key = sourceKey(part.source), opened = open.has(key);
      if (opened && part.kind !== 'step') continue;
      if (part.kind === 'notice' && !tail?.hasStep) { tail = undefined; continue; }
      if (!opened) order.push(part.source);
      tail = { owner: tail?.owner ?? part.source, hasStep: part.kind === 'step' || !!tail?.hasStep };
      owners.set(key, tail.owner);
    }
  }
  if (filing) {
    const ordered = list.some((item, index) => index > 0 && list[index - 1].seq > item.seq) ? list.toSorted((a, b) => a.seq - b.seq) : list;
    trail(ordered, filing, owners, trailing, open);
  }
  for (const [key, owner] of owners) { let next = owner; for (let hop = 0; hop < 8; hop++) { const folded = owners.get(sourceKey(next));
    if (!folded || sourceKey(folded) === sourceKey(next)) break; next = folded; } if (next !== owner) owners.set(key, next); }
  const steps = new Map<string, Source[]>();
  for (const source of order) {
    const owner = source && owners.get(sourceKey(source));
    if (!source || !owner) continue;
    const known = steps.get(sourceKey(owner));
    if (known) known.push(source); else steps.set(sourceKey(owner), [source]);
  }
  return { owners, trailing, steps };
}
export const failedBlock = (block: Block | undefined) => block?.type === 'tool' && (block.state.type === 'done' && block.state.error
  || block.agent?.outcome?.ok === false || !!block.post && block.state.type === 'not_run');
export const jobFailed = (end: JobEnd): boolean => end.type === 'exit' ? end.code !== 0 : end.type !== 'stopped';
export const failedJob = (item: Extract<WireItem, { kind: 'job' }>) => item.event.type === 'ended' && jobFailed(item.event.end);
const failedPart = (item: WireItem, source: Source): boolean => {
  if (item.kind === 'job') return failedJob(item);
  if (item.kind === 'assistant') return source.kind === 'item' ? item.stop === 'error' && !!item.error : failedBlock(item.blocks[source.index]);
  if (item.kind === 'work') {
    if (item.role !== 'mixed') return item.summary?.failed === true || ('error' in item && !!item.error);
    return source.kind === 'item' ? !!item.error : item.parts.some(part => part.index === source.index && part.type === 'work' && part.summary.failed);
  }
  return false;
};
function trail(list: readonly WireItem[], filing: Filing, owners: Map<string, Source>, trailing: Map<number, Source>, open: ReadonlySet<string>) {
  const from = (seq: number) => { let low = 0, high = list.length; while (low < high) { const middle = (low + high) >> 1; if (list[middle].seq < seq) low = middle + 1; else high = middle; } return low; };
  const closed = (item: WireItem) => runParts(item).flatMap(part => part.kind === 'boundary' || open.has(sourceKey(part.source)) ? [] : [part.source]);
  for (const segment of filing.folded) {
    if (!segment.span || segment.tailFrom === undefined || segment.end.type !== 'posts') continue;
    let owner: Source | undefined;
    const tail: Source[] = [];
    for (let at = from(segment.span.first.seq); at < list.length && list[at].seq <= segment.span.last.seq; at++) {
      const item = list[at];
      if (filing.segments.get(item.seq) !== segment) continue;
      if (item.seq < segment.tailFrom) for (const source of closed(item)) owner = owners.get(sourceKey(source)) ?? owner;
      else tail.push(...closed(item));
    }
    if (!tail.length) continue;
    const messages = segment.end.messages;
    const post = (messages.findLast(({ seq }) => list[from(seq)]?.seq === seq) ?? messages[messages.length - 1]).seq;
    const run: Source = owner ?? { kind: 'item', seq: post };
    trailing.set(post, run);
    for (const source of tail) owners.set(sourceKey(source), run);
  }
}

export const countedMessage = (item: WireItem | undefined) => item?.kind === 'user' ? !!(item.text.trim() || item.images.length || item.attachments.length) : item?.kind === 'assistant' ? item.blocks.some(visibleText) : item?.kind === 'work' && item.role === 'mixed' && item.parts.some(part => part.type === 'text');

export function postTopic(item: WireItem): TopicId | undefined {
  return item.kind === 'assistant' && item.post && countedMessage(item) ? item.topic : undefined;
}
