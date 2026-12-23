import assert from 'node:assert/strict';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import { createModels, fauxProvider, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai';
import { createRegistry, defineExtension, defineTool, Harness, type EntryDraft } from '@earendil-works/pi-durable';
import { customDraft } from './extension/entries.ts';
import type { SessionFacts, Store } from './koa-contract.ts';
import { openStore } from './koa-store.ts';
import { isRecord } from './text.ts';

export const context = BACKGROUND_CONTEXT;
export const facts: SessionFacts = { id: 'session-1', cwd: '/work', name: 'Given' };
export const A = 'aaaaaaaa', B = 'bbbbbbbb', C = 'cccccccc', D = 'dddddddd';

export function directory(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'koa-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
export async function open(file: string, create?: SessionFacts): Promise<Store> {
  const store = await openStore(file, create);
  assert(!('type' in store), 'the session is in use');
  return store;
}
export const dump = async (store: Store) => ({ items: await store.items(), ...await store.topics(), facts: store.facts(), ledger: (await store.ledger()).map(entry => entry.id), custom: (await store.custom()).map(entry => entry.id), imported: await store.importedAgents() });

export async function harness(store: Store, responses: FauxResponseStep[] = [], hold: (context: Context) => Promise<void> = async () => {}, tokensPerSecond?: number) {
  const faux = fauxProvider({ ...(tokensPerSecond !== undefined && { tokensPerSecond }) }), models = createModels(), registry = createRegistry();
  faux.setResponses(responses); models.setProvider(faux.provider);
  const parameters = { type: 'object', properties: { topic: { type: 'string' }, message: { type: 'string' } }, required: ['topic', 'message'] };
  registry.install(defineExtension({ name: 'test', tools: [
    defineTool({ name: 'post_message', description: 'post', parameters, async execute(args, api) {
      const values = isRecord(args) ? args : {};
      if (values.topic === 'refused') return { output: [{ type: 'text', text: 'no topic' }], isError: true };
      await api.commit(tx => tx.appendEntry(api.conversationId, customDraft('koa.message', { type: 'post', call: api.callId, topic: String(values.topic), at: 5000 }, 5000)), context);
      return { output: [{ type: 'text', text: 'posted' }] };
    } }),
    defineTool({ name: 'work', description: 'work', parameters: { type: 'object', properties: {} }, async execute() { throw Error('failed work'); } }),
    defineTool({ name: 'hold', description: 'hold', parameters: { type: 'object', properties: {} }, async execute(_args, _api, context) { await hold(context); return { output: [{ type: 'text', text: 'held' }] }; } }),
  ] }));
  const host = await Harness.open(store.storage, { models, registry, settings: { retry: { baseDelayMs: 1 }, progress: { partialIntervalMs: 1, persistWithinMs: 1 } } }, context);
  const first = await host.root(context, { agent: { model: { provider: 'faux', modelId: 'faux-1' } } }), self = await store.conversation();
  const record = (await store.storage.scanConversations({}, 100, undefined, context)).items.find(record => record.id === self);
  const root = record ? await host.conversation(record.id, context) : first;
  assert(root);
  return { host, root,
    add: (...drafts: EntryDraft[]) => root.commit(async tx => {
      const ids: number[] = [];
      for (const draft of drafts) ids.push((await tx.appendEntry(root.id, draft)).id);
      return ids;
    }, context),
    turn: async (text: string) => (await (await root.submit({ type: 'input', content: text }, context)).wait(context)).status,
    close: () => host.close(context) };
}

export async function sameAsNewBuild(file: string, live: Awaited<ReturnType<typeof dump>>): Promise<void> {
  const database = new DatabaseSync(file);
  database.exec('UPDATE koa_index SET version = 0');
  database.close();
  const store = await open(file);
  assert.deepEqual(store.repair(), { reason: 'The index has another version', left: [] });
  assert.deepEqual(await dump(store), live);
  await (await harness(store)).close();
}

export const topic = (id: string, change: JsonValue, at = 1): EntryDraft => customDraft('koa.topic', { topic: id, change }, at);
export const post = (id: string, message: string, to = A) => fauxToolCall('post_message', { topic: to, message }, { id });
// Calls the action in the commit that stores a part of a streamed answer with this text.
export function atPartial(text: string, action: () => void): void {
  const { exec } = DatabaseSync.prototype;
  DatabaseSync.prototype.exec = function (sql) {
    exec.call(this, sql);
    if (sql !== 'COMMIT' || !this.prepare("SELECT 1 FROM document_revisions WHERE content LIKE '%' || ? || '%' LIMIT 1").get(text)) return;
    DatabaseSync.prototype.exec = exec;
    action();
  };
}

export const isFull = (file: string) => (error: unknown) => error instanceof Error && error.message === `The disk is full: ${file}` && error.cause instanceof Error;
// The database takes no more pages from the first statement that starts with this text.
export const fullStep = (t: TestContext, text: string) => {
  const { exec } = DatabaseSync.prototype;
  return t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
    if (sql.trimStart().startsWith(text)) exec.call(this, `PRAGMA max_page_count = ${this.prepare('PRAGMA page_count').get()?.page_count}`);
    exec.call(this, sql);
  });
};
export function freeSpace(t: TestContext, bytes: number): void {
  t.mock.method(fs, 'statfsSync', () => ({ bavail: bytes, bsize: 1 }));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}
