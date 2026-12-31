import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rename, rm, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { join, relative } from "node:path";
import { test } from "node:test";
import { browserChild, buildId, scratch, sse } from "./app-fixture.ts";
import type { Diagnostics } from "./dev-diagnostics.ts";

const reload = "event: reload\ndata:\n\n";

async function diagnostics(stream: ReturnType<typeof sse>): Promise<Diagnostics | undefined> {
  const frame = await stream.frame();
  const match = /^event: errors\ndata: (.*)$/.exec(frame);
  assert.ok(match, frame);
  return match[1] ? JSON.parse(match[1]) : undefined;
}

test("koapp run --ko-watch swaps documents, checks edits and restarts the server in place", async t => {
  const dir = await mkdtemp("/tmp/koapp-dev-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = relative(await realpath(dir), join(import.meta.dirname, "app.ts"));
  const page = join(dir, "page.ts");
  const notes = join(dir, "notes.ts");
  const extra = join(dir, "extra.ts");
  const server = (text: string) => `"use server";
let count = 0, text: string;
export async function read() { return { text, count: ++count, pid: process.pid }; }
export async function fail(): Promise<void> {
  try { throw new Error("map check"); }
  catch (error) { process.stderr.write((error as Error).stack + "\\n"); throw error; }
}
export async function refreshBuild() {
  const { refresh } = await import("ko:app");
  const { readFile } = await import("node:fs/promises");
  const { build } = JSON.parse(await readFile(new URL("./build.json", import.meta.url), "utf8")) as { build: string };
  return { build, result: await refresh() };
}
import { onInit } from ${JSON.stringify(app)};
onInit({ options: { resume: { type: "flag", help: "Resume" }, resumed: { type: "flag", help: "Resumed" } } }, async (args, { argv }) => {
  if (!args.resume || args.resumed !== ${text === "after"} || argv.join() !== (args.resumed ? "--resume,--resumed" : "--resume")) throw new Error("Wrong app arguments");
  if (process.env.APP_WATCH_RESTART !== (args.resumed ? "yes" : undefined)) throw new Error("Wrong app environment");
  text = ${JSON.stringify(text)};
  return {
    restart: () => ({ args: ["--resume", "--resumed"], env: { APP_WATCH_RESTART: "yes" } }),
    stop(reason) { process.stdout.write(reason + " teardown\\n"); },
  };
});
`;
  const browser = (text: string) => `import { read } from "./notes.ts"; document.title = ${JSON.stringify(text)} + (await read()).text;`;
  const hook = join(dir, "hook.mjs");
  await Promise.all([
    writeFile(page, browser("first")),
    writeFile(notes, server("before")),
    writeFile(hook, `import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const execve = process.execve;
process.execve = (...args) => {
  fs.writeFileSync("page.ts", "export const = ;");
  return execve(...args);
};
let release;
const watch = fs.watch;
fs.watch = (path, listener) => watch(path, (event, name) => {
  listener(event, name);
  if (release && name === "page.ts" && fs.readFileSync(name, "utf8").includes('"corrected"')) {
    release();
    release = undefined;
    setImmediate(() => process.stderr.write("check released\\n"));
  }
});
const { spawn } = childProcess;
childProcess.spawn = (file, args, options) => {
  const child = spawn(file, args, options);
  if (args[0] !== "--build") return child;
  const baseline = fs.readFileSync("page.ts", "utf8").includes('"second"');
  let stdout = "";
  child.stdout.on("data", text => { stdout += text; });
  const emit = child.emit.bind(child);
  child.emit = (event, ...args) => {
    if (event !== "close") return emit(event, ...args);
    if (stdout.includes("overlappingExport")) {
      release = () => emit(event, ...args);
      process.stdout.write("check held\\n");
      return true;
    }
    emit(event, ...args);
    if (baseline && args[0] === 0) process.stdout.write("baseline checked\\n");
    return true;
  };
  return child;
};
syncBuiltinESMExports();
`),
  ]);
  await using child = browserChild(process.execPath, ["--import", hook, join(import.meta.dirname, "cli.ts"), "run", "page.ts", "--ko-watch", "--resume"], { cwd: dir, env: { XDG_CACHE_HOME: dir } });
  let origin = await child.address();
  const pid = child.pid;
  function request(path: string, init?: RequestInit) {
    return fetch(new URL(path, origin), { ...init, signal: AbortSignal.timeout(5000) });
  }
  async function document(marker: string) {
    const html = await (await request("/")).text();
    assert.ok(html.includes(marker));
    return buildId(html);
  }
  const events = (id: string) => request(`/@rpc/@dev?b=${id}`);
  const call = (id: string, name: string) => request(`/@rpc/notes/${name}`, { method: "POST",
    headers: { "Content-Type": "application/json", "X-App-Build": id }, body: "[]" });
  const read = async (id: string) => (await call(id, "read")).json();
  const firstBuild = await document("first");
  assert.deepEqual(await read(firstBuild), { text: "before", count: 1, pid });
  const stack = child.stderr(/notes\.ts:5:\d+/);
  assert.equal((await call(firstBuild, "fail")).status, 500);
  assert.match(await stack, /at fail.*notes\.ts/);

  const baseline = child.stdout(/^baseline checked$/);
  const stream = await events(firstBuild);
  await writeFile(`${page}.tmp`, browser("second"));
  await rename(`${page}.tmp`, page);
  assert.equal(await stream.text(), `event: errors\ndata: \n\n${reload}`);
  const secondBuild = await document("second");
  assert.notEqual(secondBuild, firstBuild);
  assert.deepEqual(await (await call(secondBuild, "refreshBuild")).json(), { build: secondBuild, result: "current" });
  assert.deepEqual(await read(secondBuild), { text: "before", count: 2, pid });
  assert.equal(await (await events(firstBuild)).text(), reload);

  await baseline;
  const typeError = child.stderr(/Cannot find name 'missingPageExport'/);
  const typeStream = await events(secondBuild);
  await writeFile(`${page}.tmp`, `${browser("typed")} document.title = missingPageExport;`);
  await utimes(`${page}.tmp`, 946684800, 946684800);
  await rename(`${page}.tmp`, page);
  assert.match(await typeStream.text(), /event: reload/);
  const thirdBuild = await document("typed");
  const syntaxStream = sse(await events(thirdBuild));
  await typeError;
  const typeReport = await diagnostics(syntaxStream) ?? await diagnostics(syntaxStream);
  assert.equal(typeReport?.source, "type check");
  assert.match(typeReport?.items[0]?.location ?? "", /^page\.ts\(1,\d+\)$/);
  assert.equal(typeReport?.items[0]?.code, 2304);
  assert.match(typeReport?.items[0]?.message ?? "", /^Cannot find name 'missingPageExport'/);
  const fresh = sse(await events(thirdBuild));
  assert.deepEqual(await diagnostics(fresh), typeReport);
  await fresh.close();

  const syntaxError = child.stderr(/extra\.ts.*Expected identifier/i);
  await writeFile(extra, "export const = ;");
  await writeFile(page, `${browser("fixed")} import { extra } from "./extra.ts"; document.title += extra;`);
  await syntaxError;
  assert.deepEqual(await diagnostics(syntaxStream), { source: "build", items: [{ location: "extra.ts:1",
    message: 'Expected identifier but found "="', excerpt: "export const = ;" }] });
  assert.equal(await document("typed"), thirdBuild);
  await writeFile(extra, 'export const extra = "new file";');
  assert.equal(await syntaxStream.frame(), "event: reload\ndata:");
  const fixedBuild = await document("new file");
  const fixedStream = sse(await events(fixedBuild));
  if (await diagnostics(fixedStream)) assert.equal(await diagnostics(fixedStream), undefined);
  await fixedStream.close();

  const held = child.stdout(/^check held$/);
  const overlapping = await events(fixedBuild);
  await writeFile(page, `${browser("overlap")} document.title = overlappingExport;`);
  assert.match(await overlapping.text(), /event: reload/);
  await held;
  const corrective = await events(await document("overlap"));
  const released = child.stderr(/^check released$/);
  await writeFile(`${page}.tmp`, browser("corrected"));
  await rename(`${page}.tmp`, page);
  await released;
  assert.match(await corrective.text(), /event: reload/);
  assert.equal(child.errors.some(line => line.includes("overlappingExport")), false);

  const restarted = child.address();
  const resumeError = child.stderr(/page\.ts.*Expected identifier/i);
  const teardown = child.stdout(/^restart teardown$/);
  await writeFile(notes, server("after"));
  await teardown;
  origin = await restarted;
  await resumeError;
  const resumedBuild = await document("corrected");
  assert.deepEqual(await read(resumedBuild), { text: "after", count: 1, pid });
  const resumed = await events(resumedBuild);
  await writeFile(page, browser("recovered"));
  assert.match(await resumed.text(), /event: reload/);
  assert.deepEqual(await read(await document("recovered")), { text: "after", count: 2, pid });
});

test("watch rebuilds the page after an OpenAPI schema edit", async t => {
  const cwd = await scratch(t);
  const schema = join(cwd, "openapi.json");
  await Promise.all([
    writeFile(join(cwd, "package.json"), "{}"),
    writeFile(join(cwd, "page.ts"), 'document.title = "Fixture";'),
    writeFile(schema, JSON.stringify({ info: { version: "a".repeat(64) } })),
  ]);
  await using child = browserChild(process.execPath, [join(import.meta.dirname, "cli.ts"), "run", "page.ts", "--ko-watch"],
    { cwd, env: { XDG_CACHE_HOME: cwd } });
  const url = await child.address();
  const request = (path: string) => fetch(new URL(path, url), { signal: AbortSignal.timeout(5000) });
  const before = buildId(await (await request("/")).text());
  const stream = await request(`/@rpc/@dev?b=${before}`);
  const version = "b".repeat(64);
  await writeFile(`${schema}.tmp`, JSON.stringify({ info: { version } }));
  await rename(`${schema}.tmp`, schema);
  assert.match(await stream.text(), /event: reload/);
  const html = await (await request("/")).text();
  assert.notEqual(buildId(html), before);
  assert.ok(html.includes(`const __APP_SCHEMA__ = "${version}";`));
});

test("watch shutdown ends a type checker that ignores SIGTERM", async t => {
  const cwd = await scratch(t);
  await Promise.all([
    writeFile(join(cwd, "package.json"), "{}"),
    writeFile(join(cwd, "page.ts"), 'document.title = "Fixture";'),
    writeFile(join(cwd, "hook.mjs"), `import childProcess from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const { spawn } = childProcess;
let end = 'active';
childProcess.spawn = (file, args, options) => {
  if (args[0] !== '--build') return spawn(file, args, options);
  const child = spawn(process.execPath, ['-e', \`process.on('SIGTERM', () => {});
process.stdin.resume().on('end', () => process.exit());
process.stdout.write('ready');\`], { ...options, stdio: 'pipe' });
  child.stdout.once('data', () => process.stdout.write('checker started\\n'));
  child.once('close', (code, signal) => { end = String(signal ?? code); });
  return child;
};
process.on('exit', () => writeFileSync('checker-status', end));
syncBuiltinESMExports();`),
  ]);
  {
    await using child = browserChild(process.execPath,
      ["--import", "./hook.mjs", join(import.meta.dirname, "cli.ts"), "run", "page.ts", "--ko-watch"],
      { cwd, env: { XDG_CACHE_HOME: cwd } });
    await child.stdout(/^checker started$/);
  }
  assert.equal(await readFile(join(cwd, "checker-status"), "utf8"), "SIGKILL");
});

test("a watch rebuilds on an imported text edit and freezes its handoff", async t => {
  const dir = await realpath(await mkdtemp("/tmp/koapp-watch-handoff-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const gate = createServer();
  gate.listen(join(dir, "gate"));
  await once(gate, "listening");
  t.after(() => gate.close());
  const cli = join(import.meta.dirname, "cli.ts");
  await writeFile(join(dir, "cli.mjs"), `import ${JSON.stringify(cli)};`);
  await writeFile(join(dir, "hook.mjs"), `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
let count = 0;
const watch = fs.watch;
fs.watch = (...args) => {
  const handle = watch(...args), close = handle.close.bind(handle);
  count++;
  handle.close = () => { count--; close(); };
  return handle;
};
syncBuiltinESMExports();
const execve = process.execve;
process.execve = (...args) => {
  if (count) throw new Error('Watch still active at exec: ' + count);
  execve(...args);
};`);
  const notes = join(dir, "notes.ts"), page = join(dir, "page.ts"), label = join(dir, "label.txt");
  const server = `"use server";
import { once } from 'node:events';
import { createConnection } from 'node:net';
import label from './label.txt' with { type: 'text' };
import { onInit, restart } from 'ko:app';
onInit(async () => ({ async stop(reason) {
  if (reason !== 'restart') return;
  const socket = createConnection('gate');
  await once(socket, 'end');
} }));
export async function read() { return label; }
export async function preflight() {
  try { restart(); return 'found'; } catch (error) { return (error as Error).message; }
}`;
  await Promise.all([writeFile(notes, server), writeFile(page, `import { read, preflight } from './notes.ts'; void read(); void preflight();`),
    writeFile(label, 'original')]);
  await using child = browserChild(process.execPath, ['--import', './hook.mjs', './cli.mjs', 'run', page, '--ko-watch'],
    { cwd: dir, env: { XDG_CACHE_HOME: dir } });
  let url = await child.address();
  const call = async (name: string) => {
    const signal = AbortSignal.timeout(3000);
    const build = buildId(await (await fetch(url, { signal })).text());
    return (await fetch(url + '@rpc/notes/' + name, { method: 'POST', headers: { 'X-App-Build': build, 'Content-Type': 'application/json' }, body: '[]', signal })).json();
  };
  await rename(join(dir, 'cli.mjs'), join(dir, 'saved.mjs'));
  assert.match(await call('preflight'), /ENOENT/);
  await rename(join(dir, 'saved.mjs'), join(dir, 'cli.mjs'));
  assert.equal(await call('read'), 'original');
  const stopped = once(gate, 'connection', { signal: AbortSignal.timeout(5000) });
  const prepared = child.address();
  await writeFile(label, 'prepared');
  const [first] = await stopped;
  await writeFile(label, 'after teardown edit');
  first.end();
  const stoppedAgain = once(gate, 'connection', { signal: AbortSignal.timeout(5000) });
  url = await prepared;
  assert.equal(await call('read'), 'prepared');
  const [second] = await stoppedAgain;
  const newer = child.address();
  second.end();
  url = await newer;
  assert.equal(await call('read'), 'after teardown edit');
});

test("koapp run --ko-watch serves a first-build error until the app builds", async t => {
  const dir = await mkdtemp("/tmp/koapp-start-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entry = join(dir, "page.ts");
  await writeFile(entry, "export const = ;");
  await writeFile(join(dir, "server.ts"), '"use server"; export async function pid() { return process.pid; }');
  await using child = browserChild(process.execPath, [join(import.meta.dirname, "cli.ts"), "run", "page.ts", "--ko-watch"], { cwd: dir, env: { XDG_CACHE_HOME: dir } });
  const firstUrl = await child.address();
  const get = (url: string, init?: RequestInit) => fetch(url, { ...init, signal: AbortSignal.timeout(5000) });
  const placeholder = await (await get(firstUrl)).text();
  assert.match(placeholder, /data-koapp-errors/);
  assert.doesNotMatch(placeholder, /id="root"/);
  assert.match(placeholder, /<style>[^]*@layer ko-base/);
  const stream = sse(await get(`${firstUrl}@rpc/@dev?b=${buildId(placeholder)}`));
  assert.deepEqual(await diagnostics(stream), { source: "build", items: [{ location: "page.ts:1",
    message: 'Expected identifier but found "="', excerpt: "export const = ;" }] });
  await stream.close();
  assert.match(placeholder, /@rpc\/@stop/);

  const reopened = child.address();
  await writeFile(entry, 'import { pid } from "./server.ts"; document.title = "app ready " + await pid();');
  const url = await reopened;
  const html = await (await get(url)).text();
  assert.match(html, /app ready/);
  const response = await get(`${url}@rpc/server/pid`, { method: "POST",
    headers: { "X-App-Build": buildId(html), "Content-Type": "application/json" }, body: "[]" });
  assert.equal(await response.json(), child.pid);
  await writeFile(entry, "export const = ;");
  await using broken = browserChild(process.execPath, [join(import.meta.dirname, "cli.ts"), "run", "page.ts", "--ko-watch"], { cwd: dir, env: { XDG_CACHE_HOME: dir } });
  assert.equal((await get(`${await broken.address()}@rpc/@stop`, { method: "POST", headers: { "Content-Type": "application/json", "X-App-Build": "any" } })).status, 204);
  assert.equal(await broken.closed, 0);
});

test("a page-only watch keeps its checks over a restart and reloads for a type-only input", async t => {
  const dir = await mkdtemp("/tmp/koapp-single-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entry = join(dir, "page.ts"), types = join(dir, "types.ts"), marker = join(dir, "node-ran");
  const source = (text: string, more = "") =>
    `${more}import type { Note } from "./types.ts"; const note: Note = ${JSON.stringify(text)}; document.title = note;`;
  await Promise.all([
    writeFile(join(dir, "package.json"), "{}"),
    writeFile(types, "export type Note = string;"),
    writeFile(entry, "export const = ;"),
    writeFile(join(dir, "page.html"), "COMPANION without markers"),
    writeFile(join(dir, "rpc.ts"), `"use server"; import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran"); export async function read() { return 1; }`),
  ]);
  await using child = browserChild(process.execPath, [join(import.meta.dirname, "cli.ts"), "run", "page.ts", "--ko-page-only", "--ko-watch"],
    { cwd: dir, env: { XDG_CACHE_HOME: dir } });
  const get = (url: string) => fetch(url, { signal: AbortSignal.timeout(5000) });
  const firstUrl = await child.address();
  const reopened = child.address();
  await writeFile(entry, source("first"));
  const url = await reopened;
  const document = async () => (await get(url)).text();
  const html = await document();
  assert.notEqual(url, firstUrl);
  assert.match(html, /"first"/);
  assert.doesNotMatch(html, /COMPANION/);
  const events = async (id: string) => {
    // The stream stays open over several builds, so each frame has its own deadline and not the fetch.
    const head = new AbortController();
    const waiting = setTimeout(() => head.abort(), 5000);
    const raw = sse(await fetch(`${url}@rpc/@dev?b=${id}`, { signal: head.signal }));
    clearTimeout(waiting);
    const stream = { ...raw, async frame() {
      const timer = setTimeout(() => { void raw.close(); }, 10_000);
      try { return await raw.frame(); }
      finally { clearTimeout(timer); }
    } };
    await diagnostics(stream);
    return stream;
  };

  let stream = await events(buildId(html));
  await writeFile(entry, source("first", 'import "./rpc.ts"; '));
  let refused = await diagnostics(stream);
  while (refused?.source !== "build") refused = await diagnostics(stream);
  assert.match(refused!.items[0]!.message, /Page-only runs cannot import server modules/);
  assert.equal(await document(), html);
  await writeFile(entry, source("second"));
  let frame = await stream.frame();
  while (frame !== "event: reload\ndata:") frame = await stream.frame();
  await stream.close();
  const second = await document();
  assert.match(second, /"second"/);
  await assert.rejects(readFile(marker), { code: "ENOENT" });

  stream = await events(buildId(second));
  await writeFile(types, "export type Note = string; // edited");
  frame = await stream.frame();
  while (frame !== "event: reload\ndata:") frame = await stream.frame();
  await stream.close();
  assert.equal(buildId(await document()), buildId(second));
});
test("a watch build leaves the esbuild of the app running", async t => {
  const cwd = await scratch(t);
  await Promise.all([
    writeFile(join(cwd, "package.json"), "{}"),
    writeFile(join(cwd, "server.ts"), `"use server";
import { createRequire } from "node:module";
const esbuild = createRequire(import.meta.url)(${JSON.stringify(join(import.meta.dirname, "node_modules/esbuild"))});
let context: { rebuild(): Promise<{ outputFiles: { text: string }[] }> };
export async function compile() {
  context ??= await esbuild.context({ stdin: { contents: "export const n = 1" }, write: false });
  return (await context.rebuild()).outputFiles[0].text;
}
`),
    writeFile(join(cwd, "page.ts"), 'import { compile } from "./server.ts"; void compile(); document.title = "first";'),
  ]);
  await using child = browserChild(process.execPath, [join(import.meta.dirname, "cli.ts"), "run", "page.ts", "--ko-watch"],
    { cwd, env: { XDG_CACHE_HOME: cwd } });
  const url = await child.address();
  const request = (path: string, init?: RequestInit) => fetch(new URL(path, url), { ...init, signal: AbortSignal.timeout(5000) });
  const compile = async () => {
    const build = buildId(await (await request("/")).text());
    const reply = await request("/@rpc/server/compile", { method: "POST", headers: { "X-App-Build": build, "Content-Type": "application/json" }, body: "[]" });
    return [reply.status, await reply.text()];
  };
  const [status, first] = await compile();
  assert.equal(status, 200, String(first));
  const stream = await request(`/@rpc/@dev?b=${buildId(await (await request("/")).text())}`);
  await writeFile(join(cwd, "page.ts"), 'import { compile } from "./server.ts"; void compile(); document.title = "second";');
  assert.match(await stream.text(), /event: reload/);
  assert.deepEqual(await compile(), [200, first]);
});
