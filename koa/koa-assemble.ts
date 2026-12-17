import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { MetricsMode } from "./koa-records.ts";

export type PageSource = { document: string; style: string; script: string; hash: string };

async function bundlePage(location: URL): Promise<PageSource> {
  const { build } = await import("esbuild");
  const dir = fileURLToPath(new URL("page/", location));
  const result = await build({ entryPoints: [dir + "page.ts", dir + "page.css"], bundle: true, format: "esm", platform: "browser", target: "safari26", write: false, outdir: dir, logLevel: "silent" });
  const output = (extension: string) => result.outputFiles.find(file => file.path.endsWith(extension))?.text ?? "";
  const document = await readFile(dir + "page.html", "utf8"), style = output(".css"), script = output(".js");
  const hash = createHash("sha256");
  for (const part of [document, style, script]) hash.update(String(Buffer.byteLength(part)) + ":").update(part);
  return { document, style, script, hash: hash.digest("hex") };
}

export async function readPage(location: URL): Promise<PageSource> {
  if (existsSync(new URL("page/page.ts", location))) return bundlePage(location);
  const read = async (): Promise<PageSource> => {
    const bytes = await Promise.all(["page.html", "page.css", "page.js"].map(name => readFile(new URL(name, location))));
    const hash = createHash("sha256");
    for (const part of bytes) hash.update(String(part.length) + ":").update(part);
    const [document = "", style = "", script = ""] = bytes.map(part => part.toString("utf8"));
    return { document, style, script, hash: hash.digest("hex") };
  };
  const first = await read(), second = await read();
  if (first.hash !== second.hash) throw new Error("the page changed during the read");
  return second;
}

export function assemblePage({ document, style, script }: PageSource, instance: string, metrics?: MetricsMode, uploads = instance): string {
  const meta = `<meta name="koa-instance" content="${instance}"><meta name="koa-uploads" content="${uploads}">${metrics ? `<meta name="koa-metrics" content="${metrics}">` : ""}`;
  return document.replace("<head>", () => `<head>${meta}`).replace("<!-- style -->", () => `<style>${style}</style>`).replace("<!-- script -->", () => `<script type="module">${script.replace(/<\/script/gi, "<\\/script")}</script>`);
}
