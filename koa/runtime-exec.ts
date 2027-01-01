import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import os from "node:os";
import { errorText, isRecord, isString } from "./text.ts";
import type { components } from "../webview/ko-api.d.ts";
import type { JobEnd } from "./records.ts";
type Api = components["schemas"];
export const KO_TIMEOUT_MS = 5000;
export const envMs = (env: NodeJS.ProcessEnv, key: string, fallback: number): number => Number(env[key]) || fallback;
type RunResult = { ok: true; out: string; raw: string } | { ok: false; error: string; code?: number; out: string; err: string };

type ExecResult = { end: JobEnd };
const EXEC_CHUNK = 64 * 1024;
const isNodeSignal = (signal: string): signal is NodeJS.Signals => Object.hasOwn(os.constants.signals, signal);
function isExecServer(value: unknown): value is Api["ExecServer"] {
  if (!isRecord(value)) return false;
  if (value.type === "stdout" || value.type === "stderr") return isString(value.data);
  if (value.type === "exit") return typeof value.status === "number" || isString(value.signal);
  return value.type === "error" && isString(value.message);
}

export function lineReader(hold: { partial: Buffer }, onLine: (line: string) => void, cap?: { bytes: number; overflow(): void }): (chunk: Buffer) => void {
  // The pieces of the open line are joined only at its newline: a copy for each chunk blocks on a long line.
  let parts = [hold.partial], held = hold.partial.length;
  return (chunk) => {
    let rest = chunk;
    for (let at = rest.indexOf(0x0a); at >= 0; at = rest.indexOf(0x0a)) {
      if (cap && held + at > cap.bytes) { cap.overflow(); return; }
      const line = Buffer.concat([...parts, rest.subarray(0, at)]).toString("utf8");
      parts = []; held = 0;
      rest = rest.subarray(at + 1);
      if (line) onLine(line);
    }
    if (cap && held + rest.length > cap.bytes) { cap.overflow(); return; }
    if (rest.length) { parts.push(Buffer.from(rest)); held += rest.length; }
  };
}

export function openStream(ko: string, path: string, env: NodeJS.ProcessEnv, stderr: "pipe" | "ignore" = "ignore", cwd?: string): ChildProcess {
  const child = spawn(ko, ["api", "--stream", path], { stdio: ["pipe", "pipe", stderr], env, cwd });
  child.on("error", () => {});
  child.stdin?.on("error", () => {});
  return child;
}

export type ExecOptions = {
  env: NodeJS.ProcessEnv;
  onSpawn?: (child: ChildProcess, completion: Promise<ExecResult>) => void;
  argv: string[];
  cwd?: string;
  requestEnv?: Record<string, string>;
  input?: Buffer;
  signal?: AbortSignal;
  onStdout?: (data: Buffer<ArrayBuffer>) => void;
  onStderr?: (data: Buffer) => void;
};

export function runtimeExec(ko: string, runtime: string, opts: ExecOptions): Promise<ExecResult> {
  if (opts.signal?.aborted) return Promise.reject(new Error("aborted"));
  const child = openStream(ko, `/runtimes/${runtime}/exec`, opts.env, "pipe");
  const completion = new Promise<ExecResult>((resolve, reject) => {
    const stdin = child.stdin;
    let ended: ExecResult | Error | undefined;
    let aborted = false;
    const stderr: Buffer[] = [];
    const onAbort = (): void => {
      aborted = true;
      child.kill();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const send = (message: Api["ExecClient"]): boolean => stdin?.write(JSON.stringify(message) + "\n") ?? false;
    send({ type: "exec", argv: opts.argv, ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }), ...(opts.requestEnv === undefined ? {} : { env: opts.requestEnv }), stdin: opts.input !== undefined });
    const input = opts.input ?? Buffer.alloc(0);
    void (async () => {
      for (let at = 0; at < input.length && !stdin?.destroyed; at += EXEC_CHUNK) {
        if (!send({ type: "stdin", data: input.subarray(at, at + EXEC_CHUNK).toString("base64") })) {
          await new Promise<void>((done) => {
            const resume = (): void => {
              stdin?.off("drain", resume);
              child.off("close", resume);
              done();
            };
            stdin?.once("drain", resume);
            child.once("close", resume);
          });
        }
      }
      if (opts.input !== undefined) send({ type: "eof" });
      stdin?.end();
    })();
    child.stdout?.on(
      "data",
      lineReader({ partial: Buffer.alloc(0) }, (line) => {
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          return;
        }
        if (!isExecServer(message)) return;
        if ("data" in message) (message.type === "stdout" ? opts.onStdout : opts.onStderr)?.(Buffer.from(message.data, "base64"));
        else if ("status" in message) ended = { end: { type: "exit", code: message.status } };
        else if ("signal" in message) {
          const signal = `SIG${message.signal}`;
          ended = {
            end: isNodeSignal(signal) ? { type: "signal", signal } : { type: "failed", message: "the command ended with an unknown signal" },
          };
        }
        else if ("message" in message) ended = new Error(message.message);
      }),
    );
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    const finish = (): void => opts.signal?.removeEventListener("abort", onAbort);
    child.on("error", (error) => {
      finish();
      reject(error);
    });
    child.on("close", () => {
      finish();
      if (aborted) reject(new Error("aborted"));
      else if (ended instanceof Error) reject(ended);
      else if (ended) resolve(ended);
      else reject(new Error(Buffer.concat(stderr).toString("utf8").trim() || "the exec session ended without an exit"));
    });
  });
  opts.onSpawn?.(child, completion);
  return completion;
}

export type CommandEnv = { env: NodeJS.ProcessEnv; cwd: string };

export async function runCommand(command: string, args: string[], opts: CommandEnv & { timeoutMs: number; input?: string }): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"], env: opts.env, cwd: opts.cwd });
    if (opts.input !== undefined) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(opts.input);
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const finish = (result: RunResult): void => {
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ ok: false, error: `${command} timed out after ${opts.timeoutMs}ms`, out: "", err: "" });
    }, opts.timeoutMs);
    timer.unref();
    child.stdout?.on("data", (c: Buffer) => stdout.push(c));
    child.stderr?.on("data", (c: Buffer) => stderr.push(c));
    child.on("error", (err) => finish({ ok: false, error: errorText(err), out: "", err: "" }));
    child.on("close", (code) => {
      const out = Buffer.concat(stdout).toString("utf8");
      const err = Buffer.concat(stderr).toString("utf8");
      if (code === 0) finish({ ok: true, out: out.trim(), raw: out });
      else finish({ ok: false, error: err.trim() || `${command} exited with code ${code}`, ...(code === null ? {} : { code }), out, err });
    });
  });
}

export type Reply = { status: number; body: string } | { error: string };

export const apiArgs = (method: string, path: string, body: unknown): string[] => [
  "api",
  ...(method === "GET" ? [] : ["-X", method]),
  ...(body === undefined ? [] : ["--input", "-"]),
  path,
];

export function apiCallSync({ env, cwd }: CommandEnv, method: string, path: string, body: unknown, timeout = 1000, ko = "ko"): void {
  spawnSync(ko, apiArgs(method, path, body), { env, cwd, timeout, input: JSON.stringify(body), stdio: ["pipe", "ignore", "ignore"] });
}

export async function apiCall({ env, cwd }: CommandEnv, method: string, path: string, body?: unknown, timeoutMs = KO_TIMEOUT_MS): Promise<Reply> {
  const res = await runCommand("ko", apiArgs(method, path, body), { timeoutMs, env, cwd, input: body === undefined ? undefined : JSON.stringify(body) });
  if (res.ok) return { status: 200, body: res.raw };
  const status = /ko api: HTTP (\d+)/.exec(res.err)?.[1];
  return status ? { status: Number(status), body: res.out.trim() } : { error: res.error };
}
