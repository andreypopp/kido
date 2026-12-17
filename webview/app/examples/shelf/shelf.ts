"use server";

import { randomUUID } from "node:crypto";
import { on } from "node:events";
import { createWriteStream, openAsBlob, watch } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout } from "node:timers/promises";
import type { Upload } from "@kido/app";

const configured = process.env.SHELF_DIR;
const dir = configured || await mkdtemp(join(tmpdir(), "kido-shelf-"));
if (configured) await mkdir(dir, { recursive: true });
const validId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const imageType = /^image\/(?:png|jpeg|gif|webp|avif)$/;

async function entries() {
  return (await readdir(dir, { withFileTypes: true })).filter(entry => entry.isDirectory() && validId.test(entry.name));
}

export async function list(): Promise<{ id: string; name: string; size: number }[]> {
  const rows = await Promise.all((await entries()).map(async ({ name: id }) => {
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

function imageDir(id: string) {
  if (!validId.test(id)) throw new Error("Invalid image ID");
  return join(dir, id);
}

export async function remove(id: string): Promise<void> {
  await rm(imageDir(id), { recursive: true, force: true });
}

export async function* changes(signal?: AbortSignal): AsyncGenerator<{ count: number }> {
  const watcher = watch(dir, { signal });
  const events = on(watcher, "change", { signal, close: ["close"] });
  try {
    yield { count: (await entries()).length };
    for await (const [, name] of events) {
      if (name === null || validId.test(name)) yield { count: (await entries()).length };
    }
  } finally {
    watcher.close();
    await events.return?.();
  }
}

export async function add(file: Upload, signal?: AbortSignal): Promise<{ id: string }> {
  if (!imageType.test(file.type)) throw new Error("Choose a PNG, JPEG, GIF, WebP or AVIF image");
  const id = randomUUID();
  const staging = join(dir, `.${id}`);
  await mkdir(staging);
  try {
    await pipeline(file.stream(), async function* (chunks) {
      for await (const chunk of chunks) {
        await setTimeout(120, undefined, { signal });
        yield chunk;
      }
    }, createWriteStream(join(staging, "image")), { signal });
    await writeFile(join(staging, "file.json"), JSON.stringify({ name: file.name || "Image", type: file.type }), { signal });
    signal?.throwIfAborted();
    await rename(staging, imageDir(id));
    return { id };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function image(id: string): Promise<Blob> {
  const folder = imageDir(id);
  const { type } = JSON.parse(await readFile(join(folder, "file.json"), "utf8"));
  return openAsBlob(join(folder, "image"), { type });
}
