import { RpcError } from '../../webview/app/client.ts';
import type { Refusal } from '../koa-records.ts';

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
