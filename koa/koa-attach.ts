import { createWriteStream, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { mintId } from './text.ts';
import { fileBlob, openFile, FileError } from './koa-file.ts';
import { ATTACHMENT_LIMITS, type Attachment } from './koa-records.ts';
import type { Upload } from '../webview/app/types.ts';
import type { ImageContent } from '@earendil-works/pi-ai';

type Entry = { type: 'uploading'; path: string; size: number } | { type: 'ready' | 'queued' | 'used'; info: Attachment };

export function attachments(dir: () => string) {
  const entries = new Map<string, Entry>(), lifetime = new AbortController();
  const data = (entry: Entry) => entry.type === 'uploading' ? entry : entry.info;
  const discard = (id: string) => {
    const entry = entries.get(id); if (!entry) return;
    entries.delete(id);
    rmSync(dirname(data(entry).path), { recursive: true, force: true });
  };
  const info = (id: string, base: Pick<Attachment, 'name' | 'path'>, file: Awaited<ReturnType<typeof openFile>>): Attachment => {
    const common = { id, name: base.name, path: base.path, size: file.stat.size };
    return file.image ? { ...common, kind: 'image', ...file.image } : { ...common, kind: 'file' };
  };
  return {
    async add(upload: Upload, request: AbortSignal): Promise<Attachment> {
      const signal = AbortSignal.any([request, lifetime.signal]);
      signal.throwIfAborted();
      if (upload.size > ATTACHMENT_LIMITS.fileBytes) throw new FileError('too_large');
      const pending = [...entries.values()].filter(entry => entry.type === 'uploading' || entry.type === 'ready');
      if (pending.length >= ATTACHMENT_LIMITS.files) throw Error('too many');
      if (pending.reduce((total, item) => total + data(item).size, upload.size) > ATTACHMENT_LIMITS.pendingBytes) throw Error('over ' + ATTACHMENT_LIMITS.pendingBytes / 1048576 + ' MB pending');
      const id = mintId(), given = upload.name?.replace(/[\/\\\p{Cc}]/gu, '_');
      const name = !given || given === '.' || given === '..' ? 'attachment' : given;
      const path = join(dir(), id, name);
      entries.set(id, { type: 'uploading', path, size: upload.size });
      try {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        await pipeline(async function* ({ signal: reading } = { signal }) {
          const reader = upload.stream().getReader();
          const cancel = () => { void reader.cancel().catch(() => {}); };
          reading.addEventListener('abort', cancel, { once: true });
          try {
            for (;;) {
              reading.throwIfAborted();
              const next = await reader.read();
              if (next.done) break;
              yield next.value;
            }
          } finally {
            reading.removeEventListener('abort', cancel);
            cancel(); reader.releaseLock();
          }
        }, createWriteStream(path, { mode: 0o600, flags: 'wx' }), { signal });
        const file = await openFile(path);
        try {
          signal.throwIfAborted();
          if (file.stat.size !== upload.size || !entries.has(id)) throw Error('Upload size does not match');
          const attachment = info(id, { name, path }, file);
          entries.set(id, { type: 'ready', info: attachment });
          request.addEventListener('abort', () => { if (entries.get(id)?.type === 'ready') discard(id); }, { once: true });
          return attachment;
        } finally { await file.file.close(); }
      } catch (error) { discard(id); throw error; }
    },
    remove(id: string): void {
      const entry = entries.get(id);
      if (!entry) throw Error('Attachment not found');
      if (entry.type === 'queued' || entry.type === 'used') throw Error('This attachment was sent');
      discard(id);
    },
    file(id: string): Promise<File> {
      const entry = entries.get(id);
      if (!entry || entry.type === 'uploading') throw Error('Attachment not found');
      return fileBlob(entry.info.path, entry.info.name);
    },
    async prepare(ids: readonly string[]) {
      if (ids.length > ATTACHMENT_LIMITS.files || new Set(ids).size !== ids.length) throw Error('too many or duplicate attachments');
      const images: ImageContent[] = [], paths: string[] = [], files: Attachment[] = [];
      for (const id of ids) {
        const entry = entries.get(id);
        if (!entry || entry.type === 'uploading') throw Error('Attachment is not ready');
        const file = await openFile(entry.info.path);
        try {
          const current = info(id, entry.info, file);
          if (current.kind === 'image') {
            const bytes = Buffer.alloc(file.stat.size); let length = 0;
            while (length < bytes.length) { const { bytesRead } = await file.file.read(bytes, length, bytes.length - length, length); if (!bytesRead) break; length += bytesRead; }
            images.push({ type: 'image', mimeType: current.mimeType, data: bytes.subarray(0, length).toString('base64') });
          } else paths.push(current.path);
          if (entries.get(id) !== entry) throw new FileError('unreadable');
          entries.set(id, { type: entry.type, info: current }); files.push(current);
        } finally { await file.file.close(); }
      }
      return { images, paths, files };
    },
    consume(ids: readonly string[], type: 'queued' | 'used') { for (const id of ids) { const entry = entries.get(id); if (entry && entry.type !== 'uploading' && entry.type !== 'used') entries.set(id, { type, info: entry.info }); } },
    restore(files: readonly Attachment[]) { for (const file of files) { const entry = entries.get(file.id); if (entry ? entry.type === 'queued' : existsSync(file.path)) entries.set(file.id, { type: 'ready', info: file }); } },
    reset() { for (const [id, entry] of entries) if (entry.type === 'queued') entries.delete(id); },
    // Gives the files that the next host keeps for the composer.
    close(keep = false): Attachment[] {
      lifetime.abort();
      const unsent = [...entries.values()].flatMap(entry => entry.type === 'ready' ? [entry.info] : []);
      if (!keep) for (const { id } of unsent) discard(id);
      return unsent;
    },
  };
}
