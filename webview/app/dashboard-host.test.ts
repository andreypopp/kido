import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { supervisor } from "./dashboard-host.ts";

const init = { type: "init", project: { type: "approved", root: "/project", device: "1", inode: "2" }, owner: "pane_1", session: "session_1" };
const body = { parent: init.owner, session: init.session, name: "Todo" };
const placement = { pane: "pane_2", window: "window_2", session: init.session };
const line = (value: unknown) => JSON.stringify(value) + "\n";

async function pair(t: TestContext, deadlines?: Parameters<typeof supervisor>[2]) {
  const dir = await mkdtemp("/tmp/ko-dash-test-");
  const path = join(dir, "s");
  const server = createServer({ allowHalfOpen: true });
  t.after(async () => { server.close(); await rm(dir, { recursive: true, force: true }); });
  server.listen(path);
  await once(server, "listening");
  const connected = once(server, "connection");
  const peer = createConnection({ path, allowHalfOpen: true });
  const [socket] = await connected;
  t.after(() => { peer.destroy(); socket.destroy(); });
  return { peer, edge: supervisor(socket, init.owner, deadlines) };
}

test("dashboard sends only one live launch and does not retry refusals", async t => {
  const { peer, edge } = await pair(t);
  peer.write(line(init).slice(0, -1));
  peer.write("\n");
  assert.deepEqual(await edge.ready, init);
  const cancelled = AbortSignal.abort();
  await assert.rejects(edge.open(body, cancelled), error => error === cancelled.reason);
  const request = once(peer, "data");
  const first = edge.open(body, new AbortController().signal);
  await assert.rejects(edge.open(body, new AbortController().signal), /Cannot open/);
  const [bytes] = await request;
  assert.equal(bytes.toString(), line({ type: "open", body }));
  peer.write(line({ type: "error", detail: "not for the browser" }));
  await assert.rejects(first, { message: "Cannot open this app." });
  const next = once(peer, "data");
  const second = edge.open(body, new AbortController().signal);
  assert.equal((await next)[0].toString(), line({ type: "open", body }));
  peer.write(line({ type: "opened", placement }));
  assert.deepEqual(await second, placement);
});

test("the checkout launcher refuses a missing or stale Node pin without using PATH", async t => {
  const dir = await mkdtemp("/tmp/ko-dash-launch-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = join(dir, "webview/app/bin");
  const assets = join(dir, "build/koapp/share/koapp-dashboard");
  const ko = join(dir, "build/ko/bin");
  const broker = join(dir, "build/koapp/bin");
  await Promise.all([app, assets, ko, broker].map(path => mkdir(path, { recursive: true })));
  const launcher = join(app, "koapp");
  await copyFile(join(import.meta.dirname, "bin/koapp"), launcher);
  const marker = "#!/bin/sh\n: > executed\n";
  for (const path of [join(ko, "ko"), join(broker, "koapp-broker"), join(dir, "node")]) {
    await writeFile(path, marker, { mode: 0o700 });
  }
  const html = join(assets, "index.html");
  const pin = join(assets, "node-path");
  await writeFile(html, "original dashboard document");
  const run = () => promisify(execFile)("/bin/sh", [launcher, "dashboard"], { cwd: dir, env: { PATH: dir }, timeout: 1000 });
  const refused = () => assert.rejects(run(), { code: 1, stderr: "koapp dashboard: run make -C webview/app dashboard in the checkout\n" });
  await refused();
  const stale = join(dir, "no-node") + "\n";
  await writeFile(pin, stale);
  await refused();
  assert.equal(await readFile(html, "utf8"), "original dashboard document");
  assert.equal(await readFile(pin, "utf8"), stale);
  await assert.rejects(readFile(join(dir, "executed")), { code: "ENOENT" });
});

test("dashboard rejects an incomplete init at EOF", async t => {
  const { peer, edge } = await pair(t);
  peer.end(line(init).slice(0, -1));
  await assert.rejects(edge.ready, /authorization ended/);
  assert.equal(edge.signal.aborted, true);
});

test("dashboard revokes a pending launch on EOF", async t => {
  const { peer, edge } = await pair(t);
  peer.write(line(init));
  await edge.ready;
  const request = once(peer, "data");
  const opened = edge.open(body, new AbortController().signal);
  await request;
  peer.end();
  await assert.rejects(opened, /authorization ended/);
  await assert.rejects(edge.open(body, new AbortController().signal), /authorization ended/);
});

test("dashboard ends a partial reply within its deadline", async t => {
  const { peer, edge } = await pair(t, { init: 1000, partial: 25, open: 1000 });
  peer.write(line(init));
  await edge.ready;
  const request = once(peer, "data");
  const opened = edge.open(body, new AbortController().signal);
  await request;
  peer.write('{"type":"opened"');
  await assert.rejects(opened, /authorization ended/);
});
