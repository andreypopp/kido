#!/usr/bin/env node
import { createServer } from "node:http";
import { webview } from "../index.ts";

const page = `<!doctype html>
<meta charset="utf-8">
<title>Hello</title>
<style>html, body { height: 100%; margin: 0; } body { display: grid; place-items: center; font: 32px system-ui; }</style>
<p>Hello</p>
`;

const server = createServer((_request, response) => {
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(page);
});
const view = await webview(server, { target: process.argv.includes("--browser") ? "browser" : "pane" });
if (!view) {
  process.stderr.write("hello: run it in a Kido pane, or pass --browser\n");
  process.exit(1);
}
const quit = () => { void view.close().then(() => process.exit(0)); };
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, quit);
if (view.supported) await view.show();
view.on("supported", supported => { if (supported && !view.shown) void view.show(); });
