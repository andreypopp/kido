import type { Harness } from '@earendil-works/pi-durable';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Message } from '@earendil-works/pi-ai';
import type { EntryDraft } from '@earendil-works/pi-durable';
import type { InputData } from './extension/entries.ts';
import type { IndexChange, Store, StoredEntry } from './koa-contract.ts';
import { directory, harness, open } from './koa-store-fixture.ts';

const kinds = { user: 'koa.user', assistant: 'pi.assistant', toolResult: 'pi.tool-result', system: 'pi.system' } as const;
export const piDraft = (message: Message, input: InputData & { [key: string]: JsonValue } = {}): EntryDraft => ({ kind: kinds[message.role], model: [message],
  ...(message.role === 'user' && { data: { at: message.timestamp, ...input } }), ...(message.role === 'toolResult' && { data: { diagnostics: [] } }) });
export const compactionDraft = (summary: string, at: number): EntryDraft => ({ kind: 'pi.compaction', head: 'self', data: { reason: 'manual' }, model: [{ role: 'user', content: summary, timestamp: at }] });

export type StoreFixture = Store & {
  append(...drafts: EntryDraft[]): Promise<StoredEntry[]>;
  rebuilt(): void;
  readonly harness: Harness;
  hold(): () => void;
  readonly asked: readonly number[];
};
export async function storeFixture(t: TestContext, ...drafts: EntryDraft[]): Promise<StoreFixture> {
  const store = await open(join(directory(t), 'session.sqlite'), { id: 'session', cwd: '/work' }), { host, add, close } = await harness(store);
  t.after(close);
  const listeners = new Set<(change: IndexChange) => void>(), asked: number[] = [];
  let gate = Promise.resolve();
  const tell = (change: IndexChange) => { for (const listener of [...listeners]) listener(change); };
  store.follow(tell);
  if (drafts.length) await add(...drafts);
  return {
    ...store, asked, harness: host,
    follow(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async entries(ids) { asked.push(...ids); await gate; return store.entries(ids); },
    append: async (...drafts) => store.entries(await add(...drafts)),
    rebuilt() { tell({ type: 'rebuilt' }); },
    hold() { const { promise, resolve } = Promise.withResolvers<void>(); gate = promise; return resolve; },
  };
}
