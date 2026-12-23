import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { ContextUsage, ExtensionCommandContext, ExtensionContext, ExtensionEvent, ExtensionFactory, ExtensionRuntime, ExtensionToolContext, ExtensionUIContext, SessionEntry } from '@earendil-works/pi-coding-agent';
import type { ConversationId } from '@earendil-works/pi-durable';
import type { Dialogs, Plugins, Problem, Session } from './koa-contract.ts';
import type { Sdk } from './koa-sdk.ts';
import { isKoaType } from './koa-store.ts';
import { errorText, isRecord, mintId } from './text.ts';

export type PiExtension = Awaited<ReturnType<Sdk['loader']['loadExtensionFromFactory']>>;
type PiCompactionEntry = Extract<SessionEntry, { type: 'compaction' }>;
export type EventName = ExtensionEvent['type'];
// One module of an extension. `template` is the first call of its factory: it gives the tools, the commands and the providers before an agent exists.
export type Source = {
  readonly name: string; readonly path: string; readonly factory: ExtensionFactory; readonly template: PiExtension; readonly runtime: ExtensionRuntime;
  readonly problems: readonly Problem[]; readonly providers: Set<string>;
  readonly virtual: Set<string>;   // virtual models, by routerKey()
};
// pi does not export this type.
export type ReplacedSessionContext = Parameters<NonNullable<NonNullable<Parameters<ExtensionCommandContext['newSession']>[0]>['withSession']>>[0];
type BindPlan = Parameters<Plugins['bind']>[0];
export type CommandActions = Partial<Omit<ReplacedSessionContext, keyof ExtensionContext>>;
export type Plugin = { readonly source: Source; readonly extension: PiExtension };
export type AgentPlan = BindPlan & { models: Plugins['models']; modelRegistry: ExtensionContext['modelRegistry']; settings: ReturnType<Sdk['settings']>; trusted: boolean };
export type Notices = ReturnType<typeof createNotices>;
export type Link = ReturnType<typeof createLink>;
export type History = ReturnType<typeof createHistory>;
export type Contexts = ReturnType<typeof createContexts>;
export type Emit = Contexts['emit'];

type ThinkingLevel = ReturnType<ExtensionRuntime['getThinkingLevel']>;
const THINKING: readonly ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const HISTORY = 200;
// Store.custom() gives back the entries of this type.
export const LABEL = 'label';

export const json = (value: unknown): JsonValue | undefined => {
  const text = JSON.stringify(value);
  return text === undefined ? undefined : JSON.parse(text);
};

// What an extension of the user gives has the types of pi's documentation.
const isObject = <T extends object>(value: unknown): value is T => typeof value === 'object' && value !== null;

// `missing` hears each name that `target` does not have. The extension gets undefined for it.
export function guarded<T extends object>(target: object, missing: (name: string) => void): T {
  const proxy: unknown = new Proxy(target, {
    get(target, key) {
      if (key in target) return Reflect.get(target, key);
      // JavaScript itself reads these two of any value: await and JSON.stringify().
      if (typeof key === 'string' && key !== 'then' && key !== 'toJSON') missing(key);
      return undefined;
    },
  });
  if (!isObject<T>(proxy)) throw new TypeError('A proxy is an object.');
  return proxy;
}

function uiContext(sdk: Sdk, dialogs: Dialogs, missing: (name: string) => void): ExtensionUIContext {
  const nothing = () => {};
  const ui: ExtensionUIContext = {
    ...dialogs,
    onTerminalInput: () => nothing,
    setWorkingMessage: nothing, setWorkingVisible: nothing, setWorkingIndicator: nothing, setHiddenThinkingLabel: nothing,
    // The other members do nothing in pi's RPC mode too.
    setWidget(_key: string, content: unknown) { if (Array.isArray(content)) missing('setWidget'); }, setTitle: () => missing('setTitle'), setFooter: nothing, setHeader: nothing, addAutocompleteProvider: nothing, setEditorComponent: nothing,
    setToolsExpanded: nothing,
    pasteToEditor: text => dialogs.setEditorText(text),
    custom: () => Promise.reject(new Error('custom components are not available in koa')),
    getEditorText: () => '',
    getEditorComponent: () => undefined,
    theme: sdk.theme,
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: 'Theme switching is not supported in koa' }),
    getToolsExpanded: () => false,
  };
  return guarded(ui, missing);
}

export function createNotices(ui: Dialogs) {
  const noticed = new Set<string>();
  const once = (text: string) => {
    if (noticed.has(text)) return;
    noticed.add(text);
    ui.notify(text, 'warning');
  };
  const unsupported = (source: Source, name: string) => once(`${source.name} uses ${name}, which koa does not support.`);
  const failed = (source: Source, what: string, error: unknown) => ui.notify(`${source.name}: ${what}: ${errorText(error)}`, 'error');
  const noHost = (source: Source, name: string) => once(`${source.name} uses ${name}, but this program has no session host, so koa cannot do it.`);
  return { once, unsupported, failed, noHost, problem: (text: string) => ui.notify(text, 'error') };
}

// The session of an agent: not open yet, open or closed.
export function createLink({ once, failed }: Notices) {
  const link: { state: { type: 'new' } | { type: 'live'; session: Session } | { type: 'closed' }; conversationId: ConversationId | undefined } = { state: { type: 'new' }, conversationId: undefined };
  // `use` is not called after the close: nothing can be stored then.
  const live = <T>(source: Source, name: string, otherwise: T, use: (session: Session) => T): T => {
    if (link.state.type === 'live') return use(link.state.session);
    once(`${source.name} uses ${name} after its session closed. koa cannot store it.`);
    return otherwise;
  };
  // The host acts on the session that is open now, which after a switch is not the session of this context.
  const current = (source: Source, name: string): void => {
    if (link.state.type === 'closed') throw new Error(`${source.name} uses ${name} of a session that closed. After newSession(), fork() or switchSession(), use the context that withSession() gets.`);
  };
  const act = (source: Source, name: string, use: (session: Session) => Promise<unknown>): void =>
    live(source, name, undefined, session => { use(session).catch(error => failed(source, name, error)); });

  const level = (source: Source, name: string): ThinkingLevel => {
    const current = live(source, name, 'off', session => session.thinking);
    return THINKING.find(known => known === current) ?? 'off';
  };

  const conversationOf = async ({ harness }: Session) => {
    const found = link.conversationId === undefined ? undefined : await harness.conversation(link.conversationId, BACKGROUND_CONTEXT);
    if (!found) throw new Error('The session has no conversation.');
    return found;
  };
  return Object.assign(link, { live, current, act, level, conversationOf });
}

function custom(customType: string, data: JsonValue, id: string): SessionEntry {
  return { type: 'custom', customType, data, id, parentId: null, timestamp: new Date().toISOString() };
}

// The part of the session that a plugin reads.
export function createHistory(plan: Pick<BindPlan, 'id' | 'parent'>, link: Link) {
  const history = new Map<string, SessionEntry>();
  const edge: SessionEntry[] = plan.parent === undefined ? [] : [custom('koa.edge', { owner: plan.id, at: Date.now(), parent: plan.parent }, 'koa.edge')];
  const branch = () => [...edge, ...history.values()];

  // The entries of Store.custom() stay; of the others, the newest.
  const passing: string[] = [];
  const remember = (entry: SessionEntry): boolean => {
    if (history.has(entry.id) || (entry.type === 'custom' && /^(pi|koa|om)\./.test(entry.customType))) return false;
    history.set(entry.id, entry);
    if (entry.type !== 'custom' && (entry.type !== 'custom_message' || isKoaType(entry.customType))) passing.push(entry.id);
    if (passing.length > HISTORY) history.delete(passing.shift() ?? '');
    return true;
  };

  const save = async (customType: string, data: unknown): Promise<void> => {
    if (link.state.type !== 'live') throw new Error('The session is closed.');
    const value = json(data) ?? null, entry = custom(customType, value, `pending:${mintId()}`);
    history.set(entry.id, entry);
    try {
      const id = String(await link.state.session.append(customType, value));
      if (!history.has(id)) history.set(id, { ...entry, id });
    } finally { history.delete(entry.id); }
  };

  const read = async ({ store }: Session) => {
    const ids = new Set((await store.items()).flatMap(({ kind, entry }) => kind === 'user' || kind === 'assistant' ? [entry] : []));
    const older = (await Promise.all([store.custom(), store.entries([...ids].slice(-HISTORY))])).flat().sort((a, b) => Number(a.id) - Number(b.id));
    const newer = [...history.values()];
    history.clear();
    passing.length = 0;
    for (const entry of [...older, ...newer]) remember(entry);
  };
  return { entries: () => [...history.values()], branch, remember, save, read };
}

// The context that a handler, a tool or a command gets, and the call of the handlers with it.
export function createContexts(sdk: Sdk, { plan, plugins, link, branch, notices: { unsupported, failed, noHost }, sessionId, systemPrompt }: {
  plan: Pick<AgentPlan, 'id' | 'cwd' | 'ui' | 'host' | 'modelRegistry' | 'trusted'>; plugins(): readonly Plugin[]; link: Link; branch: History['branch']; notices: Notices; sessionId(source: Source): string; systemPrompt(source: Source): string;
}) {
  const { ui } = plan, { live, current, act, level } = link;
  let model: ExtensionContext['model'], usage: ContextUsage | undefined, compacted: PiCompactionEntry | undefined, scoped: ExtensionContext['scopedModels'] = [], prompts = 0;
  const refreshUsage = async (session: Session) => {
    const { tokens, window } = await session.usage();
    usage = window > 0 ? { tokens, contextWindow: window, percent: tokens === null ? null : tokens / window * 100 } : undefined;
  };

  const prompting = (dialogs: Dialogs): Dialogs => {
    const prompt = async <T>(kind: 'select' | 'confirm' | 'input' | 'editor', title: string, ask: () => Promise<T>): Promise<T> => {
      const tell = (type: 'ui_prompt_start' | 'ui_prompt_end') => queueMicrotask(() => { void emit({ type, reason: 'ui_prompt', kind, ...(title ? { title } : {}) }, undefined); });
      if (prompts++ === 0) tell('ui_prompt_start');
      try { return await ask(); } finally { if (--prompts === 0) tell('ui_prompt_end'); }
    };
    return {
      ...dialogs,
      select: (title, ...rest) => prompt('select', title, () => dialogs.select(title, ...rest)), confirm: (title, ...rest) => prompt('confirm', title, () => dialogs.confirm(title, ...rest)),
      input: (title, ...rest) => prompt('input', title, () => dialogs.input(title, ...rest)), editor: (title, ...rest) => prompt('editor', title, () => dialogs.editor(title, ...rest)),
    };
  };

  const contextFor = <C extends ExtensionContext>(source: Source, signal: AbortSignal | undefined, dialogs: Dialogs = ui, own: Partial<ExtensionToolContext> | CommandActions = {}): C => {
    const missing = (prefix: string) => (name: string) => unsupported(source, `${prefix}.${name}`);
    const facts = () => link.state.type === 'live' ? link.state.session.store.facts() : undefined;
    const sessionManager: Partial<ExtensionContext['sessionManager']> = {
      getSessionId: () => sessionId(source),
      getCwd: () => plan.cwd,
      getSessionFile: () => facts()?.file,
      getSessionName: () => facts()?.name,
      getBranch: branch, getEntries: branch,
      getEntry: id => branch().find(entry => entry.id === id),
      getLabel(id) {
        const found = branch().findLast(entry => entry.type === 'custom' && entry.customType === LABEL && isRecord(entry.data) && entry.data.targetId === id);
        return found?.type === 'custom' && isRecord(found.data) && typeof found.data.label === 'string' ? found.data.label : undefined;
      },
      getLeafEntry: () => branch().at(-1),
      getLeafId: () => branch().at(-1)?.id ?? null,
    };
    const members: Partial<ExtensionContext> = {
      get model() { return link.state.type === 'live' ? model = link.state.session.model : model; },
      get thinkingLevel() { return level(source, 'ctx.thinkingLevel'); },
      modelRegistry: plan.modelRegistry, cwd: plan.cwd, hasUI: true, mode: 'rpc', signal,
      ui: uiContext(sdk, prompting({ ...dialogs, setEditorText(text) { live(source, 'ctx.ui.setEditorText', undefined, () => dialogs.setEditorText(text)); } }), missing('ctx.ui')),
      scopedModels: scoped,
      getSystemPrompt: () => systemPrompt(source),
      shutdown() { current(source, 'ctx.shutdown'); if (plan.host) plan.host.shutdown(); else noHost(source, 'ctx.shutdown'); },
      isIdle: () => link.state.type !== 'live' || !link.state.session.working,
      isProjectTrusted: () => plan.trusted,
      hasPendingMessages: () => link.state.type === 'live' && link.state.session.queued.length > 0,
      getContextUsage: () => usage,
      abort: () => act(source, 'ctx.abort', session => session.abort()),
      compact: options => act(source, 'ctx.compact', async session => {
        const before = compacted;
        try {
          await session.compact(options?.customInstructions);
          if (!compacted || compacted === before) throw new Error('There was nothing to compact.');
        } catch (error) {
          if (!options?.onError) throw error;
          options.onError(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        options?.onComplete?.(compacted);
      }),
      sessionManager: guarded(sessionManager, missing('ctx.sessionManager')),
    };
    return guarded<C>(Object.assign(members, own), missing('ctx'));
  };

  // `take` gets each result and ends the round with true.
  const emit = async <R extends object>(event: { type: EventName; [key: string]: unknown }, signal: AbortSignal | undefined, take: (result: R, source: Source) => boolean | void = () => {}, thrown: (source: Source, error: unknown) => boolean | void = (source, error) => failed(source, event.type, error)) => {
    for (const { source, extension } of plugins()) for (const handler of [...extension.handlers.get(event.type) ?? []]) {
      let stop: boolean | void;
      try {
        const result: unknown = await handler(event, contextFor(source, signal));
        stop = isObject<R>(result) ? take(result, source) : false;
      } catch (error) { stop = thrown(source, error); }
      if (stop) return;
    }
  };

  return {
    contextFor, emit, refreshUsage, tokens: () => usage?.tokens ?? 0,
    opened(session: Session) { model = session.model; },
    scope(models: ExtensionContext['scopedModels']) { scoped = models; },
    stored(entry: SessionEntry, session: Session) {
      if (entry.type === 'compaction') compacted = entry;
      if (entry.type === 'compaction' || (entry.type === 'message' && entry.message.role === 'assistant')) void refreshUsage(session).catch(() => {});
    },
  };
}
