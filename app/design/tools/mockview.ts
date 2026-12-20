#!/usr/bin/env node
// Shows one mockup file in a Kido page pane. The shown file is the path
// in SHOW_FILE; write a new path there to switch. The page loads again
// when a file in the mockup's directory changes.
import { createServer, type ServerResponse } from "node:http";
import { readFile, readdir, stat } from "node:fs/promises";
import { existsSync, mkdirSync, readFileSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { homedir } from "node:os";
// The installed SDK: this worktree's copy can be older than the running ko.
import { webview } from "/Users/andrepopp/.local/share/koa/webview/index.ts";

const showFile = join(homedir(), ".cache", "mockview", "show");
const roots = [join(homedir(), "Workspace") + "/", "/tmp/", "/private/tmp/"];
const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".svg": "image/svg+xml", ".webp": "image/webp", ".woff2": "font/woff2" };

mkdirSync(dirname(showFile), { recursive: true });
if (process.argv[2] && !process.argv[2].startsWith("--")) writeFileSync(showFile, process.argv[2]);
if (!existsSync(showFile)) writeFileSync(showFile, "");
const current = () => readFileSync(showFile, "utf8").trim();

const indexRoots = [join(homedir(), "Workspace/kido-design/app/design"), join(homedir(), "Workspace/kido-ios-native/app/design")];
const escape = (text: string) => text.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
const index = async () => {
  let body = "";
  for (const root of indexRoots) {
    const names = (await readdir(root, { recursive: true }).catch(() => [])).filter(name => name.endsWith(".html") && !name.includes("node_modules"));
    const files = await Promise.all(names.map(async name => ({ name, time: (await stat(join(root, name))).mtimeMs })));
    const groups = new Map<string, typeof files>();
    for (const file of files) { const dir = dirname(file.name); groups.set(dir, [...groups.get(dir) ?? [], file]); }
    const newest = (list: typeof files) => Math.max(...list.map(file => file.time));
    body += `<h1>${escape(root.replace(homedir(), "~"))}</h1>`;
    for (const [dir, list] of [...groups].sort((a, b) => newest(b[1]) - newest(a[1]))) {
      body += `<h2>${escape(dir)}</h2>` + list.sort((a, b) => b.time - a.time).map(file => `<a href="#" data-path="${escape(join(root, file.name))}"><span>${escape(file.name.slice(dir === "." ? 0 : dir.length + 1))}</span><time>${new Date(file.time).toISOString().slice(0, 16).replace("T", " ")}</time></a>`).join("");
    }
  }
  return `<!doctype html><meta charset="utf-8"><title>Mockups</title><style>
body{margin:0;padding:56px 24px 40px;font:13px/20px -apple-system,sans-serif;color:#333;background:#fff;max-width:640px}
h1{margin:24px 0 4px;font:600 15px/22px -apple-system,sans-serif}h1:first-child{margin-top:0}
h2{margin:16px 0 2px;font:600 11px/18px -apple-system,sans-serif;color:#888}
a{display:flex;gap:12px;height:24px;line-height:24px;color:#06c;text-decoration:none;white-space:nowrap}a:hover span{text-decoration:underline}
a span{flex:1;overflow:hidden;text-overflow:ellipsis}time{color:#999;font-size:11px;font-variant-numeric:tabular-nums}
html.dark,html.dark body{background:#171717;color:#c9c9c9}html.dark a{color:#6ea8e6}
</style>${body}<script>if (location.hash === "#dark") document.documentElement.className = "dark";document.addEventListener("click", event => { const a = event.target.closest("a[data-path]"); if (a) { event.preventDefault(); fetch("/show?path=" + encodeURIComponent(a.dataset.path)); } });</script>`;
};

const clients = new Set<ServerResponse>();
let version = 0, target = current();
const message = () => `event: show\ndata: ${JSON.stringify({ target, version })}\n\n`;
const send = () => { for (const client of clients) client.write(message()); };
let dirWatch: FSWatcher | undefined, timer: ReturnType<typeof setTimeout> | undefined;
const watchDir = () => {
  dirWatch?.close();
  const file = target.replace(/#.*$/, "");
  dirWatch = file.startsWith("/") && existsSync(dirname(file)) ? watch(dirname(file), () => { clearTimeout(timer); timer = setTimeout(() => { version++; send(); }, 150); }) : undefined;
};
watchDir();
watch(dirname(showFile), () => {
  const next = current();
  if (next === target) return;
  const moved = next.replace(/#.*$/, "") !== target.replace(/#.*$/, "");
  target = next;
  if (moved) watchDir();
  send();
});

const inject = `<div id="mockview-pill" style="position:fixed;left:10px;top:10px;z-index:2147483647;display:flex;gap:16px;padding:6px 14px;border-radius:16px;background:rgba(40,40,40,.9);font:600 14px/20px -apple-system,sans-serif">
<a href="#" data-mv="index" style="color:#fff;text-decoration:none">index</a><a href="#" data-mv="dark" id="mockview-theme" style="color:#fff;text-decoration:none">dark</a></div>
<script>(() => {
  const here = () => location.pathname + location.hash;
  const want = target => { const [file, hash] = target.split("#"); return (file === "index" ? "/index" : file ? "/file" + encodeURI(file) : "/") + (hash ? "#" + hash : ""); };
  const key = "mockview-y:" + location.pathname;
  addEventListener("pagehide", () => sessionStorage.setItem(key, String(scrollY)));
  addEventListener("load", () => scrollTo(0, Number(sessionStorage.getItem(key) ?? 0)));
  let loaded, shown = "";
  new EventSource("/events").addEventListener("show", event => {
    const state = JSON.parse(event.data);
    shown = state.target;
    document.getElementById("mockview-theme").textContent = shown.includes("#") ? "light" : "dark";
    if (loaded === undefined) loaded = state.version;
    const next = want(shown), moved = next !== here();
    if (!moved && state.version === loaded) return;
    const now = Date.now(), last = Number(sessionStorage.getItem("mockview-nav") ?? 0);
    if (moved && now - last < 400) return;
    sessionStorage.setItem("mockview-nav", String(now));
    if (moved && next.split("#")[0] !== location.pathname) { location.href = next; return; }
    if (moved) location.hash = next.split("#")[1] ?? "";
    location.reload();
  });
  document.getElementById("mockview-pill").addEventListener("click", event => {
    const kind = event.target.dataset && event.target.dataset.mv;
    if (!kind) return;
    event.preventDefault();
    fetch("/show?path=" + encodeURIComponent(kind === "index" ? "index" : shown.includes("#") ? shown.split("#")[0] : shown + "#dark"));
  });
})();</script>`;
const html = (response: ServerResponse, body: string) => { response.writeHead(200, { "content-type": types[".html"], "cache-control": "no-store" }); response.end(body + inject); };

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://mockview");
  if (url.pathname === "/") { html(response, `<!doctype html><meta charset="utf-8"><title>Mockups</title><p style="font:13px -apple-system,sans-serif;padding:24px">No mockup is shown.</p>`); return; }
  if (url.pathname === "/events") {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    clients.add(response);
    request.on("close", () => clients.delete(response));
    response.write(message());
    return;
  }
  if (url.pathname === "/index") { html(response, await index()); return; }
  if (url.pathname === "/show") { writeFileSync(showFile, url.searchParams.get("path") ?? ""); response.writeHead(204); response.end(); return; }
  const file = resolve(decodeURIComponent(url.pathname.replace(/^\/file/, "")));
  try {
    if (!url.pathname.startsWith("/file/") || !roots.some(root => file.startsWith(root)) || !(await stat(file)).isFile()) throw new Error("refused");
    if (extname(file).toLowerCase() === ".html") { html(response, await readFile(file, "utf8")); return; }
    response.writeHead(200, { "content-type": types[extname(file).toLowerCase()] ?? "application/octet-stream", "cache-control": "no-store" });
    response.end(await readFile(file));
  } catch {
    response.writeHead(404, { "content-type": types[".html"] });
    response.end(`<!doctype html><meta charset="utf-8"><p style="font:13px -apple-system,sans-serif;padding:56px 24px">Not found: ${escape(file)}</p>` + inject);
  }
});

// Links in an agent's messages: http://127.0.0.1:8775/open?path=/abs/file.html[%23dark]
if (!process.argv.includes("--no-open")) createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://mockview");
  if (url.pathname === "/open" && url.searchParams.get("path")) writeFileSync(showFile, url.searchParams.get("path") ?? "");
  response.writeHead(204);
  response.end();
}).on("error", error => process.stderr.write(`mockview: links are off: ${error.message}\n`)).listen(8775, "127.0.0.1");

const view = await webview(server, { target: process.argv.includes("--browser") ? "browser" : "pane" });
if (!view) { process.stderr.write("mockview: run it in a Kido pane, or pass --browser\n"); process.exit(1); }
const quit = () => { void view.close().then(() => process.exit(0)); };
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, quit);
view.on("end", quit);
if (view.url) process.stdout.write(view.url + "\n");
if (process.argv.includes("--no-open")) { setTimeout(() => process.exit(0), 15000); await new Promise(() => {}); }
if (view.supported) await view.show();
view.on("supported", supported => { if (supported && !view.shown) void view.show(); });
