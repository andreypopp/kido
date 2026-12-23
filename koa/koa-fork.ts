import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness, type ConversationRecord, type SubmissionRecord } from '@earendil-works/pi-durable';
import type { ForkSession, SessionFacts } from './koa-contract.ts';
import { adoptSession } from './koa-index.ts';
import { buildSession, checkFile, copyFile, customDraft, openStore, Self } from './koa-store.ts';

const context = BACKGROUND_CONTEXT, PAGE = 100;

async function all<T, C>(scan: (cursor: C | undefined) => Promise<{ items: readonly T[]; next?: C }>): Promise<T[]> {
  const found: T[] = [];
  let cursor: C | undefined;
  do {
    const page = await scan(cursor);
    found.push(...page.items); cursor = page.next;
  } while (cursor !== undefined);
  return found;
}

// The Harness has no models, tools or extensions, so nothing of the copied work runs or reaches the source's provider session.
async function separate(file: string, facts: SessionFacts): Promise<void> {
  const store = await openStore(file);
  if ('type' in store) throw Error(`The session file ${file} is in use`);
  const { storage } = store;
  try {
    const host = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, context), root = await host.root(context);
    const records = await all<ConversationRecord, Parameters<typeof storage.scanConversations>[2]>(cursor => storage.scanConversations({}, PAGE, cursor, context));
    for (const { id } of records) await (await host.conversation(id, context))?.abort(context, { background: true });
    for (const { id } of await all<SubmissionRecord, Parameters<typeof storage.scanSubmissions>[2]>(cursor => storage.scanSubmissions({ status: 'queued' }, PAGE, cursor, context))) await host.abortSubmission(id, context);
    const self = await store.conversation(), record = records.find(({ id }) => id === self), current = record && await host.conversation(record.id, context) || root;
    const turn = (await store.items()).findLast(row => row.kind === 'user' || row.kind === 'assistant' || row.starts), at = Date.now();
    const named = await current.commit(async tx => {
      if (turn && turn.role !== 'terminal') await tx.appendEntry(current.id, { kind: 'koa.aborted', data: { at } });
      return tx.appendEntry(current.id, customDraft('koa.session', { name: facts.name ?? store.facts().name ?? null }, at));
    }, context);
    const fork = await current.fork(named.id, { ownership: { kind: 'ownerless' } }, context);
    await fork.commit(async tx => { (await tx.doc(Self)).conversation = fork.id; }, context);
    await host.close(context);
  } finally { await storage.close(context); }
}

export const forkSession: ForkSession = async ({ source, target, facts }) => {
  const [problem] = await checkFile(source);
  if (problem) throw Error(problem.message);
  await buildSession(target, async part => {
    await copyFile(source, part);
    const copy = new DatabaseSync(part);
    try { adoptSession(copy, facts); } finally { copy.close(); }
    await separate(part, facts);
  });
};
