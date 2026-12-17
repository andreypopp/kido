import { createHash } from "node:crypto";

export function documentHash(parts: readonly (string | Uint8Array)[]): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    const size = typeof part === "string" ? Buffer.byteLength(part) : part.byteLength;
    hash.update(`${size}:`).update(part);
  }
  return hash.digest("hex");
}

export function inlineDocument(document: string, style: string, script: string): string {
  return document.replace("<!-- style -->", () => `<style>${style}</style>`)
    .replace("<!-- script -->", () => `<script type="module">${script.replace(/<\/script/gi, "<\\/script")}</script>`);
}
