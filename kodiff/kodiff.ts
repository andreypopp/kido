import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { webview } from "../webview/index.ts";
import files from "./testdata/files.json" with { type: "json" };

if (process.argv.includes("--help")) {
  process.stdout.write("Usage: kodiff [--browser]\n");
  process.exit(0);
}
const root = new URL(".", import.meta.url);
const checkout = import.meta.url.endsWith(".ts");
const assets = checkout ? await (await import(new URL("bundle.ts", root).href)).pageBundle() : undefined;
const html = await readFile(new URL(checkout ? "page/page.html" : "page.html", root), "utf8");
const script = assets ? assets.outputFiles.find((file: { path: string }) => file.path.endsWith("page.js")).text : await readFile(new URL("page.js", root), "utf8");
const style = assets ? assets.outputFiles.find((file: { path: string }) => file.path.endsWith("page.css")).text : await readFile(new URL("page.css", root), "utf8");
const document = `${html}<style>${style}</style><script type="module">${script.replaceAll("</script", "<\\/script")}</script>`;
const patch = await readFile(new URL(checkout ? "testdata/fixture.patch" : "fixture.patch", root), "utf8");
const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://kodiff");
  if (request.method === "GET" && url.pathname === "/") {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(document);
  } else if (request.method === "GET" && url.pathname === "/patch") {
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    response.end(patch);
  } else if (request.method === "GET" && url.pathname === "/file") {
    const entry = url.searchParams.get("entry");
    const file = entry !== null && /^\d+$/.test(entry) ? files[Number(entry)] : undefined;
    if (!file || file.type === "binary") { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ old: file.old, new: file.new }));
  } else if (request.method === "POST" && url.pathname === "/quit") {
    response.writeHead(204); response.end(); void quit();
  } else { response.writeHead(404); response.end(); }
});
const view = await webview(server, { target: process.argv.includes("--browser") ? "browser" : "pane" });
if (!view) {
  process.stderr.write("kodiff: run it in a Kido pane, or pass --browser\n");
  process.exit(1);
}
async function quit(): Promise<void> { await view?.close(); process.exit(0); }
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => { void quit(); });
if (view.url) process.stdout.write(`${view.url}\n`);
if (view.supported) await view.show();
else process.stdout.write("kodiff: waiting for a client with webview support\n");
view.on("supported", supported => { if (supported && !view.shown) void view.show(); });
