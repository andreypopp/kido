"use server";

export type { Refusal } from './koa-records.ts';



import type { Upload } from '../webview/app/types.ts';
import { program, run, runPicker } from './koa-main.ts';
import type { Attachment, AbortTarget, CompletionQuery, CompletionResult, DialogAnswer, DraftEdits, Drafts, DraftSave, LogChunk, MetricsRequest, PromptMode, PromptResult, QueuedPrompt, RowsRequest, RowsPage, RowsTop, RunsReply, RunsRequest, SeenTime, Session, SessionRow, SessionScope, ThinkingLevel, ViewRequest } from './koa-records.ts';
import type { TopicId } from './records.ts';

type Empty = Record<string, never>;
type TranscriptScope = Session & { topic?: TopicId | 'all' };

export async function attach(file: Upload, signal: AbortSignal): Promise<Attachment> { return run('attach', { scope: 'root' }, file, signal); }
export async function detach(request: { id: string }, signal: AbortSignal): Promise<Empty> { return run('detach', { scope: 'root' }, request, signal); }

export async function prompt(request: Session & { text: string; mode: PromptMode | 'steer'; attachments: string[]; topic?: TopicId; sendId?: string; draft?: DraftSave & { key: string } }, signal: AbortSignal): Promise<PromptResult> { return run('prompt', { scope: 'agent', access: 'session' }, request, signal); }
export async function drafts(request: Session, signal: AbortSignal): Promise<{ drafts: Drafts; missing: string[] }> { return run('drafts', { scope: 'agent', access: 'session' }, request, signal); }
export async function draftsSave(request: Session & DraftSave & { drafts: DraftEdits }, signal: AbortSignal): Promise<{ others: Drafts }> { return run('draftsSave', { scope: 'agent', access: 'session' }, request, signal); }
export async function complete(request: Session & CompletionQuery, signal: AbortSignal): Promise<CompletionResult> { return run('complete', { scope: 'agent', access: 'alive' }, request, signal); }
export async function history(request: TranscriptScope, signal: AbortSignal): Promise<{ entries: string[] }> { return run('history', { scope: 'agent', access: 'any' }, request, signal); }
export async function rows(request: Session & RowsRequest, signal: AbortSignal): Promise<RowsPage | RowsTop> { return run('rows', { scope: 'agent', access: 'any' }, request, signal); }
export async function runs(request: RunsRequest, signal: AbortSignal): Promise<RunsReply> { return run('runs', { scope: 'agent', access: 'any' }, request, signal); }
export async function sessionsList(request: Session & { scope: SessionScope }, signal: AbortSignal): Promise<{ rows: SessionRow[] }> { return runPicker('sessionsList', { scope: 'picker', access: 'ready' }, request, signal); }
export async function sessionsSwitch(request: Session & { path: string }, signal: AbortSignal): Promise<{ cancelled: boolean }> { return runPicker('sessionsSwitch', { scope: 'picker', access: 'session' }, request, signal); }
export async function sessionsNew(request: Session, signal: AbortSignal): Promise<{ cancelled: boolean }> { return runPicker('sessionsNew', { scope: 'picker', access: 'session' }, request, signal); }
export async function models(request: Session, signal: AbortSignal): Promise<{ models: readonly { id: string; provider: string }[] }> { return run('models', { scope: 'agent', access: 'ready' }, request, signal); }
export async function model(request: Session & { provider: string; modelId: string }, signal: AbortSignal): Promise<{ id: string; provider: string }> { return run('model', { scope: 'agent', access: 'session' }, request, signal); }
export async function thinking(request: Session & { level: ThinkingLevel }, signal: AbortSignal): Promise<Empty> { return run('thinking', { scope: 'agent', access: 'session' }, request, signal); }
export async function abort(request: Session & { target: AbortTarget }, signal: AbortSignal): Promise<Empty> { return run('abort', { scope: 'agent', access: 'session' }, request, signal); }
export async function dialog(request: Session & { id: string } & DialogAnswer, signal: AbortSignal): Promise<{ token?: string }> { return program(signal).closeDialog(request) ?? run('dialog', { scope: 'agent', access: 'dialog' }, request, signal); }
export async function editorPath(request: Session & ({ type: 'text'; text: string } | { type: 'attachment'; attachment: { seq: number; index: number } }), signal: AbortSignal): Promise<{ type: 'opened'; pane: string } | { type: 'preview'; token: string } | { type: 'warning'; text: string }> { return run('editorPath', { scope: 'agent', access: 'session' }, request, signal); }
export async function editorOpen(request: Session & { text: string; opener: string }, signal: AbortSignal): Promise<{ pane: string }> { return run('editorOpen', { scope: 'agent', access: 'session' }, request, signal); }
export async function editorAck(request: Session & { id: string }, signal: AbortSignal): Promise<Empty> { return run('editorAck', { scope: 'agent', access: 'session' }, request, signal); }
export async function seen(request: { sessionId: string; topics: SeenTime[] }, signal: AbortSignal): Promise<Empty> { return run('seen', { scope: 'root' }, request, signal); }
export async function noticesRead(request: Session & { epoch: string; before: number }, signal: AbortSignal): Promise<Empty> { return run('noticesRead', { scope: 'agent', access: 'any' }, request, signal); }
export async function topicsName(request: Session & { topic: TopicId; name: string }, signal: AbortSignal): Promise<Empty> { return run('topicsName', { scope: 'agent', access: 'session' }, request, signal); }
export async function childClose(request: Session & { record: string; child: string }, signal: AbortSignal): Promise<Empty> { return run('childClose', { scope: 'agent', access: 'session' }, request, signal); }
export async function topicsArchive(request: Session & { topic: TopicId; archived: boolean; exact?: boolean }, signal: AbortSignal): Promise<Empty> { return run('topicsArchive', { scope: 'agent', access: 'session' }, request, signal); }
export async function topicsMerge(request: Session & { from: TopicId; into: TopicId }, signal: AbortSignal): Promise<Empty> { return run('topicsMerge', { scope: 'agent', access: 'session' }, request, signal); }
export async function topicsTurn(request: Session & { epoch: string; seq: number; topic: TopicId }, signal: AbortSignal): Promise<Empty> { return run('topicsTurn', { scope: 'agent', access: 'session' }, request, signal); }
export async function queueClear(request: Session & { topic?: TopicId }, signal: AbortSignal): Promise<{ steering: QueuedPrompt[]; followUp: QueuedPrompt[] }> { return run('queueClear', { scope: 'agent', access: 'session' }, request, signal); }
export async function queueRemove(request: Session & { id: string; topic?: TopicId }, signal: AbortSignal): Promise<Empty> { return run('queueRemove', { scope: 'agent', access: 'session' }, request, signal); }
export async function agentStart(request: Session, signal: AbortSignal): Promise<Empty> { return program(signal).agentStart(request, signal); }
export async function quit(request: Session, signal: AbortSignal): Promise<{ token: string }> { return run('quit', { scope: 'agent', access: 'any' }, request, signal); }
export async function leave(request: { token: string }, signal: AbortSignal): Promise<Empty> { return run('leave', { scope: 'root' }, request, signal); }
export async function jobEarlier(request: Session & { id: string; epoch: string; before: number }, signal: AbortSignal): Promise<LogChunk> { return run('jobEarlier', { scope: 'job', access: 'any' }, request, signal); }
export async function jobStop(request: Session & { id: string }, signal: AbortSignal): Promise<Empty> { return run('jobStop', { scope: 'job', access: 'any' }, request, signal); }
export async function metrics(request: MetricsRequest & ViewRequest, signal: AbortSignal): Promise<Empty> { return run('metrics', { scope: 'root' }, request, signal); }
