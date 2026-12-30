import type { SourceMap } from "node:module";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** Also checked by dashboard-host.ts and ko_app_broker/src/services.rs: report-cases.json. */
export const errorBytes = 1024;
export const stackBytes = 4096;
export const stackLines = 20;
const controls = /[\p{Cc}\p{Cf}]/gu;

export type ErrorText = { error: string; stack?: string };
export type Source = {
  root: string;
  secrets: Iterable<string>;
  /** The bundle of the service, to map the positions of its frames to the source files. */
  bundle?: { script: string; map: SourceMap };
};

export function cut(text: string, bytes: number): string {
  // A decoder which streams keeps an incomplete character back.
  return new TextDecoder().decode(Buffer.from(text).subarray(0, bytes), { stream: true });
}

export function redact(text: string, secrets: Iterable<string>): string {
  let result = text;
  for (const secret of secrets) result = result.replaceAll(secret, "[redacted]");
  return result;
}

export function mapped(stack: string, root: string, { script, map }: NonNullable<Source["bundle"]>): string {
  const frame = new RegExp(`${script.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:(\\d+):(\\d+)`, "g");
  return stack.replace(frame, (found, line, column) => {
    const entry = map.findEntry(Number(line) - 1, Number(column) - 1);
    if (!("originalSource" in entry)) return found;
    const file = resolve(root, entry.originalSource);
    const tail = relative(root, file);
    const shown = isAbsolute(tail) || tail === ".." || tail.startsWith(`..${sep}`) ? file : tail;
    return `${shown}:${entry.originalLine + 1}:${entry.originalColumn + 1}`;
  });
}

/** Service code made the value: each read can throw. */
export function errorText(error: unknown, { root, secrets, bundle }: Source, prefix = ""): ErrorText {
  let message = "Service failed.";
  let stack = "";
  try {
    const detail = error && typeof error === "object" ? (error as { message?: unknown }).message : error;
    if (typeof detail === "string" && detail) message = detail;
  } catch {}
  try {
    const value = (error as { stack?: unknown }).stack;
    if (typeof value === "string") stack = bundle ? mapped(value, root, bundle) : value;
  } catch {}
  const line = redact((prefix + message).toWellFormed(), secrets).replace(controls, " ");
  const lines = redact(stack.toWellFormed(), secrets).split("\n").slice(0, stackLines);
  const text = cut(lines.map(part => part.replace(controls, " ")).join("\n"), stackBytes);
  return { error: cut(line, errorBytes), ...(text && { stack: text }) };
}
