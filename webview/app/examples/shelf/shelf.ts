"use server";

import { randomUUID } from "node:crypto";
import { on } from "node:events";
import { createWriteStream, openAsBlob, watch, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { onInit, onVoice, restart, type Problem, type Upload } from "ko:app";

const shelf = onInit({ take: ["SHELF_DIR"] }, async (_args, { taken: { SHELF_DIR: configured }, argv, cwd, pid, generation }) => {
  const dir = configured ? resolve(cwd, configured) : await mkdtemp(join(tmpdir(), "kido-shelf-"));
  if (configured) await mkdir(dir, { recursive: true });
  return {
    value: { dir, pid, generation },
    stop: () => { if (!configured) return rm(dir, { recursive: true, force: true }); },
    restart: () => ({ args: [...argv], env: { ...(configured && { SHELF_DIR: configured }) } }),
    fault: () => writeFileSync(join(dir, "fault"), "fault"),
  };
}, async (_args, { taken: { SHELF_DIR: configured }, cwd }) => {
  if (!configured) return [];
  const path = resolve(cwd, configured);
  const info = await stat(path).catch(() => undefined);
  return !info || info.isDirectory() ? [] : [{ path, message: "Not a directory" }];
});

onVoice({
  async *context(_location, signal) {
    for await (const _change of changes(signal)) {
      const names = (await list(signal)).map(({ name }) => name);
      yield `Images on the shelf: ${names.length}. ${names.join(", ")}`.trim();
    }
  },
  async *request(_location, text, signal) {
    const name = /^remove (.+)$/is.exec(text.trim())?.[1];
    if (!name) {
      yield { type: "say", text: "I can remove an image. Say “remove” and the name of the image." };
      return;
    }
    const matches = (await list(signal)).filter(image => image.name.toLowerCase() === name.toLowerCase());
    if (matches.length !== 1) {
      yield { type: "say", text: `Images with the name ${name}: ${matches.length}. I removed nothing.` };
      return;
    }
    const [image] = matches;
    yield { type: "note", text: `The removal of ${image.name} starts.` };
    await remove(image.id, signal);
    yield { type: "say", text: `${image.name} is removed.` };
  },
});

const validId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const imageType = /^image\/(?:png|jpeg|gif|webp|avif)$/;

async function entries(dir: string) {
  return (await readdir(dir, { withFileTypes: true })).filter(entry => entry.isDirectory() && validId.test(entry.name));
}

export async function list(signal: AbortSignal): Promise<{ id: string; name: string; size: number }[]> {
  const { dir } = shelf(signal);
  const rows = await Promise.all((await entries(dir)).map(async ({ name: id }) => {
    try {
      const folder = join(dir, id);
      const { name } = JSON.parse(await readFile(join(folder, "file.json"), "utf8"));
      const { size } = await stat(join(folder, "image"));
      return { id, name, size };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }));
  return rows.filter(row => row !== undefined).sort((a, b) => a.name.localeCompare(b.name));
}

function imageDir(dir: string, id: string) {
  if (!validId.test(id)) throw new Error("Invalid image ID");
  return join(dir, id);
}

export async function remove(id: string, signal: AbortSignal): Promise<void> {
  await rm(imageDir(shelf(signal).dir, id), { recursive: true, force: true });
}

export async function* changes(signal: AbortSignal): AsyncGenerator<{ count: number }> {
  const { dir } = shelf(signal);
  const watcher = watch(dir, { signal });
  const events = on(watcher, "change", { signal, close: ["close"] });
  try {
    yield { count: (await entries(dir)).length };
    for await (const [, name] of events) {
      if (name === null || validId.test(name)) yield { count: (await entries(dir)).length };
    }
  } finally {
    watcher.close();
    await events.return?.();
  }
}

export async function add(file: Upload, signal: AbortSignal): Promise<{ id: string }> {
  const { dir } = shelf(signal);
  if (!imageType.test(file.type)) throw new Error("Choose a PNG, JPEG, GIF, WebP or AVIF image");
  const id = randomUUID();
  const staging = join(dir, `.${id}`);
  await mkdir(staging);
  try {
    await pipeline(file.stream(), async function* (chunks) {
      for await (const chunk of chunks) {
        await delay(120, undefined, { signal });
        yield chunk;
      }
    }, createWriteStream(join(staging, "image")), { signal });
    await writeFile(join(staging, "file.json"), JSON.stringify({ name: file.name || "Image", type: file.type }), { signal });
    signal?.throwIfAborted();
    await rename(staging, imageDir(dir, id));
    return { id };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function image(id: string, signal: AbortSignal): Promise<Blob> {
  const folder = imageDir(shelf(signal).dir, id);
  const { type } = JSON.parse(await readFile(join(folder, "file.json"), "utf8"));
  return openAsBlob(join(folder, "image"), { type });
}

export async function reopen(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  restart();
}

export async function prepare(id: string, signal: AbortSignal): Promise<Problem[]> { return shelf(signal).generation.check(id); }

export async function reload(id: string, signal: AbortSignal): Promise<void> { shelf(signal).generation.prepare(id)(); }

export async function pid(signal: AbortSignal): Promise<number> { return shelf(signal).pid; }

export async function fault(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  setTimeout(() => { throw new Error("Shelf host fault"); }, 0);
}
