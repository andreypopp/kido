import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { SimpleStreamOptions } from '@earendil-works/pi-ai';
import type { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { recordUsage, type ConversationView, type Harness, type LiveState } from '@earendil-works/pi-durable';
import { sessionEntry } from './extension/entries.ts';
import type { StoredEntry } from './koa-contract.ts';
import { isRecord } from './text.ts';

export type CacheWarmerClass = typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/core/cache-warmer.js').CacheWarmer;
const context = BACKGROUND_CONTEXT;

const VIRTUAL: typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/core/virtual-models.js').VIRTUAL_MODEL_API = 'pi-virtual';

// pi's cache warming for one conversation. The harness gets the returned `models`; a warm request goes through `plain`.
export function cacheWarming({ CacheWarmer, models, plain, settings, decide }: {
  CacheWarmer: CacheWarmerClass; models: ModelRuntime; plain: ModelRuntime; settings: Pick<SettingsManager, 'getCacheWarmingMode'>;
  decide?: ConstructorParameters<CacheWarmerClass>[3];  // none: pi's own decision
}): {
  readonly models: ModelRuntime;
  follow(harness: Harness, id: ConversationView['conversation']['id']): Promise<() => void>;   // before resume()
  close(): Promise<void>;                               // before Harness.close()
} {
  let view: ConversationView | undefined, record: (key: string, usage: Parameters<typeof recordUsage>[4]) => Promise<void> = async () => {};
  let answer: StoredEntry | undefined, last = 0, rewrites = 0, writing = Promise.resolve(), closed = false;
  const warmer = new CacheWarmer(plain, {
    getBranch: () => answer ? [answer] : [],
    appendUsage(kind, provider, model, usage) {
      // A failed write reaches the harness's own report.
      writing = writing.then(() => record(`${provider}/${model}`, usage)).catch(() => {});
      return { type: 'usage', id: '', parentId: null, timestamp: new Date().toISOString(), kind, provider, model, usage };
    },
  }, () => settings.getCacheWarmingMode(), decide);

  const doc = (kind: string) => view?.docs[kind];
  const runs = () => { const live: LiveState | undefined = doc('pi.live'); return live?.run !== undefined; };
  const show = (next: ConversationView) => {
    const ran = runs();
    view = next;
    for (const entry of next.entries) if (entry.id > last) {
      last = entry.id;
      // Other entries only extend the context.
      if (entry.head !== undefined || entry.edits?.length) rewrites++;
      const stored = sessionEntry(entry);
      if (stored.type === 'message' && stored.message.role === 'assistant') answer = stored;
    }
    if (ran && !runs()) warmer.onAgentSettled();
  };

  const streamSimple: ModelRuntime['streamSimple'] = (model, request, options = {}) => {
    if (closed || options.sessionId === undefined || options.sessionId !== doc('pi.provider')?.sessionId) return models.streamSimple(model, request, options);
    // The next request of a virtual model can go to another one.
    if (model.api === VIRTUAL) { warmer.cancel(); return models.streamSimple(model, request, options); }
    const before = rewrites;
    // The payload hooks of durable throw after the request, so a warm request gets the changes that they made in it.
    let change = (payload: unknown) => payload;
    const onPayload: SimpleStreamOptions['onPayload'] = async (payload, model) => {
      const given = isRecord(payload) ? { ...payload } : {}, sent = await options.onPayload?.(payload, model) ?? payload;
      if (isRecord(sent)) {
        const changed = Object.entries(sent).filter(([key, value]) => value !== given[key]), removed = Object.keys(given).filter(key => !(key in sent));
        change = next => isRecord(next) ? Object.fromEntries([...Object.entries(next).filter(([key]) => !removed.includes(key)), ...changed]) : next;
      }
      return sent;
    };
    warmer.start({ model, context: request, options: { ...options, onPayload: payload => change(payload) } }, () => {
      const current: { model?: { provider: string; modelId: string } } | undefined = doc('pi.agent');
      return rewrites === before && current?.model?.provider === model.provider && current.model.modelId === model.id;
    });
    return models.streamSimple(model, request, { ...options, onPayload });
  };
  return {
    models: new Proxy(models, {
      get(target, key) {
        if (key === 'streamSimple') return streamSimple;
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }),
    async follow(harness, id) {
      record = (key, usage) => harness.commit(tx => recordUsage(tx, id, 'models', key, usage), context);
      const observation = await harness.observeConversation(id, { advance(call) { if (call.kind === 'value') show(call.value); }, end() {} }, context);
      show(observation.value);
      return () => observation.detach();
    },
    async close() {
      closed = true;
      warmer.cancel();
      await writing;
    },
  };
}
