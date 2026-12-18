import assert from "node:assert/strict";
import { mkdtemp, realpath, rename, rm, utimes, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { test } from "node:test";
import { browserChild, buildId, sse } from "./app-fixture.ts";
import type { Diagnostics } from "./dev-diagnostics.ts";

const reload = "event: reload\ndata:\n\n";

async function diagnostics(stream: ReturnType<typeof sse>): Promise<Diagnostics | undefined> {
  const frame = await stream.frame();
  const match = /^event: errors\ndata: (.*)$/.exec(frame);
  assert.ok(match, frame);
  return match[1] ? JSON.parse(match[1]) : undefined;
}

test("koapp dev swaps documents, checks edits and restarts the server in place", async t => {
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
onInit(async (_, { argv }) => {
  if (argv.length) throw new Error("Dev flags reached the app");
  text = ${JSON.stringify(text)};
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
const execFile = childProcess.execFile;
childProcess.execFile = (file, args, options, done) => {
  const baseline = fs.readFileSync("page.ts", "utf8").includes('"second"');
  return execFile(file, args, options, (error, stdout, stderr) => {
    if (!stdout.includes("overlappingExport")) {
      done(error, stdout, stderr);
      if (baseline && !error) process.stdout.write("baseline checked\\n");
      return;
    }
    release = () => done(error, stdout, stderr);
    process.stdout.write("check held\\n");
  });
};
syncBuiltinESMExports();
`),
  ]);
  const child = browserChild(t, process.execPath, ["--import", hook, join(import.meta.dirname, "cli.ts"), "dev", "page.ts"], { cwd: dir });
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
  assert.match(typeReport?.items[0]?.message ?? "", /^TS2304: Cannot find name 'missingPageExport'/);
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
  await writeFile(notes, server("after"));
  origin = await restarted;
  await resumeError;
  const resumedBuild = await document("corrected");
  assert.deepEqual(await read(resumedBuild), { text: "after", count: 1, pid });
  const resumed = await events(resumedBuild);
  await writeFile(page, browser("recovered"));
  assert.match(await resumed.text(), /event: reload/);
  assert.deepEqual(await read(await document("recovered")), { text: "after", count: 2, pid });
});

test("koapp dev serves a first-build error until the app builds", async t => {
  const dir = await mkdtemp("/tmp/koapp-start-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entry = join(dir, "page.ts");
  await writeFile(entry, "export const = ;");
  await writeFile(join(dir, "server.ts"), '"use server"; export async function pid() { return process.pid; }');
  const child = browserChild(t, process.execPath, [join(import.meta.dirname, "cli.ts"), "dev", "page.ts"], { cwd: dir });
  const firstUrl = await child.address();
  const get = (url: string, init?: RequestInit) => fetch(url, { ...init, signal: AbortSignal.timeout(5000) });
  const placeholder = await (await get(firstUrl)).text();
  assert.match(placeholder, /data-koapp-errors/);
  assert.doesNotMatch(placeholder, /id="root"/);
  const stream = sse(await get(`${firstUrl}@rpc/@dev?b=${buildId(placeholder)}`));
  assert.deepEqual(await diagnostics(stream), { source: "build", items: [{ location: "page.ts:1",
    message: 'Expected identifier but found "="', excerpt: "export const = ;" }] });
  await stream.close();

  const reopened = child.address();
  await writeFile(entry, 'import { pid } from "./server.ts"; document.title = "app ready " + await pid();');
  const url = await reopened;
  const html = await (await get(url)).text();
  assert.match(html, /app ready/);
  const response = await get(`${url}@rpc/server/pid`, { method: "POST",
    headers: { "X-App-Build": buildId(html), "Content-Type": "application/json" }, body: "[]" });
  assert.equal(await response.json(), child.pid);
});
