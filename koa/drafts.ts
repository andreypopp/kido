import type { Attachment, DraftSave, DraftText } from './koa-records.ts';
import { joinTexts } from './prompt.ts';
import { parseTopicId } from './records.ts';

// text.ts does not load in a page.
export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function parseDraftSave(value: unknown): DraftSave | undefined {
  return isRecord(value) && typeof value.page === 'string' && value.page && count(value.revision) ? { page: value.page, revision: value.revision } : undefined;
}
export const sameSave = (one: DraftSave | undefined, other: DraftSave | undefined): boolean => one?.page === other?.page && one?.revision === other?.revision;

export function parseDraftText(value: unknown): DraftText | undefined {
  if (!isRecord(value) || typeof value.text !== 'string' || !isRecord(value.selection)) return;
  const { selection, resend, editor } = value, text = value.text.replace(/\r\n?/g, '\n');
  if (!count(selection.anchor) || !count(selection.head)) return;
  const topic = isRecord(resend) ? parseTopicId(resend.topic) : undefined;
  return {
    text, selection: { anchor: Math.min(text.length, selection.anchor), head: Math.min(text.length, selection.head) },
    ...(isRecord(resend) && typeof resend.sendId === 'string' && { resend: { sendId: resend.sendId, ...(topic && { topic }) } }),
    ...(isRecord(editor) && typeof editor.opener === 'string' && count(editor.start) && typeof editor.text === 'string' && typeof editor.combined === 'boolean'
      && { editor: { opener: editor.opener, start: editor.start, text: editor.text, combined: editor.combined, ...(typeof editor.pane === 'string' && { pane: editor.pane }) } }),
  };
}

type Texts = { text: string; attachments: readonly Attachment[] };
// Two pages wrote the draft. A text that begins with the other one is a later state of it.
export function joinDrafts(first: Texts, second: Texts): { text: string; attachments: Attachment[] } {
  const text = first.text.startsWith(second.text) ? first.text : second.text.startsWith(first.text) ? second.text : joinTexts([first.text, second.text]);
  return { text, attachments: [...first.attachments, ...second.attachments.filter(file => !first.attachments.some(({ id }) => id === file.id))] };
}
