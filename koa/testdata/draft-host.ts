import { clearDraft, editDrafts } from '../koa-drafts.ts';
import type { Attachment, Drafts, DraftSave, State } from '../koa-records.ts';
import { isRecord, parseDraftSave, parseDraftText } from '../drafts.ts';
import { parseTopicId } from '../records.ts';

export type DraftAnswer = { type: 'invalid' } | { type: 'stale' } | { type: 'answer'; json: { drafts: Drafts; missing: string[] } | { others: Drafts } };
type Edit = Parameters<typeof editDrafts>[2][number];

// The drafts of koa-main.ts, in memory: the calls that the page makes at its own times, so they are no steps of a script.
export function createDraftHost(take: (ids: readonly string[]) => Attachment[]) {
  const sessions = new Map<string, Drafts>();
  const of = (session: string) => {
    let drafts = sessions.get(session);
    if (!drafts) sessions.set(session, drafts = {});
    return drafts;
  };
  const named = (view: State['view'], key: string) => view.type === 'root' ? key === 'new' || parseTopicId(key) !== undefined : key === 'agent';
  const edits = (view: State['view'], value: unknown): Edit[] | undefined => {
    if (!isRecord(value)) return;
    const result: Edit[] = [];
    for (const [key, edit] of Object.entries(value)) {
      if (!named(view, key) || !isRecord(edit)) return;
      const base = parseDraftSave(edit.base);
      if (edit.base !== undefined && !base) return;
      if (edit.draft === null) { result.push({ key, draft: null, base }); continue; }
      const text = parseDraftText(edit.draft), files = isRecord(edit.draft) ? edit.draft.attachments : undefined;
      if (!text || !Array.isArray(files) || !files.every(id => typeof id === 'string')) return;
      result.push({ key, draft: { ...text, attachments: take(files) }, base });
    }
    return result;
  };
  return {
    request(fn: 'drafts' | 'draftsSave', value: unknown, state: State | undefined): DraftAnswer {
      if (!isRecord(value) || typeof value.sessionId !== 'string' || !state || state.view.type === 'job') return { type: 'invalid' };
      if (value.sessionId !== state.sessionId) return { type: 'stale' };
      const drafts = of(value.sessionId);
      if (fn === 'drafts') return { type: 'answer', json: { drafts: structuredClone(drafts), missing: [] } };
      const save = parseDraftSave(value), changes = edits(state.view, value.drafts);
      return save && changes ? { type: 'answer', json: { others: editDrafts(drafts, save, changes) } } : { type: 'invalid' };
    },
    // The save that a prompt names, or undefined when it names none in the right form.
    named(value: unknown, state: State | undefined): DraftSave & { key: string } | undefined {
      const save = parseDraftSave(value);
      return save && state && isRecord(value) && typeof value.key === 'string' && named(state.view, value.key) ? { ...save, key: value.key } : undefined;
    },
    clear(session: string, draft: DraftSave & { key: string }) { clearDraft(of(session), draft); },
  };
}
