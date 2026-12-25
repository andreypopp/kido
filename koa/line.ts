export const utf8Prefix = (text: string, max: number): string => text.slice(0, new TextEncoder().encodeInto(text, new Uint8Array(Math.max(0, Math.min(max, text.length * 3)))).read);

export const replaceControlCharacters = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");

export const cleanLine = (text: string, bytes: number): string => utf8Prefix(replaceControlCharacters(text.toWellFormed()).replace(/\s+/g, " ").trim(), bytes);
