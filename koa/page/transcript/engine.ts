import type { Ref, RowRecord, RunsOperation, Step, WireRow } from '../../koa-records.ts';
import type { TopicId } from '../../records.ts';
import type { PromptResult } from '../../koa-records.ts';
import { applyRows, createRowModel, workOf, type RowModel } from '../../row-client.ts';
import { rowScopeKey } from '../../row-wire.ts';
import { runFold } from '../../row-wire.ts';
import { present, refsOf, sendIds, sourceSeq, type InboxVisit, type LocalSend, type SendPlacement,
  type Row, type RowKey, type View, type ViewScope } from './view.ts';
import { isMarkStop, markAnchor, markOf, markOffset, pageStep, resolveMark, walkMark, type Mark, type MarkFrame } from './mark.ts';
import { arrange, rowAt, span, type Height, type Layout, type Spacing } from './layout.ts';
import { anchorAt, anchorOn, following, inbox, place, reduce, remember, scrollInitial, type Anchor, type Room, scopeKey, type Scope, type Scroll,
  type ScrollInput, type ScrollMemory } from './scroll.ts';
import { installRecord, isUnread, postTopic, readPosts, readThrough, readTimes, readable, rootLedger, type Ledger, type RootLedger,
  type Unread } from './unread.ts';
import { element, firstTextBox, type Ctx, type Host, type RowView } from './dom.ts';
import { phase } from '../working.ts';

import { callSignal } from '../call.ts';
import { calls } from '../../koa-calls.ts';
import { textRow } from './row-text.ts';
import { runRow } from './row-run.ts';
import { plainRow } from './row-plain.ts';

function threadAt(view: View, index: number) {
  const ranges = view.threads;
  if (!ranges) return;
  let low = 0, high = ranges.length;
  while (low < high) { const mid = (low + high) >> 1; if (ranges[mid].reply < index) low = mid + 1; else high = mid; }
  const range = ranges[low];
  if (range && range.title <= index) return range;
}

type Env = Host & {
  scope(): Scope;
  rowScope(): ViewScope;
  history: { readonly pending: boolean; readonly older: boolean; unloaded(seq: number): boolean; fill(): void; anchor(generation: number): void };
  job: { rows(): ArrayLike<HTMLElement>; start(): number; earlier(): Promise<boolean> };
  settled(): boolean;
  attended(): boolean;
  dock(): number;
  sendEdge(): number;
  heldSend(): string | undefined;
  latest(show: boolean, count: number): void;
  moved(): void;
  unread(): void;
  prepare(): void;
  presentationReady(): boolean;
  applyDockResize(): void;
  rendered(): void;
  markLost(): void;
  clearMainMark(): void;
};
type Mounted = { row: Row; view: RowView };
type Send = { clear?: () => void; placed?: SendPlacement };

const lines = (text: string) => { let count = 1; for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) count++; return count; };

function inFlow(parent: Element, last: boolean): Element | undefined {
  const nodes = [...parent.childNodes];
  if (last) nodes.reverse();
  for (const child of nodes) {
    if (!(child instanceof HTMLElement)) { if (child.textContent?.trim()) return; continue; }
    const style = getComputedStyle(child);
    if (style.display === 'none' || style.position === 'absolute' || style.position === 'fixed' || style.float === 'left' || style.float === 'right') continue;
    return child;
  }
}
function edge(row: Element, last: boolean): number {
  let margin = 0;
  for (let node = inFlow(row, last); node; node = inFlow(node, last)) {
    const style = getComputedStyle(node);
    margin = Math.max(margin, parseFloat(last ? style.marginBottom : style.marginTop) || 0);
    const display = style.display ?? 'block', overflow = style.overflow ?? 'visible';
    if (parseFloat(last ? style.paddingBottom : style.paddingTop) || parseFloat(last ? style.borderBottomWidth : style.borderTopWidth)) break;
    if (display !== 'block' && display !== 'list-item' || overflow !== 'visible' && overflow !== 'clip' || last && parseFloat(style.minHeight)) break;
  }
  return margin;
}

export function createTranscript(env: Env, memory?: ScrollMemory) {
  let model = createRowModel();
  const marked = new Set<HTMLElement>();
  let heights = new Map<RowKey, Height>(), mounted = new Map<RowKey, Mounted>();
  let sends = new Map<string, Send>();
  function pruneSend(owner: Map<string, Send>, id: string, send: Send) {
    if (!send.clear && !send.placed) owner.delete(id);
  }
  function sendOwner(origin: Pick<Scope, 'view' | 'sessionId'>) {
    if (origin.view === bound.view && origin.sessionId === bound.sessionId) return sends;
    if (root?.ledger.view === origin.view && root.ledger.sessionId === origin.sessionId) return root.presentation?.sends;
  }
  function invalidateSendView(owner: Map<string, Send>) {
    if (owner === sends) viewKey = '';
    else if (root?.presentation) root.presentation.viewKey = '';
  }
  function clearSentDraft(id: string) {
    const send = sends.get(id), clear = send?.clear;
    if (!send || !clear) return;
    delete send.clear;
    pruneSend(sends, id, send);
    clear();
  }
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  type SlideOrigin = { type: 'tail' } | { type: 'row'; top: number };
  let slide: { type: 'pending'; id: string; from: SlideOrigin } | { type: 'tail'; id: string; glide: number; animation: Animation }
    | { type: 'row'; id: string; row: HTMLElement; animation: Animation } | undefined;
  reducedMotion.addEventListener('change', endSlide);
  function endSlide() {
    const running = slide?.type !== 'pending' ? slide : undefined;
    slide = undefined;
    if (!running) return;
    running.animation.cancel();
    if (running.type === 'row') running.row.classList.remove('send-moving');
    const list = element('items');
    delete list.dataset.sendSlide;
    list.style.removeProperty('--send-slide-distance');
    list.style.removeProperty('--send-slide-glide');
  }
  const inputs: ScrollInput[] = [], arrivals = new Set<number>(), waiters: (() => void)[] = [];
  let bound = env.scope(), scroll: Scroll = scrollInitial(bound, memory);
  let ledger: Ledger = bound.type === 'root' ? rootLedger(bound.view, bound.sessionId) : { type: 'child', unread: new Set() };
  let root: { ledger: RootLedger; model: RowModel; presentation?: ReturnType<typeof presentation> } | undefined =
    ledger.type === 'root' ? { ledger, model } : undefined;
  const emptyView: View = { rows: [], index: new Map(), posts: new Map(), messages: new Map(), sends: new Map(), live: 0 };
  const emptyLayout = arrange(emptyView, heights, () => 0, spacing(), () => false);
  let view = emptyView, viewKey = '', layout: Layout = emptyLayout;
  let pending: { kind: 'frame'; id: number } | { kind: 'timer'; id: ReturnType<typeof setTimeout> } | undefined;
  let stale = false, itemsHeight = 0, roomHeight = 0, metrics = { width: 0, lh: 0, title: 0, ending: 0, inset: 0 },
    gaps: Spacing | undefined, relayout = false,
    selected: [RowKey,
    RowKey] | undefined, focusedReply: RowKey | undefined, latest = '', fontsReady = false,
    allowance: { base: number; held: number } | undefined;
  let last: { top: number; max: number; end: number; origin: number; viewport: number; lead: number; head?: { top: number; height: number } } | undefined;
  type Detail = { revision: number } & ({ type: 'loading'; read: Promise<void> } | { type: 'ready'; steps: readonly Step[] });
  const cache = new Map<number, Map<Ref['part'], Detail>>();
  const binding = () => JSON.stringify([bound.view, bound.sessionId, model.epoch]);
  const request = async (data: RunsOperation) => {
    const epoch = model.epoch, address = binding(), scope = bound;
    if (!epoch) throw Error('The transcript is not ready');
    const labels = () => { const state = env.state(); return JSON.stringify([state.home, state.cwd, 'topics' in state ? state.topics.map(topic =>
      [topic.id, topic.name, topic.archived]) : [], 'merged' in state ? state.merged : []]); };
    const context = data.type === 'details' ? undefined : labels();
    const response = await calls.runs({ ...data, epoch, view: scope.view, sessionId: scope.sessionId,
      ...(scope.type === 'root' ? { topic: scope.selection.type === 'all' ? 'all' : scope.selection.topic } : {}) }, callSignal());
    if (response.epoch !== epoch || response.type !== data.type || binding() !== address
      || context !== undefined && (scopeKey(scope) !== scopeKey(bound) || context !== labels())) throw Error('The transcript changed');
    return response;
  };
  const load = async (refs: readonly Ref[]) => {
    const pending: Promise<void>[] = [], missing: Ref[] = [];
    for (const ref of refs) {
      const known = cache.get(ref.seq)?.get(ref.part);
      if (known?.revision !== ref.revision) missing.push(ref); else if (known.type === 'loading') pending.push(known.read);
    }
    if (missing.length) {
      const read = request({ type: 'details', refs: missing }).then(result => {
        if (result.type !== 'details' || result.groups.length !== missing.length || result.groups.some(({ ref }, i) => ref.seq !== missing[i].seq
          || ref.revision !== missing[i].revision || ref.part !== missing[i].part)) throw Error('Invalid run response');
        for (const { ref, steps } of result.groups) {
          const parts = cache.get(ref.seq), slot = parts?.get(ref.part);
          if (slot?.type === 'loading' && slot.read === read) parts?.set(ref.part, { type: 'ready', revision: ref.revision, steps });
        }
      }).catch(error => {
        for (const ref of missing) {
          const parts = cache.get(ref.seq), slot = parts?.get(ref.part);
          if (slot?.type === 'loading' && slot.read === read) parts?.delete(ref.part);
        }
        throw error;
      });
      for (const ref of missing) {
        let slots = cache.get(ref.seq);
        if (!slots) cache.set(ref.seq, slots = new Map());
        slots.set(ref.part, { type: 'loading', revision: ref.revision, read });
      }
      pending.push(read);
    }
    await Promise.all(pending);
  };
  const rowContext = () => ({ folds: new Map(), fences: new Set<string>(), openers: new Map(), fenceOpeners: new Map(),
    texts: new Map(), tails: new Set<HTMLElement>(), removals: new Map() });
  const ctx: Ctx = {
    previewExpanded: key => expandedPreviews.has(key), expandPreview,
    host: env,
    load, readRuns: request, detailScope: () => binding() + scopeKey(bound),
    refCurrent(ref) { return view.rows.some(row => row.kind === 'run' && refsOf(row).some(current =>
      current.seq === ref.seq && current.part === ref.part && current.revision === ref.revision)); },
    details(ref) { const entry = cache.get(ref.seq)?.get(ref.part); return entry?.type === 'ready' && entry.revision === ref.revision
      ? entry.steps : undefined; },
    ...rowContext(),
    mark(target) {
      let row: Element | null = target;
      while (row && !(row instanceof HTMLElement && row.classList.contains('row') && row.dataset.key !== undefined)) row = row.parentElement;
      if (row instanceof HTMLElement) { marked.add(row); schedule(); }
    },
    toggle(line, change) {
      const at = rowOf(line), before = line.getBoundingClientRect().top, hadRoom = scroll.room && roomHeight > 0;
      change();
      if (at === undefined) return;
      measure();
      const row = view.rows[at], top = element('scroll').scrollTop, origin = originOf();
      const moved = line.isConnected ? line.getBoundingClientRect().top - before : 0;
      inputs.push({ type: 'toggle', anchor: { key: row.key, seq: sourceSeq(row), offset: origin + layout.tops[at] - (top + moved) } });
      render();
      if (scroll.mode.kind === 'reader' && !hadRoom && !(scroll.room && roomHeight > 0) && last && last.max - last.top <= 2) {
        inputs.push({ type: 'latest' }); render();
      }
    },
    schedule: () => schedule(),
  };
  const observeNext = new Set<HTMLElement>();
  let resizing = false, observeFrame: number | undefined;
  const resizes = typeof ResizeObserver === 'function' ? new ResizeObserver(entries => {
    let changed = false;
    for (const { target } of entries) if (target instanceof HTMLElement) {
      const known = target.dataset.key && heights.get(target.dataset.key);
      if (known && known.exact && target.getBoundingClientRect().height === known.px) continue;
      marked.add(target);
      changed ||= !!(known && known.exact) || bound.type === 'view';
    }
    const ending = scroll.mode.kind === 'landing' && scroll.mode.target.at === 'end';
    if ((!marked.size && !ending) || !fontsReady) return;
    if ((!changed && !ending) || scopeKey(scroll.scope) !== scopeKey(bound)) { schedule(); return; }
    resizing = true;
    try { render(); } finally { resizing = false; }
    if (observeNext.size && observeFrame === undefined) observeFrame = requestAnimationFrame(() => {
      observeFrame = undefined;
      for (const row of observeNext) resizes?.observe(row);
      observeNext.clear();
    });
  }) : undefined;
  const originOf = () => element('transcript').offsetTop + element('items').offsetTop;
  const rowOf = (target: Node) => { const list = element('items'); let row: Node | null = target; while (row
    && row.parentNode !== list) row = row.parentNode; const key = row instanceof HTMLElement ? row.dataset.key : undefined; return key === undefined
      ? undefined : view.index.get(key); };

  function spacing(): Spacing {
    const probe = document.getElementById('gauge'), style = probe && getComputedStyle(probe), px = (value: string | undefined) => parseFloat(value ?? '') || 0;
    return { block: px(style?.paddingBottom), compact: px(style?.paddingTop), title: px(style?.marginTop), reply: px(style?.marginBottom),
      lead: px(style?.borderTopWidth) };
  }
  const open = (row: Row) => {
    switch (row.kind) {
      case 'run': return ctx.folds.get(runFold(row.key)) === true;
      case 'bash': return ctx.folds.get('bash:' + row.item) !== false;
      case 'card': return ctx.folds.get('live-bash:' + row.id) !== false;
      default: return false;
    }
  };
  const estimate = (row: Row) => {
    const lh = metrics.lh || 20;
    switch (row.kind) {
      case 'local-user': case 'waiting': return lines(row.prompt.text) * lh + 12;
      case 'user': return lines(row.text) * lh + 12;
      case 'text': return lines(row.text) * lh;
      case 'title': return metrics.title;
      case 'reply': return lh + 12;
      case 'ending': return metrics.ending || lh;
      default: return lh;
    }
  };
  function relaid() { layout = arrange(view, heights, estimate, gaps ??= spacing(), open); }

  let visit: InboxVisit = { waiting: new Set(), users: new Map() };
  const expandedPreviews = new Set<RowKey>();
  function expandPreview(key: RowKey) {
    expandedPreviews.add(key);
    const entry = mounted.get(key);
    if (entry) entry.view.update(entry.row, false);
    schedule();
  }
  const inInbox = () => inbox(bound);
  let projectedList: unknown, projectedTopics: unknown, projectedUnread: unknown;
  const epoch = () => model.epoch ?? '';
  function reproject() {
    const scope = env.rowScope(), held = env.heldSend();
    const topics = scope.type === 'inbox' ? scope.topics : undefined;
    const unread = topics && ledger.type === 'root' ? ledger.record : undefined;
    const list = scope.type === 'inbox' ? model.threads : model.scopes.get(rowScopeKey(scope))?.list;
    const key = JSON.stringify([model.epoch, scope.type, scope.type === 'topic' && scope.topic, held, line(),
      topics && ledger.type === 'root' ? readTimes(ledger) : null]);
    if (key === viewKey && list === projectedList && topics === projectedTopics && unread === projectedUnread) return false;
    viewKey = key; projectedList = list; projectedTopics = topics; projectedUnread = unread;
    const next = present(model, scope, ledger, [...sends.values()].flatMap(send => send.placed ? [send.placed] : []),
      inInbox() ? undefined : line(), env.warning, visit, held, view.index);
    if (!next.threads && !view.threads && next.rows.length === view.rows.length && next.rows.every((row, at) => {
      const prior = view.rows[at];
      return row === prior || row.kind === 'text' && prior.kind === 'text' && row.key === prior.key && row.final === prior.final
        || JSON.stringify(row) === JSON.stringify(prior);
    })) Object.assign(view, next, { index: view.index });
    else view = next;
    return true;
  }
  const line = () => ledger.type === 'root' && ledger.line.type === 'at' ? ledger.line.seq : undefined;
  function* shownPosts(seqs: Iterable<number> = view.posts.keys()) {
    for (const seq of seqs) { const row = view.posts.get(seq); if (row) yield row; }
  }
  function read(seqs?: Iterable<number>, topic?: TopicId) {
    if (readPosts(ledger, epoch(), shownPosts(seqs), topic)) env.unread();
  }

  function mount(at: number): Mounted {
    const row = view.rows[at];
    let entry = mounted.get(row.key);
    if (!entry) {
      const rowView = row.kind === 'text' ? textRow(ctx, row) : row.kind === 'run' ? runRow(ctx, row) : plainRow(ctx, row);
      rowView.el.dataset.key = row.key;
      if (isMarkStop(row)) rowView.el.id = 'transcript-row-' + row.key;
      rowView.el.classList.add('row');
      entry = { row, view: rowView };
      mounted.set(row.key, entry);
      element('items').append(rowView.el);
      if (resizing) observeNext.add(rowView.el); else resizes?.observe(rowView.el);
      rowView.update(row, false);
      marked.add(rowView.el);
    }
    return entry;
  }
  function unmount(key: RowKey) {
    const entry = mounted.get(key);
    if (!entry) return;
    mounted.delete(key);
    if (key === focusedReply) focusedReply = undefined;
    const el = entry.view.el;
    for (const registry of [ctx.openers, ctx.fenceOpeners]) for (const [name, opener] of [...registry]) if (el.contains(opener.view)) registry.delete(name);
    for (const [name, memo] of [...ctx.texts]) if (el.contains(memo.view)) ctx.texts.delete(name);
    entry.view.dispose(); detach(el);
  }
  function detach(el: HTMLElement) {
    observeNext.delete(el); resizes?.unobserve(el); el.remove(); marked.delete(el);
  }
  function measure() {
    const updates = [...marked].flatMap(el => {
      const key = el.dataset.key, update = key && mounted.get(key)?.view.measure?.();
      return update ? [update] : [];
    });
    for (const update of updates) update();
    let changed = false;
    for (const el of [...marked]) {
      marked.delete(el);
      const key = el.dataset.key;
      if (key === undefined || !el.isConnected || !mounted.has(key)) continue;
      const px = el.getBoundingClientRect().height, lead = inInbox() ? 0 : edge(el, false), trail = inInbox() ? 0 : edge(el, true), known = heights.get(key);
      if (known?.exact && known.px === px && known.lead === lead && known.trail === trail) continue;
      heights.set(key, { px, exact: true, lead, trail }); changed = true;
    }
    if (changed) relaid();
    return changed;
  }

  function mountWindow(target: number, viewport: number, origin: number, stickyInset: number | undefined, glide: number,
    clears: Map<RowKey, string>) {
    const list = element('items'), wanted = new Set<number>();
    if (!view.rows.length) { for (const key of [...mounted.keys()]) unmount(key); return true; }
    const [first, lastRow] = span(layout, target - origin, viewport, 0);
    const above = glide ? span(layout, target - origin - glide, viewport + glide, 0)[0] : first;
    for (let at = above; at <= lastRow; at++) wanted.add(at);
    if (stickyInset !== undefined) {
      const thread = threadAt(view, rowAt(layout, target - origin + stickyInset));
      if (thread) wanted.add(thread.title);
    }
    for (let at = view.live; at < view.rows.length; at++) wanted.add(at);
    const pin = (key: RowKey | undefined) => { const at = key === undefined ? undefined : view.index.get(key); if (at !== undefined) wanted.add(at); };
    pin(focusedReply);
    if (selected) { const from = view.index.get(selected[0]), to = view.index.get(selected[1]); if (from !== undefined
      && to !== undefined) for (let at = Math.min(from, to); at <= Math.max(from, to); at++) wanted.add(at); }
    const [low, high] = span(layout, target - origin, viewport, viewport), deadline = performance.now() + 8;
    let complete = true;
    for (let distance = 0; low + distance <= high || high - distance >= low; distance++) {
      if (performance.now() > deadline) { complete = false; break; }
      for (const at of [first - distance - 1, lastRow + distance + 1]) if (at >= low && at <= high) wanted.add(at);
      if (first - distance - 1 < low && lastRow + distance + 1 > high) break;
    }
    const keys = new Set([...wanted].map(at => view.rows[at].key));
    for (const key of [...mounted.keys()]) if (!keys.has(key)) unmount(key);
    const activeAt = document.activeElement ? rowOf(document.activeElement) : undefined;
    const focusedRow = mounted.get(activeAt === undefined ? focusedReply ?? '' : view.rows[activeAt].key)?.view.el;
    const fixed = new Set([focusedRow]);
    if (selected) {
      const from = view.index.get(selected[0]), to = view.index.get(selected[1]), thread = from === undefined ? undefined : threadAt(view, from);
      if (from !== undefined && to !== undefined && thread && thread === threadAt(view, to))
        for (let at = Math.min(from, to); at <= Math.max(from, to); at++) fixed.add(mounted.get(view.rows[at].key)?.view.el);
    }
    let previous: HTMLElement | null = null;
    for (const at of [...wanted].sort((a, b) => a - b)) {
      const next = view.rows[at], clear = clears.get(next.key);
      if (clear !== undefined) { clears.delete(next.key); clearSentDraft(clear); }
      const entry = mount(at), el = entry.view.el;
      if (stale || next !== entry.row && JSON.stringify(next) !== JSON.stringify(entry.row) || relayout || next.kind === 'card') entry.view.update(next,
          relayout);
      entry.row = next;
      const nextNode: ChildNode | null = previous ? previous.nextSibling : list.firstChild;
      if (nextNode !== el) {
        const displaced: ChildNode[] = [];
        if (fixed.has(el)) for (let node: ChildNode | null = nextNode; node && node !== el; node = node.nextSibling) displaced.push(node);
        if (displaced.length && !displaced.some(node => node === focusedRow)) {
          const after = el.nextSibling;
          for (const node of displaced) list.insertBefore(node, after);
        } else list.insertBefore(el, nextNode);
      }
      previous = el;
    }
    return complete;
  }

  let mark: Mark | undefined;
  const bottomInset = () => env.dock() + (inInbox() ? 0 : metrics.ending);
  const markLead = (lead: number) => inInbox() ? Math.max(lead, metrics.inset + metrics.title) : lead;
  const markFrame = (top: number, viewport: number, origin: number, lead: number): MarkFrame => ({
    top: top - origin, lead: top - origin + markLead(lead), bottom: top - origin + viewport - bottomInset(), line: metrics.lh,
  });
  const activeMark = () => document.activeElement === element('items') ? mark : undefined;
  function capture(top: number, viewport: number, origin: number, lead: number) {
    const active = inInbox() && !env.attended() ? undefined : activeMark();
    const marked = active && markAnchor(view, layout, markFrame(top, viewport, origin, lead), active), at = marked && view.index.get(marked.key);
    if (marked) return at === undefined ? marked : { ...marked, ...anchorOn(view, layout, at, marked.offset, marked.seq) };
    return anchorAt(view, layout, top - origin);
  }
  function edgeAnchor(prior: View, before: Layout, y: number, kept: Anchor | undefined): Anchor | undefined {
    for (let at = Math.max(0, rowAt(before, y)); at < prior.rows.length; at++) {
      const row = prior.rows[at];
      if (before.tops[at] + before.heights[at] <= y || !view.index.has(row.key)) continue;
      const offset = before.tops[at] - y, same = kept?.key === row.key && Math.abs(kept.offset - offset) <= 1;
      return { ...anchorOn(prior, before, at, same ? kept.offset : offset), holdEnd: true };
    }
  }
  function clearMark() {
    if (!mark) return;
    const list = element('items');
    mounted.get(mark.key)?.view.el.classList.remove('ko-transcript-marked');
    mark = undefined;
    list.removeAttribute('aria-activedescendant');
    list.removeAttribute('tabindex');
    if (document.activeElement === list) list.blur();
    schedule();
  }
  function focusMark() {
    if (!mark) return false;
    const list = element('items');
    list.focus({ preventScroll: true });
    if (document.activeElement === list) return true;
    clearMark();
    return false;
  }
  function moveMark(direction: -1 | 1 | 'home' | 'end', from?: Mark) {
    if (!last || !view.rows.length || scopeKey(scroll.scope) !== scopeKey(bound)) return false;
    const frame = markFrame(element('scroll').scrollTop, last.viewport, last.origin, last.lead);
    const next = walkMark(view, layout, frame, from, direction);
    if (!next) return false;
    mark = next.mark;
    if (next.landing) input({ type: 'navigate', ...next.landing });
    else if (!from || following(scroll)) {
      const at = view.index.get(mark.key);
      if (at !== undefined && view.rows[at].kind !== 'reply')
        input({ type: 'navigate', anchor: { ...mark, offset: layout.tops[at] - frame.top }, align: 'anchor' });
    }
    schedule();
    return true;
  }

  function scrollTo(target: number) {
    const scroller = element('scroll');
    if (!last || target === scroller.scrollTop) return;
    const anchor = anchorAt(view, layout, target - last.origin);
    if (anchor) input({ type: 'navigate', anchor, align: 'anchor' });
  }
  function sentRows(id: string) {
    const key = view.sends.get(id), at = key === undefined ? undefined : view.index.get(key);
    return at === undefined ? undefined : { at };
  }
  function geometry(top: number, viewport: number, origin: number, extent: number, prior?: View) {
    const transcript = element('transcript'), style = getComputedStyle(transcript);
    const scroller = element('scroll'), lead = parseFloat(style.paddingTop), grown = layout.total - itemsHeight;
    const scrolledHeight = scroller.scrollHeight;
    const end = (scrolledHeight > viewport ? scrolledHeight : transcript.offsetTop + transcript.offsetHeight)
      + grown - viewport - roomHeight;
    const room = scroll.mode.kind === 'landing' && scroll.mode.target.at === 'sent'
      ? scroll.pending?.get(scopeKey(scroll.scope))?.room : scroll.room;
    const rows = room && sentRows(room.sendId);
    const sent = rows && { ...rows, exact: heights.get(view.rows[rows.at].key)?.exact === true };
    const seq = inInbox() ? undefined : line();
    const unread = seq === undefined ? undefined : { key: 'new', seq, offset: 0 };
    const exact = (from: number, to: number) => { if (!view.rows.length) return true; const [first, end] = span(layout, from, to - from, 0);
      for (let at = first; at <= end; at++) if (!heights.get(view.rows[at].key)?.exact) return false; return true; };
    return { top, viewport, lead, bottomInset: bottomInset(), origin, end, extent, hold: allowance ? allowance.held - allowance.base : 0,
      view, prior, layout, priorRoom: roomHeight,
      focused: env.attended(), unread, sent, unloaded: env.history.unloaded, older: env.history.older,
      settled: env.settled() && !env.history.pending && exact(top - origin, top - origin + viewport) };
  }

  function finishFrame() {
    env.moved();
    env.rendered();
    for (const resolve of waiters.splice(0)) resolve();
  }
  function frame() {
    env.applyDockResize();
    render();
  }
  function render() {
    if (!resizing) cancel();
    if (env.state().view.type === 'job') { jobFrame(); finishFrame(); return; }
    if (!fontsReady || element('items').hidden) { for (const resolve of waiters.splice(0)) resolve(); return; }
    env.prepare();
    const scroller = element('scroll'), viewport = scroller.clientHeight, origin = originOf(), top = scroller.scrollTop;
    const extent = Math.max(0, scroller.scrollHeight - viewport);
    if (last && (viewport !== last.viewport || element('items').clientWidth !== metrics.width)) {
      endSlide();
      inputs.push({ type: 'resize' });
    }
    const acted = inputs.some(event => event.type !== 'arrival');
    const anchor = capture(top, viewport, origin, last?.lead ?? 0);
    const reduced = reduce(scroll, inputs.splice(0), { top, max: Math.max(last?.max ?? 0, scroller.scrollHeight - viewport), anchor,
      policy: activeMark() ? 'hold-reader' : undefined });
    scroll = reduced.scroll;
    let docked = env.dock();
    const attentiveBefore = env.attended();
    if (!attentiveBefore || slide && slide.type !== 'pending' && (reduced.moved || last && top !== last.top)) endSlide();
    const active = activeMark(), markedAt = active && view.index.get(active.key);
    const heldKey = markedAt !== undefined && view.rows[markedAt]?.kind === 'reply' ? active?.key
      : !active && focusedReply && mounted.get(focusedReply)?.view.el.contains(document.activeElement) ? focusedReply : undefined;
    const replyKey = (!acted || inInbox()) && !reduced.moved && attentiveBefore && scroll.mode.kind === 'reader' ? heldKey : undefined;
    const oldReply = replyKey === undefined ? undefined : view.index.get(replyKey);
    const replyOffset = oldReply === undefined ? undefined : (last?.origin ?? origin) + layout.tops[oldReply] - top;
    const holdReply = oldReply !== undefined && replyOffset !== undefined && replyOffset < viewport - docked
      && replyOffset + layout.heights[oldReply] > 0;
    allowance = !allowance || acted || reduced.moved ? { base: docked, held: docked } : { base: allowance.base, held: Math.max(allowance.held, docked) };
    const width = element('items').clientWidth, lh = parseFloat(getComputedStyle(element('items')).lineHeight);
    const gauge = getComputedStyle(element('gauge')), inset = parseFloat(gauge.top) || 0, title = parseFloat(gauge.maxWidth) || 0;
    const ending = parseFloat(gauge.height) || 0;
    if (inset !== metrics.inset) endSlide();
    if (width !== metrics.width || lh !== metrics.lh || title !== metrics.title || ending !== metrics.ending) {
      endSlide();
      if (metrics.width) { for (const [key, height] of heights) heights.set(key, { px: height.px, exact: false }); relayout = true;
        for (const entry of mounted.values()) { marked.add(entry.view.el); if (entry.row.kind === 'text') entry.view.update(entry.row, true); } }
      metrics = { width, lh, title, ending, inset }; gaps = spacing();
      relaid();
    } else metrics = { ...metrics, inset };
    const prior = view, before = layout;
    if (reproject()) {
      if (!!prior.threads !== !!view.threads) gaps = undefined;
      const from = prior.threads, to = view.threads;
      if (from && to && scroll.mode.kind === 'reader' && !(attentiveBefore && (active || heldKey))
        && (from.length !== to.length || from.some(({ topic }, at) => topic !== to[at].topic)))
        scroll = { ...scroll, mode: { kind: 'reader', anchor: top > origin ? edgeAnchor(prior, before, top - origin, scroll.mode.anchor) : undefined } };
      relaid();
    }
    if (ledger.type === 'child' && (!attentiveBefore || !following(scroll))) {
      for (const item of shownPosts(arrivals)) ledger.unread.add(item.item);
      if (arrivals.size && ledger.unread.size && scroll.mode.kind === 'following') scroll = reduce(scroll,
        [{ type: 'arrival' }], { top, max: last?.max ?? 0 }).scroll;
    }
    arrivals.clear();
    if (ledger.type === 'root' && !inInbox()) {
      const prior = line(), removed = prior !== undefined && !view.posts.has(prior) && !env.history.unloaded(prior);
      if (removed) ledger.line = { type: 'waiting' };
      if (ledger.line.type === 'waiting' && ledger.record?.epoch === epoch() && !(attentiveBefore && scroll.mode.kind === 'following')) {
        const scope = bound;
        let first = Infinity;
        for (const row of ledger.record.topics.values()) {
          if (scope.type !== 'root' || scope.selection.type !== 'topic' || scope.selection.topic !== row.topic) continue;
          const item = view.posts.get(row.first);
          const unloaded = env.history.unloaded(row.first) && !ledger.pending.has(row.topic);
          const visible = item && postTopic(item) === row.topic && isUnread(ledger, epoch(), item);
          if (unloaded || visible) first = Math.min(row.first, first);
          else for (const shown of shownPosts()) if (postTopic(shown) === row.topic && isUnread(ledger, epoch(), shown)) {
            first = Math.min(shown.item, first);
          }
        }
        if (first < Infinity) ledger.line = { type: 'at', seq: first };
      }
      if (prior !== line() && reproject()) relaid();
    }
    const pad = () => {
      if (!allowance || layout.total !== itemsHeight && following(scroll)) allowance = { base: docked, held: docked };
      const padding = allowance.held + 'px', box = element('transcript');
      if (box.style.paddingBottom !== padding) box.style.paddingBottom = padding;
    };
    if (mark && prior !== view) {
      const next = resolveMark(view, mark, prior);
      if (next) mark = next;
      else { clearMark(); env.markLost(); }
    }
    const at = holdReply && replyKey !== undefined ? view.index.get(replyKey) : undefined;
    const reply = at !== undefined && replyOffset !== undefined ? { at, offset: replyOffset } : undefined;
    const position = () => {
      const g = geometry(top, viewport, origin, extent, prior);
      return place(scroll, { ...g, lead: activeMark() ? markLead(g.lead) : g.lead, reply });
    };
    const destination = scroll.mode.kind === 'landing' && scroll.mode.target.at === 'sent'
      ? scroll.pending?.get(scopeKey(scroll.scope))?.room.sendId : undefined;
    const sent = slide && sentRows(slide.id);
    let start: SlideOrigin | undefined;
    if (slide?.type === 'pending' && slide.id === destination && sent) {
      const from = slide.from;
      slide = undefined;
      if (attentiveBefore && !reducedMotion.matches && env.presentationReady() && (from.type === 'row' || !mounted.has(view.rows[sent.at].key)))
        start = from;
    }
    if (slide && slide.type !== 'pending' && (!sent || slide.type === 'row' && !slide.row.isConnected)) endSlide();
    const clears = new Map<RowKey, string>();
    for (const [id, send] of sends) if (send.clear) {
      const key = view.sends.get(id);
      if (key !== undefined) clears.set(key, id);
    }
    pad();
    let placement = position(), complete = true;
    for (let pass = 0; pass < 3; pass++) {
      const glide = start?.type === 'tail' ? Math.min(viewport, Math.max(0, placement.top - top)) : slide?.type === 'tail' ? slide.glide : 0;
      complete = mountWindow(placement.top, viewport, origin, view.threads ? inset : undefined, glide, clears) && complete;
      const dock = env.dock();
      if (dock !== docked) { docked = dock; allowance = { base: docked, held: docked }; }
      const changed = measure();
      pad();
      placement = position();
      if (!changed) break;
    }
    relayout = false; stale = false;
    scroll = placement.scroll;
    const list = element('items'), currentMark = activeMark(), activeRow = currentMark && mounted.get(currentMark.key)?.view.el;
    const activeId = activeRow?.id ?? null;
    if (activeId !== list.getAttribute('aria-activedescendant')) {
      if (activeId === null) list.removeAttribute('aria-activedescendant');
      else list.setAttribute('aria-activedescendant', activeId);
    }
    const rowBottom = (at: number) => layout.tops[at] + layout.heights[at];
    for (const { row, view: { el } } of mounted.values()) {
      const at = view.index.get(row.key);
      if (at === undefined) continue;
      el.style.top = layout.tops[at] + 'px';
      el.classList.toggle('ko-transcript-marked', el === activeRow && attentiveBefore);
      if (sent && (start?.type === 'tail' || slide?.type === 'tail')) el.classList.toggle('send-tail', at >= sent.at);
      if (row.kind === 'title') {
        const range = threadAt(view, at);
        if (range) el.style.setProperty('--thread-extent', rowBottom(range.reply) - layout.tops[at] + 'px');
      }
    }
    list.style.height = layout.total + 'px'; itemsHeight = layout.total;
    if (roomHeight !== placement.room) { roomHeight = placement.room; element('room').style.height = roomHeight + 'px'; }
    phase(list, inInbox() ? undefined : env.state().turn?.since);
    const stored = placement.write ? write(scroller, placement.top, placement.max) : scroller.scrollTop;
    const flowTop = stored - origin, edge = flowTop + inset;
    const thread = threadAt(view, rowAt(layout, edge));
    const stuck = thread && layout.tops[thread.title] <= edge && edge < rowBottom(thread.reply) ? view.rows[thread.title].key : undefined;
    for (const { row, view: { el } } of mounted.values()) if (row.kind === 'title') el.classList.toggle('ko-topic-stuck', row.key === stuck);
    for (const pre of ctx.tails) if (pre.isConnected) pre.scrollTop = pre.scrollHeight;
    ctx.tails.clear();
    const g = geometry(stored, viewport, origin, placement.max), dock = viewport - env.dock();
    const head = inInbox() ? { top: element('transcript').offsetTop + element('dock').offsetTop, height: element('dock').offsetHeight } : undefined;
    last = { top: stored, max: placement.max, end: g.end, origin, viewport, lead: g.lead, head };
    if (currentMark && scroll.mode.kind === 'reader') scroll = { ...scroll, mode: { kind: 'reader', anchor: capture(stored, viewport, origin, g.lead) } };
    const attentive = !inInbox() && env.attended() && env.presentationReady();
    const reading = attentive && (reduced.moved || g.settled) && scroll.mode.kind !== 'landing' && placement.load === undefined;
    if (attentive && scroll.mode.kind === 'following') read();
    else if (reading) {
      const readTop = flowTop;
      const seen: number[] = [];
      for (const item of shownPosts()) {
        if (!isUnread(ledger, epoch(), item)) continue;
        const box = boxOf(item.item);
        if (box && readable(box, readTop, flowTop + dock)) seen.push(item.item);
      }
      read(seen);
    }
    let below = 0;
    for (const item of inInbox() ? [] : shownPosts()) {
      if (!isUnread(ledger, epoch(), item)) continue;
      const box = boxOf(item.item);
      if (box && box[0] >= stored - origin + dock) below++;
    }
    const show = !inInbox() && scroll.mode.kind === 'reader' && (below > 0 || g.end - stored > 2);
    if (latest !== show + ':' + below) { latest = show + ':' + below; env.latest(show, below); }
    element('transcript').style.visibility = placement.load !== undefined || !env.presentationReady() ? 'hidden' : '';
    if (placement.load !== undefined) env.history.anchor(scroll.generation);
    else if (scroll.mode.kind !== 'landing' && env.presentationReady()) env.history.fill();
    finishFrame();
    if (start && destination !== undefined && sent && placement.load === undefined) {
      const row = mounted.get(view.rows[sent.at].key)?.view.el;
      const travel = start.type === 'row' && row ? start.top - firstTextBox(row.querySelector(':scope>.t') ?? row).top
        : env.sendEdge() - scroller.getBoundingClientRect().top - origin + stored - rowBottom(sent.at);
      const distance = Math.abs(travel);
      if (start.type === 'row' ? row && distance >= 8 : travel >= lh && travel < viewport) {
        list.dataset.sendSlide = start.type;
        const style = getComputedStyle(list);
        const min = parseFloat(style.getPropertyValue('--send-slide-min')), max = parseFloat(style.getPropertyValue('--send-slide-max'));
        const options: KeyframeAnimationOptions = {
          duration: Math.min(max, min + (max - min) * distance / viewport), easing: style.getPropertyValue('--send-slide-ease').trim(), fill: 'both',
        };
        if (start.type === 'row' && row) {
          row.classList.add('send-moving');
          const animation = row.animate([{ transform: `translateY(${travel}px)` }, { transform: 'translateY(0)' }], options);
          slide = { type: 'row', id: destination, row, animation };
        } else {
          const glide = Math.min(distance, Math.max(0, stored - top));
          list.style.setProperty('--send-slide-distance', `${distance}px`);
          list.style.setProperty('--send-slide-glide', `${glide}px`);
          const animation = list.animate([{ '--send-slide-left': '1' }, { '--send-slide-left': '0' }], options);
          slide = { type: 'tail', id: destination, glide, animation };
        }
        const { animation } = slide;
        animation.onfinish = () => { if (slide && slide.type !== 'pending' && slide.animation === animation) endSlide(); };
      }
    }
    if (!complete || model.epoch && scroll.mode.kind === 'landing' && !g.settled) schedule();
  }
  function boxOf(seq: number): [number, number] | undefined {
    const keys = view.messages.get(seq);
    if (!keys?.length) return;
    const first = view.index.get(keys[0]), end = view.index.get(keys[keys.length - 1]);
    return first === undefined || end === undefined ? undefined : [layout.tops[first], layout.tops[end] + layout.heights[end]];
  }

  function jobFrame() {
    allowance = undefined;
    const transcript = element('transcript');
    transcript.style.visibility = '';
    transcript.style.paddingBottom = env.dock() + 'px';
    if (roomHeight) { roomHeight = 0; element('room').style.height = ''; }
    const scroller = element('scroll'), viewport = scroller.clientHeight, top = scroller.scrollTop, box = scroller.getBoundingClientRect();
    const rows = Array.from(env.job.rows()), tops = new Float64Array(rows.length), sizes = new Float64Array(rows.length);
    rows.forEach((row, at) => { const rect = row.getBoundingClientRect(); tops[at] = rect.top - box.top + top; sizes[at] = rect.height; });
    const jobRows: Row[] = rows.map(row => ({ kind: 'log', key: 'j' + row.dataset.byte, seq: Number(row.dataset.byte) }));
    const jobView: View = { ...emptyView, rows: jobRows, index: new Map(jobRows.map((row, at) => [row.key, at])), live: jobRows.length };
    const jobLayout: Layout = { tops, heights: sizes, total: scroller.scrollHeight }, max = Math.max(0, scroller.scrollHeight - viewport);
    scroll = reduce(scroll, inputs.splice(0), { top, max: Math.max(last?.max ?? 0, max), anchor: anchorAt(jobView, jobLayout, top) }).scroll;
    const placement = place(scroll, { top, viewport, lead: 0, bottomInset: 0, origin: 0, end: max, hold: 0,
      view: jobView, layout: jobLayout, focused: env.attended(), unloaded: seq => seq < env.job.start(), older: false, settled: env.settled() });
    scroll = placement.scroll;
    if (placement.write) write(scroller, placement.top, placement.max);
    last = { top: scroller.scrollTop, max: placement.max, end: max, origin: 0, viewport, lead: 0 };
    if (placement.load !== undefined) { const generation = scroll.generation, before = env.job.start(); void env.job.earlier().then(() =>
      { if (generation === scroll.generation && env.job.start() >= before) { inputs.push({ type: 'load-failed', generation }); } schedule(); }); }
    const show = scroll.mode.kind === 'reader' && max - scroller.scrollTop > 2;
    if (latest !== show + ':0') { latest = show + ':0'; env.latest(show, 0); }
  }

  function write(scroller: HTMLElement, top: number, max: number) {
    scroller.scrollTop = top;
    scroll = { ...scroll, seen: { top: scroller.scrollTop, max } };
    return scroller.scrollTop;
  }
  function schedule() {
    if (pending) return;
    pending = document.hidden ? { kind: 'timer', id: setTimeout(frame, 50) } : { kind: 'frame', id: requestAnimationFrame(frame) };
  }
  function cancel() {
    if (pending?.kind === 'frame') cancelAnimationFrame(pending.id);
    else if (pending) clearTimeout(pending.id);
    pending = undefined;
  }
  function clear() {
    for (const key of [...mounted.keys()]) unmount(key);
    ctx.texts.clear(); ctx.openers.clear(); ctx.fenceOpeners.clear(); ctx.fences.clear();
    viewKey = '';
  }
  function presentation() {
    const { folds, fences, openers, fenceOpeners, texts, tails, removals } = ctx;
    return { heights, mounted, view, viewKey, layout, metrics, gaps, sends, stale, relayout,
      context: { folds, fences, openers, fenceOpeners, texts, tails, removals } };
  }
  function acknowledgeSends(rows: readonly WireRow[], owner: typeof sends | undefined) {
    if (!owner?.size) return;
    for (const row of rows) for (const id of sendIds(row)) {
      const send = owner.get(id), placement = send?.placed;
      if (send && placement?.type === 'local') {
        send.placed = { type: 'host', keys: placement.keys, from: placement.from, id };
        invalidateSendView(owner);
      }
    }
  }
  function recordRows(record: RowRecord): readonly WireRow[] {
    if (record.type === 'reset') return record.lists.flatMap(list => list.rows).concat(record.threads.flatMap(thread => thread.rows));
    if (record.type === 'rows') return record.changes.flatMap(change => change.rows);
    if (record.type === 'threads') return record.threads.flatMap(thread => thread.rows);
    return [];
  }
  function clearParked() {
    if (!root?.presentation) return;
    for (const entry of root.presentation.mounted.values()) entry.view.dispose();
    root.presentation = undefined;
  }
  function usePresentation(known?: ReturnType<typeof presentation>) {
    heights = known?.heights ?? new Map(); mounted = known?.mounted ?? new Map();
    view = known?.view ?? emptyView; layout = known?.layout ?? emptyLayout; viewKey = known?.viewKey ?? '';
    metrics = known?.metrics ?? { width: 0, lh: 0, title: 0, ending: 0, inset: 0 }; gaps = known?.gaps;
    sends = known?.sends ?? new Map(); stale = known?.stale ?? false; relayout = known?.relayout ?? false;
    Object.assign(ctx, known?.context ?? rowContext());
    selected = focusedReply = undefined;
    for (const { view: row } of mounted.values()) {
      element('items').append(row.el);
      if (resizing) observeNext.add(row.el); else resizes?.observe(row.el);
    }
  }
  const input = (event: ScrollInput) => {
    if (event.type !== 'arrival' && event.type !== 'load-failed' && event.type !== 'scope'
      && (event.type !== 'cancel-sent' || event.sendId === slide?.id)) endSlide();
    inputs.push(event); schedule();
  };
  function landSend(room: Room, top?: number) {
    input({ type: 'sent', room });
    slide = { type: 'pending', id: room.sendId, from: top === undefined ? { type: 'tail' } : { type: 'row', top } };
  }
  const setUnread = (target: RootLedger, record: Unread) => {
    installRecord(target, record);
    env.unread(); schedule();
  };

  return {
    get model() { return model; }, get epoch() { return epoch(); }, ctx,
    get work() { return workOf(model, env.rowScope()); },
    get view() { return view; }, get layout() { return layout; }, get scroll() { return scroll; }, get ledger() { return ledger; },
    get root() { return root; },
    expandPreview,
    threadAt(clientY: number) {
      if (!last) return;
      const y = clientY - element('scroll').getBoundingClientRect().top + last.top - last.origin;
      const thread = threadAt(view, rowAt(layout, y));
      if (thread && y <= layout.tops[thread.reply] + layout.heights[thread.reply]) return thread.topic;
    },
    unread(record: Unread) { if (ledger.type === 'root') setUnread(ledger, record); },
    refreshParked() { if (root?.presentation) root.presentation.stale = true; },
    bindHiddenRoot(view: string, sessionId: string | undefined) {
      if (root?.ledger.view === view && root.ledger.sessionId === sessionId) return;
      clearParked();
      root = { ledger: rootLedger(view, sessionId), model: createRowModel() };
    },
    updateHiddenRoot(record: RowRecord | Unread) {
      if (!root) return;
      if (record.type === 'unread') { setUnread(root.ledger, record); return; }
      if (record.type === 'reset' && root.model.epoch !== record.epoch) clearParked();
      if (root.presentation?.sends.size) acknowledgeSends(recordRows(record), root.presentation.sends);
      applyRows(root.model, record);
      env.unread(); schedule();
    }, get mounted() { return mounted; }, get heights() { return heights; },
    get last() { return last; },
    frame, schedule, cancel, input, endSlide, landSend,
    rendered: () => new Promise<void>(resolve => { waiters.push(resolve); schedule(); }),
    fonts() {
      const first = !fontsReady;
      fontsReady = true; metrics = { width: -1, lh: -1, title: -1, ending: -1, inset: -1 };
      if (root?.presentation) root.presentation.metrics = metrics;
      if (first) schedule(); else render();
    },
    rows(record: RowRecord, prepared?: RowModel, buffered: readonly RowRecord[] = []) {
      const before = model.through;
      const added = ledger.type === 'child' || sends.size ? recordRows(record) : [];
      if (record.type === 'reset') {
        const sameEpoch = model.epoch === record.epoch;
        arrivals.clear();
        if (!sameEpoch) {
          env.clearMainMark();
          if (mark) { clearMark(); env.markLost(); }
          visit = { waiting: new Set(), users: new Map() }; expandedPreviews.clear(); heights.clear(); ctx.folds.clear(); cache.clear();
          if (ledger.type === 'root') ledger.line = { type: 'waiting' }; else ledger.unread.clear();
        }
        if (prepared) { model = prepared; if (root && ledger === root.ledger) root.model = model; }
        else applyRows(model, record);
        if (ledger.type === 'child') {
          if (sameEpoch) for (const row of added) {
            if (row.kind === 'text' && row.counted && row.item > before) arrivals.add(row.item);
          }
          for (const update of buffered) for (const row of recordRows(update)) {
            if (row.kind === 'text' && row.counted && row.item > record.through) arrivals.add(row.item);
          }
        }
        for (const [id, send] of sends) {
          if (send.placed?.type === 'host') { delete send.placed; pruneSend(sends, id, send); }
        }
        clear(); env.unread();
        input({ type: 'reset', epoch: record.epoch });
      } else {
        applyRows(model, record);
        if (ledger.type === 'child') for (const row of added) {
          if (row.kind === 'text' && row.counted && (row.item > before || !view.posts.has(row.item))) arrivals.add(row.item);
        }
      }
      acknowledgeSends(added, sends);
      schedule();
    },
    scope(next: Scope) {
      if (scopeKey(bound) !== scopeKey(next)) {
        env.clearMainMark();
        if (mark) { clearMark(); env.markLost(); }
        endSlide(); visit = { waiting: new Set(), users: new Map() }; expandedPreviews.clear();
      }
      if (bound.view !== next.view || bound.sessionId !== next.sessionId) {
        cache.clear();
        const bindFirst = !bound.view;
        if (root && ledger === root.ledger && bound.view && next.type === 'view') {
          root.presentation = presentation();
          for (const { view: row } of mounted.values()) detach(row.el);
        } else if (!bindFirst) clear();
        const retained = next.type === 'root' && root?.ledger.view === next.view && root.ledger.sessionId === next.sessionId ? root : undefined;
        if (!bindFirst) {
          model = retained?.model ?? createRowModel();
          usePresentation(retained?.presentation);
        }
        if (next.type === 'root') {
          if (!retained) {
            clearParked();
            ledger = bindFirst && ledger.type === 'root' ? { ...ledger, view: next.view, sessionId: next.sessionId } : rootLedger(next.view, next.sessionId);
            root = { ledger, model };
          } else {
            ledger = retained.ledger;
            retained.presentation = undefined;
          }
          ledger.line = { type: 'waiting' };
        } else ledger = { type: 'child', unread: new Set() };
        arrivals.clear(); env.unread();
      } else if (ledger.type === 'root' && scopeKey(bound) !== scopeKey(next)) ledger.line = { type: 'waiting' };
      bound = next;
      input({ type: 'scope', scope: next });
    },
    submit(landing: { type: 'stay' } | { type: 'send'; topic?: TopicId; from?: number } | { type: 'switch'; from?: number }, room: Room,
      clear: () => void, local?: LocalSend) {
      endSlide();
      const topic = local?.prompt.topic;
      const list = bound.type === 'root' && topic === undefined ? undefined : model.scopes.get(topic ?? 'agent')?.list;
      sends.set(room.sendId, { clear,
        ...(local && { placed: { type: 'local', keys: new Set(list?.rows.map(row => row.key)), from: list?.from ?? 0, local } }) });
      if (landing.type !== 'stay') {
        landSend(room, landing.from);
        if (landing.type === 'send') {
          if (ledger.type === 'root') {
            if (landing.topic !== undefined) read(undefined, landing.topic);
            if (ledger.line.type === 'at') ledger.line = { type: 'cleared' };
          } else read();
        }
      } else schedule();
      if (local) invalidateSendView(sends);
    },
    takeBackSend(origin: Pick<Scope, 'view' | 'sessionId'>, id: string) {
      const owner = sendOwner(origin), send = owner?.get(id);
      if (!owner || !send) return;
      owner.delete(id); send.clear?.();
      if (send.placed) invalidateSendView(owner);
      input({ type: 'cancel-sent', sendId: id });
    },
    sendResult(origin: Pick<Scope, 'view' | 'sessionId'>, result: PromptResult['disposition'] | 'row' | 'failed', room: Room) {
      const owner = sendOwner(origin);
      const send = owner?.get(room.sendId);
      if (owner && send) {
        const before = send.placed;
        if (result === 'row' || result === 'failed' || result === 'handled') {
          if (room.sendId !== env.heldSend() || result !== 'row') delete send.clear;
          if (result !== 'row') delete send.placed;
        }
        pruneSend(owner, room.sendId, send);
        if (before !== send.placed) invalidateSendView(owner);
      }
      if (result === 'failed' || result === 'handled') input({ type: 'cancel-sent', sendId: room.sendId });
      else schedule();
    },
    merged(aliases: ReadonlyMap<string, TopicId>) {
      for (const send of sends.values()) {
        const pending = send.placed?.type === 'local' ? send.placed.local : undefined;
        const topic = pending?.prompt.topic && aliases.get(pending.prompt.topic);
        if (pending && topic) { pending.prompt = { ...pending.prompt, topic }; viewKey = ''; }
      }
      schedule();
    },
    setMark(target: -1 | 1 | 'home' | 'end' | { key: RowKey }) {
      if (typeof target === 'object') {
        if (scopeKey(scroll.scope) !== scopeKey(bound)) return false;
        const at = view.index.get(target.key);
        if (at === undefined || !isMarkStop(view.rows[at])) return false;
        mark = markOf(view, at);
        schedule();
      } else if (!moveMark(target)) return false;
      element('items').setAttribute('tabindex', '-1');
      return focusMark();
    },
    moveMark(direction: -1 | 1 | 'home' | 'end') { return moveMark(direction, activeMark()); },
    clearMark,
    hideMark() { if (mark) mounted.get(mark.key)?.view.el.classList.remove('ko-transcript-marked'); },
    focusMark,
    inboxScrolled() {
      const { mode, scope } = scroll;
      return inbox(scope) && !(mode.kind === 'landing' && mode.target.at === 'top') && element('scroll').scrollTop > 0;
    },
    inboxComposerWhole() {
      const head = last?.head, top = element('scroll').scrollTop;
      return !!head && !!last && head.top >= top + last.lead - .5 && head.top + head.height <= top + last.viewport + .5;
    },
    inboxComposerVisible() {
      const head = last?.head, top = element('scroll').scrollTop;
      return !!head && !!last && head.top < top + last.viewport && head.top + head.height > top + last.lead;
    },
    activateMark(): { type: 'topic'; topic: TopicId } | { type: 'reply'; key: RowKey; topic: TopicId } | undefined {
      const active = activeMark(), at = active && view.index.get(active.key);
      if (!inInbox() || at === undefined || !last || markOffset(layout,
        markFrame(element('scroll').scrollTop, last.viewport, last.origin, last.lead), at) === undefined) return;
      const row = view.rows[at];
      if (row.kind === 'reply') return { type: 'reply', key: row.key, topic: row.topic };
      const thread = threadAt(view, at);
      if (thread) return { type: 'topic', topic: thread.topic };
    },
    markedMessage() {
      const active = activeMark(), at = active && view.index.get(active.key);
      return at !== undefined && view.rows[at].kind !== 'reply';
    },
    page(direction: 'up' | 'down') {
      if (!last || !view.rows.length) return;
      const { viewport, origin, lead, max } = last, top = element('scroll').scrollTop;
      const step = pageStep(markFrame(top, viewport, origin, lead));
      const target = Math.max(0, Math.min(max, top + (direction === 'down' ? step : -step)));
      if (direction === 'down' && !inInbox() && max - target <= 2) input({ type: 'latest' });
      else scrollTo(target);
    },
    scrollEdge(edge: 'top' | 'bottom') {
      if (edge === 'top') scrollTo(0);
      else if (!inInbox()) input({ type: 'latest' });
      else if (last) scrollTo(last.max);
    },
    copyMarkedRow() {
      const active = activeMark(), at = active && view.index.get(active.key);
      if (at === undefined) return;
      const row = view.rows[at];
      if (row.kind === 'run' || row.kind === 'reply') return;
      const visible = mounted.get(row.key);
      if (visible) return visible.view.el.cloneNode(true);
      const detached = { ...ctx, ...rowContext(), mark() {}, schedule() {} };
      const copy = row.kind === 'text' ? textRow(detached, row) : plainRow(detached, row);
      copy.update(row, false);
      copy.dispose();
      return copy.el;
    },
    navigate(anchor: Anchor, align: Extract<ScrollInput, { type: 'navigate' }>['align']) { input({ type: 'navigate', anchor, align }); },
    restore(saved: Parameters<typeof remember>[0]['saved'] extends ReadonlyMap<string, infer S> ? S : never) { input({ type: 'restore', saved }); },
    memory(): ScrollMemory {
      const seen = scroll.seen ?? { top: 0, max: 0 };
      const pending = reduce(scroll, inputs.filter(input => input.type === 'scope' || input.type === 'restore'), seen).scroll;
      const measured = pending.mode.kind === 'reader' && last ? capture(last.top, last.viewport, last.origin, last.lead) : undefined;
      return { positions: remember(measured ? { ...pending, mode: { kind: 'reader', anchor: measured } } : pending) };
    },
    markTopicRead(topic: TopicId) {
      if (!inInbox() || ledger.type !== 'root') return false;
      const row = ledger.record?.topics.get(topic);
      if (!row || !readThrough(ledger, epoch(), topic, row.newest)) return false;
      for (const row of model.threads.get(topic)?.rows ?? []) if (row.kind === 'text') expandedPreviews.delete(row.key);
      env.unread(); schedule();
      return true;
    },
    markedTopic() {
      const active = activeMark(), at = active && view.index.get(active.key);
      if (inInbox() && at !== undefined) return threadAt(view, at)?.topic;
    },
    threadLanding(topic: TopicId, action: 'archive' | 'read'): { key?: RowKey; landing?: Anchor } | undefined {
      const threads = view.threads, at = threads?.findIndex(row => row.topic === topic) ?? -1;
      if (!threads || at < 0 || !last) return;
      const thread = threads[at], next = threads.at(at + 1), previous = at > 0 ? threads.at(at - 1) : undefined;
      const offset = last.origin + layout.tops[thread.title] - last.top;
      const covered = offset < metrics.inset
        && last.top - last.origin + metrics.inset < layout.tops[thread.reply] + layout.heights[thread.reply];
      if (action === 'read') return covered || offset >= metrics.inset && offset < last.viewport
        ? { landing: { key: view.rows[thread.title].key, offset: Math.max(metrics.inset, offset), holdEnd: true } }
        : undefined;
      const row = next ?? previous;
      return { key: row && view.rows[row.title].key, landing: covered && next
        ? { key: view.rows[next.title].key, offset: metrics.inset, holdEnd: true } : undefined };
    },
    anchor(): Anchor | undefined {
      const mode = scroll.mode;
      if (mode.kind === 'reader') return last ? capture(last.top, last.viewport, last.origin, last.lead) : mode.anchor;
      if (mode.kind === 'landing') { const target = mode.target.at === 'unread' ? mode.target.otherwise : mode.target; return target.at === 'row'
        ? target.anchor : undefined; }
    },
    select(keys: [RowKey, RowKey] | undefined) { if (keys?.[0] === selected?.[0] && keys?.[1] === selected?.[1]) return; selected = keys; schedule(); },
    focusReply(key: RowKey | undefined) { focusedReply = key; schedule(); },
    refresh() { stale = true; viewKey = ''; schedule(); },
    rowKey(target: Node | null) { const at = target ? rowOf(target) : undefined; return at === undefined ? undefined : view.rows[at].key; },
    rowEl(key: RowKey) { return mounted.get(key)?.view.el; },
    clear,
  };
}
export type Transcript = ReturnType<typeof createTranscript>;
