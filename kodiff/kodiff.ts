import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse, type IncomingMessage } from "node:http";
import { initial, markSent } from "./review.ts";
import { editorOpener, editorRequest, fileOpenRequest, reviewPut, sendRequest } from "./records.ts";
import { agents } from "./agents.ts";
import { draftEditor, fileEditor } from "./editor.ts";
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
const worker = assets ? assets.outputFiles.find((file: { path: string }) => file.path.endsWith("worker.js")).text : await readFile(new URL("worker.js", root), "utf8");
const document = `${html}<style>${style}</style><script type="module">${script.replaceAll("</script", "<\\/script")}</script>`;
const pane = process.env.KO_PANE;
const editorAccess = pane && /^pane_[a-z0-9]+$/i.test(pane) && !process.env.KO_RUNTIME ? { pane, run: randomUUID() } : undefined;
const agent = agents(pane, editorAccess?.pane);
const files = fileEditor(agent);
let sending = false;
let review = initial, revision = 0;
const subscribers = new Set<ServerResponse>();
const editorEvent = "event: editor\ndata: {}\n\n";
const editor = draftEditor(agent, editorAccess?.pane, process.cwd(), () => {
  for (const response of subscribers) response.write(editorEvent);
});
function broadcast() { for (const response of subscribers) response.write(`event: review\ndata: ${revision}\n\n`); }
async function json(request: IncomingMessage, limit: number): Promise<unknown> {
  try {
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const chunk of request) { bytes += chunk.length; if (bytes > limit) return; chunks.push(chunk); }
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch { return; }
}
const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://kodiff");
  if (request.method === "GET" && url.pathname === "/") {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(document);
  } else if (request.method === "GET" && url.pathname === "/worker.js") {
    response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
    response.end(worker);
  } else if (request.method === "GET" && url.pathname === "/state") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ input: data.input, review, revision, editor: editorAccess }));
  } else if (request.method === "GET" && url.pathname === "/events") {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    response.flushHeaders();
    subscribers.add(response);
    response.write(`event: review\ndata: ${revision}\n\n` + editorEvent);
    response.on("close", () => subscribers.delete(response));
  } else if (request.method === "PUT" && url.pathname === "/review") {
    const body = reviewPut(await json(request, 1024 * 1024));
    if (!body) { response.writeHead(400); response.end(); return; }
    const stale = body.revision !== revision;
    if (!stale) { review = body.review; revision += 1; }
    response.writeHead(stale ? 409 : 200, { "content-type": "application/json" });
    response.end(JSON.stringify(stale ? { revision, review } : { revision }));
    broadcast();
  } else if (url.pathname === "/editor" && editorAccess) {
    if (request.method === "POST") {
      const body = editorRequest(await json(request, 1024 * 1024));
      if (!body) { response.writeHead(400); response.end(); return; }
      const result = await editor.open(body.opener, body.text);
      response.writeHead(result.type === "busy" ? 409 : 200, { "content-type": "application/json" });
      response.end(JSON.stringify(result));
    } else {
      const opener = url.searchParams.get("opener");
      if (!editorOpener(opener)) { response.writeHead(400); response.end(); return; }
      if (request.method === "GET") {
        const result = editor.status(opener);
        response.writeHead(result.type === "busy" ? 409 : 200, { "content-type": "application/json" });
        response.end(JSON.stringify(result));
      } else {
        response.writeHead(request.method === "DELETE" ? editor.acknowledge(opener) ? 204 : 409 : 405);
        response.end();
      }
    }
  } else if (request.method === "GET" && url.pathname === "/agents") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(await agent.list()));
  } else if (request.method === "POST" && url.pathname === "/send") {
    const body = sendRequest(await json(request, 2 * 1024 * 1024));
    if (!body) { response.writeHead(400); response.end(); return; }
    response.setHeader("content-type", "application/json");
    if (body.revision !== revision) { response.writeHead(409); response.end(JSON.stringify({ revision, review })); return; }
    if (sending) { response.end(JSON.stringify({ type: "refused", message: "A send is already pending." })); return; }
    const ids = new Set(body.comments);
    const snapshot = review.comments.filter(comment => ids.has(comment.id) && !comment.sent).map(({ id, text }) => ({ id, text }));
    if (snapshot.length !== body.comments.length) { response.writeHead(400); response.end(); return; }
    sending = true;
    try {
      const result = await agent.send(body.target, body.text);
      if (result.type === "sent") {
        review = markSent(review, snapshot, { at: result.at, target: body.target, title: result.title }); revision += 1; broadcast();
        response.end(JSON.stringify({ type: "sent", at: result.at, revision }));
      } else response.end(JSON.stringify(result));
    } finally { sending = false; }
  } else if (request.method === "GET" && url.pathname === "/patch") {
    if (data.input.type === "failed") { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    response.end(data.patch);
  } else if (request.method === "POST" && url.pathname === "/file/open") {
    const body = fileOpenRequest(await json(request, 1024));
    if (!body) { response.writeHead(400); response.end(); return; }
    const source = data.input.type === "diff" && data.input.source.type === "git" ? data.input.source : undefined;
    const entry = source?.entries[body.entry];
    if (!source || !entry || !editorAccess) { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(await files.open(source.directory, entry.path, body.line)));
  } else if (request.method === "GET" && url.pathname === "/file/preview") {
    const token = url.searchParams.get("token");
    const file = token ? await files.preview(token) : undefined;
    if (!file) { response.writeHead(404); response.end(); return; }
    const name = encodeURIComponent(file.name).replace(/[!'()*]/g, char => "%" + char.charCodeAt(0).toString(16));
    response.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": `inline; filename*=UTF-8''${name}` });
    response.end(file.bytes);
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
async function quit(): Promise<void> { closing = true; for (const response of subscribers) response.end(); subscribers.clear(); await editor.cancel(); await view?.close(); process.exit(0); }
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => { void quit(); });
if (view.url) process.stdout.write(`${view.url}\n`);
if (view.supported) await view.show().catch(error => { if (!closing) throw error; });
else process.stdout.write("kodiff: waiting for a client with webview support\n");
view.on("supported", supported => { if (supported && !view.shown) void view.show().catch(error => { if (!closing) throw error; }); });
