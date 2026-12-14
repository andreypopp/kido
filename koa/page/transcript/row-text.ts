import { markdown, type Tail } from '../markdown.ts';
import { unitsOf } from '../reveal.ts';
import { annotations } from '../annotations.ts';
import { pathToken } from '../../path-token.ts';
import { node, type Ctx, type RowView } from './dom.ts';
import type { Row } from './rows.ts';
import type { WireItem } from '../../koa-records.ts';

export const FOLD = 15;
type Annotations = Extract<WireItem, { kind: 'annotations' }>;
type Kind = 'assistant' | 'user' | 'agent' | 'plain' | 'output';
type Reveal = { tail?: { block: Tail; view: HTMLElement; shown: number; clip: number }; held: Map<number, number> };
export type TextMemo = {
  kind: Kind; render: ReturnType<typeof markdown>; view: HTMLElement; blocks: { block: ReturnType<ReturnType<typeof markdown>>[number]; nodes: ChildNode[] }[];
  source?: string; final?: boolean; annotations?: Annotations; reveal?: Reveal;
};
const template = document.createElement('template');
const htmlEscape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export function mentionOf(agent: ReturnType<Ctx['host']['state']>['agents'][number]) {
  return agent.target.type === 'view' ? { kind: 'view', id: agent.target.id, title: 'Open @' + agent.name } : { kind: 'pane', id: agent.target.pane,
    title: 'Focus the pane of @' + agent.name };
}

function linkNames(ctx: Ctx, html: string) {
  const state = ctx.host.state();
  if (!state.agents.length) return html;
  const agents = new Map(state.agents.map(agent => [htmlEscape(agent.name), agent]));
  const names = [...agents.keys()].map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).sort((a, b) => b.length - a.length);
  const mention = new RegExp('(^|[^\\w@])@(' + names.join('|') + ')(?![\\w-])', 'g');
  let hidden = 0;
  return html.split(/(<[^>]*>)/).map(part => {
    if (part.startsWith('<')) { const tag = /^<(\/?)(a|code|pre)\b/.exec(part); if (tag) hidden += tag[1] ? -1 : 1; return part; }
    return hidden > 0 ? part : part.replace(mention, (match, before, name) => {
      const agent = agents.get(name);
      if (!agent) return match;
      const { kind, id, title } = mentionOf(agent);
      return before + '<a class="ko-mention" href="#' + kind + ':' + name + '" data-' + kind + '="' + htmlEscape(id) + '" title="' + htmlEscape(title)
        + '">@' + name + '</a>';
    });
  }).join('');
}

export function decoratePaths(ctx: Ctx, fragment: DocumentFragment, attachment?: { seq: number; index: number }) {
  for (const code of fragment.querySelectorAll<HTMLElement>('code')) {
    if (code.closest('pre, a') || !attachment && !pathToken(code.textContent ?? '')) continue;
    code.classList.add('ko-path', 'ko-path-open', 'path-open');
    let press: { x: number; y: number } | undefined;
    code.onmousedown = event => { press = event.button === 0 ? { x: event.clientX, y: event.clientY } : undefined; };
    code.onclick = async event => {
      const start = press; press = undefined;
      if (!start || Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 3 || window.getSelection()?.isCollapsed === false) return;
      event.preventDefault(); event.stopPropagation();
      const row = code.closest<HTMLElement>('[data-seq]'), seq = Number(row?.dataset.seq);
      if (row && Number.isSafeInteger(seq)) await ctx.host.openPath(code, seq, attachment);
    };
  }
}

function foldFence(ctx: Ctx, pre: HTMLElement, key: string) {
  const count = (pre.textContent ?? '').replace(/\n$/, '').split('\n').length;
  if (count <= FOLD || ctx.fences.has(key)) return;
  const bar = node('button', 'Show ' + (count - FOLD) + ' more lines', 'ko-more');
  pre.classList.add('folded');
  pre.style.setProperty('--fold', String(FOLD));
  const expand = () => { ctx.fences.add(key); pre.classList.remove('folded'); bar.remove(); ctx.mark(pre); };
  bar.onclick = () => ctx.toggle(bar, expand);
  ctx.fenceOpeners.set(key, { view: pre, open: () => { if (pre.classList.contains('folded')) expand(); } });
  pre.after(bar);
}

export function prose(ctx: Ctx, key: string | undefined, source: string, final: boolean, annotationItem?: Annotations, kind: Kind = 'plain') {
  let memo = key === undefined ? undefined : ctx.texts.get(key);
  if (memo && memo.kind !== kind) memo = undefined;
  if (!memo) {
    memo = { kind, render: markdown(kind === 'user'), view: node('div', undefined, 'msg ko-prose'), blocks: [], reveal: kind === 'assistant' && !final
      ? { held: new Map() } : undefined };
    if (key !== undefined) ctx.texts.set(key, memo);
  }
  if (memo.annotations === annotationItem && (memo.final && final || memo.source === source && memo.final === final)) return memo.view;
  const changed = memo.source !== undefined && source.startsWith(memo.source) ? memo.source.length : 0;
  if (final) delete memo.source;
  else memo.source = source;
  memo.annotations = annotationItem;
  memo.final = final;
  show(ctx, key, memo, source, final, changed);
  return memo.view;
}

function show(ctx: Ctx, key: string | undefined, memo: TextMemo, source: string, final: boolean, changed: number) {
  const { reveal } = memo, before = reveal?.tail;
  const annotated = memo.annotations ? annotations(source, memo.annotations.annotations, ctx.host.editor) : undefined;
  if (!reveal) memo.view.querySelector<HTMLElement>('.caret')?.remove();
  const blocks = memo.render(source, final, annotated?.marks, changed);
  let first = 0;
  while (first < blocks.length && memo.blocks[first]?.block === blocks[first]) first++;
  for (const saved of memo.blocks.splice(first)) {
    if (reveal) {
      const height = saved.nodes.reduce((sum, child) => sum + (child === before?.view ? before.shown : child instanceof HTMLElement && child.isConnected
        ? child.getBoundingClientRect().height : 0), 0);
      if (height > (reveal.held.get(saved.block.start) ?? 0)) reveal.held.set(saved.block.start, height);
    }
    for (const child of saved.nodes) child.remove();
  }
  const fences = memo.kind === 'assistant' || memo.kind === 'output', paths = memo.kind !== 'plain' && memo.kind !== 'output';
  blocks.slice(first).forEach((block, offset) => {
    const index = first + offset;
    template.innerHTML = linkNames(ctx, block.html ?? '');
    annotated?.decorate(template.content);
    if (paths && ctx.host.state().pathEditor) decoratePaths(ctx, template.content);
    [...template.content.querySelectorAll<HTMLElement>('pre')].forEach((pre, ordinal) => { if (fences && key !== undefined) foldFence(ctx, pre,
      key + ':' + index + '.' + ordinal); });
    const { tail } = block, content = [...template.content.childNodes];
    if (!block.streaming) delete block.html;
    const shown = reveal && tail && before?.block.start === tail.start ? before.shown : 0;
    const wrapper = reveal && tail ? node('div', undefined, shown ? 'reveal' : 'reveal dormant') : undefined;
    wrapper?.append(...content);
    const nodes = wrapper ? [wrapper] : content;
    memo.blocks.push({ block, nodes });
    memo.view.append(...nodes);
    const held = reveal?.held.get(block.start), only = nodes.filter(child => child instanceof HTMLElement || child.textContent?.trim());
    const last = only.at(-1), height = () => only.reduce((sum, child) => sum + (child instanceof HTMLElement ? child.getBoundingClientRect().height : 0), 0);
    if (held && !wrapper && last instanceof HTMLElement && held - height() > .5) {
      const end = getComputedStyle(last).marginBottom, spacer = node('div', undefined, 'held');
      spacer.setAttribute('aria-hidden', 'true');
      spacer.style.height = held - height() + 'px'; spacer.style.marginBottom = end;
      memo.view.insertBefore(spacer, last.nextSibling); nodes.push(spacer);
      spacer.style.marginTop = '-' + getComputedStyle(last).marginBottom;
    }
    if (wrapper && tail && reveal) {
      wrapper.style.maxHeight = shown + 'px';
      wrapper.style.minHeight = shown + 'px';
      reveal.tail = { block: tail, view: wrapper, shown, clip: shown };
    }
  });
  if (reveal && !blocks.at(-1)?.tail) reveal.tail = undefined;
  if (!final && !reveal) {
    const last = memo.view.lastElementChild;
    ([...last?.querySelectorAll('li, td, th, code, p') ?? []].at(-1) ?? last ?? memo.view).append(node('span', undefined, 'caret'));
  }
  ctx.mark(memo.view);
}

function revealTail(memo: TextMemo) {
  const tail = memo.reveal?.tail;
  if (!tail) return;
  const shown = unitsOf(tail.view, tail.block.token, tail.block.frontier).findLast(unit => unit.complete)?.bottom ?? 0;
  if (Math.abs(shown - tail.clip) <= .5) return;
  tail.shown = Math.max(tail.shown, shown);
  tail.clip = shown;
  tail.view.style.minHeight = tail.shown + 'px';
  tail.view.style.maxHeight = shown + 'px';
  tail.view.style.clipPath = `inset(0 0 max(0px, calc(100% - ${shown}px)) 0)`;
  tail.view.classList.toggle('dormant', tail.shown === 0);
}

export function messageTime(message: HTMLElement, at: number | HTMLElement) {
  let time = message.querySelector<HTMLElement>('.message-time');
  if (!time) {
    if (at instanceof HTMLElement) { time = at; time.classList.add('message-time'); }
    else {
      const stamp = node('time', undefined, 'message-time');
      stamp.append(node('span', timestamp(at), 'ko-time'));
      stamp.dateTime = new Date(at).toISOString();
      time = stamp;
    }
  }
  const first = message.firstElementChild === time ? time.nextElementSibling : message.firstElementChild;
  const block = first?.classList.contains('reveal') ? first.firstElementChild : first;
  if (block?.tagName === 'P') {
    time.classList.remove('separate');
    if (time.parentElement !== block) block.prepend(time);
  } else {
    time.classList.add('separate');
    if (time.parentElement !== message) message.prepend(time);
  }
}

export function timestamp(at: number, today = new Date(), kind: 'message' | 'session' = 'message') {
  const date = new Date(at);
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (date.toDateString() === today.toDateString()) return time;
  return (date.getFullYear() === today.getFullYear() ? '' : date.getFullYear() + ' ') + date.toLocaleDateString('en-US', { month: 'short',
    day: 'numeric' }) + (kind === 'session' ? '' : ' ' + time);
}

export function textRow(ctx: Ctx, row: Extract<Row, { kind: 'text' }>): RowView {
  const el = node('div', undefined, 'assistant');
  let shown: { message: HTMLElement; mark?: HTMLButtonElement } | undefined;
  return {
    el,
    update(next, relayout) {
      if (next.kind !== 'text') return;
      row = next;
      const item = ctx.item(row.seq);
      const held = ctx.texts.get(row.seq + ':' + row.index)?.reveal;
      if (relayout && held) { held.held.clear(); if (held.tail) { held.tail.shown = 0; held.tail.clip = -1; }
        for (const spacer of el.querySelectorAll<HTMLElement>('.held')) spacer.style.height = '0px'; }
      if (item?.kind !== 'assistant') return;
      const block = item.blocks[row.index], key = row.seq + ':' + row.index;
      if (block?.type !== 'text') return;
      const message = prose(ctx, key, block.text, item.final || row.index < item.blocks.length - 1, ctx.annotations(row.seq, row.index), 'assistant');
      shown?.mark?.remove();
      if (!item.blocks.slice(0, row.index).some(other => other.type === 'text' && other.text.trim())) messageTime(message, item.at);
      message.classList.toggle('ko-trailing-post', !!row.trail);
      message.classList.toggle('ko-trailing-open', !!row.trail?.open);
      let mark = shown?.mark;
      if (row.trail) {
        const open = row.trail.open;
        if (!mark) { mark = node('button', '›', 'ko-run-mark ko-trailing-mark'); mark.tabIndex = -1; mark.setAttribute('aria-label', 'Show trailing work'); }
        mark.setAttribute('aria-expanded', String(open));
        const target = mark;
        mark.onclick = () => ctx.toggle(target, () => ctx.trailing(row.seq, !open));
        if (message.firstChild !== mark) message.prepend(mark);
      } else mark?.remove();
      shown = { message, mark: row.trail ? mark : undefined };
      if (el.firstChild !== message) el.replaceChildren(message);
      el.dataset.seq = String(row.seq);
      const memo = ctx.texts.get(key);
      if (memo) revealTail(memo);
    },
    dispose() {},
  };
}
