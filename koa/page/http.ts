import type { RunsReply, RunsRequest, ViewRequest, AbortTarget, LogChunk, CompletionQuery, CompletionResult, PromptMode, PromptResult, QueuedPrompt, SessionRow, SessionScope, State, ThinkingLevel, UploadProgress, WireItem } from '../koa-records.ts';


import type { TopicId } from '../records.ts';

export type Session = { sessionId: string | undefined } & ViewRequest;
export const sessionOf = ({ sessionId, view }: Pick<State, 'sessionId' | 'view'>): Session => ({ sessionId, ...(view.type === 'root' ? {} : { view: view.id }) });
type Empty = Record<string, never>;

export type Routes = {
  '/prompt': { request: Session & { text: string; mode: PromptMode | 'steer'; attachments: string[]; topic?: TopicId; sendId?: string }; response: PromptResult };
  '/complete': { request: Session & CompletionQuery; response: CompletionResult };
  '/history': { request: undefined; response: { entries: string[] } };
  '/items': { request: Session & { before: number; topic?: TopicId }; response: { epoch: string; from: number; more: boolean; items: WireItem[] } };
  '/runs': { request: RunsRequest; response: RunsReply };
  '/sessions/list': { request: Session & { scope: SessionScope }; response: { rows: SessionRow[] } };
  '/sessions/switch': { request: Session & { path: string }; response: { cancelled: boolean } };
  '/sessions/new': { request: Session; response: { cancelled: boolean } };
  '/models': { request: undefined; response: { models: { id: string; provider: string }[] } };
  '/model': { request: Session & { provider: string; modelId: string }; response: { id: string; provider: string } };
  '/thinking': { request: Session & { level: ThinkingLevel }; response: Empty };
  '/abort': { request: Session & { target: AbortTarget }; response: Empty };
  '/dialog': { request: Session & { id: string } & ({ cancelled: true } | { confirmed: true } | { value: string | undefined }); response: Empty };
  '/editor/path': { request: Session & ({ text: string } | { attachment: { seq: number; index: number } }); response: { type: 'opened'; pane: string } | { type: 'preview'; url: string } | { type: 'warning'; text: string } };
  '/editor/open': { request: Session & { text: string; opener: string }; response: { pane: string } };
  '/editor/ack': { request: Session & { id: string }; response: Empty };
  '/seen': { request: { sessionId: string; topics: { topic: TopicId; at: number }[] }; response: Empty };
  '/topics/name': { request: Session & { topic: TopicId; name: string }; response: Empty };
  '/topics/archive': { request: Session & { topic: TopicId; archived: boolean }; response: Empty };
  '/topics/merge': { request: Session & { from: TopicId; into: TopicId }; response: Empty };
  '/topics/turn': { request: Session & { epoch: string; seq: number; topic: TopicId }; response: Empty };
  '/queue/clear': { request: Session & { topic?: TopicId }; response: { steering: QueuedPrompt[]; followUp: QueuedPrompt[] } };
  '/queue/remove': { request: Session & { id: string; topic?: TopicId }; response: Empty };
  '/agent/start': { request: Session; response: Empty };
  '/quit': { request: Session; response: Empty };
  '/job/earlier': { request: Session & { id: string; epoch: string; before: number }; response: LogChunk };
  '/job/stop': { request: Session & { id: string }; response: Empty };
  '/attachments': { request: { name: string; type: string; size: number }; response: { id: string; path: string } };
  [path: `/attachments/${string}/${number}`]: { request: Uint8Array<ArrayBuffer>; response: UploadProgress };
  [path: `/attachments/${string}/delete`]: { request: undefined; response: Empty };
};

type Call<P extends keyof Routes> = Routes[P]['request'] extends undefined | Uint8Array<ArrayBuffer>
  ? [body?: Routes[P]['request'], method?: 'GET' | 'POST', signal?: AbortSignal, binding?: Session]
  : [body: Routes[P]['request'], method?: 'POST', signal?: AbortSignal];

export function scoped(path: string, { sessionId, view }: Session = { sessionId: undefined }) {
  for (const [key, value] of [['sessionId', sessionId], ['view', view]]) if (value !== undefined) path += (path.includes('?') ? '&' : '?') + key + '=' + encodeURIComponent(value);
  return path;
}

export async function fetchJSON<P extends keyof Routes>(path: P, ...[body, method = 'POST', signal, binding]: Call<P>): Promise<Routes[P]['response']> {
  const deadline = AbortSignal.timeout(30000);
  const response = await fetch(scoped(path, binding), { method, signal: signal ? AbortSignal.any([signal, deadline]) : deadline, ...(method === 'GET' ? {} : body instanceof Uint8Array ? { headers: { 'Content-Type': 'application/octet-stream' }, body } : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }) });
  const result = await response.json();
  if (!response.ok) throw Object.assign(Error(result.error || 'Request failed'), { body: result, status: response.status });
  return result;
}
