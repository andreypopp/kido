import type { AssistantMessage, AssistantMessageEvent, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import type { CompactionStatus, ConversationView, EntryRecord, InboxState, LiveState, RunFailure, RunFailureReason, ToolSlot } from '@earendil-works/pi-durable';
import { ABORTED } from './extension/entries.ts';
import type { SessionEvent, StoredEntry, ToSessionEntry } from './koa-contract.ts';

type Shown = Pick<ToolSlot, 'output' | 'details'>;
type Call = { call: ToolCall } & ({ state: 'waiting' } | { state: 'running'; shown: Shown } | { state: 'done'; result?: ToolResultMessage });
type Round = { message: AssistantMessage; calls: Call[] };
type Compaction = Pick<CompactionStatus, 'taskId' | 'trigger'>;

const FAILED = { manual: 'Compaction failed', threshold: 'Auto-compaction failed', overflow: 'Context overflow recovery failed' };

const liveOf = (view: ConversationView): LiveState | undefined => view.docs['pi.live'];
const inboxOf = (view: ConversationView): Partial<InboxState> => view.docs['pi.inbox'] ?? {};
export const nothingToCompact = (view: ConversationView): string => view.entries.at(-1)?.kind === 'pi.compaction' ? 'Already compacted' : 'Nothing to compact (session too small)';
const FAILURES: Record<RunFailureReason, (detail: string) => string> = {
  model_error: detail => detail || 'The model gave no answer',
  no_model: detail => detail || 'No model is available',
  faulted: detail => `The run stopped at an internal error${detail && `: ${detail}`}`,
  orphaned: detail => `This version of koa cannot continue the run${detail && ` (${detail})`}`,
  interrupted: () => 'koa stopped while the model answered, and no attempt is left',
  restart_limit: () => 'koa stopped too often in this step of the run',
  turn_limit: detail => `The run reached its limit${detail && ` of ${detail}`}`,
  aborted: () => 'The run was aborted', reset: () => 'The context was reset', nothing_to_answer: () => 'There is nothing to answer',
};
export const failureText = ({ reason, detail = '' }: Pick<RunFailure, 'reason' | 'detail'>): string => FAILURES[reason](detail);
// A task that the run started has a higher id.
type Failed = Pick<LiveState, 'compactionFailure'> & { runFailure?: Pick<RunFailure, 'reason' | 'taskId'> };
const compactionOf = ({ runFailure, compactionFailure }: Failed) => runFailure?.reason === 'model_error' && compactionFailure && compactionFailure.taskId > runFailure.taskId ? compactionFailure : undefined;
// Durable ends the run at a failed compaction. pi sends the request without it, so the run goes on, unless an abort is stored after it. continues() in koa-session.ts checks that.
export const lostToCompaction = (failed: Failed): string | undefined => { const compaction = compactionOf(failed); return compaction?.trigger === 'threshold' ? compaction.error : undefined; };
export function settledEvent(live: LiveState, aborted: boolean): Extract<SessionEvent, { type: 'agent_settled' }> {
  const { runFailure } = live, reason = runFailure?.reason;
  if (aborted || !runFailure || !reason || reason === 'aborted' || reason === 'reset' || reason === 'nothing_to_answer') return { type: 'agent_settled', aborted: aborted || reason === 'aborted' };
  return { type: 'agent_settled', aborted: false, failure: { reason, text: compactionOf(live)?.trigger === 'overflow' ? `Context overflow recovery failed: ${compactionOf(live)?.error}` : failureText(runFailure), ...(compactionOf(live) ? { compaction: true } : {}) } };
}
const json = (value: unknown): string => JSON.stringify(value) ?? '';

function growth(before: AssistantMessage, after: AssistantMessage, ended: boolean): AssistantMessageEvent[] {
  return after.content.flatMap((block, contentIndex): AssistantMessageEvent[] => {
    const old = before.content[contentIndex], at = { contentIndex, partial: after };
    if (old && contentIndex < before.content.length - 1) return [];
    const end = ended || contentIndex < after.content.length - 1;
    if (block.type === 'toolCall') {
      const grew = old?.type === 'toolCall' ? json(old.arguments) !== json(block.arguments) : json(block.arguments) !== '{}';
      return [
        ...(old ? [] : [{ type: 'toolcall_start' as const, ...at }]),
        ...(end || grew ? [{ type: 'toolcall_delta' as const, ...at, delta: end ? json(block.arguments) : '' }] : []),
        ...(end ? [{ type: 'toolcall_end' as const, ...at, toolCall: block }] : []),
      ];
    }
    const text = block.type === 'text' ? block.text : block.thinking, had = old?.type === 'text' ? old.text : old?.type === 'thinking' ? old.thinking : '';
    const delta = text.startsWith(had) ? text.slice(had.length) : '';
    return [
      ...(old ? [] : [{ type: `${block.type}_start` as const, ...at }]),
      ...(delta ? [{ type: `${block.type}_delta` as const, ...at, delta }] : []),
      ...(end ? [{ type: `${block.type}_end` as const, ...at, content: text }] : []),
    ];
  });
}

// The views do not tell a manual compaction with nothing to do from a cancelled one: `cancelled` does. Durable starts no automatic one with nothing to do.
export function liveEvents(sessionEntry: ToSessionEntry, cancelled: (compaction: number) => boolean = () => true, aborted: (live: LiveState) => boolean = () => false): { start(view: ConversationView): SessionEvent[]; advance(view: ConversationView, added?: readonly EntryRecord[]): SessionEvent[] } {
  let last = 0, running = false, failed = false;
  let partial: AssistantMessage | undefined, round: Round | undefined, compactions: Compaction[] = [];
  let events: SessionEvent[] = [];
  const emit = (...next: SessionEvent[]) => { events.push(...next); };
  const begin = () => {
    if (running && !failed) return;
    running = true; failed = false;
    emit({ type: 'agent_start' });
  };
  const stream = (next: AssistantMessage, ended: boolean) => {
    if (!partial) { begin(); partial = { ...next, content: [] }; emit({ type: 'message_start', message: partial }); }
    for (const assistantMessageEvent of growth(partial, next, ended)) emit({ type: 'message_update', message: next, assistantMessageEvent });
    partial = next;
  };
  const startCall = (at: Round, index: number) => {
    const { call } = at.calls[index];
    at.calls[index] = { call, state: 'running', shown: {} };
    emit({ type: 'tool_execution_start', toolCallId: call.id, toolName: call.name, args: call.arguments });
  };
  const endCall = (at: Round, index: number, result: ToolResultMessage | undefined) => {
    if (at.calls[index].state === 'waiting') startCall(at, index);
    const { call } = at.calls[index];
    at.calls[index] = { call, state: 'done', result };
    const { content, details, isError, durationMs } = result ?? { content: [{ type: 'text' as const, text: `Tool ${call.name} ended without a result` }], details: {}, isError: true };
    emit({ type: 'tool_execution_end', toolCallId: call.id, toolName: call.name, result: { content, details }, isError, ...(durationMs === undefined ? {} : { durationMs }) });
  };
  const endRound = () => {
    if (!round) return;
    const { message, calls } = round;
    round = undefined;
    emit({ type: 'turn_end', message, toolResults: calls.flatMap(call => call.state === 'done' && call.result ? [call.result] : []) });
  };
  const openRound = (message: AssistantMessage): Round => ({ message, calls: message.content.flatMap(block => block.type === 'toolCall' ? [{ call: block, state: 'waiting' }] : []) });
  const endCompaction = (entry: Extract<StoredEntry, { type: 'compaction' }>, live: LiveState | undefined) => {
    const index = compactions.findIndex(({ taskId }) => !live?.compactions?.some(status => status.taskId === taskId));
    if (index < 0) return;
    const [{ trigger: reason }] = compactions.splice(index, 1);
    const { summary, firstKeptEntryId, tokensBefore, usage, details } = entry;
    emit({ type: 'compaction_end', reason, result: { summary, firstKeptEntryId, tokensBefore, usage, details }, aborted: false, willRetry: reason === 'overflow' && !!live?.run });
  };
  const append = (entry: StoredEntry, live: LiveState | undefined) => {
    const message = entry.type === 'message' && entry.message.role !== 'bashExecution' ? entry.message : undefined;
    if (message?.role === 'toolResult') {
      const waits = ({ call, state }: Call) => call.id === message.toolCallId && state !== 'done', index = round?.calls.findIndex(waits) ?? -1;
      if (round && index >= 0) endCall(round, index, message);
      emit({ type: 'message_start', message }, { type: 'message_end', message }, { type: 'entry', entry, live: message });
      return;
    }
    if (!message && entry.type !== 'custom_message') {
      emit({ type: 'entry', entry });
      if (entry.type === 'compaction') endCompaction(entry, live);
      return;
    }
    // Before resume(), append() can write into a round.
    if (message || !round?.calls.some(({ state }) => state !== 'done')) endRound();
    // append() writes a custom message without a run.
    if (message || live?.run) begin();
    if (message?.role !== 'assistant') { emit({ type: 'entry', entry }); return; }
    stream(message, message.stopReason !== 'aborted' && message.stopReason !== 'error');
    partial = undefined;
    emit({ type: 'message_end', message }, { type: 'entry', entry, live: message });
    const next = openRound(message);
    if (message.stopReason === 'toolUse' && next.calls.length) { round = next; return; }
    failed = message.stopReason === 'error' || message.stopReason === 'aborted';
    emit({ type: 'turn_end', message, toolResults: [] });
  };
  const showSlots = (slots: readonly ToolSlot[]) => {
    if (!round) return;
    for (const slot of slots) {
      const index = round.calls.findIndex(({ call }) => call.id === slot.callId);
      if (index < 0) continue;
      if (round.calls[index].state === 'waiting' && slot.taskId !== undefined) startCall(round, index);
      const held = round.calls[index];
      if (held.state !== 'running') continue;
      if (slot.status === 'done') { endCall(round, index, undefined); continue; }
      const { output, details } = slot;
      if (output === undefined && details === undefined || output === held.shown.output && details === held.shown.details) continue;
      held.shown = { output, details };
      const { call } = held;
      emit({ type: 'tool_execution_update', toolCallId: call.id, toolName: call.name, args: call.arguments, partialResult: { content: output ? [{ type: 'text', text: output }] : [], details } });
    }
    if (round.calls.every(({ state }) => state === 'done')) endRound();
  };
  const show = (view: ConversationView) => {
    const live = liveOf(view), inbox = inboxOf(view);
    showSlots(live?.tools ?? []);
    if (live?.generation?.message) stream(live.generation.message, false);
    else if (live?.run && (!failed || live.generation && !live.generation.retry)) begin();
    const queued = !!inbox.items?.some(item => item.mode === 'write' && item.entry.kind === 'pi.compaction');
    compactions = compactions.filter(({ taskId, trigger: reason }) => {
      if (live?.compactions?.some(status => status.taskId === taskId)) return true;
      const failure = live?.compactionFailure?.taskId === taskId ? live.compactionFailure : undefined;
      if (!failure && queued) return true;
      const error = failure?.error ?? (reason === 'manual' && !cancelled(taskId) ? nothingToCompact(view) : undefined);
      emit({ type: 'compaction_end', reason, result: undefined, aborted: error === undefined, willRetry: false, ...(error === undefined ? {} : { errorMessage: `${FAILED[reason]}: ${error}` }) });
      return false;
    });
    if (running && !live?.run) {
      endRound();
      running = failed = false;
      emit(settledEvent(live ?? {}, !!live && aborted(live)));
    }
    for (const { taskId, trigger } of live?.compactions ?? []) if (!compactions.some(held => held.taskId === taskId)) {
      compactions.push({ taskId, trigger });
      emit({ type: 'compaction_start', reason: trigger });
    }
  };
  const flush = () => { const ready = events; events = []; return ready; };
  return {
    start(view) {
      const live = liveOf(view);
      last = view.entries.at(-1)?.id ?? view.before ?? 0;
      if (live?.run) begin();
      failed = !!live?.generation?.retry;
      if (live?.tools) {
        const messages = view.entries.flatMap(record => { const entry = sessionEntry(record); return entry.type === 'message' ? [entry.message] : []; });
        const message = messages.findLast(item => item.role === 'assistant');
        if (message?.role === 'assistant') {
          round = openRound(message);
          round.calls = round.calls.map((held): Call => {
            const result = messages.findLast(item => item.role === 'toolResult' && item.toolCallId === held.call.id);
            return result?.role === 'toolResult' ? { call: held.call, state: 'done', result } : held;
          });
        }
      }
      show(view);
      return flush();
    },
    advance(view, added = view.entries) {
      const live = liveOf(view);
      for (const record of added) if (record.id > last) {
        last = record.id;
        // The session writes it after the run, for an abort that left no answer.
        if (record.kind === ABORTED) emit({ type: 'entry', entry: sessionEntry(record) }); else append(sessionEntry(record), live);
      }
      show(view);
      return flush();
    },
  };
}
