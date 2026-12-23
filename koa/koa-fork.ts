import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { AgentDoc, createRegistry, Harness, type Conversation, type ConversationRecord, type EntryId, type SubmissionRecord } from '@earendil-works/pi-durable';
import { customDraft, ABORTED, SESSION } from './extension/entries.ts';
import type { ForkSession, SessionFacts, Store } from './koa-contract.ts';
import { adoptSession, hideAfter, lastKept, type ForkPoint } from './koa-index.ts';
import { buildSession, checkFile, copyFile, openRead, openStore, Self } from './koa-store.ts';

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
async function change(file: string, run: (store: Store, host: Harness, current: Conversation) => Promise<void>): Promise<void> {
  const store = await openStore(file);
  if ('type' in store) throw Error(`The session file ${file} is in use`);
  const { storage } = store;
  try {
    const host = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, context), root = await host.root(context), self = await store.conversation();
    const record = (await conversations(store)).find(({ id }) => id === self);
    await run(store, host, record && await host.conversation(record.id, context) || root);
    await host.close(context);
  } finally { await storage.close(context); }
}
const conversations = ({ storage }: Store) => all<ConversationRecord, Parameters<typeof storage.scanConversations>[2]>(cursor => storage.scanConversations({}, PAGE, cursor, context));
async function stop({ storage }: Store, host: Harness, records: readonly ConversationRecord[]): Promise<void> {
  for (const { id } of records) await (await host.conversation(id, context))?.abort(context, { background: true });
  for (const { id } of await all<SubmissionRecord, Parameters<typeof storage.scanSubmissions>[2]>(cursor => storage.scanSubmissions({ status: 'queued' }, PAGE, cursor, context))) await host.abortSubmission(id, context);
}
async function begin(store: Store, current: Conversation, facts: SessionFacts): Promise<EntryId> {
  const turn = (await store.items()).findLast(row => row.kind === 'user' || row.kind === 'assistant' || row.starts), at = Date.now();
  return (await current.commit(async tx => {
    if (turn && turn.role !== 'terminal') await tx.appendEntry(current.id, { kind: ABORTED, data: { at } });
    return tx.appendEntry(current.id, customDraft(SESSION, { name: facts.name ?? store.facts().name ?? null }, at));
  }, context)).id;
}
const becomes = (fork: Conversation) => fork.commit(async tx => { (await tx.doc(Self)).conversation = fork.id; }, context);
const ownership = { kind: 'ownerless' } as const;
function edit<T>(file: string, run: (database: DatabaseSync) => T): T {
  const database = new DatabaseSync(file);
  try { return run(database); } finally { database.close(); }
}

export const forkSession = (async ({ source, target, facts, at }: Parameters<ForkSession>[0] & { at?: ForkPoint }): Promise<void> => {
  const [problem] = await checkFile(source);
  if (problem) throw Error(problem.message);
  let last: EntryId | undefined;
  if (at) {
    const database = openRead(source);
    try { last = lastKept(database, at); } finally { database.close(); }
  }
  await buildSession(target, async part => {
    await copyFile(source, part);
    edit(part, database => adoptSession(database, facts));
    await change(part, async (store, host, current) => {
      await stop(store, host, await conversations(store));
      if (!at) return becomes(await current.fork(await begin(store, current, facts), { ownership }, context));
      if (last !== undefined) return becomes(await current.fork(last, { ownership }, context));
      const agent = await host.snapshot(AgentDoc, current.id, context);
      await becomes(await host.createConversation({ ownership, init: async (tx, id) => { Object.assign(await tx.doc(AgentDoc, id), agent); } }, context));
    });
    if (!at) return;
    edit(part, database => hideAfter(database, last ?? 0));
    await change(part, async (store, _host, current) => { await begin(store, current, facts); });
  });
}) satisfies ForkSession;
