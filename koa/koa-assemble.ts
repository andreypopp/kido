import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { MetricsMode } from "./koa-records.ts";
import { documentHash, inlineDocument } from "../webview/document.ts";

export type PageSource = { document: string; style: string; script: string; hash: string };
export const APP_BUILD = 'koa-u1';

export async function pageOptions(location: URL) {
  const [{ appPlugin }, typescript] = await Promise.all([import('../webview/app/build.ts'), import('typescript/unstable/sync')]);
  const root = fileURLToPath(new URL('./', location));
  return {
    absWorkingDir: root, entryPoints: ['page/page.ts', 'page/page.css'], bundle: true, format: 'esm', platform: 'browser', target: 'safari26',
    jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    alias: { react: '../webview/ui/node_modules/react', 'react-dom': '../webview/ui/node_modules/react-dom' },
    plugins: [appPlugin({ root, build: APP_BUILD, typescript, tsconfig: fileURLToPath(new URL('tsconfig.json', location)) })],
  } satisfies import('esbuild').BuildOptions;
}

async function bundlePage(location: URL): Promise<PageSource> {
  const { build } = await import("esbuild");
  const dir = fileURLToPath(new URL("page/", location));
  const result = await build({ ...await pageOptions(location), write: false, outdir: dir, logLevel: "silent" });
  const output = (extension: string) => result.outputFiles.find(file => file.path.endsWith(extension))?.text ?? "";
  const document = await readFile(dir + "page.html", "utf8"), style = output(".css"), script = output(".js");
  return { document, style, script, hash: documentHash([document, style, script]) };
}

export async function readPage(location: URL): Promise<PageSource> {
  if (existsSync(new URL("page/page.ts", location))) return bundlePage(location);
  const read = async (): Promise<PageSource> => {
    const bytes = await Promise.all(["page.html", "page.css", "page.js"].map(name => readFile(new URL(name, location))));
    const [document = "", style = "", script = ""] = bytes.map(part => part.toString("utf8"));
    return { document, style, script, hash: documentHash(bytes) };
  };
  const first = await read(), second = await read();
  if (first.hash !== second.hash) throw new Error("the page changed during the read");
  return second;
}

export function assemblePage({ document, style, script }: PageSource, instance: string, metrics?: MetricsMode, transport?: 'rpc'): string {
  const meta = `<meta name="koa-instance" content="${instance}">${metrics ? `<meta name="koa-metrics" content="${metrics}">` : ""}${transport ? `<meta name="koa-feed" content="${transport}">` : ""}`;
  return inlineDocument(document.replace("<head>", () => `<head>${meta}`), style, script);
}
