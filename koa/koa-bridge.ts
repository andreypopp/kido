import type { ProviderConfig } from '@earendil-works/pi-coding-agent';

export type StreamSimple = NonNullable<ProviderConfig['streamSimple']>;

// pi-claude-bridge ends its Claude Code child when the signal of a request aborts, and durable aborts that signal at the end of each phase.
export function createRuns() {
  const runs = new Map<string, AbortController>();
  const end = (sessionId: string, reason?: unknown) => {
    const run = runs.get(sessionId);
    runs.delete(sessionId);
    run?.abort(reason);
  };
  return {
    end: (sessionId: string) => end(sessionId),
    wrap: (streamSimple: StreamSimple): StreamSimple => (model, context, options) => {
      const sessionId = options?.sessionId, signal = options?.signal;
      if (!sessionId || options.cacheRetention === 'none') return streamSimple(model, context, options);
      const run = runs.get(sessionId) ?? new AbortController();
      runs.set(sessionId, run);
      const abort = () => { if (runs.get(sessionId) === run) end(sessionId, signal?.reason); };
      if (signal?.aborted) abort();
      signal?.addEventListener('abort', abort, { once: true });
      const settled = () => signal?.removeEventListener('abort', abort);
      const stream = streamSimple(model, context, { ...options, signal: run.signal });
      stream.result().then(settled, settled);
      return stream;
    },
  };
}
