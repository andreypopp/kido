import assert from "node:assert/strict";
import { spawn, type SpawnOptionsWithStdioTuple } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";

export function browserChild(t: TestContext, command: string, args: string[], { cwd, env }: { cwd: string; env?: NodeJS.ProcessEnv }) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env, TMPDIR: cwd };
  delete childEnv.KO_PANE;
  delete childEnv.KO_PANE_TOKEN;
  const child = spawn(command, args, { cwd, env: childEnv,
    stdio: ["ignore", "pipe", "pipe"] } satisfies SpawnOptionsWithStdioTuple<"ignore", "pipe", "pipe">);
  const closed = Promise.withResolvers<void>();
  child.once("close", () => closed.resolve());
  t.after(async () => {
    child.kill();
    const stop = AbortSignal.timeout(5000);
    const abort = once(stop, "abort").then(() => { throw new Error("Browser child did not exit"); });
    await Promise.race([closed.promise, abort]);
  });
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
    pid: child.pid,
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
