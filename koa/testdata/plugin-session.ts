import { existsSync } from 'node:fs';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import * as durable from '@earendil-works/pi-durable';
import { AssistantEntry, createRegistry, Harness, LiveDoc, MemoryStorage, type Conversation, type ConversationView, type EntryDraft, type EntryRecord, type Extension, type HarnessSettings } from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { customDraft, messageDraft, sessionEntry } from '../extension/entries.ts';
import type { Bound, CloseReason, Dialogs, HostActions, Installed, PluginMessage, Plugins, Session, SessionEvent, SessionFacts, SessionTool, Store } from '../koa-contract.ts';
import { inputEntry, openStore } from '../koa-store.ts';
import { contentText, isRecord } from '../text.ts';

export type TestSession = {
  readonly session: Session; readonly bound: Bound; readonly conversation: Conversation; readonly notices: string[];
  prompt(text: string): Promise<string>;
  entries(): Promise<EntryRecord[]>;
  close(reason: CloseReason): Promise<void>;
};

const ABORTS: Record<CloseReason, boolean> = { stop: true, switch: true, quit: true, reload: false, lost: false };

export async function openTestStore(file: string, facts: SessionFacts): Promise<Store> {
  const store = await openStore(file, existsSync(file) ? undefined : facts);
  if ('type' in store) throw new Error(`${file} is busy`);
  return store;
}

export async function openTestSession(plan: {
  id: string; cwd: string; parent?: string; store?: Store; plugins: Plugins; model: { provider: string; modelId: string };
  extensions?: readonly Extension[]; installed?: readonly Installed[]; settings?: HarnessSettings; reason?: 'startup' | 'resume'; ui?: Partial<Dialogs>; memory?: true; prompts?: Session['prompts']; skills?: Session['skills']; host?: HostActions;
}): Promise<TestSession> {
  const notices: string[] = [], listeners = new Set<(event: SessionEvent) => void>();
  const none = async () => undefined;
  const ui: Dialogs = { select: none, input: none, editor: none, confirm: async () => false, setStatus() {}, setEditorText() {}, notify(text) { notices.push(text); }, ...plan.ui };
  let session: Session, view: ConversationView, closing: Promise<void> | undefined;
  const bound = plan.plugins.bind({ id: plan.id, cwd: plan.cwd, ...(plan.parent ? { parent: plan.parent } : {}), ui, session: () => session, ...(plan.host ? { host: plan.host } : {}) });
  const storage = plan.store?.storage ?? new MemoryStorage();
  const facts = { id: plan.id, cwd: plan.cwd, file: '', first: '', at: 0, messages: 0 };
  const missing = (): never => { throw new Error('The test session does not have this.'); };
  // A session in memory is always new, so it has nothing to read back.
  const store: Store = plan.store ?? {
    storage, conversation: async () => undefined, facts: () => facts, topics: missing, follow: missing, importedAgents: async () => [], repair: () => undefined,
    items: async () => [], entries: async () => [], since: async () => [], custom: async () => [], ledger: async () => [],
  };
  const memory = plan.memory ? await plan.plugins.memory?.({
    durable, models: plan.plugins.models, sessionId: plan.id, cwd: plan.cwd, model: () => session.model, notify: (message, level) => ui.notify(message, level), working: () => session.working,
    ledger: () => store.ledger(), since: entry => store.since(entry), entries: ids => store.entries(ids),
    append: (...args) => session.append(...args), compact: (...args) => session.compact(...args), 
    async usage() {
      const last = (await all()).findLast(AssistantEntry.is)?.model?.[0];
      return { tokens: last?.role === 'assistant' ? last.usage.totalTokens : null, window: session.model?.contextWindow ?? 0 };
    },
  }) : undefined;
  const registry = createRegistry();
  for (const extension of [CodingTools, ...plan.extensions ?? [], ...memory?.extensions ?? []]) registry.install(extension);
  for (const source of [bound, ...plan.installed ?? []]) {
    for (const extension of source.extensions) registry.install(extension);
    source.onExtension(extension => { registry.install(extension); });
  }
  const harness = await Harness.open(storage, {
    models: bound.models, registry, settings: { afterFailedRun: 'continue', ...plan.settings }, env: () => new NodeExecutionEnv({ cwd: plan.cwd }), onReport(report) { notices.push(String(report.error)); },
  }, context);
  const conversation = await harness.root(context, { agent: { model: plan.model, cwd: plan.cwd } });
  const all = async (): Promise<EntryRecord[]> => {
    const items: EntryRecord[] = [];
    let cursor: Awaited<ReturnType<Conversation['entries']>>['next'];
    do {
      const page: Awaited<ReturnType<Conversation['entries']>> = await conversation.entries({ order: 'ascending' }, 500, cursor, context);
      items.push(...page.items);
      cursor = page.next;
    } while (cursor);
    return items;
  };
  let seen = (await all()).at(-1)?.id ?? 0;
  const observation = await harness.observeConversation(conversation.id, {
    advance(call) {
      if (call.kind !== 'value') return;
      view = call.value;
      const fresh = view.entries.filter(entry => entry.id > seen);
      seen = Math.max(seen, ...fresh.map(entry => entry.id));
      queueMicrotask(() => { for (const entry of fresh) for (const listener of listeners) listener({ type: 'entry', entry: sessionEntry(entry) }); });
    },
    end() {},
  }, context);
  view = observation.value;
  const inactive = new Set<string>();
  // messageDraft() takes text; an image needs the blocks in the message for the model.
  const draft = ({ content, ...message }: PluginMessage): EntryDraft => {
    const made = messageDraft({ ...message, content: typeof content === 'string' ? content : '' }, Date.now());
    return typeof content === 'string' ? made : { ...made, model: [{ role: 'user', content, timestamp: Date.now() }] };
  };
  const write = async (entry: EntryDraft) => Number((await (await conversation.submit({ type: 'write', entry }, context)).wait(context)).entry);
  session = {
    store, waits: false, interrupt: async () => false,
    harness, models: plan.plugins.models, levels: [], commands: [...bound.commands, ...memory?.commands ?? []], prompts: plan.prompts ?? [], skills: plan.skills ?? [], queued: [], thinking: 'off',
    get tools(): SessionTool[] { return [CodingTools, ...bound.extensions].flatMap(({ tools }) => tools ?? []).map(({ name, description, parameters }) => ({ name, description, parameters: isRecord(parameters) ? JSON.parse(JSON.stringify(parameters)) : {}, active: !inactive.has(name) })); },
    async setActiveTools(names) { inactive.clear(); for (const { name } of session.tools) if (!names.includes(name)) inactive.add(name); },
    systemPrompt: () => ({ text: 'The base prompt.', options: { cwd: plan.cwd, promptGuidelines: ['Of the host.'] } }),
    get working() { return this.running; },
    get running() { const live: unknown = view.docs[LiveDoc.definition.kind]; return isRecord(live) && live.run !== undefined; },
    get model() { return plan.plugins.models.getModel(plan.model.provider, plan.model.modelId); },
    async submit(input) {
      const content = input.type === 'user' ? input.text : input.content, text = contentText(content);
      await conversation.submit({ type: 'input', content: typeof content === 'string' ? content : [...content], entry: inputEntry(input.type === 'user' ? input : { ...input, content: text }, text, Date.now()), whenBusy: input.mode === 'steer' ? 'steer' : 'followUp' }, context);
      return 'accepted';
    },
    append: (customType, data, text, display) => write(text === undefined ? customDraft(customType, data, Date.now()) : draft({ customType, content: text, display: display !== false, details: data })),
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    annotate: markdown => bound.annotate(markdown),
    async compact(instructions) { await harness.waitForTask(await conversation.compact(instructions, context), context); },
    async usage() { return { tokens: 1000, window: 10_000, cost: 0, total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, messages: { user: 0, assistant: 0, toolCalls: 0, toolResults: 0, total: 0 } }; },
    withdraw: missing, commit: missing, counts: missing, resume: () => harness.resume(), recordCommand: missing, drain: missing, setModel: async () => {}, setThinking: async () => {}, setName: async name => { Object.assign(facts, { name }); },
    async abort() { await conversation.abort(context); }, async halt() { await conversation.abort(context, { background: true }); },
    close(reason) {
      return closing ??= (async () => {
        if (ABORTS[reason]) await conversation.abort(context, { background: true });
        await memory?.shutdown();
        await harness.close(context);
        await bound.shutdown(reason);
      })();
    },
  };
  await bound.start(plan.reason ?? 'startup');
  session.resume();
  return {
    session, bound, conversation, notices, entries: all, close: reason => session.close(reason),
    async prompt(text) {
      for (const message of await bound.beforePrompt({ prompt: text, images: [] })) await write(draft(message));
      await (await conversation.submit({ type: 'input', content: text, whenBusy: 'followUp' }, context)).wait(context);
      await conversation.waitForIdle(context);
      const last = (await all()).findLast(AssistantEntry.is)?.model?.[0];
      return last?.role === 'assistant' ? contentText(last.content) : '';
    },
  };
}
