import { randomBytes } from 'node:crypto';
import type { CompletionContext } from './completion-context.ts';
import type { HostFacts } from './koa-agents.ts';
import { fileBlob, fileType, FileError } from './koa-file.ts';
import { ATTACHMENT_LIMITS } from './koa-records.ts';
import { runtimeExec } from './runtime-exec.ts';

export function textual(head: Uint8Array): boolean {
  if (head.includes(0)) return false;
  try { new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true }); return true; } catch { return false; }
}

export function pathPreviews({ env, ko }: Pick<HostFacts, "env" | "ko">, now = Date.now) {
  const entries = new Map<string, { path: string; name: string; owner: object; context: Exclude<CompletionContext, { type: 'unavailable' }>; session: string | undefined; expires: number }>();
  return {
    add(path: string, context: Exclude<CompletionContext, { type: 'unavailable' }>, session: string | undefined, name: string, owner: object): string {
      for (const [key, entry] of entries) if (entry.expires <= now()) entries.delete(key);
      while (entries.size >= 8) { const key = entries.keys().next().value; if (key !== undefined) entries.delete(key); }
      const token = randomBytes(24).toString('hex');
      entries.set(token, { path, name, owner, context, session, expires: now() + 60000 });
      return token;
    },
    async file(token: string, session: string | undefined, owner: object, signal?: AbortSignal): Promise<File> {
      const entry = entries.get(token);
      if (!entry || entry.expires <= now()) { entries.delete(token); throw Error('Preview expired'); }
      if (entry.session !== session || entry.owner !== owner) throw Error('Preview is not available in this session');
      const { path, context, name } = entry;
      if (context.type === 'host') return fileBlob(path, name);

      if (!ko) throw Error('The runtime is not up');
      const stop = new AbortController(), chunks: Uint8Array<ArrayBuffer>[] = [];
      let size = 0;
      const result = await runtimeExec(ko, context.name, {
        env,
        argv: ['sh', '-lc', 'cd -- "$1" && test -f "$2" && cat -- "$2"', 'sh', context.cwd, path],
        signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
        onStdout(data) {
          size += data.length;
          if (size > ATTACHMENT_LIMITS.fileBytes) stop.abort(); else chunks.push(data);
        },
      });
      if (stop.signal.aborted) throw new FileError('too_large');
      if (result.end.type !== 'exit' || result.end.code !== 0) throw Error('Preview is not available');
      return new File(chunks, name, { type: fileType(name) });
    },
  };
}
