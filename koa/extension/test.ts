import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore, InMemoryModelsStore, type AssistantMessage, type FauxResponseFactory, type FauxResponseStep, type ToolResultMessage, type TranscriptContext } from '@earendil-works/pi-ai';
import { ModelRuntime, type SessionEntry } from '@earendil-works/pi-coding-agent';
import { AssistantEntry, createRegistry, Harness, LiveDoc, MemoryStorage, ROOT_CONVERSATION_ID, ToolTask, wrapTool, type ConversationId, type EntryRecord, type JsonObject } from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { CUSTOM, customDraft, isKoaType, messageDraft, object, SESSION, sessionEntry, textOf } from './entries.ts';
import { createExtension, createNames, NO_DASHBOARD, rowsOf, type Agent, type DataSource } from './host.ts';
import type { Json, Koa, KoaExtension, SqlResult, SqlRow, SqlValue, Ui } from './index.ts';

const context = BACKGROUND_CONTEXT;

export type Reply = string | Error | AssistantMessage | FauxResponseFactory;
export type TestOptions = {
  replies?: readonly Reply[];                           // of the model, in order
  parent?: string;                                      // the agent is a subagent of this one
  settings?: JsonObject;                                // the user's settings.json
  dialogs?: readonly (string | boolean | undefined)[];  // the answers to the dialogs, in order; undefined: the user closed it
  cwd?: string;
  data?: {                                              // what koa.data finds; an async function* is a watch
    execute?(sql: string, params: readonly SqlValue[] | undefined): SqlResult | Promise<SqlResult>;
    watch?(sql: string, params: readonly SqlValue[] | undefined): AsyncIterable<readonly SqlRow[]>;
    call?(name: string, args: { readonly [key: string]: Json }): Json | Promise<Json>;
  };
};
export type Test = {
  readonly koa: Koa;
  readonly notices: readonly { text: string; level: 'info' | 'warning' | 'error' }[];
  readonly requests: readonly TranscriptContext[];      // what the model got
  section(name: string): string | undefined;            // of the system prompt in the last request
  prompt(text: string): Promise<string>;                // gives the last answer
  command(name: string, args?: string): Promise<void>;
  // Runs one tool of the extension without the model, with the hooks and limits of a call of the model. shown: the texts of api.output, which the text of an aborted call does not repeat here.
  run(tool: string, args: JsonObject, options?: { signal?: AbortSignal }): Promise<{ text: string; isError: boolean; details: ToolResultMessage['details']; shown: string[] }>;
  entries(): Promise<SessionEntry[]>;
  reopen(): Promise<Test>;                              // as after a restart; this one is closed
  fork(): Promise<Test>;                                // the same for a fork of the session
  close(): Promise<void>;
};

// A model reply that calls a tool.
export const call = (tool: string, args: JsonObject): AssistantMessage => fauxAssistantMessage(fauxToolCall(tool, args), { stopReason: 'toolUse' });

// The storage of a session stays when its harness closes.
class Kept extends MemoryStorage { override async close(): Promise<void> {} }

// As the real client.
function checkAbort(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw Object.assign(Error('Service operation cancelled.'), { kind: 'cancelled' });
}

// As koa without a dashboard for what the test does not give.
function dataSource({ execute, watch, call }: NonNullable<TestOptions['data']>): DataSource {
  return {
    async execute<R>(sql: string, params?: readonly SqlValue[], options?: { signal?: AbortSignal }) {
      checkAbort(options?.signal);
      if (!execute) throw Error(NO_DASHBOARD);
      const found = await execute(sql, params);
      return { ...found, rows: rowsOf<R>(found.rows) };
    },
    async call(name, args, options) {
      checkAbort(options?.signal);
      if (!call) throw Error(NO_DASHBOARD);
      return call(name, args);
    },
    async *watch(sql, params, signal) {
      const aborted = Promise.withResolvers<undefined>(), abort = () => { aborted.resolve(undefined); };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      const rows = watch?.(sql, params)[Symbol.asyncIterator]();
      try {
        while (rows && !signal.aborted) {
          const next = await Promise.race([rows.next(), aborted.promise]);
          if (!next || next.done) break;
          yield next.value;
        }
      } finally {
        signal.removeEventListener('abort', abort);
        void rows?.return?.().catch(() => {});
      }
    },
  };
}

export async function openTest(source: KoaExtension, { replies = [], parent, settings = {}, dialogs = [], cwd = process.cwd(), data = {} }: TestOptions = {}): Promise<Test> {
  const notices: { text: string; level: 'info' | 'warning' | 'error' }[] = [], requests: TranscriptContext[] = [], answers = [...dialogs], storage = new Kept();
  const faux = fauxProvider(), models = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, modelsStore: new InMemoryModelsStore(), refreshOnCreate: false });
  models.registerNativeProvider(faux.provider);
  for (const [id, config] of Object.entries(source.providers)) models.registerProvider(id, config);
  faux.setResponses(replies.map((reply): FauxResponseStep => (asked, ...rest) => {
    requests.push(structuredClone(asked));
    if (reply instanceof Error) return fauxAssistantMessage('', { stopReason: 'error', errorMessage: reply.message });
    return typeof reply === 'string' ? fauxAssistantMessage(reply) : typeof reply === 'function' ? reply(asked, ...rest) : reply;
  }));
  const model = faux.getModel();
  const answer = (title: string): string | boolean | undefined => {
    if (!answers.length) throw Error(`The test has no answer for the dialog "${title}".`);
    return answers.shift();
  };
  const text = async (title: string): Promise<string | undefined> => {
    const given = answer(title);
    if (typeof given === 'boolean') throw Error(`The dialog "${title}" needs a text as its answer.`);
    return given;
  };
  const ui: Ui = {
    notify(text, level = 'info') { notices.push({ text, level }); }, setEditorText() {},
    async select(title, options) {
      const given = await text(title);
      if (given !== undefined && !options.includes(given)) throw Error(`The dialog "${title}" has no option "${given}".`);
      return given;
    },
    input: text, editor: text, confirm: async title => answer(title) === true,
  };

  const open = async (self: ConversationId): Promise<Test> => {
    let koa: Koa | undefined, session: ReturnType<Agent['session']>, running = false;
    const all = async (): Promise<EntryRecord[]> => {
      const found: EntryRecord[] = [];
      if (!await storage.conversation(self, context)) return found;
      let cursor: Parameters<typeof storage.scanEntries>[2];
      do {
        const page = await storage.scanEntries({ conversationId: self, order: 'ascending' }, 200, cursor, context);
        found.push(...page.items);
        cursor = page.next;
      } while (cursor);
      return found;
    };
    // As Store.custom() and Store.ledger() of koa.
    const isStored = ({ kind, data }: EntryRecord): boolean => kind === 'pi.compaction' || kind === CUSTOM ? kind === 'pi.compaction' || !isKoaType(String(object(data)?.customType)) : !/^(?:pi|koa)\./.test(kind);
    const loaded = await createExtension('test', { ...source, create: given => source.create(koa = given) }, {
      id: 'test', parent, cwd, ui, models, data: dataSource(data), settings: key => settings[key], model: () => model, working: () => running, session: () => session,
      entries: async query => (await all()).filter(entry => query.type === 'stored' ? isStored(entry) : query.type === 'after' ? entry.id > query.entry : query.ids.includes(entry.id)).map(sessionEntry),
    });
    const registry = createRegistry();
    registry.install(CodingTools);
    try { createNames(registry.snapshot(), [])(loaded); } catch (error) { await loaded.close(); throw error; }
    registry.install(loaded.extension);
    const outputs: string[] = [];
    registry.install({ name: 'test.run', wraps: (loaded.extension.tools ?? []).map(tool => wrapTool(tool, base => ({ ...base, execute: (args, api, context) => base.execute(args, {
      ...api, output(chunk, skipped) { outputs.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)); api.output(chunk, skipped); },
    }, context) }))) });
    const harness = await Harness.open(storage, {
      models, registry, env: () => new NodeExecutionEnv({ cwd }), settings: { retry: { enabled: false } }, onReport({ error }) { notices.push({ text: error instanceof Error ? error.message : String(error), level: 'error' }); },
    }, context);
    const conversation = self === ROOT_CONVERSATION_ID ? await harness.root(context, { agent: { model: { provider: model.provider, modelId: model.id }, cwd } }) : await harness.conversation(self, context);
    if (!conversation || !koa) throw Error('The session of the test did not open.');
    const { id } = conversation;
    session = {
      commit: change => harness.commit(tx => change(tx, id), context),
      append: async (type, data) => (await harness.commit(tx => tx.appendEntry(id, customDraft(type, data, Date.now())), context)).id,
      async queue(type, data, content) { await conversation.submit({ type: 'write', entry: messageDraft({ customType: type, content, display: true, ...(data === null ? {} : { details: data }) }, Date.now()) }, context); },
      async compact(instructions) {
        const { outcome } = (await harness.waitForTask(await conversation.compact(instructions, context), context)).state;
        if (outcome.status !== 'completed') throw Error(`The compaction is ${outcome.status}.`);
      },
      async usage() {
        const last = (await all()).findLast(AssistantEntry.is)?.model?.[0];
        return { tokens: last?.role === 'assistant' ? last.usage.totalTokens : null, window: model.contextWindow };
      },
    };
    harness.resume();
    let closing: Promise<void> | undefined;
    const close = () => closing ??= loaded.close().catch(error => { notices.push({ text: String(error), level: 'warning' }); }).then(() => harness.close(context));
    return {
      koa, notices, requests, close,
      section(name) {
        const sections = requests.at(-1)?.messages.flatMap(message => message.role === 'system' ? [message.sections ?? {}] : []) ?? [];
        return Object.assign({}, ...sections)[name] ?? undefined;
      },
      async prompt(content) {
        running = true;
        try {
          await (await conversation.submit({ type: 'input', content, whenBusy: 'followUp' }, context)).wait(context);
          await conversation.waitForIdle(context);
        } finally { running = false; }
        const failure = (await harness.snapshot(LiveDoc, id, context))?.runFailure;
        if (failure) notices.push({ text: failure.detail ?? failure.reason, level: 'error' });
        const last = (await all()).findLast(AssistantEntry.is)?.model?.[0];
        return last?.role === 'assistant' ? textOf(last.content) : '';
      },
      async command(name, args = '') {
        const command = loaded.commands.find(command => command.name === name);
        if (!command) throw Error(`The extension has no command ${name}.`);
        await command.run(args, ui);
      },
      async run(name, args, { signal } = {}) {
        if (!loaded.extension.tools?.some(tool => tool.name === name)) throw Error(`The extension has no tool ${name}.`);
        const message = call(name, args), [made] = message.content, from = outputs.length;
        if (made?.type !== 'toolCall') throw Error('A call has no tool.');
        const task = await harness.commit(async tx => tx.createTask(ToolTask, { kind: 'model', assistant: (await tx.appendEntry(AssistantEntry, id, { model: [message] })).id, callId: made.id }, { ownership: { kind: 'conversation' }, conversationId: id }), context);
        const stop = () => { void harness.abortTask(task, context); };
        if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
        await harness.waitForTask(task, context).finally(() => signal?.removeEventListener('abort', stop));
        const result = (await all()).flatMap(({ model = [] }) => model).find(message => message.role === 'toolResult' && message.toolCallId === made.id);
        if (result?.role !== 'toolResult') throw Error(`The tool ${name} gave no result.`);
        return { text: textOf(result.content), isError: result.isError, details: result.details, shown: outputs.slice(from) };
      },
      entries: async () => (await all()).map(sessionEntry),
      async reopen() { await close(); return open(self); },
      async fork() {
        const at = await harness.commit(tx => tx.appendEntry(id, customDraft(SESSION, { name: null }, Date.now())), context);
        const copy = await conversation.fork(at.id, { ownership: { kind: 'ownerless' } }, context);
        await close();
        return open(copy.id);
      },
    };
  };
  return open(ROOT_CONVERSATION_ID);
}
