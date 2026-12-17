
import { RpcError } from '../../webview/app/client.ts';
import type { Refusal, Session, UploadProgress } from '../koa-records.ts';



export function callSignal(signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(30000);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

export function refusal(error: unknown): Refusal | undefined {
  if (!(error instanceof RpcError) || error.cause.type !== 'server') return;
  const data = error.cause.data;
  if (isRefusal(data)) return data;
}

function isRefusal(data: unknown): data is Refusal {
  return typeof data === 'object' && data !== null && 'kind' in data && (data.kind === 'view_gone' || data.kind === 'stale' || data.kind === 'topic_required' || data.kind === 'unsent');
}

export function scoped(path: string, { sessionId, view }: Session = { sessionId: undefined }) {
  for (const [key, value] of [['sessionId', sessionId], ['view', view]]) if (value !== undefined) path += (path.includes('?') ? '&' : '?') + key + '=' + encodeURIComponent(value);
  return path;
}

type UploadRoutes = {
  '/attachments': { request: { name: string; type: string; size: number }; response: { id: string; path: string } };
  [path: `/attachments/${string}/${number}`]: { request: Uint8Array<ArrayBuffer>; response: UploadProgress };
  [path: `/attachments/${string}/delete`]: { request: undefined; response: Record<string, never> };
};

export async function uploadJSON<P extends keyof UploadRoutes>(path: P, body: UploadRoutes[P]['request'], signal: AbortSignal): Promise<UploadRoutes[P]['response']> {
  const response = await fetch(path, { method: 'POST', signal, ...(body instanceof Uint8Array ? { headers: { 'Content-Type': 'application/octet-stream' }, body } : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }) });
  const result = await response.json();
  if (!response.ok) throw Error(result.error || 'Request failed');
  return result;
}
