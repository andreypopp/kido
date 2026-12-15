import { exportParts, findSegments, lowered, matchesIn, type Segment } from '../find.ts';
import { sourceKey, type Source } from '../../runs.ts';
import type { WireItem } from '../../koa-records.ts';
import type { TopicId } from '../../records.ts';
import { FOLD } from './row-text.ts';
import { decoration, runKey } from './rows.ts';
import type { Transcript } from './engine.ts';

type Match = { seq: number; segment: number; start: number };
type Search = { query: string; backwards: boolean; started: boolean; loadedFrom: number | undefined; cursor: Match | undefined };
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
  readonly pending: boolean; readonly covered: number; earlier(): unknown } }) {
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
    const list: Match[] = [];
    for (const item of items()) {
      const entry = cached(item);
      if (entry.needle !== needle) { entry.starts = entry.segments.map(segment => matchesIn(segment, needle)); entry.needle = needle; }
      entry.starts?.forEach((starts, segment) => { for (const start of starts) list.push({ seq: item.seq, segment, start }); });
    }
    return list.map(match => ({ match, at: rowOrder(match.seq, segmentsOf(match.seq)[match.segment]) }))
      .sort((a, b) => a.at - b.at).map(entry => entry.match);
  }
  function target(seq: number, segment: Pick<Segment, 'step' | 'block'> | undefined) {
    const view = transcript.view, owner = segment?.step ? view.owners.get(segment.step) : undefined;
    if (owner) return runKey(owner);
    if (segment?.block !== undefined && view.index.has('t' + seq + '.' + segment.block)) return 't' + seq + '.' + segment.block;
    let keys = rowKeys.get(view);
    if (!keys) {
      keys = new Map();
      for (const row of view.rows) if (row.seq !== undefined && !decoration(row) && (row.kind !== 'run' || !keys.has(row.seq))) keys.set(row.seq, row.key);
      rowKeys.set(view, keys);
    }
    return view.messages.get(seq)?.[0] ?? keys.get(seq);
  }
  function rowOrder(seq: number, segment: Pick<Segment, 'step' | 'block'>) {
    const key = target(seq, segment);
    return key === undefined ? Infinity : transcript.view.index.get(key) ?? Infinity;
  }
  function collapseAt(match: Match, needle: string, backwards: boolean) {
    const segments = segmentsOf(match.seq), segment = segments[match.segment], step = segment.step && transcript.ctx.openers.get(segment.step)?.view;
    const roots = step ? [segment.step && segment.folds.includes(segment.step) ? step.querySelector<HTMLElement>('.ko-run-body') ?? step : step]
      : transcript.view.rows.filter(row => row.seq === match.seq && !decoration(row) && (segment.block === undefined || row.kind === 'text'
        && row.index === segment.block)).flatMap(row => { const el = transcript.rowEl(row.key); return el ? [el] : []; });
    for (const root of roots) {
      const found = locate(root, segments, match, needle.length);
      if (found) { getSelection()?.collapse(backwards ? found.end.node : found.start.node, backwards ? found.end.offset : found.start.offset); return; }
    }
  }
  async function reveal(mine: Search, match: Match, needle: string, backwards: boolean) {
    const generation = transcript.store.epoch, seq = match.seq, segment = segmentsOf(seq)[match.segment];
    const alive = () => search === mine && transcript.store.epoch === generation && segmentsOf(seq)[match.segment]?.text === segment.text
      && segmentsOf(seq)[match.segment]?.folds.join() === segment.folds.join();
    for (const key of segment.folds) transcript.ctx.folds.set(key, true);
    for (const key of segment.fences) transcript.ctx.fences.add(key);
    const key = target(seq, segment);
    if (key === undefined) return false;
    transcript.refresh();
    transcript.navigate({ key, seq, offset: (transcript.last?.viewport ?? 0) / 3 }, 'find');
    for (let turn = 0; turn < 8; turn++) { await transcript.rendered(); if (!alive()) return false; if (transcript.rowEl(key)
      && transcript.scroll.mode.kind !== 'landing') break; }
    for (const fold of segment.folds) transcript.ctx.openers.get(fold)?.open();
    for (const fence of segment.fences) transcript.ctx.fenceOpeners.get(fence)?.open();
    if (!alive()) return false;
    collapseAt(match, needle, backwards);
    return true;
  }
  async function find(query: string, backwards: boolean): Promise<FindAnswer> {
    if (deps.job()) return null;
    const needle = lowered(query);
    if (!needle) { search = undefined; return { index: 0, count: 0, loading: false }; }
    if (search?.query !== needle) search = { query: needle, backwards, started: false, loadedFrom: undefined, cursor: undefined };
    const mine = search, list = allMatches(needle);
    if (deps.history.more) {
      if (!deps.history.pending) {
        if (mine.started && mine.loadedFrom === deps.history.covered) { search = undefined; throw Error('Could not load earlier messages'); }
        mine.started = true; mine.loadedFrom = deps.history.covered;
        void deps.history.earlier();
      }
      return { index: 0, count: list.length, loading: true };
    }
    const direction = mine.started ? mine.backwards : backwards, cursor = mine.cursor;
    mine.started = false;
    if (!list.length) { mine.cursor = undefined; return { index: 0, count: 0, loading: false }; }
    const current = cursor ? list.findIndex(match => match.seq === cursor.seq && match.segment === cursor.segment && match.start === cursor.start) : -1;
    const index = current < 0 ? direction ? list.length - 1 : 0 : (current + (direction ? list.length - 1 : 1)) % list.length;
    mine.cursor = list[index];
    if (!await reveal(mine, list[index], needle, direction)) return { cancelled: true };
    return { index: index + 1, count: list.length, loading: false };
  }
  return {
    find, segmentsOf, context,
    cancel() { search = undefined; },
    reset() { search = undefined; cache.clear(); },
    text: () => {
      const parts = items().flatMap(item => exportParts(item, context()).filter(part => part.text).map(part =>
        ({ at: rowOrder(item.seq, part), seq: item.seq, text: part.text })));
      const waiting = transcript.view.rows.flatMap((row, at) => row.kind === 'waiting' && row.prompt.text
        ? [{ at, seq: undefined, text: row.prompt.text }] : []);
      const ordered = [...parts, ...waiting].sort((a, b) => a.at - b.at);
      return ordered.map((part, at) => (at === 0 ? '' : part.seq !== undefined && part.seq === ordered[at - 1].seq ? '\n' : '\n\n')
        + part.text).join('');
    },
  };
}
