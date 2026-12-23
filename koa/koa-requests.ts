import { AsyncLocalStorage } from 'node:async_hooks';
import { lazyStream, type AssistantMessage, type Message, type Model, type Api, type ProviderHeaders, type ProviderResponse, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import type { ModelRuntime, VirtualModelDefinition, VirtualModelStateData } from '@earendil-works/pi-coding-agent';

type Router = VirtualModelDefinition['route'];
export type RequestAgent = {
  headers(headers: ProviderHeaders): Promise<ProviderHeaders>;
  response(response: ProviderResponse): Promise<void>;
  event(data: unknown, model: Model<Api>): Promise<void>;
  wrote(message: Message): boolean;   // the user wrote it, not an extension
  store(state: VirtualModelStateData): void;
};
export type AgentRequests = {
  readonly models: ModelRuntime;
  readonly routers: Map<string, Router>;   // of this agent, by routerKey()
  restore(states: readonly VirtualModelStateData[], answered: { provider: string; model: string } | undefined): void;
  runEnded(): void;
};

export const routerKey = (provider: string, id: string) => `${provider}/${id}`;
const routing = new AsyncLocalStorage<ReadonlyMap<string, Router>>();

// The ModelRuntime has one router for each model, and each agent has its own instance of the extension.
export function registerRouter(models: ModelRuntime, definition: VirtualModelDefinition): void {
  const key = routerKey(definition.provider, definition.id);
  models.registerVirtualModel({ ...definition, route: request => (routing.getStore()?.get(key) ?? definition.route)(request) });
}

// pi has the same check in isVirtualModel(), which it does not export.
const isVirtual = ({ api }: Model<Api>) => api === 'pi-virtual';

export function agentRequests(models: ModelRuntime, agent: RequestAgent): AgentRequests {
  const routers = new Map<string, Router>(), states = new Map<string, unknown>(), levels = new Map<number, AssistantMessage['thinkingLevel']>();
  let routed: Model<Api> | undefined, failed: AssistantMessage | undefined;

  const withHeaders = (options: Parameters<ModelRuntime['streamSimple']>[2]): NonNullable<typeof options> => ({
    ...options,
    async transformHeaders(headers) { return agent.headers(await options?.transformHeaders?.(headers) ?? headers); },
  });
  const withEvents = (options: SimpleStreamOptions | undefined): SimpleStreamOptions => ({
    ...options,
    async onResponse(response, model) { await options?.onResponse?.(response, model); await agent.response(response); },
    async onProviderStreamEvent(data, model) { await options?.onProviderStreamEvent?.(data, model); await agent.event(data, model); },
  });

  // As the prepareRequest of pi's AgentSession, and then as streamSimple() of its ModelRuntime for a virtual model.
  const route = async (model: Model<Api>, messages: readonly Message[], options: SimpleStreamOptions) => {
    const key = routerKey(model.provider, model.id), state = states.get(key), last = messages.findLastIndex(({ role }) => role === 'assistant');
    // durable stores the level of the virtual model with an answer.
    const answers = messages.map(message => message.role === 'assistant' && levels.has(message.timestamp) ? { ...message, thinkingLevel: levels.get(message.timestamp) } : message);
    const before = failed;
    failed = undefined;
    const found = await models.resolveModel(model, answers, {
      reason: before ? 'retry' : messages.slice(last + 1).some(message => message.role === 'user' && agent.wrote(message)) ? 'user' : 'continuation',
      thinkingLevel: options.reasoning ?? 'off', ...(options.signal ? { signal: options.signal } : {}), ...(before ? { failed: before } : {}), state,
    });
    if (found.state !== undefined && found.state !== state) {
      states.set(key, found.state);
      agent.store({ provider: model.provider, modelId: model.id, state: found.state });
    }
    routed = found.model;
    const { apiKey, headers, env, reasoning: _, maxTokens, ...rest } = options, limit = found.model.maxTokens;
    return { model: found.model, level: found.thinkingLevel, options: {
      ...rest, ...(found.model.provider === model.provider ? { apiKey, headers, env } : {}),
      ...(maxTokens === undefined ? {} : { maxTokens: limit > 0 ? Math.min(maxTokens, limit) : maxTokens }), ...(found.thinkingLevel === 'off' ? {} : { reasoning: found.thinkingLevel }),
    } };
  };

  const own: Pick<ModelRuntime, 'streamSimple' | 'completeSimple' | 'getModel'> = {
    streamSimple(model, context, options) {
      const wrapped = withHeaders(withEvents(options));
      let level: AssistantMessage['thinkingLevel'];
      const stream = isVirtual(model) ? lazyStream(model, () => routing.run(routers, async () => {
        const target = await route(model, context.messages, wrapped);
        level = target.level;
        return models.streamSimple(target.model, context, target.options);
      }), undefined, options?.signal) : models.streamSimple(model, context, wrapped);
      void stream.result().then(message => {
        failed = message.stopReason === 'error' ? message : undefined;
        if (level !== undefined) levels.set(message.timestamp, level);
      });
      return stream;
    },
    // durable uses it for the summary of a compaction.
    completeSimple: (model, context, options) => routing.run(routers, () => models.completeSimple(model, context, withHeaders(options))),
    getModel(provider, id) {
      const model = models.getModel(provider, id);
      return model && isVirtual(model) && routed ? { ...model, contextWindow: routed.contextWindow, maxTokens: routed.maxTokens } : model;
    },
  };
  return {
    routers,
    models: new Proxy(models, {
      get(target, key) {
        const value: unknown = key in own ? Reflect.get(own, key) : Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }),
    restore(stored, answered) {
      for (const { provider, modelId, state } of stored) states.set(routerKey(provider, modelId), state);
      routed = answered && models.getPhysicalModel(answered.provider, answered.model);
    },
    runEnded() { failed = undefined; },
  };
}
