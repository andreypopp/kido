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
  topicName(id: TopicId): string;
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
  toggle(line: HTMLElement, change: () => void): void;
  trailing(post: number, open: boolean): void;
  tails: Set<HTMLElement>;
  removals: Map<string, Promise<boolean>>;
  schedule(): void;
};
export type RowView = { el: HTMLElement; update(row: Row, relayout: boolean): void; dispose(): void };
