import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pollUntil } from "./koa-agent-fixture.ts";
import { realFixture, realPi } from "./koa-program-fixture.ts";

import { share } from './koa-build-fixture.ts';

const koa = join(share, 'server.js');

test("--help prints usage without starting pi or a webview", async () => {
  const child = spawn(process.execPath, [koa, "--help", "--pi", "/does-not-exist"], { env: { PATH: "" }, stdio: "pipe" });
  let stdout = "", stderr = "";
  child.stdout.on("data", bytes => { stdout += bytes; });
  child.stderr.on("data", bytes => { stderr += bytes; });
  const [code] = await once(child, "close");
  assert.equal(code, 0, stderr);
  assert.equal(stderr, "");
  assert.match(stdout, /Usage: koa/);
});

test("resume requires a terminal before starting a webview", async t => {
  const child = spawn(process.execPath, [koa, "--browser", "--resume", "--pi", realPi], { stdio: "pipe" });
  t.after(() => { if (child.exitCode === null) child.kill("SIGTERM"); });
  let stderr = ""; child.stderr.on("data", bytes => { stderr += bytes; });
  const [code] = await once(child, "close");
  assert.equal(code, 1);
  assert.match(stderr, /resume requires a terminal/);
  assert.doesNotMatch(stderr, /koa: http:/);
});

test("startup messages run separately after readiness without a page connection", async t => {
  const app = await realFixture(t, { replies: [{ text: "one" }, { text: "two" }], args: ["--", "first", "--help"] });
  await pollUntil(() => app.provider.requests.length === 2, 10000, "both startup prompts");
  const users = app.provider.requests.map(request => JSON.stringify(request.body.messages.filter(message => message.role === "user").at(-1)?.content));
  assert.match(users[0] ?? "", /first/);
  assert.match(users[1] ?? "", /--help/);
});

test("quit emits the session shutdown once and exits 0", async t => {
  const dir = await mkdtemp(join(tmpdir(), "koa-quit-log-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "log");
  const app = await realFixture(t, { replies: [], extensions: { "shutdown.ts": `import { appendFileSync } from "node:fs"; export default function (pi) { pi.on("session_shutdown", (event) => { appendFileSync(${JSON.stringify(log)}, event.reason + "\\n"); }); }\n` } });
  const quit = async () => {
    const response = await app.callUnacknowledged('quit');
    assert.equal(response.status, 200);
    const { token } = await response.json();
    assert.match(token, /^[0-9a-f-]{36}$/);
    return token;
  };
  const stale = await quit();
  const token = await quit();
  assert.notEqual(stale, token);
  for (const wrong of ['wrong', stale]) {
    assert.equal((await app.call('leave', { token: wrong })).status, 200);
    assert.equal((await app.call('models')).status, 200);
  }
  assert.equal((await app.call('leave', { token })).status, 200);
  assert.equal((await app.close)[0], 0);
  assert.equal(await readFile(log, 'utf8'), 'quit\n');
});

test('quit stops at the receipt deadline when no leave arrives', { timeout: 5000 }, async t => {
  const app = await realFixture(t, { replies: [] });
  assert.equal((await app.call('leave', { token: 'no pending stop' })).status, 200);
  const quit = await app.callUnacknowledged('quit');
  assert.equal(quit.status, 200);
  assert.match((await quit.json()).token, /^[0-9a-f-]{36}$/);
  assert.equal((await app.call('models')).status, 200);
  assert.equal((await app.close)[0], 0);
});

