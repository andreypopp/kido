import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { request, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import { join, relative } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { browserChild, buildId } from "./app-fixture.ts";
import { controlD } from "./control-d.ts";

function page(answers: (number | Error)[], saved = new Map<string, string>(), scope?: "build") {
  const requests: { path: string; method: string; headers: object }[] = [], window: { __koKeepsControlD?: boolean; __koBeforeStop?: () => Promise<void> } = {};
  let listen: ((event: object) => void) | undefined, now = 0;
  runInNewContext(`(${controlD.toString()})("a-build", ${JSON.stringify(scope)});`, {
    window, AbortSignal: { timeout() {} }, Date: { now: () => now },
    addEventListener(type: string, listener: typeof listen, options: object) { assert.deepEqual([type, { ...options }], ["keydown", { capture: true }]); listen = listener; },
    sessionStorage: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value), removeItem: (key: string) => saved.delete(key) },
    setTimeout(wake: () => void, ms: number) { now += ms; setImmediate(wake); },
    async fetch(path: string, { method, headers }: { method: string; headers: object }) {
      requests.push({ path, method, headers: { ...headers } });
      const answer = answers.length > 1 ? answers.shift() : answers[0];
      if (answer instanceof Error) throw answer;
      return { status: answer };
    },
  });
  const press = (event: object = {}) => {
    const taken: string[] = [];
    listen?.({ key: "d", code: "KeyD", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, repeat: false,
      preventDefault: () => taken.push("default"), stopImmediatePropagation: () => taken.push("others"), ...event });
    return taken;
  };
  const settled = async () => { for (let turn = 0; turn < 100; turn++) await new Promise(resolve => setImmediate(resolve)); };
  return { press, requests, window, saved, settled };
}

test("Control-D belongs to the app's end, and every other key and an app that keeps it do not", async () => {
  for (const event of [{}, { isComposing: true }, { key: "D" }, { key: "в" }]) {
    const app = page([204]);
    assert.deepEqual(app.press(event), ["default", "others"]);
    assert.deepEqual(app.press({ ...event, repeat: true }), ["default", "others"]);
    await app.settled();
    assert.deepEqual(app.requests, [{ path: "/@rpc/@stop", method: "POST", headers: { "Content-Type": "application/json", "X-App-Build": "a-build" } }]);
  }
  const app = page([204]);
  for (const event of [{ ctrlKey: false }, { metaKey: true }, { altKey: true }, { shiftKey: true }, { key: "e" }, { key: "в", code: "KeyE" }]) assert.deepEqual(app.press(event), []);
  app.window.__koKeepsControlD = true;
  assert.deepEqual(app.press(), []);
  await app.settled();
  assert.deepEqual(app.requests, []);
});

for (const [ends, work] of Object.entries({
  "ends first": async () => {}, "throws": () => { throw new Error("no"); }, "rejects": async () => { throw new Error("no"); }, "never ends": () => new Promise<void>(() => {}),
})) test(`the stop goes out after work before the stop that ${ends}`, async () => {
  const app = page([204]);
  let calls = 0;
  app.window.__koBeforeStop = () => { calls++; assert.equal(app.requests.length, 0); return work(); };
  app.press(); app.press();
  await app.settled();
  assert.deepEqual([calls, app.requests.length], [1, 1]);
});

test("a key during a restart goes on until one process takes it, also in the next document, and ends after 10 s", async () => {
  const app = page([503, new Error("no process"), 409, 204]);
  app.press(); app.press();
  await app.settled();
  assert.equal(app.requests.length, 4);
  assert.equal(app.saved.size, 0);
  const next = page([503, 204], new Map([["ko.control-d", "9000"]]));
  await next.settled();
  assert.equal(next.requests.length, 2);
  const lost = page([503]);
  lost.press();
  await lost.settled();
  assert.equal(lost.requests.length, 40);
  assert.equal(lost.saved.size, 0);
});

test("a scoped stop does not retry when the next document refuses or does not recognize it", async () => {
  for (const status of [404, 409]) {
    const app = page([status, 204], new Map(), "build");
    app.press();
    await app.settled();
    assert.deepEqual(app.requests.map(({ path }) => path), ["/@rpc/@stop-build"]);
    assert.equal(app.saved.size, 0);
  }
});

test("a stop request ends an app that runs, one that starts and the one after a restart, with the answer first", async t => {
  const dir = await mkdtemp("/tmp/koapp-stop-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = relative(await realpath(dir), join(import.meta.dirname, "app.ts"));
  await writeFile(join(dir, "page.ts"), 'import { again } from "./server.ts"; void again; throw new Error("broken page");');
  await writeFile(join(dir, "server.ts"), `"use server";
import { onInit, restart } from ${JSON.stringify(app)};
onInit({ options: { slow: { type: "flag", help: "Start slowly" } } }, async args => {
  if (args.slow) { process.stdout.write("starting\\n"); await new Promise(resolve => setTimeout(resolve, 300)); }
  return { async stop(reason) {
    process.stdout.write(reason + " teardown\\n");
    if (reason === "restart") await new Promise(resolve => setTimeout(resolve, 300));
  } };
});
export async function again(): Promise<void> { setImmediate(restart); }
`);
  const run = (...args: string[]) => browserChild(process.execPath, [join(import.meta.dirname, "cli.ts"), "run", "page.ts", ...args], { cwd: dir, env: { XDG_CACHE_HOME: dir } });
  const right = { "Content-Type": "application/json", "X-App-Build": "an old build" };
  // fetch() does not send an Origin that the caller gives.
  const ask = (url: string, method: string, headers: OutgoingHttpHeaders, path = "@rpc/@stop") => new Promise<IncomingMessage>((resolve, reject) => {
    request(`${url}${path}`, { method, headers, signal: AbortSignal.timeout(5000) }, response => { response.resume(); resolve(response); }).on("error", reject).end();
  });
  const stop = async (url: string) => (await ask(url, "POST", right)).statusCode;
  {
    await using child = run();
    const url = await child.address(), html = await (await fetch(url)).text();
    assert.ok(html.indexOf("/@rpc/@stop") < html.indexOf('<script type="module">'), "the key has its own script before the app's");
    assert.equal((await ask(url, "POST", { ...right, "X-App-Build": buildId(html) }, "@rpc/@stop-build?previous=1")).statusCode, 404);
    for (const [method, headers, status] of [
      ["GET", right, 405], ["POST", { ...right, Origin: "http://foreign.example" }, 403], ["POST", { "Content-Type": "application/json" }, 400],
      ["POST", { ...right, "Content-Type": "text/plain" }, 415], ["POST", { "X-App-Build": "any" }, 415],
      ["OPTIONS", { Origin: "http://foreign.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type,x-app-build" }, 403],
    ] as const) {
      const refused = await ask(url, method, headers);
      assert.equal(refused.statusCode, status);
      assert.deepEqual(Object.keys(refused.headers).filter(name => name.startsWith("access-control-allow-")), []);
      assert.equal((await fetch(url)).status, 200);
    }
    const restarting = child.stdout(/^restart teardown$/), next = child.stdout(/^http:/);
    assert.equal((await fetch(`${url}@rpc/server/again`, { method: "POST", headers: { "Content-Type": "application/json", "X-App-Build": buildId(html) }, body: "[]" })).status, 204);
    await restarting;
    assert.equal(await stop(url), 503);
    const ended = child.stdout(/teardown$/);
    assert.equal(await stop(await next), 204);
    assert.equal(await ended, "user teardown");
    assert.equal(await child.closed, 0);
  }
  await using child = run("--slow");
  const starting = child.stdout(/^starting$/), url = await child.address();
  await starting;
  const ended = child.stdout(/teardown$/);
  assert.deepEqual([await stop(url), await stop(url)], [204, 204]);
  assert.equal(await ended, "user teardown");
  assert.equal(await child.closed, 0);
});

test("an end that comes while an app restarts runs the abandoned hook, and no next process comes", async t => {
  const dir = await mkdtemp("/tmp/koapp-abandon-"), gate = join(dir, "gate");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = relative(await realpath(dir), join(import.meta.dirname, "app.ts"));
  await writeFile(join(dir, "page.ts"), 'import { again } from "./server.ts"; void again;');
  await writeFile(join(dir, "server.ts"), `"use server";
import { existsSync } from "node:fs";
import { onInit, restart } from ${JSON.stringify(app)};
let teardowns = 0;
onInit(async () => {
  process.on("SIGHUP", () => process.stdout.write("hangup\\n"));
  return {
    restart: () => ({ args: [], env: {} }),
    async stop(reason) {
      teardowns++;
      process.stdout.write(reason + " teardown\\n");
      while (!existsSync(${JSON.stringify(gate)})) await new Promise(resolve => setImmediate(resolve));
    },
    abandoned() { process.stdout.write("abandoned after " + teardowns + "\\n"); },
  };
});
export async function again(): Promise<void> { setImmediate(restart); }
`);
  await using child = browserChild(process.execPath, [join(import.meta.dirname, "cli.ts"), "run", "page.ts"], { cwd: dir, env: { XDG_CACHE_HOME: dir } });
  const url = await child.address(), build = buildId(await (await fetch(url)).text());
  const restarting = child.stdout(/^restart teardown$/);
  assert.equal((await fetch(`${url}@rpc/server/again`, { method: "POST", headers: { "Content-Type": "application/json", "X-App-Build": build }, body: "[]" })).status, 204);
  await restarting;
  const hangup = child.stdout(/^hangup$/), abandoned = child.stdout(/^abandoned after 1$/);
  child.signal("SIGHUP");
  await Promise.all([hangup, abandoned]);
  await writeFile(gate, "");
  assert.equal(await child.closed, 0);
});
