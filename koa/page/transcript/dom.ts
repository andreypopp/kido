import type { Row } from './rows.ts';
import type { TextMemo } from './row-text.ts';
import type { FullItem, Ref, RunsReply, RunsOperation, State, WireItem } from '../../koa-records.ts';
import type { TopicId } from '../../records.ts';

export const element = (id: string) => { const found = document.getElementById(id); if (!found) throw Error('Missing element: ' + id); return found; };
export const setText = (target: HTMLElement, next: string) => { if (target.textContent !== next) target.textContent = next; };
export const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) => {
  const result = document.createElement(tag);
  if (tag === 'button') result.tabIndex = -1;
  if (text !== undefined) result.textContent = text;
  if (className) result.className = className;
  return result;
};

export function firstTextBox(el: Element): DOMRect {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), range = document.createRange();
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (!text.textContent?.trim()) continue;
    range.selectNodeContents(text);
    const box = range.getClientRects()[0];
    if (box) return box;
  }
  return el.getBoundingClientRect();
}

export function disclosure(ctx: Ctx, line: HTMLElement, mark: HTMLElement, refs: () => readonly Ref[], open: () => void,
  status: (state: 'idle' | 'breathe' | 'error') => void) {
  type Pending = { type: 'pending'; timer: ReturnType<typeof setTimeout>; scope: string; address: string };
  let state: Pending | { type: 'idle' | 'error' } = { type: 'idle' };
  const paint = (next: 'idle' | 'breathe' | 'error') => {
    mark.classList.toggle('ko-load-breathe', next === 'breathe'); mark.classList.toggle('ko-load-error', next === 'error'); status(next);
  };
  const cancel = () => { if (state.type === 'pending') clearTimeout(state.timer); state = { type: 'idle' }; paint('idle'); };
  const address = () => JSON.stringify(refs());
  const begin = () => {
    const addresses = refs(); paint('idle');
    if (addresses.every(ref => ctx.details(ref))) { ctx.toggle(line, open); return; }
    const mine: Pending = { type: 'pending', scope: ctx.detailScope(), address: address(), timer: setTimeout(() => {
      if (state === mine && mine.scope === ctx.detailScope() && mine.address === address() && line.isConnected) paint('breathe');
    }, 200) };
    state = mine;
    void ctx.load(addresses).then(() => finish('idle'), () => finish('error'));
    function finish(next: 'idle' | 'error') {
      if (state !== mine) return;
      clearTimeout(mine.timer);
      if (!line.isConnected || mine.scope !== ctx.detailScope() || mine.address !== address() || !addresses.every(ctx.refCurrent)) return;
      state = { type: next };
      ctx.toggle(line, () => { paint(next); if (next === 'idle') open(); });
    }
  };
  return {
    cancel,
    start() { if (state.type === 'pending') { cancel(); return false; } begin(); return true; },
    update(kept = false) {
      if (state.type === 'pending') {
        if (state.scope !== ctx.detailScope()) { cancel(); return; }
        if (state.address === address()) return;
        cancel(); begin(); return;
      }
      if (kept && state.type === 'idle') begin();
    },
  };
}

export type Host = {
  state(): State;
  editor(key: string | undefined): { text(): string; setText(text: string): void; focus(): void } | undefined;
  epoch(): string;
  topicArchive(id: TopicId): { available: boolean; archived: boolean } | undefined;
  archiveTopic(id: TopicId, archived: boolean, keyboard: boolean): void;
  topicName(id: TopicId): string;
  topicColour(id: TopicId | undefined): string;
  openInboxTopics(word: HTMLElement): void;
  showTopic(id: TopicId): void;
  openPath(code: HTMLElement, seq: number, attachment?: { seq: number; index: number }): Promise<void>;
  openJob(id: string): void;
  unqueue(id: string, topic?: TopicId): Promise<boolean>;
  preview(url: string, label: HTMLElement, kind: 'file' | 'image', name?: string, bytes?: number): void;
  previewFile(label: HTMLElement, url: () => string): void;
  reply(view: HTMLElement, row: Extract<Row, { kind: 'reply' }>): void;
  warning(seq: number): string | undefined;
  card(id: string): import('./rows.ts').Done | undefined;
};
export type Ctx = {
  host: Host;
  item(seq: number): WireItem | undefined;
  next(seq: number): number | undefined;
  detailScope(): string;
  refCurrent(ref: Ref): boolean;
  details(ref: Ref): readonly FullItem[] | undefined;
  load(refs: readonly Ref[]): Promise<void>;
  readRuns(request: Exclude<RunsOperation, { type: 'details' }>): Promise<RunsReply>;
  show(item: FullItem): FullItem;
  annotations(seq: number, block: number): Extract<WireItem, { kind: 'annotations' }> | undefined;
  folds: Map<string, boolean>;
  fences: Set<string>;
  openers: Map<string, { view: HTMLElement; open(): void }>;
  fenceOpeners: Map<string, { view: HTMLElement; open(): void }>;
  texts: Map<string, TextMemo>;
  mark(target: Element): void;
  previewExpanded(key: string): boolean;
  expandPreview(key: string): void;
  toggle(line: HTMLElement, change: () => void): void;
  trailing(post: number, open: boolean): void;
  tails: Set<HTMLElement>;
  removals: Map<string, Promise<boolean>>;
  schedule(): void;
};
export type RowView = { el: HTMLElement; update(row: Row, relayout: boolean): void; measure?(): (() => void) | undefined; dispose(): void };

export function inboxRow(ctx: Ctx, el: HTMLElement) {
  let content: { body: HTMLElement; lines: number; key: string } | undefined, more: HTMLButtonElement | undefined;
  return {
    paint(row: Row, body?: HTMLElement) {
      const preview = 'preview' in row ? row.preview : undefined, topic = preview?.topic ?? ('topic' in row ? row.topic : undefined);
      if (topic) {
        if (el.dataset.inboxTopic !== topic) el.dataset.inboxTopic = topic;
        const colour = ctx.host.topicColour(topic);
        if (el.dataset.topicColour !== colour) el.dataset.topicColour = colour;
      } else if (el.dataset.inboxTopic !== undefined) delete el.dataset.inboxTopic;
      if (preview && body) {
        if (el.dataset.preview !== preview.type) el.dataset.preview = preview.type;
        const expanded = ctx.previewExpanded(row.key);
        el.classList.toggle('ko-inbox-expanded', expanded);
        content = expanded ? undefined : { body, lines: preview.type === 'unread' ? 6 : 3, key: row.key };
        if (expanded) { body.style.height = ''; more?.remove(); }
        ctx.mark(el);
      } else if (el.dataset.preview !== undefined) {
        if (content) content.body.style.height = '';
        delete el.dataset.preview; el.classList.remove('ko-inbox-expanded'); more?.remove(); content = undefined; ctx.mark(el);
      }
    },
    measure() {
      if (!content) return;
      const { body, lines, key } = content;
      const limit = lines * parseFloat(getComputedStyle(body).lineHeight);
      let height = '';
      if (body.scrollHeight > limit) {
        const origin = body.getBoundingClientRect().top, range = document.createRange();
        let line: DOMRect | undefined, bottom = 0, last = 0;
        const walk = (child: ChildNode): boolean => {
          let rects: DOMRectList;
          if (child.nodeType === 3) {
            range.selectNodeContents(child);
            rects = range.getClientRects();
          } else if (child instanceof Element) {
            if (!child.matches('img,svg,video,canvas,iframe,hr,tr,br,button')) return Array.from(child.childNodes).every(walk);
            rects = child.getClientRects();
          } else return true;
          for (const rect of rects) {
            if (rect.height <= 0) continue;
            const centre = (rect.top + rect.bottom) / 2;
            if (!line || centre <= line.top || centre >= line.bottom) {
              last = bottom;
              line = rect;
            }
            bottom = Math.max(bottom, rect.bottom - origin);
            if (bottom > limit) return false;
          }
          return true;
        };
        if (!Array.from(body.childNodes).every(walk)) height = (last || limit) + 'px';
      }
      if (body.style.height === height && (!!height === (more?.parentElement === el))) return;
      return () => {
        body.style.height = height;
        if (!height) { more?.remove(); return; }
        if (!more) { more = node('button', 'show more', 'ko-more ko-inbox-more'); more.type = 'button'; }
        more.onclick = event => { event.stopPropagation(); ctx.expandPreview(key); };
        if (more.parentElement !== el) el.append(more);
      };
    },
  };
}
