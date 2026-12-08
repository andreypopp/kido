import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { webview } from "../webview/index.ts";
import { readGit, contents, type GitInput } from "./git.ts";
import type { Input } from "./records.ts";

const usage = "Usage: kodiff [--browser] [RANGE] [-- PATH...]\n";
let browser = false, range: string | undefined, paths: string[] = [];
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--") { paths = args.slice(i + 1); break; }
  if (arg === "--help") { process.stdout.write(usage); process.exit(0); }
  if (arg === "--browser" && !browser) { browser = true; continue; }
  if (arg.startsWith("-") || range !== undefined) { process.stderr.write(usage); process.exit(124); }
  range = arg;
}
let data: GitInput;
if (range !== undefined || process.stdin.isTTY) data = await readGit(process.cwd(), range, paths);
else {
  if (paths.length) { process.stderr.write(usage); process.exit(124); }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) { bytes += chunk.length; if (bytes <= 64 * 1024 * 1024) chunks.push(chunk); else chunks.length = 0; }
  const patch = bytes <= 64 * 1024 * 1024 ? Buffer.concat(chunks).toString() : undefined;
  const input: Input = bytes > 64 * 1024 * 1024
    ? { type: "failed", label: "patch from stdin", failure: { type: "too_large", bytes } }
    : bytes === 0 ? { type: "failed", label: "patch from stdin", failure: { type: "empty" } }
    : !/^diff --git |^--- .+\r?\n\+\+\+ /m.test(patch ?? "") ? { type: "failed", label: "patch from stdin", failure: { type: "not_a_patch", message: "No file header in patch" } }
    : { type: "diff", source: { type: "stdin" } };
  data = { input, patch, files: [] };
}
const root = new URL(".", import.meta.url);
const checkout = import.meta.url.endsWith(".ts");
const assets = checkout ? await (await import(new URL("bundle.ts", root).href)).pageBundle() : undefined;
const html = await readFile(new URL(checkout ? "page/page.html" : "page.html", root), "utf8");
const script = assets ? assets.outputFiles.find((file: { path: string }) => file.path.endsWith("page.js")).text : await readFile(new URL("page.js", root), "utf8");
const style = assets ? assets.outputFiles.find((file: { path: string }) => file.path.endsWith("page.css")).text : await readFile(new URL("page.css", root), "utf8");
const document = `${html}<style>${style}</style><script type="module">${script.replaceAll("</script", "<\\/script")}</script>`;
const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://kodiff");
  if (request.method === "GET" && url.pathname === "/") {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(document);
  } else if (request.method === "GET" && url.pathname === "/state") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ input: data.input }));
  } else if (request.method === "GET" && url.pathname === "/patch") {
    if (data.input.type === "failed") { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    response.end(data.patch);
  } else if (request.method === "GET" && url.pathname === "/file") {
    const entry = url.searchParams.get("entry");
    const file = entry !== null && /^\d+$/.test(entry) && Number.isSafeInteger(Number(entry)) ? await contents(data, Number(entry)) : undefined;
    if (!file) { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(file));
  } else if (request.method === "POST" && url.pathname === "/quit") {
    response.writeHead(204); response.end(); void quit();
  } else { response.writeHead(404); response.end(); }
});
const view = await webview(server, { target: browser ? "browser" : "pane" });
if (!view) {
  process.stderr.write("kodiff: run it in a Kido pane, or pass --browser\n");
  process.exit(1);
}
let closing = false;
async function quit(): Promise<void> { closing = true; await view?.close(); process.exit(0); }
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => { void quit(); });
if (view.url) process.stdout.write(`${view.url}\n`);
if (view.supported) await view.show().catch(error => { if (!closing) throw error; });
else process.stdout.write("kodiff: waiting for a client with webview support\n");
view.on("supported", supported => { if (supported && !view.shown) void view.show().catch(error => { if (!closing) throw error; }); });
