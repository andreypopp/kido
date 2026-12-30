import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, watch, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { decodeFrame, encodeFrame, type Reply } from "../tools/wire.ts";
import { initInput, output, reportLine } from "./control.ts";

const entry = fileURLToPath(new URL("./process.ts", import.meta.url));
const grant = "b".repeat(64);
const pins = { instance: "a".repeat(32), session: "session_2", database: "00000000-0000-4000-8000-000000000002" };
const service = { id: "00000000-0000-4000-8000-000000000001", name: "example" };
const diagnostic = { kind: "failed", path: ".koapp/services/bad.ts", error: "Service could not start or stop." };
const line = (value: unknown) => JSON.stringify(value) + "\n";
type Frame = { type: "started" | "alive" } | { type: "report"; failures: (typeof diagnostic)[] };
type Message<T> = T extends "report" ? Extract<Frame, { type: "report" }> : { type: T };

function directory(root: string) {
  const { dev, ino } = statSync(root, { bigint: true });
  return { root, device: String(dev), inode: String(ino) };
}

function fixture(t: TestContext) {
  const scratch = mkdtempSync(join(realpathSync("/tmp"), "ks-"));
  const root = join(scratch, "project");
  const services = join(root, ".koapp/services");
  mkdirSync(services, { recursive: true });
  const binding = { ...pins, grant, socket: join(scratch, "s"), stateHome: join(scratch, "state") };
  const init = { type: "init", project: { type: "approved", ...directory(root) }, binding };
  const children: { control: Duplex; exited: Promise<unknown> }[] = [];
  const peers: Socket[] = [];
  const server = createServer();
  t.after(async () => {
    for (const { control } of children) control.destroy();
    for (const peer of peers) peer.destroy();
    await Promise.all(children.map(({ exited }) => exited));
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(scratch, { recursive: true, force: true });
  });

  function child(lifeline: "pipe" | "ignore" = "pipe") {
    const child = spawn(process.execPath, [entry], {
      cwd: root, env: { HOME: scratch }, stdio: ["ignore", "pipe", "pipe", "pipe", lifeline],
    });
    const control = child.stdio[3] as Duplex;
    control.on("error", () => {});
    const lines = createInterface({ input: control });
    lines.on("error", () => {});
    const frames: string[] = [];
    lines.on("line", text => frames.push(text));
    const stream = lines[Symbol.asyncIterator]();
    let stdio = "";
    for (const pipe of [child.stdout!, child.stderr!]) pipe.on("data", bytes => { stdio += bytes.toString(); });
    const exited = once(child, "close", { signal: AbortSignal.timeout(7000) }).then(status => {
      assert.deepEqual(status.slice(1), [null]);
      assert.equal(stdio, "");
      assert.equal(frames.join("\n").includes(grant), false);
      return { code: status[0], frames: frames.map(text => JSON.parse(text) as Frame) };
    });
    void exited.catch(() => {});
    children.push({ control, exited });
    return {
      control, exited,
      async next<T extends Frame["type"]>(type: T, match: (value: Message<T>) => boolean = () => true) {
        for (;;) {
          const { value, done } = await stream.next();
          assert.equal(done, false, `Control closed before ${type}.`);
          const frame = JSON.parse(value) as Message<T>;
          if (frame.type === type && match(frame)) return frame;
        }
      },
    };
  }

  async function broker({ holdReady = false, refuse = false } = {}) {
    const ready = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    const replaced = Promise.withResolvers<void>();
    let secret: string | undefined;
    server.on("connection", socket => {
      const index = peers.push(socket);
      socket.on("error", () => {});
      socket.once("close", () => { if (index === 1) disconnected.resolve(); });
      const connection = index.toString(16).padStart(32, "0");
      let id = 0;
      let authenticated = false;
      const send = (reply: Reply) => socket.write(encodeFrame("reply", reply, authenticated ? "established" : "pre_auth"));
      createInterface({ input: socket }).on("error", () => {}).on("line", text => {
        const bytes = Buffer.from(text + "\n");
        if (++id === 1) {
          assert.deepEqual(decodeFrame("clientHello", bytes), { type: "host_hello", version: 1, grant });
          socket.write(encodeFrame("serverHello", refuse
            ? { type: "refused", kind: "refused", message: `Hidden ${grant}` }
            : { type: "welcome", version: 1, ...pins, connection }));
          return;
        }
        const frame = decodeFrame("request", bytes, authenticated ? "established" : "pre_auth");
        assert.equal(frame.id, id - 1);
        switch (frame.type) {
          case "enroll":
            assert.equal(index, 1);
            assert.equal(frame.name, service.name);
            assert.equal(frame.title, "Example");
            assert.equal(frame.description, "");
            secret = frame.secret;
            send({ type: "enrolled", id: frame.id, service });
            break;
          case "auth":
            assert.deepEqual(frame.credential, { service, secret });
            assert.equal(frame.title, "Example");
            assert.equal(frame.description, "");
            send({ type: "authenticated", id: frame.id, service });
            authenticated = true;
            break;
          case "ready":
            assert.equal(authenticated, true);
            if (!holdReady) send({ type: "ready", id: frame.id });
            (index === 1 ? ready : replaced).resolve();
            break;
          default: assert.fail("Unexpected broker request.");
        }
      });
    });
    server.listen(binding.socket);
    await once(server, "listening", { signal: AbortSignal.timeout(2000) });
    return { ready: ready.promise, disconnected: disconnected.promise, replaced: replaced.promise };
  }

  return { scratch, root, services, init, child, broker, set: (name: string, source: string) => writeFileSync(join(services, name), source) };
}

const connected = `import { enrollAndConnect } from 'ko:app/tools';
import { writeFileSync } from 'node:fs';
export async function main() {
  const service = await enrollAndConnect('example', { title: 'Example', description: '' });
  service.signal.addEventListener('abort', () => writeFileSync('disconnected', 'yes'));
  await service.ready();
  setInterval(() => {}, 10000);
  return { close() { writeFileSync('closed', typeof version === 'undefined' ? 'first' : String(version)); } };
}`;

test("starts, reports the first empty scan, and closes with no services directory", { timeout: 7000 }, async t => {
  const f = fixture(t);
  rmSync(f.services, { recursive: true });
  const c = f.child();
  const init = line(f.init);
  c.control.write(init.slice(0, 3));
  c.control.write(init.slice(3));
  assert.deepEqual(await c.next("started"), { type: "started" });
  assert.deepEqual(await c.next("report"), { type: "report", failures: [] });
  c.control.end();
  assert.deepEqual(await c.exited, { code: 0, frames: [{ type: "started" }, { type: "report", failures: [] }] });
});

test("refuses invalid bootstrap without reading or starting services", { timeout: 7000 }, async t => {
  const f = fixture(t);
  const marker = join(f.root, "launched");
  f.set("main.ts", `import { writeFileSync } from 'node:fs'; writeFileSync('launched','yes'); export function main() {}`);
  const valid = line(f.init);
  await Promise.all([
    Buffer.from([0xc3, 10]), "x".repeat(65_536), valid + valid, valid.slice(0, -1),
    line({ ...f.init, owner: grant }), line({ ...f.init, TYPE: "init" }),
    line({ ...f.init, project: { ...f.init.project, device: "01" } }),
    line({ ...f.init, project: { ...f.init.project, root: f.root + "/." } }),
    line({ ...f.init, project: { type: "approved", ...directory(f.scratch) } }),
    line({ ...f.init, project: { ...f.init.project, inode: "0" } }),
    line({ ...f.init, binding: { ...f.init.binding, stateHome: "." } }),
    line({ ...f.init, binding: { ...f.init.binding, session: "session_18446744073709551616" } }),
    line({ ...f.init, binding: { ...f.init.binding, grant: "bad" } }),
  ].map(async input => {
    const c = f.child();
    c.control.end(input);
    assert.deepEqual(await c.exited, { code: 1, frames: [] });
  }));
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(f.init.binding.stateHome), false);
});

test("does not start without a watchdog", { timeout: 7000 }, async t => {
  const f = fixture(t);
  writeFileSync(join(f.services, "bad.ts"), 'import { writeFileSync } from "node:fs"; writeFileSync("ran", ""); export function main() {}');
  const c = f.child("ignore");
  c.control.write(line(f.init));
  assert.deepEqual(await c.exited, { code: 1, frames: [] });
  assert.equal(existsSync(join(f.root, "ran")), false);
});

test("times out a partial init", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let failures = 0;
  const input = initInput(() => assert.fail("Partial input was accepted."), () => { failures++; });
  input.read(Buffer.from("{"));
  t.mock.timers.tick(4999);
  assert.equal(failures, 0);
  t.mock.timers.tick(1);
  assert.equal(failures, 1);
});

test("rejects further input in a later frame", { timeout: 7000 }, async t => {
  const f = fixture(t);
  const c = f.child();
  c.control.write(line(f.init));
  await c.next("report");
  c.control.write("x");
  assert.equal((await c.exited).code, 1);
});

test("SDK readiness, isolated failures, recovery, reload and clean stop", { timeout: 7000 }, async t => {
  const f = fixture(t);
  const broker = await f.broker();
  f.set("main.ts", connected);
  f.set("bad.ts", `export function main() { throw new Error(${JSON.stringify(`Project directory changed. Start the dashboard again. SECRET ${grant}\n at fake:123`)}); }`);
  const c = f.child();
  c.control.write(line(f.init));
  await broker.ready;
  assert.deepEqual(await c.next("report"), { type: "report", failures: [diagnostic] });
  f.set("main.ts", connected + "\nexport const version = 2;");
  await Promise.all([broker.disconnected, broker.replaced]);
  f.set("bad.ts", "export const wrong = true;");
  await c.next("report", frame => frame.failures[0]?.error === "Expected an exported main() function.");
  rmSync(join(f.services, "bad.ts"));
  await c.next("report", frame => frame.failures.length === 0);
  await c.next("alive");
  c.control.end();
  const { code, frames } = await c.exited;
  assert.equal(code, 0);
  assert.equal(frames[0].type, "started");
  assert.equal(frames.filter(frame => frame.type === "report").length, 3);
  assert.equal(readFileSync(join(f.root, "closed"), "utf8"), "2");
  assert.equal(existsSync(join(f.root, "disconnected")), true);
});

test("started and heartbeat precede completion; EOF aborts a pending SDK call", { timeout: 7000 }, async t => {
  const f = fixture(t);
  const broker = await f.broker({ holdReady: true });
  f.set("main.ts", connected);
  const c = f.child();
  c.control.write(line(f.init));
  await c.next("started");
  await broker.ready;
  await c.next("alive");
  c.control.end();
  const { code, frames } = await c.exited;
  assert.equal(code, 0);
  assert.equal(frames.some(frame => frame.type === "report"), false);
  assert.equal(existsSync(join(f.root, "disconnected")), true);
  assert.equal(existsSync(join(f.root, "closed")), false);
  await broker.disconnected;
});

test("a throwing close exits nonzero and still closes its sibling", { timeout: 7000 }, async t => {
  const f = fixture(t);
  f.set("bad.ts", `export function main() { return { close() { throw new Error(${JSON.stringify(grant)}); } }; }`);
  f.set("sibling.ts", `import { writeFileSync } from 'node:fs';
    export function main() { return { close() { writeFileSync('closed', 'yes'); } }; }`);
  const c = f.child();
  c.control.write(line(f.init));
  assert.deepEqual(await c.next("report"), { type: "report", failures: [] });
  c.control.end();
  assert.equal((await c.exited).code, 1);
  assert.equal(readFileSync(join(f.root, "closed"), "utf8"), "yes");
});

test("EOF starts sibling cleanup while a scan retires a hung service", { timeout: 7000 }, async t => {
  const f = fixture(t);
  const hung = (marker: string) => `import { writeFileSync } from 'node:fs';
    export function main() { return { close() { writeFileSync('${marker}', 'yes'); return new Promise(() => {}); } }; }`;
  f.set("hung.ts", hung("retiring"));
  f.set("sibling.ts", hung("closing"));
  async function marked(name: string) {
    const signal = AbortSignal.timeout(2000);
    const events = watch(f.root, { signal });
    try {
      while (!existsSync(join(f.root, name))) await once(events, "change", { signal });
    } finally { events.close(); }
  }
  const c = f.child();
  c.control.write(line(f.init));
  await c.next("report");
  rmSync(join(f.services, "hung.ts"));
  await marked("retiring");
  const stop = performance.now();
  c.control.end();
  await marked("closing");
  assert.equal((await c.exited).code, 1);
  assert.ok(performance.now() - stop < 4800, "The process exceeded its cleanup budget.");
});

test("broker refusal and entry escape report safely without loading the target", { timeout: 7000 }, async t => {
  const f = fixture(t);
  await f.broker({ refuse: true });
  const outside = join(f.scratch, "outside.ts");
  writeFileSync(outside, `import { writeFileSync } from 'node:fs'; writeFileSync('escaped','yes'); export function main() {}`);
  symlinkSync(outside, join(f.services, `${grant}.ts`));
  f.set("main.ts", connected);
  f.set("syntax.ts", `export function ${grant}(`);
  f.set("revoked.ts", `export function main() { throw new Error('Project directory changed. Start the dashboard again.'); }`);
  const c = f.child();
  c.control.write(line(f.init));
  const { failures } = await c.next("report");
  assert.deepEqual(failures, [
    { kind: "failed", path: ".koapp/services/[redacted].ts", error: "Service path is outside the approved directories" },
    { ...diagnostic, path: ".koapp/services/main.ts" },
    { ...diagnostic, path: ".koapp/services/revoked.ts" },
    { ...diagnostic, path: ".koapp/services/syntax.ts", error: "Service build failed." },
  ]);
  c.control.end();
  assert.equal((await c.exited).code, 0);
  assert.equal(existsSync(join(f.root, "escaped")), false);
  assert.equal(existsSync(f.init.binding.stateHome), false);
});

test("external identity loss revokes the launch, even at the same target path", { timeout: 7000 }, async t => {
  const f = fixture(t);
  const external = join(f.scratch, "external");
  renameSync(f.services, external);
  symlinkSync(external, f.services);
  f.set("main.ts", "export function main() {}");
  const init = { ...f.init, project: { ...f.init.project, external: directory(external) } };
  const c = f.child();
  c.control.write(line(init));
  await c.next("report");
  renameSync(external, external + "-old");
  mkdirSync(external);
  f.set("main.ts", `import { writeFileSync } from 'node:fs'; writeFileSync('escaped','yes'); export function main() {}`);
  const { code, frames } = await c.exited;
  assert.equal(code, 1);
  assert.deepEqual(frames, [{ type: "started" }, { type: "report", failures: [] }]);
  assert.equal(existsSync(join(f.root, "escaped")), false);
});

test("reports fit the encoded limit with whole failures and explicit overflow", () => {
  const root = "/trusted";
  const errors = Array.from({ length: 300 }, (_, i) => ({
    kind: "failed" as const, path: `${root}/.koapp/services/${i}\x1b${"界".repeat(500)}.ts`, error: grant,
  }));
  const report = reportLine(root, errors);
  assert.ok(Buffer.byteLength(report) <= 65_536);
  assert.equal(report.endsWith("\n"), true);
  const { failures } = JSON.parse(report);
  assert.ok(failures.length > 1 && failures.length < errors.length);
  assert.ok(failures[0].path.startsWith(".koapp/services/0 界"));
  assert.equal(failures[0].error, diagnostic.error);
  assert.deepEqual(failures.at(-1), {
    kind: "failed", path: ".koapp/services", error: "Additional service failures omitted.",
  });
});

test("output alternates pending heartbeats and reports, and coalesces both", () => {
  const sent: string[] = [];
  const callbacks: (() => void)[] = [];
  const writer = output((line, done) => { sent.push(line); callbacks.push(() => done()); }, () => assert.fail("Unexpected write failure."));
  const failure = (name: string) => [{ ...diagnostic, kind: "failed" as const, path: `/root/.koapp/services/${name}.ts` }];
  const offer = (name: string) => writer.report("/root", failure(name));
  const started = '{"type":"started"}\n';
  const alive = '{"type":"alive"}\n';
  writer.start(() => {});
  offer("old");
  offer("latest");
  writer.alive();
  writer.alive();
  assert.deepEqual(sent, [started]);
  callbacks.shift()!();
  writer.alive();
  callbacks.shift()!();
  const latest = reportLine("/root", failure("latest"));
  assert.deepEqual(sent, [started, alive, latest]);
  offer("changed");
  callbacks.shift()!();
  const changed = reportLine("/root", failure("changed"));
  assert.deepEqual(sent, [started, alive, latest, alive]);
  callbacks.shift()!();
  offer("changed");
  callbacks.shift()!();
  assert.deepEqual(sent, [started, alive, latest, alive, changed]);
  writer.alive();
  writer.stop();
  callbacks.shift()!();
  offer("stopped");
  assert.deepEqual(sent, [started, alive, latest, alive, changed, alive]);
});

test("a stalled control write fails without flushing a pending report", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const lines: string[] = [];
  let failures = 0;
  const writer = output(line => { lines.push(line); }, () => { failures++; writer.stop(); });
  writer.start(() => assert.fail("The stalled write did not finish."));
  writer.report("/root", []);
  t.mock.timers.tick(3000);
  assert.equal(failures, 1);
  assert.deepEqual(lines, ['{"type":"started"}\n']);
});
