import { isDeepStrictEqual } from 'node:util';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { getCurrentSystemMessage, type ImageContent, type Message } from '@earendil-works/pi-ai';
import type { BeforeAgentStartEventResult } from '@earendil-works/pi-coding-agent';
import { GenerationTask, hook } from '@earendil-works/pi-durable';
import { CUSTOM } from './extension/entries.ts';
import type { PluginMessage, Plugins, Session } from './koa-contract.ts';
import type { Compaction } from './koa-extensions-compaction.ts';
import { json, type Emit, type History, type Link, type Notices, type Plugin, type Source } from './koa-extensions-context.ts';
import type { Tools } from './koa-extensions-tools.ts';
import { agentRequests } from './koa-requests.ts';
import { contentText, errorText, isRecord } from './text.ts';

// Store.custom() gives back the entries of this type.
const ROUTER = 'virtual-model-state';
type Prompt = ReturnType<typeof createPrompt>;

// The system prompt with what before_agent_start gives. A forced prompt counts for one run.
export function createPrompt({ plugins, link, emit, notices: { once } }: { plugins(): readonly Plugin[]; link: Link; emit: Emit; notices: Notices }) {
  const { live, conversationOf } = link;
  let guidelines: string[] | undefined, forced: string | undefined;
  const ownSection = () => guidelines?.length ? `Guidelines:\n${guidelines.map(rule => `- ${rule}`).join('\n')}` : undefined;
  const systemPrompt = (session: Session): string => { const own = ownSection(); return [session.systemPrompt().text, ...(own ? [`<extensions>\n${own}\n</extensions>`] : [])].join('\n\n'); };
  // The result is for the caller to store: the messages of the handlers, in order.
  const beforeRun = async (prompt: string, images: ImageContent[]): Promise<PluginMessage[]> => {
    if (link.state.type !== 'live') return [];
    forced = undefined;
    const { session } = link.state, options = structuredClone(session.systemPrompt().options), given = new Set(options.promptGuidelines), messages: PluginMessage[] = [];
    const systemPromptOptions = Object.assign(options, {
      selectedTools: options.selectedTools ?? [], hiddenTools: options.hiddenTools ?? [], toolSnippets: options.toolSnippets ?? {}, toolGuidelines: options.toolGuidelines ?? {}, promptGuidelines: options.promptGuidelines ?? [],
      appendSystemPrompt: options.appendSystemPrompt ?? '', sections: options.sections ?? {}, contextFiles: options.contextFiles ?? [], skills: options.skills ?? [],
    });
    const others = () => structuredClone({ ...systemPromptOptions, promptGuidelines: [], forceSystemPrompt: undefined }), before = others();
    await emit<BeforeAgentStartEventResult>({ type: 'before_agent_start', messageType: 'user', prompt, images, get systemPrompt() { return forced ?? systemPrompt(session); }, systemPromptOptions }, undefined, ({ message, systemPrompt }) => {
      if (message) { const details = json(message.details); messages.push({ customType: message.customType, content: message.content ?? '', display: message.display, ...(details === undefined ? {} : { details }) }); }
      forced = systemPrompt ?? forced;
    });
    forced ??= systemPromptOptions.forceSystemPrompt;
    guidelines = [...new Set(systemPromptOptions.promptGuidelines.filter(rule => !given.has(rule)).map(rule => rule.trim()).filter(Boolean))];
    if (!isDeepStrictEqual(others(), before)) once('A plugin changes systemPromptOptions in before_agent_start. koa takes only promptGuidelines and forceSystemPrompt from it.');
    return messages;
  };
  // A run without a user's prompt can be the first one, for example the task of a child.
  const renderSection = async (): Promise<string | undefined> => {
    if (!guidelines && link.state.type === 'live' && plugins().some(({ extension }) => extension.handlers.has('before_agent_start'))) {
      const { messages } = await (await conversationOf(link.state.session)).context(BACKGROUND_CONTEXT), asked = messages.findLast(({ role }) => role === 'user');
      if ((await beforeRun(asked ? contentText(asked.content) : '', [])).length) once('A plugin gives a message in before_agent_start, but no prompt of the user started this run. koa cannot store the message.');
    }
    return ownSection();
  };

  return {
    beforeRun, renderSection,
    text: (source: Source) => forced ?? live(source, 'ctx.getSystemPrompt', '', systemPrompt),
    force(messages: readonly Message[]): readonly Message[] {
      if (forced === undefined) return messages;
      const tools = getCurrentSystemMessage([...messages])?.toolsAdded;
      return [{ role: 'system', content: forced, ...(tools ? { toolsAdded: tools } : {}), timestamp: Date.now() }, ...messages.filter(({ role }) => role !== 'system')];
    },
    runEnded() { forced = undefined; },
  };
}

// The requests of an agent to its provider.
export function createRequests(models: Plugins['models'], { plugins, entries, save, notices: { problem }, emit, prompt, presented, compaction, endRun }: {
  plugins(): readonly Plugin[]; entries: History['entries']; save: History['save']; notices: Notices; emit: Emit; prompt: Prompt; presented: Tools['presented']; compaction: Pick<Compaction, 'settle'>; endRun(): void;
}) {
  const injected = new Set<number>();   // injected: the times of the messages that plugins sent
  let running = false;
  const requests = agentRequests(models, {
    async headers(headers) { await emit({ type: 'before_provider_headers', headers }, undefined); return headers; },
    response: ({ status, headers }) => emit({ type: 'after_provider_response', status, headers }, undefined),
    event: (data, { provider, api, id }) => emit({ type: 'provider_stream_event', provider, api, model: id, data }, undefined),
    wrote: ({ timestamp }) => !injected.has(timestamp),
    store(state) { if (state) save(ROUTER, state).catch(error => problem(`The state of a virtual model is not stored: ${errorText(error)}`)); },
  });
  const contextMessages = async (messages: readonly Message[], signal: AbortSignal | undefined): Promise<{ messages: readonly Message[] } | undefined> => {
    if (!plugins().some(({ extension: { handlers } }) => handlers.has('context') || handlers.has('context_with_system'))) return undefined;
    let current: readonly Message[] = structuredClone(messages);
    const visible = { type: 'context' as const, messages: current.filter(({ role }) => role !== 'system') };
    await emit<{ messages?: Message[] }>(visible, signal, ({ messages }) => { visible.messages = messages ?? visible.messages; });
    const kept = new Set<Message>(visible.messages), next = [...visible.messages];
    // A system message stays before the message that it was before.
    current.forEach((message, index) => {
      if (message.role !== 'system') return;
      const follower = current.slice(index + 1).find(later => kept.has(later));
      next.splice(follower ? next.indexOf(follower) : next.length, 0, message);
    });
    if (current[0]?.role === 'system') next.unshift(...next.splice(next.indexOf(current[0]), 1));
    current = next;
    const whole = { type: 'context_with_system' as const, messages: [...current] };
    await emit<{ messages?: Message[] }>(whole, signal, ({ messages }) => { whole.messages = messages ?? whole.messages; });
    return { messages: whole.messages };
  };

  const generations = hook(GenerationTask, {
    async beforeRequest(request, api, context) {
      await compaction.settle(api, context);
      if (requests.routers.size) for (const entry of (await api.entries({}, 50, undefined, context)).items) if (entry.kind === CUSTOM) for (const { timestamp } of entry.model ?? []) injected.add(timestamp);
      if (!running) {
        running = true;
        await emit({ type: 'agent_start' }, context.abortSignal);
      }
      const changed = await contextMessages(request.messages, context.abortSignal);
      return { messages: prompt.force(presented(changed?.messages ?? request.messages, await api.agent(context))) };
    },
    async beforeProviderRequest(request, _api, context) {
      const event = { type: 'before_provider_request' as const, payload: request.payload };
      let replaced = false;
      await emit(event, context.abortSignal, payload => { event.payload = payload; replaced = true; });
      return replaced ? { payload: event.payload } : undefined;
    },
    async onRunEnd(_end, api, context) {
      running = false;
      prompt.runEnded();
      requests.runEnded();
      endRun();
      await compaction.settle(api, context);
    },
  });
  // After the read of the history.
  const restore = (): void => {
    const stored = entries().flatMap(entry => entry.type === 'custom' && entry.customType === ROUTER && isRecord(entry.data) ? [entry.data] : []);
    const answer = entries().findLast(entry => entry.type === 'message' && entry.message.role === 'assistant' && Boolean(entry.message.model));
    requests.restore(stored.map(({ provider, modelId, state }) => ({ provider: String(provider), modelId: String(modelId), state })), answer?.type === 'message' && answer.message.role === 'assistant' ? answer.message : undefined);
  };

  return { models: requests.models, routers: requests.routers, restore, generations };
}
