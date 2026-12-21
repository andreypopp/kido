import { lowered, matchesIn, noticeSegments, plainSegments, proseSegments, stepSegments, type FindContext, type Segment } from '../find.ts';
import type { Ref, Step } from '../../koa-records.ts';
import type { TopicId } from '../../records.ts';
import { FOLD } from '../markdown.ts';
import { refKey, runFold } from '../../row-wire.ts';
import { refsOf, sourceSeq, type Row } from './view.ts';
import type { Transcript } from './engine.ts';

type Match = { segment: number; start: number };
type Search = { query: string; backwards: boolean; started: boolean; loadedFrom: number | undefined; cursor: { key: string; offset: number } | undefined };
export type FindAnswer = { index: number; count: number; loading: boolean } | { cancelled: true } | null;

const squash = (text: string) => text.replace(/\s+/g, '');
export function leaves(node: Node, into: Node[] = []) {
  if (node instanceof HTMLElement && node.classList.contains('message-time')) return into;
  if (!node.childNodes.length) { if (node.textContent) into.push(node); }
  else for (const child of node.childNodes) leaves(child, into);
  return into;
}
function locate(row: HTMLElement, segments: Segment[], match: Match, length: number) {
  const segment = segments[match.segment], key = squash(segment.text);
  const earlier = segments.slice(0, match.segment).filter(other => other.step === segment.step && squash(other.text) === key).length;
  const containers: Node[] = [];
  const deepest = (node: Node): boolean => {
    if (!squash(leaves(node).map(leaf => leaf.textContent ?? '').join('')).includes(key)) return false;
    let deeper = false;
    for (const child of node.childNodes) if (child.childNodes.length && deepest(child)) deeper = true;
    if (!deeper) containers.push(node);
    return true;
  };
  deepest(row);
  const container = containers[Math.min(earlier, containers.length - 1)];
  if (!container) return undefined;
  const chars: { node: Node; offset: number }[] = [];
  let flat = '';
  for (const leaf of leaves(container)) { const text = leaf.textContent ?? ''; for (let offset = 0; offset < text.length;
    offset++) if (!/\s/.test(text[offset])) { chars.push({ node: leaf, offset }); flat += text[offset]; } }
  const at = flat.indexOf(key), first = at + squash(segment.text.slice(0, match.start)).length, count = squash(segment.text.slice(match.start,
    match.start + length)).length;
  if (at < 0 || !count || !chars[first] || !chars[first + count - 1]) return undefined;
  return { start: chars[first], end: { node: chars[first + count - 1].node, offset: chars[first + count - 1].offset + 1 } };
}


type Part = { row: Row; key: string } & ({ type: 'local'; segments: Segment[]; matches: Match[] }
  | { type: 'ref'; ref: Ref; row: Extract<Row, { kind: 'run' }> });
type CopyPart = { seq?: number; text: string };

export function rowSegments(row: Row, context: FindContext): Segment[] {
  switch (row.kind) {
    case 'user': case 'text': case 'local-user': {
      const key = row.kind === 'text' ? row.item + ':' + row.index : row.kind === 'user' ? row.item + ':user' : row.key;
      return proseSegments(context, row.kind === 'local-user' ? row.prompt.text : row.text, key, [], row.kind !== 'text');
    }
    case 'notice': return noticeSegments(row.notice, context);
    case 'bash': return [...plainSegments(row.command), ...plainSegments(row.result.output.text, 'bash:' + row.item)];
    default: return [];
  }
}

export function createFind(transcript: Transcript, deps: { cwd(): string; topicName(id: TopicId): string; job(): boolean; history: { readonly more: boolean;
  readonly pending: boolean; readonly stopped: boolean; readonly covered: number; earlier(): unknown } }) {
  let search: Search | undefined, countContext = '';
  const counts = new Map<string, number>();
  const cached = new WeakMap<Row, { context: string; parts: Part[] }>();
  const context = () => ({ fold: FOLD, cwd: deps.cwd(), topicName: deps.topicName });
  function steps(row: Extract<Row, { kind: 'run' }>, input: readonly Step[], operation: 'find' | 'copy') {
    const ctx = context(), fold = runFold(row.key);
    return input.flatMap(step => stepSegments(step, ctx, operation, fold).map(part => ({ ...part, seq: step.source.seq })));
  }
  const hits = (segments: Segment[], needle: string) => segments.flatMap((part, segment) =>
    matchesIn(part, needle).map(start => ({ segment, start })));
  function partsOf(row: Row, lookup: string, needle: string): Part[] {
    const known = cached.get(row);
    if (known?.context === lookup) return known.parts;
    const local = (key: string, segments: Segment[]): Part => ({ row, key, type: 'local', segments, matches: hits(segments, needle) });
    const parts = row.kind === 'run' ? row.parts.map((part): Part =>
      part.type === 'ref' ? { row, key: row.key + ':' + refKey(part.ref), type: 'ref', ref: part.ref }
        : local(row.key + ':' + part.step.key, steps(row, [part.step], 'find'))) : [local(row.key, rowSegments(row, context()))];
    cached.set(row, { context: lookup, parts });
    return parts;
  }
  async function reveal(mine: Search, row: Row, segments: Segment[], match: Match, backwards: boolean) {
    const binding = transcript.ctx.detailScope(), key = row.key, part = segments[match.segment];
    const alive = () => search === mine && binding === transcript.ctx.detailScope() && transcript.view.index.has(key);
    for (const fold of part.folds) transcript.ctx.folds.set(fold, true);
    for (const fence of part.fences) transcript.ctx.fences.add(fence);
    if ('preview' in row && row.preview) transcript.expandPreview(key);
    transcript.refresh();
    transcript.navigate({ key, seq: sourceSeq(row), offset: (transcript.last?.viewport ?? 0) / 3 }, 'anchor');
    for (let turn = 0; turn < 8; turn++) {
      await transcript.rendered();
      if (!alive()) return false;
      if (transcript.rowEl(key) && transcript.scroll.mode.kind !== 'landing') break;
    }
    for (const fold of part.folds) transcript.ctx.openers.get(fold)?.open();
    for (const fence of part.fences) transcript.ctx.fenceOpeners.get(fence)?.open();
    if (!alive()) return false;
    const step = part.step && transcript.ctx.openers.get(part.step)?.view;
    const root = step ? part.step && part.folds.includes(part.step) ? step.querySelector<HTMLElement>('.ko-run-body') ?? step : step : transcript.rowEl(key);
    const found = root && locate(root, segments, match, mine.query.length);
    if (found) getSelection()?.collapse(backwards ? found.end.node : found.start.node, backwards ? found.end.offset : found.start.offset);
    return true;
  }
  async function find(query: string, backwards: boolean): Promise<FindAnswer> {
    if (deps.job()) return null;
    const needle = lowered(query);
    if (!needle) { search = undefined; return { index: 0, count: 0, loading: false }; }
    if (search?.query !== needle) search = { query: needle, backwards, started: false, loadedFrom: undefined, cursor: undefined };
    const mine = search, rows = transcript.view.rows, binding = transcript.ctx.detailScope();
    const alive = () => mine === search && rows === transcript.view.rows && binding === transcript.ctx.detailScope();
    const state = transcript.ctx.host.state();
    const lookup = JSON.stringify([binding, needle, deps.cwd(),
      'topics' in state ? state.topics.map(topic => [topic.id, topic.name, topic.archived]) : [], 'merged' in state ? state.merged : []]);
    if (lookup !== countContext) { counts.clear(); countContext = lookup; }
    const parts = rows.flatMap(row => partsOf(row, lookup, needle));
    const missing = new Map<string, Ref>();
    for (const part of parts) if (part.type === 'ref' && !counts.has(refKey(part.ref))) {
      const key = refKey(part.ref), ready = transcript.ctx.details(part.ref);
      if (ready) counts.set(key, hits(steps(part.row, ready, 'find'), needle).length);
      else missing.set(key, part.ref);
    }
    const refs = [...missing.values()];
    for (let at = 0; at < refs.length; at += 1000) {
      const batch = refs.slice(at, at + 1000), result = await transcript.ctx.readRuns({ type: 'find', query: needle, refs: batch });
      if (!alive() || countContext !== lookup) return { cancelled: true };
      if (result.type !== 'find' || result.counts.length !== batch.length) throw Error('Invalid find response');
      batch.forEach((ref, index) => counts.set(refKey(ref), result.counts[index]));
    }
    const order = parts.map(part => {
      const matches = part.type === 'local' ? part.matches : undefined;
      return { part, matches, count: matches?.length ?? (part.type === 'ref' ? counts.get(refKey(part.ref)) ?? 0 : 0) };
    });
    const count = order.reduce((sum, part) => sum + part.count, 0);
    if ((deps.history.more || deps.history.stopped) && !deps.history.pending && mine.started && mine.loadedFrom === deps.history.covered) {
      search = undefined; throw Error('Could not load earlier messages');
    }
    if (deps.history.pending || deps.history.more) {
      if (!deps.history.pending) { mine.started = true; mine.loadedFrom = deps.history.covered; void deps.history.earlier(); }
      return { index: 0, count, loading: true };
    }
    const direction = mine.started ? mine.backwards : backwards;
    mine.started = false;
    if (!count) { mine.cursor = undefined; return { index: 0, count, loading: false }; }
    let prior = 0, current = -1;
    for (const { part, count } of order) {
      if (mine.cursor?.key === part.key && mine.cursor.offset < count) { current = prior + mine.cursor.offset; break; }
      prior += count;
    }
    const index = current < 0 ? direction ? count - 1 : 0 : (current + (direction ? count - 1 : 1)) % count;
    let left = index;
    for (const { part, matches, count: partCount } of order) {
      if (left >= partCount) { left -= partCount; continue; }
      if (part.row.kind === 'run') {
        await transcript.ctx.load(refsOf(part.row));
        if (!alive()) return { cancelled: true };
      }
      const segments = part.type === 'local' ? part.segments : steps(part.row, transcript.ctx.details(part.ref) ?? [], 'find');
      const match = (matches ?? hits(segments, needle))[left];
      if (!match || !await reveal(mine, part.row, segments, match, direction)) return { cancelled: true };
      mine.cursor = { key: part.key, offset: left };
      return { index: index + 1, count, loading: false };
    }
    return { cancelled: true };
  }
  return {
    find,
    cancel() { search = undefined; },
    reset() { search = undefined; counts.clear(); },
    text() {
      const rows = transcript.view.rows, binding = transcript.ctx.detailScope(), remote = new Map<string, { ref: Ref; group: CopyPart[] }>();
      const groups = rows.flatMap<CopyPart[]>(row => {
        switch (row.kind) {
          case 'user': case 'text': return [[{ seq: row.item, text: row.text }]];
          case 'waiting': case 'local-user': return [[{ text: row.prompt.text }]];
          case 'run': return row.parts.map(part => {
            if (part.type === 'step') return steps(row, [part.step], 'copy');
            const ready = transcript.ctx.details(part.ref);
            if (ready) return steps(row, ready, 'copy');
            const key = refKey(part.ref), pending = remote.get(key);
            if (pending) return pending.group;
            const group: CopyPart[] = [];
            remote.set(key, { ref: part.ref, group }); return group;
          });
          default: return [rowSegments(row, context()).map(part => ({ seq: 'item' in row ? row.item : undefined, text: part.text }))];
        }
      });
      const join = () => {
        const parts = groups.flat().filter(part => part.text);
        return parts.map((part, at) => (at === 0 ? '' : part.seq !== undefined && part.seq === parts[at - 1].seq ? '\n' : '\n\n') + part.text).join('');
      };
      if (!remote.size) return join();
      const missing = [...remote.values()];
      return (async () => {
        for (let at = 0; at < missing.length; at += 1000) {
          const batch = missing.slice(at, at + 1000), result = await transcript.ctx.readRuns({ type: 'copy', refs: batch.map(part => part.ref) });
          if (binding !== transcript.ctx.detailScope() || rows !== transcript.view.rows) throw Error('The transcript changed');
          if (result.type !== 'copy' || result.groups.length !== batch.length) throw Error('Invalid copy response');
          result.groups.forEach((group, index) => batch[index].group.push(...group));
        }
        return join();
      })();
    },
  };
}
