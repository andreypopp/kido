import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineDoc, type ConversationId, type Tx } from '@earendil-works/pi-durable';
import type { Session } from './koa-contract.ts';
import { sameSave } from './drafts.ts';
import { attachmentsOf } from './koa-item.ts';
import type { Attachment, Drafts, DraftSave, DraftText } from './koa-records.ts';
import { conversationOf } from './koa-store.ts';
import { submissionOf } from './koa-submit.ts';

export const DraftsDoc = defineDoc<Drafts>({ kind: 'koa.drafts', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({}), checkpointWhen: () => true });

// The drafts of the readers who are not the owner, by login.
const PeopleDraftsDoc = defineDoc<Record<string, Drafts>>({ kind: 'koa.drafts.people', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({}), checkpointWhen: () => true });

type Of = Pick<Session, 'harness' | 'store'>;
export type SentDraft = DraftSave & { key: string; reader?: string };
const copy = (drafts: Drafts): Drafts => JSON.parse(JSON.stringify(drafts));   // in a commit the document is a proxy
const filesOf = (drafts: Drafts): Attachment[] => Object.values(drafts).flatMap(draft => draft.attachments);

// The drafts of a reader in a commit. A reader without drafts is not in the document.
async function inDrafts<T>(tx: Tx, conversation: ConversationId, reader: string | undefined, run: (doc: Drafts) => T): Promise<T> {
  if (reader === undefined) return run(await tx.doc(DraftsDoc, conversation));
  const people = await tx.doc(PeopleDraftsDoc, conversation);
  if (!Object.hasOwn(people, reader)) people[reader] = {};
  const result = run(people[reader]);
  if (!Object.keys(people[reader]).length) delete people[reader];
  return result;
}
async function stored({ harness }: Of, conversation: ConversationId, reader: string | undefined): Promise<Drafts> {
  if (reader === undefined) return copy(await harness.snapshot(DraftsDoc, conversation, BACKGROUND_CONTEXT) ?? {});
  const people = await harness.snapshot(PeopleDraftsDoc, conversation, BACKGROUND_CONTEXT);
  return people && Object.hasOwn(people, reader) ? copy(people[reader]) : {};
}

export async function readDrafts(session: Of, reader: string | undefined, exists: (file: Attachment) => boolean): Promise<{ drafts: Drafts; missing: string[] }> {
  const { id } = await conversationOf(session), drafts = await stored(session, id, reader);
  // koa ended before the page had the answer: the prompt is in the session, so its draft goes.
  for (const [key, { page, revision, resend }] of Object.entries(drafts)) if (resend && await submissionOf(session, resend.sendId) === 'sent') {
    await dropDraft(session, { key, page, revision, reader });
    delete drafts[key];
  }
  const gone = filesOf(drafts).filter(file => !exists(file));
  if (!gone.length) return { drafts, missing: [] };
  const kept = (files: readonly Attachment[]) => files.filter(file => !gone.some(({ id }) => id === file.id));
  await session.harness.commit(tx => inDrafts(tx, id, reader, doc => { for (const draft of Object.values(doc)) draft.attachments = kept(draft.attachments); }), BACKGROUND_CONTEXT);
  for (const draft of Object.values(drafts)) draft.attachments = kept(draft.attachments);
  return { drafts, missing: gone.map(({ name }) => name) };
}

type DraftEdit = { key: string; draft: DraftText & { attachments: Attachment[] } | null; base: DraftSave | undefined };
// others: what another page saved. Those edits are not stored, the page joins the texts and saves again.
export function editDrafts(doc: Drafts, save: DraftSave, edits: readonly DraftEdit[]): Drafts {
  const others: Drafts = {};
  for (const { key, draft, base } of edits) {
    const stored = doc[key];
    if (stored && stored.page !== save.page && !sameSave(stored, base)) others[key] = JSON.parse(JSON.stringify(stored));
    else if (stored && stored.page === save.page && stored.revision >= save.revision) continue;
    else if (draft) doc[key] = { ...draft, page: save.page, revision: save.revision };
    else delete doc[key];
  }
  return others;
}
export function clearDraft(doc: Drafts, { key, page, revision }: DraftSave & { key: string }): void {
  const stored = doc[key];
  if (stored && stored.page === page && stored.revision <= revision) delete doc[key];
}

export async function saveDrafts(session: Of, reader: string | undefined, save: DraftSave, edits: readonly DraftEdit[]): Promise<{ others: Drafts; kept: Attachment[]; dropped: Attachment[] }> {
  const { id } = await conversationOf(session);
  return session.harness.commit(tx => inDrafts(tx, id, reader, doc => {
    const before = filesOf(copy(doc)), others = editDrafts(doc, save, edits), kept = filesOf(copy(doc));
    return { others, kept, dropped: before.filter(file => !kept.some(({ id }) => id === file.id)) };
  }), BACKGROUND_CONTEXT);
}
export const clearIn = (tx: Tx, conversation: ConversationId, draft: SentDraft): Promise<void> => inDrafts(tx, conversation, draft.reader, doc => clearDraft(doc, draft));
export async function dropDraft(session: Of, draft: SentDraft): Promise<void> {
  const { id } = await conversationOf(session);
  await session.harness.commit(tx => clearIn(tx, id, draft), BACKGROUND_CONTEXT);
}

// The files that a queued prompt or an entry names. Their uploads stay, also when a draft that names them goes.
export async function sentFiles({ queued, store }: Pick<Session, 'queued' | 'store'>, since: number): Promise<{ queued: Set<string>; used: Set<string> }> {
  const ids = (inputs: readonly { attachments?: unknown }[]) => new Set(inputs.flatMap(({ attachments }) => attachmentsOf(attachments).map(({ id }) => id)));
  const waiting = ids(queued.flatMap(input => input.type === 'user' ? [input] : []));
  const entries = (await store.items()).flatMap(({ kind, at, entry }) => kind === 'user' && at >= since ? [entry] : []);
  return { queued: waiting, used: ids((await store.entries(entries)).flatMap(({ input }) => input ? [input] : [])) };
}
