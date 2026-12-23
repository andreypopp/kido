import { constants, openAsBlob, readFileSync } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { imageInfo } from './koa-image.ts';
import { ATTACHMENT_LIMITS } from './koa-records.ts';

const fileTypes: Record<string, string> = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', mp4: 'video/mp4', mov: 'video/quicktime', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', zip: 'application/zip', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };
export const fileType = (name: string): string => fileTypes[extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream';

export const read = (file: string): string | undefined => { try { return readFileSync(file, 'utf8'); } catch { return undefined; } };

export class FileError extends Error {
  constructor(kind: 'too_large' | 'unreadable', cause?: unknown) {
    super(kind === 'too_large' ? 'over ' + ATTACHMENT_LIMITS.fileBytes / 1048576 + ' MB' : 'not readable', { cause });
  }
}

export async function openFile(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => { throw new FileError('unreadable', error); });
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new FileError('unreadable');
    if (stat.size > ATTACHMENT_LIMITS.fileBytes) throw new FileError('too_large');
    const header = Buffer.alloc(Math.min(stat.size, 65536));
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    return { file, stat, image: imageInfo(header.subarray(0, bytesRead)) };
  } catch (error) { await file.close(); throw error instanceof FileError ? error : new FileError('unreadable', error); }
}

export async function fileBlob(path: string, name: string): Promise<File> {
  const { file, stat, image } = await openFile(path);
  try {
    const current = async () => {
      const entry = await lstat(path);
      if (!entry.isFile() || entry.dev !== stat.dev || entry.ino !== stat.ino || entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs || entry.ctimeMs !== stat.ctimeMs) throw new FileError('unreadable');
    };
    await current();
    const type = image?.mimeType ?? fileType(name), blob = await openAsBlob(path, { type });
    await current();
    if (blob.size !== stat.size) throw new FileError('unreadable');
    return new File([blob], basename(name), { type });
  } finally { await file.close(); }
}

export async function snapshotFile({ file, stat, image }: Awaited<ReturnType<typeof openFile>>, name: string): Promise<File> {
  const parts: Blob[] = [];
  try {
    let offset = 0;
    while (offset < stat.size) {
      const part = Buffer.alloc(Math.min(stat.size - offset, 64 * 1024));
      const { bytesRead } = await file.read(part, 0, part.length, offset);
      if (!bytesRead) break;
      offset += bytesRead;
      parts.push(new Blob([part.subarray(0, bytesRead)]));
    }
    return new File(parts, basename(name), { type: image?.mimeType ?? fileType(name) });
  } finally { await file.close(); }
}
