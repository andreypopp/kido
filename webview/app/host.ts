import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Remote } from "../index.ts";
import type { components } from "../ko-api.d.ts";

type Stub = components["schemas"]["AttachStub"];
type RecordOut = components["schemas"]["AttachHost"];
export type Problem = { path: string; message: string };
const maxLine = 1024 * 1024;

export type Link = {
  send(record: RecordOut): void;
  close(): void;
  onStatus: Remote["onStatus"];
  onEnd: Remote["onEnd"];
};

export function remote(link: Link): Remote {
  return {
    serve: path => link.send({ type: "socket", path }),
    onStatus: link.onStatus,
    onEnd: link.onEnd,
    show: path => link.send({ type: "show", path }),
    hide: () => link.send({ type: "hide" }),
  };
}

export async function checkHost(command: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<Problem[]> {
  const found = Promise.withResolvers<Problem[]>();
  const failed = (message: string) => found.resolve([{ path: command[0]!, message }]);
  // `ko webview attach` in a page pane ends at the end of its stdin; a FIFO that is open for both directions has none.
  const child = spawn("/bin/sh", ["-c", 'mkfifo -m 600 "$0" && exec 3<>"$0" && rm "$0" && exec "$@" <&3 3>&-', join(tmpdir(), `ko-app-${randomUUID()}`), ...command],
    { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", part => { errors = (errors + part).slice(-4096); });
  createInterface({ input: child.stdout }).once("line", line => {
    try {
      const problems: Problem[] = JSON.parse(line);
      if (!Array.isArray(problems) || !problems.every(problem => typeof problem?.path === "string" && typeof problem.message === "string")) throw new Error();
      found.resolve(problems);
    } catch { failed(`Invalid check answer: ${line.slice(0, 4096)}`); }
  });
  child.on("error", error => failed(error.message));
  child.on("close", status => failed(errors.trim() || `The check ended with no answer (${status ?? child.signalCode})`));
  const timer = setTimeout(() => { failed("The check did not answer in 70 s"); child.kill(); }, 70_000);
  try { return await found.promise; }
  finally {
    clearTimeout(timer);
    child.unref();
    child.stdout.destroy();
    child.stderr.destroy();
  }
}

export function host(path: string, attach: (link: Link, args: string[], env: NodeJS.ProcessEnv, cwd: string, pid: number) => void, idle: () => void) {
  let first = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pendingLinks = new Set<Socket>();
  const listener = createServer(socket => {
    pendingLinks.add(socket);
    const pending: Buffer[] = [];
    let pendingBytes = 0;
    let attached = false, ended = false;
    let status: Parameters<Link["onStatus"]>[0] | undefined;
    const endings: (() => void)[] = [];
    const end = () => {
      if (ended) return;
      ended = true;
      pendingLinks.delete(socket);
      for (const handle of endings.splice(0)) handle();
    };
    socket.on("end", end).on("close", end).on("error", () => socket.destroy());
    const link: Link = {
      send(record) {
        if (ended || socket.writableEnded) return;
        const line = JSON.stringify(record) + "\n";
        if (Buffer.byteLength(line) > maxLine) socket.destroy();
        else socket.write(line);
      },
      close() {
        if (socket.destroyed) return;
        const deadline = setTimeout(() => socket.destroy(), 5000);
        socket.once("close", () => clearTimeout(deadline));
        socket.end(() => socket.destroy());
      },
      onStatus(handle) { status = handle; },
      onEnd(handle) { if (ended) handle(); else endings.push(handle); },
    };
    socket.on("data", chunk => {
      for (let from = 0; from < chunk.length;) {
        const newline = chunk.indexOf(10, from);
        const part = chunk.subarray(from, newline < 0 ? chunk.length : newline);
        pendingBytes += part.length;
        if (pendingBytes >= maxLine) { socket.destroy(); return; }
        pending.push(part);
        if (newline < 0) return;
        let record: Stub;
        try { record = JSON.parse(Buffer.concat(pending, pendingBytes).toString("utf8")); }
        catch { socket.destroy(); return; }
        pending.length = 0;
        pendingBytes = 0;
        from = newline + 1;
        if (!record || typeof record !== "object") { socket.destroy(); return; }
        if (!attached) {
          if (record.type !== "attach" || !Array.isArray(record.args) || !record.args.every(arg => typeof arg === "string")
            || !Number.isInteger(record.pid) || record.pid <= 0 || record.pid > 0xffff_ffff
            || typeof record.cwd !== "string" || !record.env || typeof record.env !== "object" || Array.isArray(record.env)
            || !Object.values(record.env).every(value => typeof value === "string")) { socket.destroy(); return; }
          attached = true;
          pendingLinks.delete(socket);
          first = true;
          clearTimeout(timer);
          attach(link, record.args, record.env, record.cwd, record.pid);
        } else if (record.type === "surface" || record.type === "supported") status?.(record);
        else { socket.destroy(); return; }
      }
    });
  });
  listener.listen(path, () => {
    chmodSync(path, 0o600);
    if (!first) timer = setTimeout(idle, 10_000);
  });
  let closed: Promise<void> | undefined;
  return () => closed ??= new Promise<void>(resolve => {
    clearTimeout(timer);
    listener.close(() => resolve());
    for (const socket of pendingLinks) socket.destroy();
  });
}
