"use server";

import { onInit, refresh, stop, type Upload } from "ko:app";

onInit({ options: {
  fail: { type: "flag", help: "Test a mapped stack" },
  "refresh-test": { type: "flag", help: "Read refresh requests on stdin" },
} }, async args => {
  if (args.fail) setImmediate(() => { throw new Error("installed stack check"); });
  if (!args["refresh-test"]) return;
  process.stdin.on("data", async () => {
    try { process.stdout.write(JSON.stringify(await refresh()) + "\n"); }
    catch (error) { process.stdout.write(JSON.stringify(String(error)) + "\n"); }
  });
  process.stdin.once("end", () => stop("shutdown"));
});

export interface Note {
  text: string;
  tags?: string[];
  status: string | undefined;
}

const ready = await Promise.resolve("ready");

export async function read(note: Note, signal?: AbortSignal): Promise<Note> {
  signal?.throwIfAborted();
  return { text: `${ready}: ${note.text}`, status: undefined };
}

export async function nullable(value: string | null, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  return value ?? ready;
}

export async function* events(signal?: AbortSignal): AsyncGenerator<Note> {
  if (!signal?.aborted) yield { text: ready, status: undefined };
}

export async function picture(): Promise<Blob> {
  return new Blob([ready], { type: "text/plain" });
}

export async function save(source: Upload): Promise<number> {
  return source.size;
}
