import assert from "node:assert/strict";
import { spawn, type SpawnOptionsWithStdioTuple } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import type { components } from "../ko-api.d.ts";

type Stub = components["schemas"]["AttachStub"];
type Host = components["schemas"]["AttachHost"];

export function stub(t: { after(hook: () => void): void }, socket: string, facts: Omit<Extract<Stub, { type: "attach" }>, "type">) {
  const conn = connect(socket);
  t.after(() => { conn.destroy(); });
  const closed = once(conn, "close");
  void closed.catch(() => {});
  const lines = createInterface({ input: conn })[Symbol.asyncIterator]();
  const send = (record: Stub) => conn.write(JSON.stringify(record) + "\n");
  const read = async (): Promise<Host | undefined> => {
    const timeout = new AbortController();
    try {
      return await Promise.race([lines.next().then(result => result.done ? undefined : JSON.parse(result.value)),
        setTimeout(5000, undefined, { signal: timeout.signal }).then(() => { throw Error(`No record for stub ${facts.pid}`); })]);
    } finally { timeout.abort(); }
  };
  send({ type: "attach", ...facts });
  return { closed, close: () => conn.end(), read, send };
}

export async function scratch(t: TestContext) {
  const build = join(import.meta.dirname, "build");
  await mkdir(build, { recursive: true });
  const dir = await mkdtemp(join(build, "test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export function fakeBrowserPath(cwd: string, base = process.env.PATH ?? ''): string {
  const bin = join(cwd, "browser-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, process.platform === "darwin" ? "open" : "xdg-open"),
    `#!/bin/sh\nif [ -n "$APP_OPEN_LOG" ]; then printf '%s\\n' "$1" > "$APP_OPEN_LOG"; fi\n`, { mode: 0o755 });
  return base ? `${bin}:${base}` : bin;
}

export function browserChild(command: string, args: string[], { cwd, env }: { cwd: string; env?: NodeJS.ProcessEnv }) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, PATH: fakeBrowserPath(cwd), ...env, TMPDIR: cwd };
  delete childEnv.KO_PANE;
  delete childEnv.KO_PANE_TOKEN;
  const child = spawn(command, args, { cwd, env: childEnv,
    stdio: ["ignore", "pipe", "pipe"] } satisfies SpawnOptionsWithStdioTuple<"ignore", "pipe", "pipe">);
  const closed = Promise.withResolvers<number | null>();
  child.once("close", code => closed.resolve(code));
  const stdout = createInterface({ input: child.stdout });
  const stderr = createInterface({ input: child.stderr });
  const errors: string[] = [];
  stderr.on("line", text => errors.push(text));
  async function line(lines: typeof stdout, match?: RegExp): Promise<string> {
    const found = Promise.withResolvers<string>();
    const listen = (line: string) => { if (!match || match.test(line)) found.resolve(line); };
    lines.on("line", listen);
    try {
      return await Promise.race([found.promise, once(AbortSignal.timeout(5000), "abort").then(() => {
        throw new Error(`Timed out waiting for ${match ?? "browser output"}\n${errors.join("\n")}`);
      })]);
    } finally { lines.off("line", listen); }
  }
  return {
    async [Symbol.asyncDispose]() {
      child.kill();
      const stop = AbortSignal.timeout(5000);
      const abort = once(stop, "abort").then(() => { throw new Error("Browser child did not exit"); });
      await Promise.race([closed.promise, abort]);
    },
    pid: child.pid,
    signal: (name: NodeJS.Signals) => child.kill(name),
    closed: closed.promise,
    address: () => line(stdout, /^http:\/\/127\.0\.0\.1:\d+\/$/),
    stdout: (match: RegExp) => line(stdout, match),
    stderr: (match: RegExp) => line(stderr, match),
    errors,
  };
}

export function buildId(document: string): string {
  const id = /const __APP_BUILD__ = "([a-f0-9]+)";/.exec(document)?.[1];
  assert.ok(id);
  return id;
}

export function sse(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    async frame() {
      let end: number;
      while ((end = buffer.indexOf("\n\n")) < 0) {
        const { done, value } = await reader.read();
        assert.equal(done, false, "SSE ended before the next frame");
        buffer += decoder.decode(value, { stream: true });
      }
      const event = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      return event;
    },
    close: () => reader.cancel(),
  };
}
