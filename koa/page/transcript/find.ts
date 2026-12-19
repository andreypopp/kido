import { exportParts, findSegments, lowered, matchesIn, type Segment } from '../find.ts';
import { runParts, sourceKey, type Source } from '../../runs.ts';
import type { Ref, WireItem } from '../../koa-records.ts';
import type { TopicId } from '../../records.ts';
import { FOLD, markdownPlain } from '../markdown.ts';
import { decoration, refKey, runKey, sourceRef, textKey, type Row } from './rows.ts';
import type { Transcript } from './engine.ts';

type Match = { segment: number; start: number };
type Location = { type: 'wire'; seq: number } | { type: 'row'; row: Row; segments: Segment[] };
type Search = { query: string; backwards: boolean; started: boolean; loadedFrom: number | undefined; cursor: { key: string; offset: number } | undefined };
type Referenced = { row: Row; ref: Ref; at: number };
export type FindAnswer = { index: number; count: number; loading: boolean } | { cancelled: true } | null;
type Cached = { item: WireItem; view: unknown; segments: Segment[]; needle?: string; starts?: number[][] };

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

export function createFind(transcript: Transcript, deps: { cwd(): string; topicName(id: TopicId): string; job(): boolean; history: { readonly more: boolean;
  readonly pending: boolean; readonly stopped: boolean; readonly covered: number; earlier(): unknown } }) {
  let search: Search | undefined;
  const cache = new Map<number, Cached>(), rowKeys = new WeakMap<Transcript['view'], Map<number, string>>();
  const context = () => ({
    owners: transcript.view.owners, fold: FOLD, cwd: deps.cwd(), topicName: deps.topicName,
    open: (source: Source) => transcript.view.open.has(sourceKey(source)),
    hiddenRun: (source: Source) => source.kind === 'item' && !transcript.view.index.has(runKey(source)) && transcript.view.rows.some(row =>
      row.kind === 'text' && row.seq === source.seq && row.trail),
  });
  const items = () => [...transcript.view.items.keys()].flatMap(seq => { const item = transcript.ctx.item(seq); return item ? [item] : []; });
  function cached(item: WireItem) {
    const entry = cache.get(item.seq);
    if (entry?.item === item && entry.view === transcript.view) return entry;
    const fresh: Cached = { item, view: transcript.view, segments: findSegments(item, context()) };
    cache.set(item.seq, fresh);
    return fresh;
  }
  const segmentsOf = (seq: number) => { const item = transcript.ctx.item(seq); return item ? cached(item).segments : []; };
  function allMatches(needle: string) {
    const list: (Match & { seq: number })[] = [];
    for (const item of items()) {
      const entry = cached(item);
      if (entry.needle !== needle) { entry.starts = entry.segments.map(segment => matchesIn(segment, needle)); entry.needle = needle; }
      entry.starts?.forEach((starts, segment) => { for (const start of starts) list.push({ seq: item.seq, segment, start }); });
    }
    return list;
  }
  function target(seq: number, segment: Pick<Segment, 'step' | 'block' | 'notice'> | undefined) {
    const view = transcript.view, owner = segment?.step ? view.owners.get(segment.step) : undefined;
    if (owner) return runKey(owner);
    if (segment?.notice && view.index.has('n' + seq)) return 'n' + seq;
    if (segment?.block !== undefined && view.index.has(textKey(seq, segment.block))) return textKey(seq, segment.block);
    let keys = rowKeys.get(view);
    if (!keys) {
      keys = new Map();
      for (const row of view.rows) if (row.seq !== undefined && !decoration(row) && (row.kind !== 'run' || !keys.has(row.seq))) keys.set(row.seq, row.key);
      rowKeys.set(view, keys);
    }
    return view.messages.get(seq)?.[0] ?? keys.get(seq);
  }
  function rowOrder(seq: number, segment: Pick<Segment, 'step' | 'block' | 'notice'>) {
    const key = target(seq, segment);
    return key === undefined ? Infinity : transcript.view.index.get(key) ?? Infinity;
  }
  function collapseAt(match: Match, needle: string, backwards: boolean, segments: Segment[], location: Location) {
    const segment = segments[match.segment], step = segment.step && transcript.ctx.openers.get(segment.step)?.view;
    const roots = step ? [segment.step && segment.folds.includes(segment.step) ? step.querySelector<HTMLElement>('.ko-run-body') ?? step : step]
      : location.type === 'row' ? [transcript.rowEl(location.row.key)].filter((el): el is HTMLElement => !!el)
      : transcript.view.rows.filter(row => row.seq === location.seq && !decoration(row) && (segment.block === undefined || row.kind === 'text'
        && row.index === segment.block)).flatMap(row => { const el = transcript.rowEl(row.key); return el ? [el] : []; });
    for (const root of roots) {
      const found = locate(root, segments, match, needle.length);
      if (found) { getSelection()?.collapse(backwards ? found.end.node : found.start.node, backwards ? found.end.offset : found.start.offset); return; }
    }
  }
  async function reveal(mine: Search, match: Match, needle: string, backwards: boolean, location: Location) {
    const binding = transcript.ctx.detailScope(), segments = location.type === 'row' ? location.segments : segmentsOf(location.seq);
    const segment = segments[match.segment];
    const alive = () => search === mine && transcript.ctx.detailScope() === binding && (location.type === 'row' ? transcript.view.index.has(location.row.key)
      : segmentsOf(location.seq)[match.segment]?.text === segment.text && segmentsOf(location.seq)[match.segment]?.folds.join() === segment.folds.join());
    const key = location.type === 'row' ? location.row.key : target(location.seq, segment);
    if (key === undefined) return false;
    const view = transcript.view, row = view.rows[view.index.get(key) ?? -1];
    if (row?.kind === 'run' && row.refs.some(ref => !transcript.ctx.details(ref))) {
      await transcript.ctx.load(row.refs);
      if (!alive() || transcript.view !== view) return false;
    }
    for (const fold of segment.folds) transcript.ctx.folds.set(fold, true);
    for (const fence of segment.fences) transcript.ctx.fences.add(fence);
    if (row && 'preview' in row && row.preview) transcript.expandPreview(key);
    transcript.refresh();
    const seq = location.type === 'row' ? location.row.seq : location.seq;
    transcript.navigate({ key, seq, offset: (transcript.last?.viewport ?? 0) / 3 }, 'anchor');
    for (let turn = 0; turn < 8; turn++) { await transcript.rendered(); if (!alive()) return false; if (transcript.rowEl(key)
      && transcript.scroll.mode.kind !== 'landing') break; }
    for (const fold of segment.folds) transcript.ctx.openers.get(fold)?.open();
    for (const fence of segment.fences) transcript.ctx.fenceOpeners.get(fence)?.open();
    if (!alive()) return false;
    collapseAt(match, needle, backwards, segments, location);
    return true;
  }
  const references = (view: Transcript['view']): Referenced[] => view.rows.flatMap<Referenced>((row, at) => {
    if (row.kind === 'run') return row.refs.map(ref => ({ row, ref, at }));
    const item = row.kind === 'notice' && !row.warning ? transcript.ctx.item(row.seq) : undefined;
    if (item?.kind !== 'digest') return [];
    const ref = sourceRef(item, { kind: 'item', seq: item.seq });
    return ref ? [{ row, ref, at }] : [];
  });
  const detailSegments = ({ row, ref }: Referenced) => (transcript.ctx.details(ref) ?? []).flatMap(raw => {
    const item = transcript.ctx.show(raw), ctx = context();
    const offset = ref.part ?? 0;
    const owners = row.kind === 'run' ? new Map(runParts(item).flatMap(part => {
      if (part.kind === 'boundary') return [];
      const source = part.source;
      return [[sourceKey(source.kind === 'block' ? { ...source, index: source.index + offset } : source), row.owner]];
    })) : ctx.owners;
    return findSegments(item, { ...ctx, owners, open: undefined, hiddenRun: undefined }, offset);
  });
  const joined = (parts: readonly { seq?: number; text: string }[]) => parts.map((part, at) =>
    (at === 0 ? '' : part.seq !== undefined && part.seq === parts[at - 1].seq ? '\n' : '\n\n') + part.text).join('');
  const counts = new Map<string, number>();
  let countContext = '';
  async function find(query: string, backwards: boolean): Promise<FindAnswer> {
    if (deps.job()) return null;
    const needle = lowered(query);
    if (!needle) { search = undefined; return { index: 0, count: 0, loading: false }; }
    if (search?.query !== needle) search = { query: needle, backwards, started: false, loadedFrom: undefined, cursor: undefined };
    const mine = search, list = allMatches(needle), view = transcript.view, binding = transcript.ctx.detailScope(), referenced = references(view);
    const alive = () => mine === search && view === transcript.view && binding === transcript.ctx.detailScope();
    const state = transcript.ctx.host.state();
    const lookup = JSON.stringify([binding, needle, deps.cwd(), 'topics' in state ? state.topics.map(topic => [topic.id, topic.name, topic.archived]) : []]);
    if (lookup !== countContext) { counts.clear(); countContext = lookup; }
    for (const part of referenced) {
      const key = refKey(part.ref);
      if (!counts.has(key) && transcript.ctx.details(part.ref)) {
        counts.set(key, detailSegments(part).reduce((sum, segment) => sum + matchesIn(segment, needle).length, 0));
      }
    }
    const missing = referenced.filter(part => !counts.has(refKey(part.ref)));
    for (let at = 0; at < missing.length; at += 1000) {
      const refs = missing.slice(at, at + 1000).map(part => part.ref);
      const result = await transcript.ctx.readRuns({ type: 'find', query: needle, refs });
      if (!alive() || countContext !== lookup) return { cancelled: true };
      if (result.type !== 'find' || result.counts.length !== refs.length) throw Error('Invalid find response');
      refs.forEach((ref, index) => counts.set(refKey(ref), result.counts[index]));
    }
    const localSends = view.rows.flatMap((row, at) => {
      if (row.kind !== 'local-user') return [];
      const segments = markdownPlain(row.prompt.text, FOLD, true).map(({ text }) => ({ text, lowered: lowered(text), folds: [], fences: [] }));
      const hits = segments.flatMap((segment, index) => matchesIn(segment, needle).map(start => ({ segment: index, start })));
      return [{ at, row, segments, hits, key: row.key, type: 'send' as const, count: hits.length }];
    });
    const count = list.length + localSends.reduce((total, part) => total + part.count, 0)
      + referenced.reduce((total, part) => total + (counts.get(refKey(part.ref)) ?? 0), 0);
    if ((deps.history.more || deps.history.stopped) && !deps.history.pending && mine.started && mine.loadedFrom === deps.history.covered) {
      search = undefined; throw Error('Could not load earlier messages');
    }
    if (deps.history.pending || deps.history.more) {
      if (!deps.history.pending) {
        mine.started = true; mine.loadedFrom = deps.history.covered;
        void deps.history.earlier();
      }
      return { index: 0, count, loading: true };
    }
    const direction = mine.started ? mine.backwards : backwards;
    mine.started = false;
    const order = [
      ...list.map(match => ({ at: rowOrder(match.seq, segmentsOf(match.seq)[match.segment]), seq: match.seq, type: 'local' as const,
        key: JSON.stringify(match), match, count: 1 })),
      ...referenced.map(part => ({ ...part, seq: part.ref.seq, type: 'remote' as const, key: refKey(part.ref), count: counts.get(refKey(part.ref)) ?? 0 })),
      ...localSends,
    ].sort((a, b) => a.at - b.at || ('seq' in a && 'seq' in b ? a.seq - b.seq : 0));
    if (!count) { mine.cursor = undefined; return { index: 0, count: 0, loading: false }; }
    let prior = 0, current = -1;
    for (const part of order) {
      if (mine.cursor?.key === part.key && mine.cursor.offset < part.count) { current = prior + mine.cursor.offset; break; }
      prior += part.count;
    }
    const index = current < 0 ? direction ? count - 1 : 0 : (current + (direction ? count - 1 : 1)) % count;
    let left = index;
    for (const part of order) {
      if (left >= part.count) { left -= part.count; continue; }
      let hit: Match | undefined, location: Location;
      if (part.type === 'local') { hit = part.match; location = { type: 'wire', seq: part.seq }; }
      else if (part.type === 'send') { hit = part.hits[left]; location = { type: 'row', row: part.row, segments: part.segments }; }
      else {
        await transcript.ctx.load(part.row.kind === 'run' ? part.row.refs : [part.ref]);
        if (!alive()) return { cancelled: true };
        const segments = detailSegments(part);
        location = { type: 'row', row: part.row, segments };
        let within = left;
        for (const [segment, text] of segments.entries()) {
          const starts = matchesIn(text, needle);
          if (within < starts.length) { hit = { segment, start: starts[within] }; break; }
          within -= starts.length;
        }
      }
      if (!hit || !await reveal(mine, hit, needle, direction, location)) return { cancelled: true };
      mine.cursor = { key: part.key, offset: left };
      return { index: index + 1, count, loading: false };
    }
    return { cancelled: true };
  }
  return {
    find, segmentsOf, context,
    cancel() { search = undefined; },
    reset() { search = undefined; cache.clear(); counts.clear(); },
    text: () => {
      const parts = items().flatMap(item => exportParts(item, context()).filter(part => part.text).map(part =>
        ({ at: rowOrder(item.seq, part), seq: item.seq, text: part.text })));
      const local = transcript.view.rows.flatMap((row, at) => (row.kind === 'waiting' || row.kind === 'local-user') && row.prompt.text
        ? [{ at, seq: undefined, text: row.prompt.text }] : []);
      const view = transcript.view, referenced = references(view).filter(({ ref, at }) => {
        const details = transcript.ctx.details(ref);
        if (!details) return true;
        for (const raw of details) for (const part of exportParts(transcript.ctx.show(raw), { ...context(), open: undefined, hiddenRun: undefined })) {
          if (part.text) parts.push({ seq: raw.seq, text: part.text, at });
        }
        return false;
      }), binding = transcript.ctx.detailScope();
      const ordered = () => joined([...parts, ...local].sort((a, b) => a.at - b.at || (a.seq ?? 0) - (b.seq ?? 0)));
      if (!referenced.length) return ordered();
      return (async () => {
        for (let at = 0; at < referenced.length; at += 1000) {
          const batch = referenced.slice(at, at + 1000), result = await transcript.ctx.readRuns({ type: 'copy', refs: batch.map(part => part.ref) });
          if (binding !== transcript.ctx.detailScope() || view !== transcript.view) throw Error('The transcript changed');
          if (result.type !== 'copy' || result.groups.length !== batch.length) throw Error('Invalid copy response');
          result.groups.forEach((group, index) => parts.push(...group.filter(part => part.text).map(part => ({ ...part, at: batch[index].at }))));
        }
        return ordered();
      })();
    },
  };
}
