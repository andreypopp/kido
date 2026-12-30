import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { authorize } from "../dashboard-trust.ts";
import { serviceHost } from "./host.ts";

type Edge = Parameters<typeof serviceHost>[1];

async function fixture(t: TestContext, external = false) {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), "koapp-services-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const root = join(scratch, "project");
  const dir = join(root, ".koapp", "services");
  const outside = join(scratch, "external");
  mkdirSync(join(root, ".koapp"), { recursive: true });
  mkdirSync(outside);
  if (external) symlinkSync(outside, dir);
  const project = await authorize(root, {
    stateHome: join(scratch, "state"), interactive: true,
    ask: async () => "once", handoff: async () => {},
  });
  assert(project.type === "approved");
  const approved = project;
  let failures: Parameters<Edge["report"]>[0] = [];
  let reports = 0;
  function host(tools: Edge["tools"], timeoutMs = 30_000) {
    const host = serviceHost(approved, { tools, timeoutMs, report(value) { failures = value; ++reports; } });
    t.after(host.close);
    return host;
  }
  return { root, dir, outside, host, failures: () => failures, reports: () => reports };
}

const record = 'import { record } from "ko:app/tools";';

function replace(path: string, text: string) {
  writeFileSync(`${path}.new`, text);
  renameSync(`${path}.new`, path);
}

test("isolated services collaborate through an injected SDK and close before replacement", async t => {
  const f = await fixture(t);
  const events: string[] = [];
  const calendarStarted = Promise.withResolvers<() => string>();
  const host = f.host(({ onDispose }) => ({
    record: (event: string) => events.push(event),
    async enrollAndConnect(name: string, metadata: { title: string; description: string }) {
      assert.deepEqual({ ...metadata }, name === "notes" ? { title: "Notes", description: "Keep notes." } : {
        title: "Calendar", description: "Schedule events.",
      });
      onDispose(() => { events.push(`dispose:${name}`); });
      return {
        register: ({ schedule }: { schedule: () => string }) => calendarStarted.resolve(schedule),
        client: async () => ({ schedule: await calendarStarted.promise }),
        ready: () => { events.push(`sdk-ready:${name}`); },
        close: () => { events.push(`close:${name}`); },
      };
    },
  }));
  await host.scan();
  assert.deepEqual(f.failures(), []);
  mkdirSync(f.dir);
  const lib = join(f.root, "lib.ts");
  writeFileSync(lib, "let count = 0; export function next(): number { return ++count; }");
  const calendar = join(f.dir, "calendar.mjs");
  const notes = join(f.dir, "notes.ts");
  writeFileSync(calendar, `
    import { enrollAndConnect, record } from 'ko:app/tools';
    import { next } from '../../lib.ts';
    import { basename } from 'node:path';
    export async function main() {
      if (import.meta.main || globalThis.started) throw Error('Not isolated.');
      globalThis.started = true;
      record('calendar:' + next() + ':' + basename(new URL(import.meta.url).pathname));
      const service = await enrollAndConnect('calendar', { title: 'Calendar', description: 'Schedule events.' });
      await service.register({ schedule: () => 'scheduled' });
      await service.ready();
      return service;
    }
  `);
  const notesSource = `
    import { enrollAndConnect, record } from 'ko:app/tools';
    import { next } from ${JSON.stringify(pathToFileURL(lib).href)};
    export async function main() {
      if (globalThis.started) throw Error('Not isolated.');
      globalThis.started = true;
      record('notes:' + next());
      const service = await enrollAndConnect('notes', { title: 'Notes', description: 'Keep notes.' });
      record((await service.client('calendar')).schedule());
      await service.ready();
      return service;
    }
  `;
  writeFileSync(notes, notesSource);
  symlinkSync(calendar, join(f.dir, "z-alias.ts"));
  for (const name of [".hidden.ts", "ignored.d.ts", "ignored.d.cts"]) writeFileSync(join(f.dir, name), "throw Error('Ignored');");
  mkdirSync(join(f.dir, "nested.ts"));
  writeFileSync(join(f.dir, "nested.ts", "ignored.ts"), "throw Error('Ignored');");
  await host.scan();
  assert.deepEqual(f.failures(), []);
  assert.deepEqual([...events].sort(), ["calendar:1:calendar.mjs", "notes:1", "scheduled", "sdk-ready:calendar", "sdk-ready:notes"]);
  await host.scan();
  assert.equal(events.length, 5);
  replace(lib, "let count = 6; export const next = () => ++count;");
  await host.scan();
  assert.deepEqual(f.failures(), []);
  assert.deepEqual(events.slice(5, 9).sort(), ["close:calendar", "close:notes", "dispose:calendar", "dispose:notes"]);
  assert(events.includes("calendar:7:calendar.mjs"));
  assert(events.includes("notes:7"));
  rmSync(notes);
  await host.scan();
  assert.deepEqual(events.slice(-2), ["close:notes", "dispose:notes"]);
  writeFileSync(notes, notesSource);
  await host.scan();
  assert.equal(events.filter(event => event === "sdk-ready:notes").length, 3);
  await Promise.all([host.close(), host.close()]);
  assert.equal(events.filter(event => event === "close:calendar").length, 2);
});

test("syntax, export and missing import failures settle without restarting healthy services", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const path = join(f.dir, "bad.ts");
  const helper = join(f.root, "helper.ts");
  const events: string[] = [];
  let scopes = 0;
  const host = f.host(() => (++scopes, { record: (event: string) => events.push(event) }));
  writeFileSync(join(f.dir, "ok.ts"), `${record} export function main() { record('ok') }`);
  writeFileSync(path, "export function main( {");
  await host.scan();
  assert.deepEqual(events, ["ok"]);
  assert.match(f.failures()[0].error, /build failed/i);
  assert.doesNotMatch(f.failures()[0].error, /[\n\r]/);
  replace(path, "export const wrong = 0;");
  await host.scan();
  assert.match(f.failures()[0].error, /Expected an exported main/);
  await host.scan();
  assert.equal(scopes, 2);
  replace(path, `${record} import { value } from '../../helper'; export function main() { record(value); }`);
  await host.scan();
  assert.match(f.failures()[0].error, /Could not resolve/);
  await host.scan();
  assert.equal(scopes, 2);
  writeFileSync(helper, "export const value = 'recovered';");
  await host.scan();
  assert.deepEqual(f.failures(), []);
  assert.deepEqual(events, ["ok", "recovered"]);
  rmSync(helper);
  await host.scan();
  assert.match(f.failures()[0].error, /Could not resolve/);
  writeFileSync(helper, "export const value = 'restored';");
  await host.scan();
  assert.deepEqual(events, ["ok", "recovered", "restored"]);
});

test("checks entry escapes, file URLs, package aliases and the post-build input identity", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const escaped = join(f.outside, "escaped.js");
  writeFileSync(escaped, "throw Error('Ran outside approval'); export const value = 0;");
  symlinkSync(escaped, join(f.dir, "escape.ts"));
  const helper = join(f.root, "helper.js");
  const entry = join(f.dir, "main.ts");
  const modules = join(f.root, "node_modules");
  const pkg = join(modules, "helper-package");
  const local = join(f.root, "local-package");
  const external = join(f.outside, "package");
  for (const path of [modules, local, external]) mkdirSync(path);
  for (const path of [local, external]) {
    writeFileSync(join(path, "package.json"), '{"main":"index.js"}');
    writeFileSync(join(path, "index.js"), `export const local = ${path === local ? "true" : "false"};`);
  }
  symlinkSync(local, pkg);
  const events: string[] = [];
  let swap = false;
  const host = f.host(() => {
    if (swap) {
      rmSync(helper);
      symlinkSync(escaped, helper);
    }
    return { record: (event: string) => events.push(event) };
  });
  writeFileSync(helper, "export const value = 'safe';");
  writeFileSync(join(f.root, "tsconfig.json"), '{"compilerOptions":{"paths":{"helper-package":["./helper.js"],"ko:app/tools":["./helper.js"]}}}');
  const source = `${record}
    import { local } from 'helper-package';
    import { value } from ${JSON.stringify(pathToFileURL(helper).href)};
    export function main() { record(local ? value : 'bad package'); return { close() { record('close'); } }; }
  `;
  writeFileSync(entry, source);
  await host.scan();
  assert.deepEqual(events, ["safe"]);
  assert.match(f.failures()[0].error, /outside the approved/);
  rmSync(pkg);
  symlinkSync(external, pkg);
  await host.scan();
  assert.deepEqual(events, ["safe", "close"]);
  assert.equal(f.failures().length, 2);
  assert.match(f.failures()[1].error, /outside the approved/);
  rmSync(pkg);
  symlinkSync(local, pkg);
  swap = true;
  await host.scan();
  assert.deepEqual(events, ["safe", "close"]);
  assert.match(f.failures()[1].error, /outside the approved/);
  await host.scan();
  assert.deepEqual(events, ["safe", "close"]);
  swap = false;
  replace(helper, "export const value = 'restored';");
  await host.scan();
  assert.deepEqual(events, ["safe", "close", "restored"]);
});

test("a changed external grant closes services and cannot be restored by changing the link back", async t => {
  const f = await fixture(t, true);
  const events: string[] = [];
  const host = f.host(() => ({ record: (event: string) => events.push(event) }));
  writeFileSync(join(f.outside, "main.ts"), `${record} export function main() { record('start'); return { close() { record('close'); } }; }`);
  await host.scan();
  rmSync(f.dir);
  symlinkSync(f.root, f.dir);
  await host.scan();
  assert.deepEqual(events, ["start", "close"]);
  assert.equal(f.failures().length, 1);
  assert.match(f.failures()[0].error, /Start the dashboard again/);
  rmSync(f.dir);
  symlinkSync(f.outside, f.dir);
  await host.scan();
  assert.deepEqual(events, ["start", "close"]);
});

test("replacement at the project path revokes the grant", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: string[] = [];
  const host = f.host(() => ({ record: (event: string) => events.push(event) }));
  const source = `${record} export function main() { record('start'); return { close() { record('close'); } }; }`;
  writeFileSync(join(f.dir, "main.ts"), source);
  await host.scan();
  renameSync(f.root, `${f.root}.old`);
  mkdirSync(f.dir, { recursive: true });
  writeFileSync(join(f.dir, "main.ts"), source);
  await host.scan();
  assert.deepEqual(events, ["start", "close"]);
  assert.equal(f.failures().length, 1);
  assert.match(f.failures()[0].error, /Project directory changed/);
});

test("shutdown aborts pending startup, disposes clients and closes a late result without reporting it", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const began = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const events: string[] = [];
  const host = f.host(({ signal, onDispose }) => ({
    async wait() {
      onDispose(() => { assert(signal.aborted); events.push("dispose"); });
      began.resolve();
      await gate.promise;
    },
    record(event: string) { events.push(event); closed.resolve(); },
  }));
  writeFileSync(join(f.dir, "main.js"), `${record}
    import { wait } from 'ko:app/tools';
    export async function main() { await wait(); return { close() { record('late close'); } }; }
  `);
  const scan = host.scan();
  await Promise.race([began.promise, scan.then(() => assert.fail("main did not start"))]);
  await Promise.all([host.close(), scan]);
  gate.resolve();
  await closed.promise;
  await host.scan();
  assert.deepEqual(events, ["dispose", "late close"]);
  assert.equal(f.reports(), 0);
});

test("startup failure and timeout both dispose the acquired clients", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: string[] = [];
  const stalled = Promise.withResolvers<void>();
  const broken = Promise.withResolvers<void>();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = f.host(({ signal, onDispose }) => ({
    acquire(name: string) {
      onDispose(() => { assert(signal.aborted); events.push(name); if (name === "broken") broken.resolve(); });
      if (name === "stalled") stalled.resolve();
    },
  }), 250);
  for (const [name, body] of [["broken", "throw Error('startup failed');"], ["stalled", "await new Promise(() => {});"]]) {
    writeFileSync(join(f.dir, `${name}.ts`), `
      import { acquire } from 'ko:app/tools';
      export async function main() { acquire(${JSON.stringify(name)}); ${body} }
    `);
  }
  const scan = host.scan();
  await Promise.all([stalled.promise, broken.promise]);
  await new Promise(setImmediate);
  t.mock.timers.tick(250);
  await scan;
  assert.deepEqual(events.sort(), ["broken", "stalled"]);
  assert.deepEqual(f.failures().map(row => row.error), ["startup failed", "Start the dashboard again. Service startup timed out."]);
  for (const name of ["broken", "stalled"]) {
    replace(join(f.dir, `${name}.ts`), `import { acquire } from 'ko:app/tools'; export function main() { acquire('${name} again'); }`);
  }
  await host.scan();
  assert.deepEqual(f.failures().map(row => row.error), ["Start the dashboard again. Service startup timed out."]);
  assert.deepEqual(events, ["broken", "stalled"]);
  await host.close();
  assert.deepEqual(events, ["broken", "stalled", "broken again"]);
});

test("a close timeout quarantines both the original entry and its canonical target", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: string[] = [];
  const closing = Promise.withResolvers<void>();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = f.host(({ onDispose }) => ({
    record(event: string) { events.push(event); onDispose(() => { events.push(`dispose:${event}`); }); },
    closing: () => closing.resolve(),
  }), 250);
  const entry = join(f.dir, "service.ts");
  const target = join(f.root, "work.ts");
  symlinkSync(target, entry);
  writeFileSync(target, `import { record, closing } from "ko:app/tools"; export function main() {
    record('start'); return { close() { closing(); return new Promise(() => {}); } };
  }`);
  await host.scan();
  replace(target, `${record} export function main() { record('canonical retry'); }`);
  rmSync(entry);
  symlinkSync(target, join(f.dir, "alias.ts"));
  writeFileSync(entry, `${record} export function main() { record('logical retry'); }`);
  writeFileSync(join(f.dir, "unrelated.ts"), `${record} export function main() { record('unrelated'); }`);
  const scan = host.scan();
  await closing.promise;
  t.mock.timers.tick(250);
  await scan;
  assert.deepEqual(events, ["start", "dispose:start", "unrelated"]);
  assert.deepEqual(f.failures().map(row => row.error), ["Start the dashboard again. Service close timed out."]);
  await host.scan();
  assert.deepEqual(events, ["start", "dispose:start", "unrelated"]);
});

test("dynamic imports use the injected SDK and checked builtin require", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: string[] = [];
  const host = f.host(() => ({ record: (event: string) => events.push(event) }));
  writeFileSync(join(f.dir, "main.ts"), `export async function main() {
    const { record } = await import('ko:app/tools');
    const { basename } = await import('node:path');
    record(basename('/sdk/loaded'));
  }`);
  await host.scan();
  assert.deepEqual(f.failures(), []);
  assert.deepEqual(events, ["loaded"]);
});

test("package manifest changes reload imports whose entry symlinks leave the package", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const modules = join(f.root, "node_modules");
  const pkg = join(f.root, "lib", "package");
  const first = join(f.root, "first.js");
  const second = join(f.root, "second.js");
  const manifest = join(pkg, "package.json");
  mkdirSync(modules);
  mkdirSync(pkg, { recursive: true });
  symlinkSync(pkg, join(modules, "helper-package"));
  writeFileSync(first, "export const value = 'first';");
  writeFileSync(second, "export const value = 'second';");
  symlinkSync(first, join(pkg, "one.js"));
  symlinkSync(second, join(pkg, "two.js"));
  writeFileSync(manifest, '{"main":"one.js"}');
  writeFileSync(join(f.dir, "main.ts"), `${record} import { value } from 'helper-package'; export function main() { record(value); }`);
  const events: string[] = [];
  const host = f.host(() => ({ record: (event: string) => events.push(event) }));
  await host.scan();
  assert.deepEqual(f.failures(), []);
  assert.deepEqual(events, ["first"]);
  replace(manifest, '{"main":"two.js"}');
  await host.scan();
  assert.deepEqual(f.failures(), []);
  replace(manifest, '{"main":"two.js","exports":"./one.js"}');
  await host.scan();
  assert.deepEqual(f.failures(), []);
  assert.deepEqual(events, ["first", "second", "first"]);
});

test("a throwing error proxy cannot prevent scope cleanup or hide the exact entry path", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const path = join(f.dir, "bad\tentry.ts");
  const events: string[] = [];
  const host = f.host(({ onDispose }) => ({
    acquire() { onDispose(() => { events.push("disposed"); }); },
    record: (event: string) => events.push(event),
  }));
  writeFileSync(path, `
    import { acquire } from 'ko:app/tools';
    export function main() {
      acquire();
      throw new Proxy({}, { get() { throw Error('getter'); }, getPrototypeOf() { throw Error('prototype'); } });
    }
  `);
  await host.scan();
  assert.deepEqual(events, ["disposed"]);
  assert.deepEqual(f.failures(), [{ kind: "failed", path, error: "Service failed." }]);
  replace(path, `${record} export function main() { record('recovered'); }`);
  await host.scan();
  assert.deepEqual(events, ["disposed", "recovered"]);
  assert.deepEqual(f.failures(), []);
});

test("replacement waits for cleanup of a pending SDK acquisition registered in advance", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const path = join(f.dir, "service.ts");
  const events: string[] = [];
  const release = Promise.withResolvers<void>();
  const disposal = Promise.withResolvers<void>();
  const host = f.host(({ onDispose, signal }) => ({
    record: (event: string) => events.push(event),
    acquire() {
      onDispose(async () => {
        disposal.resolve();
        await acquisition;
        events.push("disposed");
      });
      const acquisition = release.promise.then(() => {
        assert(signal.aborted);
        assert.throws(() => onDispose(() => assert.fail("late registration ran")), { name: "AbortError" });
        events.push("acquired");
      });
      return acquisition;
    },
  }));
  writeFileSync(path, `import { acquire } from 'ko:app/tools'; export function main() { void acquire(); }`);
  await host.scan();
  replace(path, `${record} export function main() { record('replacement'); }`);
  const scan = host.scan();
  await Promise.race([disposal.promise, scan.then(() => assert.fail("Cleanup did not start."))]);
  assert.deepEqual(events, []);
  release.resolve();
  await scan;
  assert.deepEqual(f.failures(), []);
  assert.deepEqual(events, ["acquired", "disposed", "replacement"]);
});
