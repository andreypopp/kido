import { shownInTopic, sourceKey, type Source } from '../../runs.ts';
import type { PageRecord, Patch, RootState, WireItem } from '../../koa-records.ts';
import type { TopicId } from '../../records.ts';
import type { PromptResult, QueuedPrompt } from '../../koa-records.ts';
import { createStore, installStore, putItem, sorted, type Store } from './store.ts';
import { project, runFold, type SendPlacement, type Projection, type Row, type RowKey, type View } from './rows.ts';
import { arrange, span, type Height, type Layout, type Spacing } from './layout.ts';
import { anchorAt, following, place, reduce, remember, scrollInitial, type Anchor, type Room, type Scope, type Scroll, type ScrollInput,
  type ScrollMemory } from './scroll.ts';
import { arrive, createLedger, mergeLedger, placeLine, readShown, resetLedger, saveLedger, markSeen, sendResult, submitLedger, firstUnread,
  arrival, itemRow, patchRow, resetRows, offscreen, readable,
  type Ledger } from './unread.ts';
import { element, type Ctx, type Host, type RowView } from './dom.ts';
import { phase } from '../working.ts';
import { textRow } from './row-text.ts';
import { runRow } from './row-run.ts';
import { plainRow } from './row-plain.ts';

export type Env = Host & {
  scope(): Scope;
  projection(): Omit<Projection, 'items' | 'line' | 'open'>;
  history: { readonly more: boolean; readonly covered: number; readonly pending: boolean; fill(): void; anchor(seq: number, generation: number): void };
  job: { rows(): ArrayLike<HTMLElement>; start(): number; earlier(): Promise<boolean> };
  settled(): boolean;
  focused(): { focused: boolean; visible: boolean };
  dock(): number;
  latest(show: boolean, count: number): void;
  moved(): void;
  unread(): void;
  prepare(): void;
  presentationReady(): boolean;
  rendered(): void;
};
type Mounted = { row: Row; view: RowView };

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
  const store: Store = createStore(), heights = new Map<RowKey, Height>(), mounted = new Map<RowKey, Mounted>(), marked = new Set<HTMLElement>();
  const orders = new WeakMap<View, { seqs: number[]; at: Map<number, number> }>();
  const sends = new Map<string, { placement: SendPlacement; request: number; reported?: true;
    pending?: { prompt: QueuedPrompt; mode: 'steer' | 'followUp' } }>();
  const discarded = new Set<string>();
  const inputs: ScrollInput[] = [], arrivals: { seq: number; appended: boolean }[] = [], waiters: (() => void)[] = [];
  let bound = env.scope(), scroll: Scroll = scrollInitial(bound, memory), ledger = createLedger('', undefined);
  let root: { ledger: Ledger; store: Store; aliases?: ReadonlyMap<TopicId, TopicId> } | undefined, savedChild: ReturnType<typeof saveLedger>;
  let view: View = project({ items: [], queue: { steering: [], followUp: [] }, scope: { type: 'agent' }, listed: new Set(),
    live: new Set(), first: false, covered: 0, cards: [], line: undefined,
    warnings: new Set(), open: () => false, turn: undefined, job: false });
  let viewKey = '', layout: Layout = arrange(view, heights, () => 0, spacing(), () => false), opened = 0, pending: { kind: 'frame' | 'timer';
    id: number } | undefined;
  let stale = false, reported: Ledger | undefined, itemsHeight = 0, roomHeight = 0, metrics = { width: 0, lh: 0 }, gaps: Spacing | undefined, relayout = false,
    selected: [RowKey,
    RowKey] | undefined, focusedReply: RowKey | undefined, latest = '', fontsReady = false,
    allowance: { base: number; held: number } | undefined;
  let last: { top: number; max: number; end: number; origin: number; viewport: number; lead: number } | undefined;
  const ctx: Ctx = {
    host: env,
    item(seq) { const item = store.items.get(seq); if (!item || !view.items.has(seq)) return undefined; const scope = view.items.get(seq);
      return scope === item || !scope ? item : shown(item); },
    next(seq) { let order = orders.get(view); if (!order) { order = { seqs: [...view.items.keys()], at: new Map() }; order.seqs.forEach((value, at) =>
      order?.at.set(value, at)); orders.set(view, order); } const at = order.at.get(seq); return at === undefined ? undefined : order.seqs[at + 1]; },
    annotations: (seq, block) => store.annotations.get(seq)?.get(block),
    folds: new Map(), fences: new Set(), openers: new Map(), fenceOpeners: new Map(), texts: new Map(), tails: new Set(), removals: new Map(),
    mark(target) {
      let row: Element | null = target;
      while (row && !(row instanceof HTMLElement && row.classList.contains('row') && row.dataset.key !== undefined)) row = row.parentElement;
      if (row instanceof HTMLElement) { marked.add(row); schedule(); }
    },
    toggle(line, change) {
      const at = rowOf(line), before = line.getBoundingClientRect().top;
      change();
      if (at === undefined) return;
      measure();
      const row = view.rows[at], top = element('scroll').scrollTop, origin = originOf();
      const moved = line.isConnected ? line.getBoundingClientRect().top - before : 0;
      inputs.push({ type: 'toggle', anchor: { key: row.key, seq: row.seq ?? 0, offset: origin + layout.tops[at] - (top + moved) } });
      cancel(); frame();
      if (scroll.mode.kind === 'reader' && last && last.max - last.top <= 2) { inputs.push({ type: 'latest' }); cancel(); frame(); }
    },
    trailing(post, open) {
      const source: Source = { kind: 'item', seq: post };
      ctx.folds.set(runFold(source), open);
      if (open) for (const [key, owner] of view.owners) if (sourceKey(owner) === sourceKey(source)) ctx.folds.set(key, true);
      opened++; schedule();
    },
    schedule: () => schedule(),
  };
  const resizes = typeof ResizeObserver === 'function' ? new ResizeObserver(entries =>
    { for (const { target } of entries) if (target instanceof HTMLElement) marked.add(target);
      if (marked.size && fontsReady) { cancel(); frame(); } })
    : undefined;
  const shown = (item: WireItem) => { const scope = env.projection().scope; return scope.type === 'root' ? shownInTopic(item,
    scope.selection.type === 'topic' ? scope.selection.topic : env.projection().live) : item; };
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
      case 'run': return ctx.folds.get(runFold(row.owner)) === true;
      case 'bash': return ctx.folds.get('bash:' + row.seq) !== false;
      case 'card': return ctx.folds.get('live-bash:' + row.id) !== false;
      case 'notice': return store.items.get(row.seq)?.kind === 'summary' && ctx.folds.get('notice:' + row.seq) === true;
      default: return false;
    }
  };
  const estimate = (row: Row) => {
    const lh = metrics.lh || 20, item = row.seq === undefined ? undefined : store.items.get(row.seq);
    switch (row.kind) {
      case 'waiting': return lines(row.prompt.text) * lh + 12;
      case 'user': return (item?.kind === 'user' ? lines(item.text) : 1) * lh + 12;
      case 'text': { const block = item?.kind === 'assistant' ? item.blocks[row.index] : undefined; return (block?.type === 'text'
        ? lines(block.text) : 1) * lh; }
      case 'title': case 'reply': return lh + 12;
      default: return lh;
    }
  };
  function relaid() { layout = arrange(view, heights, estimate, gaps ??= spacing(), open); }

  function reproject() {
    const input = env.projection();
    const queue = { steering: [...input.queue.steering], followUp: [...input.queue.followUp] };
    for (const { pending } of sends.values()) if (pending) (pending.mode === 'steer' ? queue.steering : queue.followUp).push(pending.prompt);
    const key = JSON.stringify([store.shape, input.scope, [...input.listed], [...input.live], input.first, input.covered, input.cards.map(card => card.id),
      input.turn, input.job, queue, [...input.warnings], ledger.line, opened]);
    if (key === viewKey) return false;
    viewKey = key;
    const live = new Set(input.live);
    for (const send of sends.values()) if (send.pending?.prompt.topic) live.add(send.pending.prompt.topic);
    view = project({ ...input, live, queue, placements: new Map([...sends].map(([id, send]) => [id, send.placement])), items: sorted(store),
      line: input.scope.type === 'root' && ledger.line.type === 'at' ? ledger.line.seq : undefined,
      open: fold => ctx.folds.get(fold) === true });
    return true;
  }
  const visible = (seq: number) => view.messages.has(seq);

  function mount(at: number): Mounted {
    const row = view.rows[at];
    let entry = mounted.get(row.key);
    if (!entry) {
      const rowView = row.kind === 'text' ? textRow(ctx, row) : row.kind === 'run' ? runRow(ctx, row) : plainRow(ctx, row);
      rowView.el.dataset.key = row.key;
      rowView.el.classList.add('row');
      entry = { row, view: rowView };
      mounted.set(row.key, entry);
      element('items').append(rowView.el);
      resizes?.observe(rowView.el);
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
    entry.view.dispose(); resizes?.unobserve(el); el.remove(); marked.delete(el);
  }
  function measure() {
    let changed = false;
    for (const el of [...marked]) {
      marked.delete(el);
      const key = el.dataset.key;
      if (key === undefined || !el.isConnected || !mounted.has(key)) continue;
      const px = el.getBoundingClientRect().height, lead = edge(el, false), trail = edge(el, true), known = heights.get(key);
      if (known?.exact && known.px === px && known.lead === lead && known.trail === trail) continue;
      heights.set(key, { px, exact: true, lead, trail }); changed = true;
    }
    if (changed) relaid();
    return changed;
  }

  function mountWindow(target: number, viewport: number, origin: number) {
    const list = element('items'), wanted = new Set<number>();
    if (!view.rows.length) { for (const key of [...mounted.keys()]) unmount(key); return true; }
    const [first, lastRow] = span(layout, target - origin, viewport, 0);
    for (let at = first; at <= lastRow; at++) wanted.add(at);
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
    let previous: HTMLElement | null = null;
    for (const at of [...wanted].sort((a, b) => a - b)) {
      const entry = mount(at), el = entry.view.el;
      const next = view.rows[at];
      if (stale || next !== entry.row && JSON.stringify(next) !== JSON.stringify(entry.row) || store.changed.has(next.seq ?? -1) || relayout
        || next.kind === 'card' || next.kind === 'run' && [...store.changed].some(seq => seq >= (next.steps[0]?.seq ?? Infinity))) entry.view.update(next,
          relayout);
      entry.row = next;
      const nextNode: ChildNode | null = previous ? previous.nextSibling : list.firstChild;
      if (nextNode !== el) {
        if (next.key === focusedReply) {
          const after = el.nextSibling;
          for (let displaced: ChildNode | null = nextNode; displaced && displaced !== el && displaced !== after;) {
            const following: ChildNode | null = displaced.nextSibling;
            list.insertBefore(displaced, after);
            displaced = following;
          }
        } else list.insertBefore(el, nextNode);
      }
      previous = el;
    }
    return complete;
  }

  function geometry(top: number, viewport: number, origin: number, extent: number, prior?: View) {
    const transcript = element('transcript'), style = getComputedStyle(transcript);
    const scroller = element('scroll'), lead = parseFloat(style.paddingTop), grown = layout.total - itemsHeight;
    const scrolledHeight = scroller.scrollHeight;
    const end = (scrolledHeight > viewport ? scrolledHeight : transcript.offsetTop + transcript.offsetHeight)
      + grown - viewport - roomHeight;
    const room = scroll.room;
    let key: RowKey | undefined;
    if (room?.type === 'key') key = room.key;
    else if (room) {
      for (const [seq, item] of view.items) {
        if (seq <= room.after || ('topic' in item ? item.topic : undefined) !== room.topic) continue;
        if (room.type === 'prompt' && item.kind === 'user' && item.text === room.text
          || room.type === 'bash' && item.kind === 'bash' && item.command === room.command
          || room.type === 'command' && (item.kind === 'command' || item.kind === 'notify')) {
          key = item.kind === 'user' ? item.sendId ? 's' + item.sendId : 'u' + seq : (item.kind === 'bash' ? 'b' : 'n') + seq;
          if (key !== undefined) break;
        }
      }
      if (!key && room.type === 'prompt') key = view.rows.find(row => row.kind === 'waiting'
        && row.prompt.topic === room.topic && row.prompt.text === room.text)?.key;
      if (!key && room.type === 'bash') {
        const card = env.state().bash.find(value => value.topic === room.topic && value.command === room.command && !room.before.includes(value.id));
        if (card) key = 'c' + card.id;
      }
    }
    const at = key === undefined ? undefined : view.index.get(key);
    const sent = at === undefined ? undefined : (() => {
      const title = view.rows[at - 1], lead = title?.kind === 'title' ? at - 1 : at;
      return { at, lead, exact: heights.get(view.rows[lead].key)?.exact === true && heights.get(view.rows[at].key)?.exact === true };
    })();
    const unread = env.projection().scope.type === 'root' ? view.index.has('new') ? 'new' : undefined : (() => {
      const seq = firstUnread(ledger, view.messages.keys());
      return seq === undefined ? undefined : view.messages.get(seq)?.[0]; })();
    const { focused, visible: shownPage } = env.focused();
    const exact = (from: number, to: number) => { if (!view.rows.length) return true; const [first, end] = span(layout, from, to - from, 0);
      for (let at = first; at <= end; at++) if (!heights.get(view.rows[at].key)?.exact) return false; return true; };
    return { top, viewport, lead, origin, end, extent, hold: allowance ? allowance.held - allowance.base : 0,
      view, prior, layout, priorRoom: roomHeight,
      focused: focused && shownPage, unread, sent, unloaded: (seq: number) => env.history.more && seq < env.history.covered,
      settled: env.settled() && !env.history.pending && exact(top - origin, top - origin + viewport) };
  }

  function finishFrame() {
    env.moved();
    if (ledger !== reported) { reported = ledger; env.unread(); }
    env.rendered();
    for (const resolve of waiters.splice(0)) resolve();
  }
  function frame() {
    cancel();
    if (env.state().view.type === 'job') { jobFrame(); finishFrame(); return; }
    if (!fontsReady || element('items').hidden) { for (const resolve of waiters.splice(0)) resolve(); return; }
    env.prepare();
    const scroller = element('scroll'), viewport = scroller.clientHeight, origin = originOf(), top = scroller.scrollTop;
    const extent = Math.max(0, scroller.scrollHeight - viewport);
    if (last && (viewport !== last.viewport || element('items').clientWidth !== metrics.width)) inputs.push({ type: 'resize' });
    const acted = inputs.some(event => event.type !== 'arrival');
    const reduced = reduce(scroll, inputs.splice(0), { top, max: Math.max(last?.max ?? 0, scroller.scrollHeight - viewport), anchor: anchorAt(view, layout,
      top - origin) });
    scroll = reduced.scroll;
    const docked = env.dock();
    allowance = !allowance || acted || reduced.moved ? { base: docked, held: docked } : { base: allowance.base, held: Math.max(allowance.held, docked) };
    if (reduced.follow) ledger = readShown(ledger, visible);
    const width = element('items').clientWidth, lh = parseFloat(getComputedStyle(element('items')).lineHeight);
    if (width !== metrics.width || lh !== metrics.lh) {
      if (metrics.width) { for (const [key, height] of heights) heights.set(key, { px: height.px, exact: false }); relayout = true;
        for (const entry of mounted.values()) { marked.add(entry.view.el); if (entry.row.kind === 'text') entry.view.update(entry.row, true); } }
      metrics = { width, lh }; gaps = spacing();
    }
    const prior = view;
    let projected = reproject();
    if (projected) relaid();
    if (projected || arrivals.length) {
      const arrived = arrivals.splice(0);
      ledger = arrive(ledger, arrived.map(({ seq, appended }) => arrival(seq, store.items.get(seq), bound.type === 'root', appended,
        env.focused().focused && env.focused().visible && visible(seq) && following(scroll))));
      if (scroll.mode.kind === 'following' && arrived.some(({ seq }) => ledger.status.get(seq)?.state === 'unread' && visible(seq))) scroll = reduce(scroll,
        [{ type: 'arrival' }], { top, max: last?.max ?? 0 }).scroll;
      const lined = placeLine(ledger, view.messages.keys(), arrived.length > 0);
      if (lined !== ledger) { ledger = lined; if (reproject()) relaid(); }
    }
    if (discarded.size) {
      ledger = { ...ledger, pending: ledger.pending.filter(send => !send.sendId || !discarded.has(send.sendId)) };
      discarded.clear();
    }
    const pad = () => {
      if (!allowance || layout.total !== itemsHeight && following(scroll)) allowance = { base: docked, held: docked };
      const padding = allowance.held + 'px', box = element('transcript');
      if (box.style.paddingBottom !== padding) box.style.paddingBottom = padding;
    };
    pad();
    let placement = place(scroll, geometry(top, viewport, origin, extent, prior)), complete = true;
    for (let pass = 0; pass < 3; pass++) {
      complete = mountWindow(placement.top, viewport, origin) && complete;
      const changed = measure();
      pad();
      placement = place(scroll, geometry(top, viewport, origin, extent, prior));
      if (!changed) break;
    }
    store.changed.clear(); relayout = false; stale = false;
    scroll = placement.scroll;
    const list = element('items');
    for (const { row, view: rowView } of mounted.values()) { const at = view.index.get(row.key);
      if (at !== undefined) rowView.el.style.top = layout.tops[at] + 'px'; }
    list.style.height = layout.total + 'px'; itemsHeight = layout.total;
    if (roomHeight !== placement.room) { roomHeight = placement.room; element('room').style.height = roomHeight + 'px'; }
    phase(list, env.state().turn?.since);
    let stored = top;
    if (placement.write) stored = write(scroller, placement.top, placement.max);
    for (const pre of ctx.tails) if (pre.isConnected) pre.scrollTop = pre.scrollHeight;
    ctx.tails.clear();
    const g = geometry(stored, viewport, origin, placement.max), focus = env.focused(), dock = viewport - env.dock();
    last = { top: stored, max: placement.max, end: g.end, origin, viewport, lead: g.lead };
    const attentive = focus.focused && focus.visible, reading = attentive && (reduced.moved || g.settled) && scroll.mode.kind !== 'landing'
      && placement.load === undefined;
    if (attentive && scroll.mode.kind === 'following') ledger = readShown(ledger, visible);
    const read: number[] = [];
    let below = 0;
    for (const [seq, status] of ledger.status) {
      const box = status.state === 'unread' ? boxOf(seq) : undefined;
      if (!box) continue;
      if (reading && scroll.mode.kind !== 'following' && readable(box, stored - origin, stored - origin + dock)) read.push(seq);
      else if (box[0] >= stored - origin + dock) below++;
    }
    if (read.length) ledger = markSeen(ledger, read);
    const show = scroll.mode.kind === 'reader' && (below > 0 || g.end - stored > 2);
    if (latest !== show + ':' + below) { latest = show + ':' + below; env.latest(show, below); }
    element('transcript').style.visibility = placement.load !== undefined || !env.presentationReady() ? 'hidden' : '';
    if (placement.load !== undefined) env.history.anchor(placement.load, scroll.generation);
    else if (scroll.mode.kind !== 'landing' && env.presentationReady()) env.history.fill();
    finishFrame();
    if (!complete || scroll.mode.kind === 'landing' && !g.settled) schedule();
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
    const jobView: View = { rows: jobRows, index: new Map(jobRows.map((row, at) => [row.key, at])), items: new Map(), messages: new Map(), shared: new Set(),
      live: jobRows.length, owners: new Map(), open: new Set() };
    const jobLayout: Layout = { tops, heights: sizes, total: scroller.scrollHeight }, max = Math.max(0, scroller.scrollHeight - viewport);
    scroll = reduce(scroll, inputs.splice(0), { top, max: Math.max(last?.max ?? 0, max), anchor: anchorAt(jobView, jobLayout, top) }).scroll;
    const placement = place(scroll, { top, viewport, lead: 0, origin: 0, end: max, hold: 0, view: jobView, layout: jobLayout, focused: env.focused().focused
      && env.focused().visible, unloaded: seq => seq < env.job.start(), settled: env.settled() });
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
  const input = (event: ScrollInput) => { inputs.push(event); schedule(); };

  return {
    store, ctx,
    get view() { return view; }, get layout() { return layout; }, get scroll() { return scroll; }, get ledger() { return ledger; },
    get rootLedger() { return bound.type === 'root' ? ledger : root?.ledger; },
    rootCursor(id: string) {
      const active = bound.type === 'root' && ledger.view === id;
      const known = active ? store : root?.ledger.view === id ? root.store : undefined;
      if (!known?.epoch) return;
      let after = known.floor === undefined ? -1 : known.floor - 1;
      while (known.items.get(after + 1)?.final) after++;
      return { epoch: known.epoch, after };
    },
    rootRecord(state: RootState, record: Extract<PageRecord, { type: 'state' | 'item' | 'patch' | 'reset' }>, aliases: ReadonlyMap<TopicId, TopicId>) {
      if (root?.ledger.view !== state.view.id || root.ledger.sessionId !== state.sessionId)
        root = { ledger: createLedger(state.view.id, state.sessionId, memory?.ledger), store: createStore() };
      const before = root.ledger;
      if (record.type === 'state') {
        if (root.aliases?.size !== aliases.size || [...aliases].some(([from, into]) => root?.aliases?.get(from) !== into)) {
          root.ledger = mergeLedger(before, aliases);
        }
        root.aliases = aliases;
      } else {
        const next = offscreen(root.store, before, record);
        if (!next) return false;
        root.ledger = next;
      }
      if (record.type === 'state' || before !== root.ledger) { env.unread(); schedule(); }
      return true;
    }, get mounted() { return mounted; }, get heights() { return heights; },
    get last() { return last; },
    frame, schedule, cancel, input,
    rendered: () => new Promise<void>(resolve => { waiters.push(resolve); schedule(); }),
    fonts() {
      const first = !fontsReady;
      fontsReady = true; metrics = { width: -1, lh: -1 };
      if (first) schedule(); else frame();
    },
    reset(epoch: string, rows: readonly WireItem[]) {
      const sameEpoch = store.epoch === epoch;
      const previous = bound.type === 'root' && root?.store.epoch === epoch ? root.store.items : sameEpoch ? store.items : undefined;
      if (bound.type === 'root') root = undefined;
      const next = resetRows(store, ledger, epoch, rows, previous);
      if (!sameEpoch) { heights.clear(); ctx.folds.clear(); }
      sends.clear(); clear();
      ledger = next.ledger;
      arrivals.length = 0;
      for (const row of next.arrivals) arrivals.push(row);
      input({ type: 'reset', epoch });
    },
    accept(rows: readonly WireItem[]) {
      for (const item of rows) { putItem(store, item); arrivals.push({ seq: item.seq, appended: false }); }
      schedule();
    },
    item(item: WireItem) {
      const send = item.kind === 'user' && item.sendId ? sends.get(item.sendId) : undefined;
      if (send) delete send.pending;
      const next = itemRow(store, ledger, item);
      ledger = next.ledger;
      arrivals.push(next.arrival);
      schedule();
      return next.previous;
    },
    patch(record: Patch) {
      const result = patchRow(store, record);
      if (result.type === 'applied') { arrivals.push(result.arrival); schedule(); }
      return result.type;
    },
    canonical(map: (item: WireItem) => WireItem) { for (const item of [...store.items.values()]) { const next = map(item); if (next !== item) putItem(store,
      next); } schedule(); },
    scope(next: Scope) {
      if (bound.view !== next.view || bound.sessionId !== next.sessionId) {
        if (bound.view && (bound.view !== next.view || bound.sessionId !== undefined)) sends.clear();
        if (bound.type === 'root' && ledger.view && next.type === 'view') {
          ledger = arrive(ledger, arrivals.map(({ seq, appended }) => arrival(seq, store.items.get(seq), true, appended, false)));
          root = { ledger, store: { ...store } };
          installStore(store, '', []);
        } else if (bound.type === 'view' && ledger.view) savedChild = saveLedger(ledger) ?? savedChild;
        const received = !bound.view || bound.view === next.view && bound.sessionId === undefined ? ledger.epoch : undefined;
        if (received === undefined) arrivals.length = 0;
        ledger = next.type === 'root' && root?.ledger.view === next.view && root.ledger.sessionId === next.sessionId
          ? { ...root.ledger, line: { type: 'waiting' } } : createLedger(next.view, next.sessionId, next.type === 'root' ? memory?.ledger : savedChild);
        if (received !== undefined) ledger = resetLedger(ledger, received);
        env.unread();
      } else if (JSON.stringify(bound) !== JSON.stringify(next)) ledger = { ...ledger, line: { type: 'waiting' } };
      bound = next;
      input({ type: 'scope', scope: next });
    },
    submit(send: { id: number; topic?: TopicId; newTopic: boolean }, room: Room, pending?: { prompt: QueuedPrompt; mode: 'steer' | 'followUp' }) {
      if (pending) {
        sends.set(pending.prompt.id, { placement: { after: room.after, work: view.work?.steps ?? [] }, request: send.id, pending });
      }
      inputs.push({ type: 'sent', room });
      ledger = submitLedger(ledger, pending ? { ...send, sendId: pending.prompt.id } : send, visible); viewKey = ''; schedule();
    },
    sendResult(id: number, result: PromptResult['disposition'] | 'row' | 'failed', room: Room) {
      ledger = sendResult(ledger, id, result, visible);
      const local = [...sends].find(([, send]) => send.request === id);
      if (local && (result === 'failed' || result === 'handled' || result === 'row')) {
        sends.delete(local[0]);
      }
      if (result === 'failed' || result === 'handled') inputs.push({ type: 'cancel-sent', target: room });
      schedule();
    },
    queue(queue: { steering: readonly QueuedPrompt[]; followUp: readonly QueuedPrompt[] }) {
      const ids = new Set([...queue.steering, ...queue.followUp].map(prompt => prompt.id));
      for (const [id, send] of sends) {
        if (ids.has(id)) { send.reported = true; delete send.pending; discarded.delete(id); }
        else if (send.reported) {
          discarded.add(id); delete send.reported;
          if (![...store.items.values()].some(item => item.kind === 'user' && item.sendId === id)) inputs.push({ type: 'cancel-sent', target: 's' + id });
        }
      }
    },
    merged(aliases: ReadonlyMap<string, TopicId>) {
      for (const { pending } of sends.values()) {
        const topic = pending?.prompt.topic && aliases.get(pending.prompt.topic);
        if (pending && topic) pending.prompt = { ...pending.prompt, topic };
      }
      ledger = mergeLedger(ledger, aliases); schedule();
    },
    navigate(anchor: Anchor, lead = false) { input({ type: 'navigate', anchor, lead }); },
    restore(saved: Parameters<typeof remember>[0]['saved'] extends ReadonlyMap<string, infer S> ? S : never) { input({ type: 'restore', saved }); },
    memory(): ScrollMemory {
      const saved = bound.type === 'root' ? saveLedger(ledger) : root ? saveLedger(root.ledger) : memory?.ledger, seen = scroll.seen ?? { top: 0, max: 0 };
      const pending = reduce(scroll, inputs.filter(input => input.type === 'scope' || input.type === 'restore'), seen).scroll;
      const measured = pending.mode.kind === 'reader' && last ? anchorAt(view, layout, last.top - last.origin) : undefined;
      return { positions: remember(measured ? { ...pending, mode: { kind: 'reader', anchor: measured } } : pending), ...(saved ? { ledger: saved } : {}) };
    },
    anchor(): Anchor | undefined {
      const mode = scroll.mode;
      if (mode.kind === 'reader') return last ? anchorAt(view, layout, last.top - last.origin) : mode.anchor;
      if (mode.kind === 'landing') { const target = mode.target.at === 'unread' ? mode.target.otherwise : mode.target; return target.at === 'row'
        ? target.anchor : undefined; }
    },
    select(keys: [RowKey, RowKey] | undefined) { if (keys?.[0] === selected?.[0] && keys?.[1] === selected?.[1]) return; selected = keys; schedule(); },
    focusReply(key: RowKey | undefined) { focusedReply = key; schedule(); },
    refresh(seqs?: Iterable<number>) { if (seqs) for (const seq of seqs) store.changed.add(seq);
      else stale = true; viewKey = ''; schedule(); },
    rowKey(target: Node | null) { const at = target ? rowOf(target) : undefined; return at === undefined ? undefined : view.rows[at].key; },
    rowEl(key: RowKey) { return mounted.get(key)?.view.el; },
    clear,
  };
}
export type Transcript = ReturnType<typeof createTranscript>;
