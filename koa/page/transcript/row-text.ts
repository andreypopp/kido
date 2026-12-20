import { FOLD, markdown, type Tail } from '../markdown.ts';
import { unitsOf } from '../reveal.ts';
import { annotations } from '../annotations.ts';
import { pathToken } from '../../path-token.ts';
import { disclosure, inboxRow, node, setText, type Ctx, type RowView } from './dom.ts';
import { indexedProse, type Row } from './rows.ts';
import type { WireItem } from '../../koa-records.ts';
import { dateLabel } from '../../../webview/ui/topic-row.ts';
import { dateAttributes } from '../../../webview/ui/date-label.ts';

type Annotations = Extract<WireItem, { kind: 'annotations' }>;
type Kind = 'assistant' | 'user' | 'agent' | 'plain' | 'output';
type Reveal = { tail?: { block: Tail; view: HTMLElement } };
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
  pre.dataset.fenceKey = key;
  ctx.fenceOpeners.set(key, { view: pre, open: () => { if (pre.classList.contains('folded')) expand(); } });
  pre.after(bar);
}

export function prose(ctx: Ctx, key: string | undefined, source: string, final: boolean, annotationItem?: Annotations, kind: Kind = 'plain') {
  let memo = key === undefined ? undefined : ctx.texts.get(key);
  if (memo && memo.kind !== kind) memo = undefined;
  if (!memo) {
    memo = { kind, render: markdown(kind === 'user'), view: node('div', undefined, 'msg ko-prose'), blocks: [], reveal: kind === 'assistant' && !final
      ? {} : undefined };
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
  const { reveal } = memo;
  const annotated = memo.annotations ? annotations(source, memo.annotations.annotations, ctx.host.editor) : undefined;
  if (!reveal) memo.view.querySelector<HTMLElement>('.caret')?.remove();
  const blocks = memo.render(source, final, annotated?.marks, changed);
  let first = 0;
  while (first < blocks.length && memo.blocks[first]?.block === blocks[first]) first++;
  for (const saved of memo.blocks.splice(first)) for (const child of saved.nodes) child.remove();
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
    const wrapper = reveal && tail ? node('div', undefined, 'reveal dormant') : undefined;
    wrapper?.append(...content);
    const nodes = wrapper ? [wrapper] : content;
    memo.blocks.push({ block, nodes });
    memo.view.append(...nodes);
    if (wrapper && tail && reveal) reveal.tail = { block: tail, view: wrapper };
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
  tail.view.style.maxHeight = shown + 'px';
  tail.view.classList.toggle('dormant', shown === 0);
}

export function timeNode(at: number, text: string, className = 'ko-time'): HTMLTimeElement {
  return Object.assign(node('time', text, className), dateAttributes(at));
}

export function messageTime(message: HTMLElement, at: number | HTMLElement, column = false) {
  let time = message.querySelector<HTMLElement>(column ? ':scope>.message-time' : '.message-time');
  if (!time) {
    if (at instanceof HTMLElement) { time = node('span', undefined, 'message-time'); time.append(at); }
    else {
      const stamp = timeNode(at, '', 'message-time');
      stamp.append(node('span', timestamp(at, undefined, column ? 'thread' : 'message'), 'ko-time'));
      time = stamp;
    }
  }
  if (column) {
    if (typeof at === 'number' && time.firstElementChild instanceof HTMLElement) {
      setText(time.firstElementChild, timestamp(at, undefined, 'thread'));
      if (time.tagName === 'TIME' && Date.parse(time.getAttribute('datetime') ?? '') !== at) Object.assign(time, dateAttributes(at));
    }
    if (time.parentElement !== message) message.append(time);
    return;
  }
  let container: Element = message;
  for (;;) {
    const first = [...container.childNodes].find(child => child !== time && (child instanceof HTMLElement
      ? !child.classList.contains('ko-trailing-mark') : !!child.textContent?.trim()));
    if (!(first instanceof HTMLElement)) break;
    switch (first.tagName) {
      case 'BLOCKQUOTE': case 'UL': case 'OL': case 'LI':
        container = first;
        continue;
      case 'DIV':
        if (!first.classList.contains('reveal')) break;
        container = first;
        continue;
      case 'P': case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6':
        container = first;
        break;
      case 'PRE': case 'TABLE': case 'HR':
        first.classList.add('message-box');
        if (time.nextElementSibling !== first) first.before(time);
        return;
    }
    break;
  }
  if (time.parentElement !== container) container.prepend(time);
}

export function timestamp(at: number, today = new Date(), kind: 'message' | 'session' | 'thread' = 'message') {
  const date = new Date(at);
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (date.toDateString() === today.toDateString()) return time;
  if (kind === 'thread') return `${dateLabel(at, today)} ${time}`;
  return (date.getFullYear() === today.getFullYear() ? '' : date.getFullYear() + ' ') + date.toLocaleDateString('en-US', { month: 'short',
    day: 'numeric' }) + (kind === 'session' ? '' : ' ' + time);
}

export function textRow(ctx: Ctx, row: Extract<Row, { kind: 'text' }>): RowView {
  const el = node('div', undefined, 'assistant'), inbox = inboxRow(ctx, el);
  let shown: { message: HTMLElement; mark?: HTMLButtonElement } | undefined;
  let reader: ReturnType<typeof disclosure> | undefined;
  const fold = () => {
    const target = shown?.mark;
    if (!target || !row.trail) return;
    if (row.trail.open) ctx.toggle(target, () => ctx.trailing(row.seq, false));
    else if (reader?.start() === false) ctx.trailing(row.seq, false);
  };
  return {
    el, fold,
    update(next) {
      if (next.kind !== 'text') return;
      row = next;
      const item = ctx.item(row.seq);
      const text = indexedProse(item, row.index), key = row.seq + ':' + row.index;
      if (!item || text === undefined) return;
      const final = item.final || item.kind === 'assistant' && row.index < item.blocks.length - 1;
      const message = prose(ctx, key, text, final, ctx.annotations(row.seq, row.index), 'assistant');
      shown?.mark?.remove();
      const earlier = item.kind === 'assistant' ? item.blocks.slice(0, row.index).some(other => other.type === 'text' && other.text.trim())
        : item.kind === 'work' && item.role === 'mixed' && item.parts.some(part => part.type === 'text' && part.index < row.index);
      if (row.preview) message.querySelector('.message-time')?.remove();
      else if (!earlier) messageTime(message, item.at);
      message.classList.toggle('ko-trailing-post', !!row.trail);
      message.classList.toggle('ko-trailing-open', !!row.trail?.open);
      let mark = shown?.mark;
      if (row.trail) {
        const open = row.trail.open;
        if (!mark) {
          const target = node('button', '›', 'ko-run-mark ko-trailing-mark');
          mark = target;
          target.setAttribute('aria-label', 'Show trailing work');
          reader = disclosure(ctx, target, target, () => row.trail?.refs ?? [], () => ctx.trailing(row.seq, true), state => {
            if (state === 'error') ctx.trailing(row.seq, false);
            target.setAttribute('aria-label', state === 'error' ? 'Did not load. Click to try again.' : 'Show trailing work');
          });
        }
        mark.setAttribute('aria-expanded', String(open));
        const target = mark;
        queueMicrotask(() => { if (target.isConnected) reader?.update(row.trail?.kept === true); });
        mark.onclick = fold;
        if (message.firstChild !== mark) message.prepend(mark);
      } else { reader?.cancel(); reader = undefined; mark?.remove(); }
      shown = { message, mark: row.trail ? mark : undefined };
      if (el.firstChild !== message) el.replaceChildren(message);
      if (row.preview && !earlier) messageTime(el, item.at, true);
      else el.querySelector(':scope>.message-time')?.remove();
      el.dataset.seq = String(row.seq);
      const memo = ctx.texts.get(key);
      if (memo) revealTail(memo);
      inbox.paint(row, message);
    },
    measure: inbox.measure,
    dispose() { reader?.cancel(); },
  };
}
