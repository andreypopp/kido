import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Message } from '@earendil-works/pi-ai';
import type { AgentBeforeSettleEventResult, CacheWarmingDecisionEventResult, InputEventResult, ResourcesDiscoverResult, SessionBoundaryDraft, UserBashEventResult } from '@earendil-works/pi-coding-agent';
import { ConversationBusy } from '@earendil-works/pi-durable';
import type { Bound, Session, SessionEvent } from './koa-contract.ts';
import type { Compaction } from './koa-extensions-compaction.ts';
import { guarded, json, type Emit, type EventName, type History, type Link, type Notices, type PiExtension, type Plugin } from './koa-extensions-context.ts';
import { errorText } from './text.ts';

const EVENTS: Record<EventName, 'sent' | 'silent' | 'unsupported'> = {
  session_start: 'sent', before_agent_start: 'sent', session_before_compact: 'sent', session_compact: 'sent', session_compact_failed: 'sent', session_info_changed: 'sent', session_shutdown: 'sent',
  agent_start: 'sent', agent_end: 'sent', agent_settled: 'sent', turn_start: 'sent', turn_end: 'sent', message_start: 'sent', message_update: 'sent', message_end: 'sent',
  tool_call: 'sent', tool_result: 'sent', tool_execution_start: 'sent', tool_execution_update: 'sent', tool_execution_end: 'sent',
  context: 'sent', context_with_system: 'sent', before_provider_request: 'sent', thinking_level_select: 'sent',
  input: 'sent', user_bash: 'sent', model_select: 'sent', cache_warming_decision: 'sent',
  before_provider_headers: 'sent', after_provider_response: 'sent', provider_stream_event: 'sent', ui_prompt_start: 'sent', ui_prompt_end: 'sent', mcp_servers_change: 'sent', agent_before_settle: 'sent',
  resources_discover: 'sent', session_before_switch: 'sent', session_before_fork: 'sent',
  session_tree: 'silent', session_before_tree: 'silent', project_trust: 'silent',
};

const support = new Map<string, string>(Object.entries(EVENTS));
export const refusedEvents = (name: string, { handlers }: PiExtension) => [...handlers.keys()].filter(event => (support.get(event) ?? 'unsupported') === 'unsupported').map(event => `${name} uses the event ${event}, which koa does not support.`);

const owesAnswer = (messages: readonly Message[]) => { const role = messages.findLast(({ role }) => role !== 'system')?.role; return role !== undefined && role !== 'assistant'; };

// The events of an open session.
export function createSessionEvents({ plugins, link, entries, save, notices: { once, problem }, emit, compaction }: {
  plugins(): readonly Plugin[]; link: Link; entries: History['entries']; save: History['save']; notices: Notices; emit: Emit; compaction: Pick<Compaction, 'announce' | 'fromExtension'>;
}) {
  const { conversationOf } = link;
  const begun = new Set<string>();
  let turn = 0, spoke = false, produced: unknown[] = [], thinking = '', again = false, outcome: 'completed' | 'error' | 'aborted' = 'completed';
  // The drafts of a round are stored after its last handler, as in pi. The result says if a handler asked for one more request.
  const boundary = async (session: Session, type: 'turn_end' | 'agent_before_settle', facts: object): Promise<boolean> => {
    if (!plugins().some(({ extension }) => extension.handlers.has(type))) return false;
    const { messages } = await (await conversationOf(session)).context(BACKGROUND_CONTEXT), runnable = owesAnswer(messages) || session.queued.length > 0;
    const context = { contextMessages: messages, llmMessages: messages, canContinue: runnable }, drafts: SessionBoundaryDraft[] = [];
    const event = { type, ...facts, outcome, entries: drafts, continue: false, context: guarded(context, name => once(`A plugin reads context.${name} of ${type}, which koa does not have.`)) };
    await emit<AgentBeforeSettleEventResult>(event, undefined, (result, source) => {
      event.continue = result.continue ?? event.continue;
      if (!result.entries) return;
      event.entries = result.entries.filter(draft => {
        if (draft.type === 'context_edit') once(`${source.name} edits an entry in ${type}. koa cannot do it: a durable session keeps what the model has seen.`);
        else if (draft.type === 'compaction') once(`${source.name} returns a compaction from ${type}. koa cannot store it: durable makes each compaction itself. Use ctx.compact() and session_before_compact.`);
        return draft.type === 'custom' || draft.type === 'custom_message';
      });
      context.canContinue = runnable || event.entries.some(({ type }) => type === 'custom_message');
    });
    for (const draft of event.entries) {
      if (draft.type === 'custom') await save(draft.customType, draft.data);
      else if (draft.type === 'custom_message') await session.append(draft.customType, json(draft.details) ?? null, draft.content, draft.display);
    }
    return event.continue;
  };
  // False: the context ends in an answer, so there is nothing to ask the model.
  const continueRun = async (session: Session): Promise<boolean> => {
    const conversation = await conversationOf(session);
    if (!owesAnswer((await conversation.context(BACKGROUND_CONTEXT)).messages)) return session.queued.length > 0;
    try { await conversation.submit({ type: 'continue' }, BACKGROUND_CONTEXT); }
    catch (error) { if (!(error instanceof ConversationBusy)) throw error; }
    return true;
  };

  // The events of the session that extensions only observe, with the fields that pi adds.
  const observe = async (event: SessionEvent): Promise<void> => {
    if (link.state.type !== 'live') return;
    switch (event.type) {
      case 'agent_start': again = false; turn = 0; spoke = false; produced = []; begun.clear(); return;
      case 'message_start':
        begun.add(`${event.message.role}:${event.message.timestamp}`);
        if (event.message.role === 'assistant' && !spoke) { spoke = true; await emit({ type: 'turn_start', turnIndex: turn, timestamp: Date.now() }, undefined); }
        return emit(event, undefined);
      case 'message_update': case 'tool_execution_start': case 'tool_execution_update': case 'tool_execution_end': case 'session_info_changed': return emit(event, undefined);
      case 'turn_end': {
        const { message, toolResults } = event, stopReason = message.role === 'assistant' ? message.stopReason : undefined;
        const idOf = (at: number, role: string) => entries().findLast(entry => entry.type === 'message' && entry.message.role === role && entry.message.timestamp === at)?.id ?? '';
        outcome = stopReason === 'aborted' ? 'aborted' : stopReason === 'error' ? 'error' : 'completed';
        const facts = {
          turnIndex: turn, message, toolResults, messageEntryId: idOf(message.timestamp, message.role), toolResultEntryIds: toolResults.map(({ timestamp }) => idOf(timestamp, 'toolResult')),
        };
        try { again = await boundary(link.state.session, 'turn_end', facts); } catch (error) { problem(`turn_end: ${errorText(error)}`); }
        turn++;
        spoke = false;
        return;
      }
      case 'agent_settled':
        await emit({ type: 'agent_end', messages: produced }, undefined);
        // The session can close while a handler waits.
        if (link.state.type !== 'live') return;
        try {
          const more = await boundary(link.state.session, 'agent_before_settle', {}) || again;
          if (link.state.type !== 'live') return;
          if (more) {
            again = false;
            // The settlement of the new run is the end of this one, as in pi.
            if (await continueRun(link.state.session)) return;
            once('A plugin continues a run, but its context ends in an answer. koa has nothing to ask the model.');
          }
        } catch (error) { problem(`agent_before_settle: ${errorText(error)}`); }
        return emit(event, undefined);
      case 'thinking_level_changed': {
        const previousLevel = thinking;
        thinking = event.level;
        return emit({ type: 'thinking_level_select', level: event.level, previousLevel }, undefined);
      }
      case 'model_changed': return emit({ type: 'model_select', model: event.model, previousModel: event.previous, source: 'set' }, undefined);
      case 'compaction_end':
        if (event.result) return;
        return emit({ type: 'session_compact_failed', reason: event.reason, aborted: event.aborted, willRetry: event.willRetry, fromExtension: compaction.fromExtension(), ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}) }, undefined);
      case 'entry': {
        const { entry } = event;
        compaction.announce(entry);
        const message = entry.type === 'custom_message' ? { role: 'custom' as const, customType: entry.customType, content: entry.content, display: entry.display, details: entry.details, timestamp: Date.parse(entry.timestamp) } : entry.type === 'message' ? entry.message : undefined;
        // koa stores a message without a model for an abort that left no answer.
        if (!message || message.role === 'bashExecution' || (message.role === 'assistant' && !message.model)) return;
        produced.push(message);
        if (!begun.delete(`${message.role}:${message.timestamp}`)) await emit({ type: 'message_start', message }, undefined);
        return emit({ type: 'message_end', message }, undefined, (result, source) => { if ('message' in result) once(`${source.name} changes a message in message_end. koa cannot use it: durable stores the answer before a plugin can change it.`); });
      }
    }
  };

  return { observe, opened(session: Session) { thinking = session.thinking; } };
}

export const cancelled = async (emit: Emit, event: { type: 'session_before_switch' | 'session_before_fork'; [key: string]: unknown }): Promise<boolean> => {
  let cancel = false;
  await emit<{ cancel?: boolean }>(event, undefined, result => cancel = result.cancel === true);
  return cancel;
};

export const createAnswers = (emit: Emit, cwd: string): Pick<Bound, 'resources' | 'input' | 'userBash' | 'cacheWarming'> => ({
  async resources(reason) {
    const skillPaths: string[] = [], promptPaths: string[] = [];
    await emit<ResourcesDiscoverResult>({ type: 'resources_discover', cwd, reason }, undefined, result => {
      const absolute = (paths: string[] = []) => paths.map(name => resolve(cwd, name.replace(/^~(?=\/|$)/, homedir())));
      skillPaths.push(...absolute(result.skillPaths));
      promptPaths.push(...absolute(result.promptPaths));
    });
    return { skillPaths, promptPaths };
  },
  async input(event) {
    let { text, images } = event, handled = false;
    const next = { type: 'input' as const, ...event };
    await emit<InputEventResult>(next, undefined, result => {
      if (result.action === 'handled') return handled = true;
      if (result.action === 'transform') Object.assign(next, { text: text = result.text, images: images = result.images ?? images });
    });
    if (handled) return { action: 'handled' };
    return text === event.text && images === event.images ? { action: 'continue' } : { action: 'transform', text, ...(images ? { images } : {}) };
  },
  async userBash(event) {
    let answer: UserBashEventResult | undefined, refusal: unknown;
    await emit<UserBashEventResult>({ type: 'user_bash', ...event }, undefined, (result, source) => {
      if (!result.operations === !result.result) throw new Error(`${source.name} gave no valid result for user_bash.`);
      answer = result;
      return true;
    }, (source, error) => { refusal = new Error(`${source.name}: ${errorText(error)}`); return true; });
    if (refusal) throw refusal;
    return answer;
  },
  async cacheWarming(event) {
    let { action } = event;
    await emit<CacheWarmingDecisionEventResult>({ ...event }, undefined, result => { action = result.action ?? action; });
    return action;
  },
});
