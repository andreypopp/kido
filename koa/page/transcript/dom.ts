import type { Row } from './rows.ts';
import type { TextMemo } from './row-text.ts';
import type { State, WireItem } from '../../koa-records.ts';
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
  previewFile(label: HTMLElement, url: string): void;
  reply(view: HTMLElement, row: Extract<Row, { kind: 'reply' }>): void;
  warning(seq: number): string | undefined;
  card(id: string): import('./rows.ts').Done | undefined;
};
export type Ctx = {
  host: Host;
  item(seq: number): WireItem | undefined;
  next(seq: number): number | undefined;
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
