"use server";

import type { Upload } from "@kido/app";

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
