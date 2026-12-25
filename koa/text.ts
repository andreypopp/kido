import { randomBytes } from "node:crypto";

export const isString = (value: unknown): value is string => typeof value === "string";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export const str = (value: unknown): string => typeof value === "string" ? value : "";

export const mintId = (): string => randomBytes(16).toString("base64url");
export const isMintId = (text: string): boolean => /^[\w-]{22}$/.test(text);

export const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function contentText(value: Content, separator = "\n"): string {
  return typeof value === "string" ? value : value.flatMap((block) => block.type === "text" ? [block.text ?? ""] : []).join(separator);
}

export function utf8Suffix(text: string, max: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return text;
  let start = bytes.length - max;
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
}

export type Content = string | readonly ({ type: "text" | "thinking" | "toolCall"; text?: string } | { type: "image"; data: string; mimeType: string })[];
