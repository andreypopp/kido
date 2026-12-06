import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { CompletionContext } from './completion-context.ts';
import { fileHeaders, respond, serveFile } from './koa-http.ts';
import { ATTACHMENT_LIMITS } from './koa-records.ts';
import { findOnPath, runtimeExec } from './runtime-exec.ts';

export function textual(head: Uint8Array): boolean {
  if (head.includes(0)) return false;
  try { new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true }); return true; } catch { return false; }
}

export function pathPreviews(now = Date.now) {
  const entries = new Map<string, { path: string; name: string; owner: object; context: Exclude<CompletionContext, { type: 'unavailable' }>; session: string | undefined; expires: number }>();
  return {
    add(path: string, context: Exclude<CompletionContext, { type: 'unavailable' }>, session: string | undefined, name: string, owner: object): string {
      for (const [key, entry] of entries) if (entry.expires <= now()) entries.delete(key);
      while (entries.size >= 8) { const key = entries.keys().next().value; if (key !== undefined) entries.delete(key); }
      const token = randomBytes(24).toString('hex');
      entries.set(token, { path, name, owner, context, session, expires: now() + 60000 });
      return '/path-previews/' + token;
    },
    async serve(token: string, session: string | undefined, response: ServerResponse, owner: object): Promise<void> {
      const entry = entries.get(token);
      if (!entry || entry.expires <= now()) { entries.delete(token); respond(response, 404, '{}'); return; }
      if (entry.session !== session || entry.owner !== owner) { respond(response, 403, '{}'); return; }
      const { path, context, name } = entry;
      if (context.type === 'host') { await serveFile(response, path, name, 404); return; }
      const ko = findOnPath('ko');
      if (!ko) { respond(response, 503, '{}'); return; }
      const stop = new AbortController(), closed = () => stop.abort();
      response.once('close', closed);
      let size = 0;
      try {
        const result = await runtimeExec(ko, context.name, {
          argv: ['sh', '-lc', 'cd -- "$1" && test -f "$2" && cat -- "$2"', 'sh', context.cwd, path],
          signal: stop.signal,
          onStdout(data) {
            size += data.length;
            if (size > ATTACHMENT_LIMITS.fileBytes) { stop.abort(); response.destroy(); return; }
            if (!response.headersSent) response.writeHead(200, fileHeaders(name));
            response.write(data);
          },
        });
        if (response.destroyed) return;
        if (result.end.type !== 'exit' || result.end.code !== 0) { if (response.headersSent) response.destroy(); else respond(response, 404, '{}'); return; }
        if (!response.headersSent) response.writeHead(200, fileHeaders(name));
        response.end();
      } catch { if (response.headersSent) response.destroy(); else if (!response.destroyed) respond(response, 503, '{}'); }
      finally { response.off('close', closed); }
    },
  };
}
