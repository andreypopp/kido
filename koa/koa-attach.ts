import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isMintId, mintId } from './text.ts';
import { fileBlob, openFile, FileError } from './koa-file.ts';
import { ATTACHMENT_LIMITS, type Attachment } from './koa-records.ts';
import type { Upload } from '../webview/app/types.ts';
import type { ImageContent } from '@earendil-works/pi-ai';
import type { JsonValue } from '@earendil-works/chord/json';
import { imageExtensions, imageInfo } from './koa-image.ts';

type Entry = { type: 'uploading'; path: string; size: number } | { type: 'ready' | 'drafted' | 'delivered' | 'queued' | 'used'; info: Attachment };   // drafted: a stored draft names it. delivered: of a prompt from another program that the session has not accepted

// The directory of the uploads of pi's koa. The text of an imported message names them.
export const ATTACHMENTS = 'attachments';
export const isAttachmentPath = (path: string): boolean => {
  const entry = dirname(path);
  return isAbsolute(path) && isMintId(basename(entry)) && basename(dirname(entry)) === ATTACHMENTS;
};

// What a prompt carries of its prepared files.
export const inputFiles = ({ images, files }: { images: ImageContent[]; files: Attachment[] }): { images: ImageContent[]; attachments?: JsonValue } =>
  ({ images, ...(files.length ? { attachments: JSON.parse(JSON.stringify(files)) } : {}) });

const fileName = (given: string | undefined, fallback: string): string => {
  const name = given?.replace(/[\/\\\p{Cc}]/gu, '_');
  return !name || name === '.' || name === '..' ? fallback : name;
};

async function write(path: string, source: (options?: { signal: AbortSignal }) => AsyncGenerator<Uint8Array>, signal: AbortSignal) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  await pipeline(source, createWriteStream(path, { mode: 0o600, flags: 'wx' }), { signal });
}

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
  const here = (entry: Entry) => dirname(dirname(data(entry).path)) === dir();
  return {
    async add(upload: Upload, request: AbortSignal): Promise<Attachment> {
      const signal = AbortSignal.any([request, lifetime.signal]);
      signal.throwIfAborted();
      if (upload.size > ATTACHMENT_LIMITS.fileBytes) throw new FileError('too_large');
      const pending = [...entries.values()].filter(entry => entry.type === 'uploading' || entry.type === 'ready' || entry.type === 'drafted' && here(entry));
      if (pending.length >= ATTACHMENT_LIMITS.files) throw Error('too many');
      if (pending.reduce((total, item) => total + data(item).size, upload.size) > ATTACHMENT_LIMITS.pendingBytes) throw Error('over ' + ATTACHMENT_LIMITS.pendingBytes / 1048576 + ' MB pending');
      const id = mintId(), name = fileName(upload.name, 'attachment');
      const path = join(dir(), id, name);
      entries.set(id, { type: 'uploading', path, size: upload.size });
      try {
        await write(path, async function* ({ signal: reading } = { signal }) {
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
        }, signal);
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
    // The files of a prompt from another program are no part of what waits in the composer, so no limit of it, reset() or close() touches them.
    async deliver(images: readonly { name?: string; data: string }[]): Promise<{ ids: string[]; accept(): void; discard(): void }> {
      const written = new Map<string, string>();
      const drop = () => { for (const [id, path] of written) { entries.delete(id); rmSync(dirname(path), { recursive: true, force: true }); } };
      try {
        for (const image of images) {
          const bytes = Buffer.from(image.data, 'base64'), found = imageInfo(bytes), extension = found && imageExtensions[found.mimeType];
          if (!extension) throw Error(`${image.name ?? 'The image'}: koa does not support this form of image (an animated PNG, for example)`);
          const id = mintId(), name = fileName(image.name, 'image.' + extension), path = join(dir(), id, name);
          written.set(id, path);
          await write(path, async function* () { yield bytes; }, lifetime.signal);
          const file = await openFile(path);
          try { entries.set(id, { type: 'delivered', info: info(id, { name, path }, file) }); }
          finally { await file.file.close(); }
        }
      } catch (error) { drop(); throw error; }
      const ids = [...written.keys()];
      return { ids, accept() { for (const id of ids) { const entry = entries.get(id); if (entry?.type === 'delivered') entry.type = 'queued'; } }, discard: drop };
    },
    remove(id: string): void {
      const entry = entries.get(id);
      if (!entry) throw Error('Attachment not found');
      if (entry.type === 'delivered' || entry.type === 'queued' || entry.type === 'used') throw Error('This attachment was sent');
      discard(id);
    },
    // A file that was sent before a /reload is only on the disk, and a read does not add it to the table.
    async file(id: string): Promise<File> {
      const entry = entries.get(id);
      const found = !entry ? (await this.find([id]))[0] : entry.type === 'uploading' ? undefined : entry.info;
      if (!found) throw Error('Attachment not found');
      return fileBlob(found.path, found.name);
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
    restore(files: readonly Attachment[]) { for (const file of files) { const entry = entries.get(file.id); if (entry ? entry.type === 'queued' || entry.type === 'delivered' : existsSync(file.path)) entries.set(file.id, { type: 'ready', info: file }); } },
    reset() { for (const [id, entry] of entries) if (entry.type === 'queued') entries.delete(id); },
    // Uploads of a koa before this one, which the table does not have yet.
    async find(ids: readonly string[]): Promise<Attachment[]> {
      const found: Attachment[] = [];
      for (const id of ids) {
        if (entries.has(id) || !isMintId(id)) continue;
        const [name, ...others] = await readdir(join(dir(), id)).catch(() => []);
        if (name === undefined || others.length) continue;
        const path = join(dir(), id, name), file = await openFile(path).catch(() => undefined);
        if (!file) continue;
        await file.file.close();
        found.push(info(id, { name, path }, file));
      }
      return found;
    },
    // sent: what the session names, from the time of the oldest of these uploads on.
    async adopt(files: readonly Attachment[], sent: (since: number) => Promise<{ queued: Set<string>; used: Set<string> }>) {
      const added = files.filter(({ id }) => !entries.has(id));
      if (!added.length) return;
      const { queued, used } = await sent(Math.min(...added.map(({ path }) => statSync(dirname(path), { throwIfNoEntry: false })?.mtimeMs ?? 0)));
      for (const file of added) if (!entries.has(file.id)) entries.set(file.id, { type: used.has(file.id) ? 'used' : queued.has(file.id) ? 'queued' : 'ready', info: file });
    },
    // A file that came during /new is in the directory of the session before.
    take(ids: readonly string[]): Attachment[] {
      return ids.flatMap(id => {
        const entry = entries.get(id);
        if (!entry || entry.type === 'uploading') return [];
        if (!here(entry)) {
          const path = join(dir(), id, basename(entry.info.path));
          mkdirSync(dir(), { recursive: true, mode: 0o700 });
          renameSync(dirname(entry.info.path), dirname(path));
          entry.info = { ...entry.info, path };
        }
        return [entry.info];
      });
    },
    // Gives the files that no draft named before. prepare() can hold an entry, so it stays the same object.
    drafted(files: readonly Attachment[]): Attachment[] {
      return files.filter(({ id }) => { const entry = entries.get(id); if (entry?.type !== 'ready') return false; entry.type = 'drafted'; return true; });
    },
    undrafted(files: readonly Attachment[]) { for (const { id } of files) { const entry = entries.get(id); if (entry?.type === 'drafted') entry.type = 'ready'; } },
    close() {
      lifetime.abort();
      for (const [id, entry] of entries) if (entry.type === 'ready') discard(id);
    },
  };
}
