import { isUtf8 } from "node:buffer";
import type { serviceHost } from "./host.ts";

const limit = 65_536;
const services = ".koapp/services";
const initMs = 5000;
const writeMs = 3000;
export type Failures = Parameters<Parameters<typeof serviceHost>[1]["report"]>[0];
type Pulse = "alive" | "started";

export function initInput(receive: (value: unknown) => void, fail: () => void) {
  const deadline = performance.now() + initMs;
  const timer = setTimeout(fail, initMs);
  let input: Buffer | undefined = Buffer.alloc(limit);
  let used = 0;
  function stop() {
    clearTimeout(timer);
    input = undefined;
  }
  return {
    stop,
    read(chunk: Buffer) {
      const lf = chunk.indexOf(10);
      if (!input || performance.now() >= deadline || used + chunk.length > limit
          || (lf < 0 ? used + chunk.length === limit : lf !== chunk.length - 1)) { fail(); return; }
      chunk.copy(input, used);
      used += chunk.length;
      if (lf < 0) return;
      const bytes = input.subarray(0, used - 1);
      stop();
      try {
        if (!isUtf8(bytes) || bytes.includes(13)) throw new Error();
        receive(JSON.parse(bytes.toString()));
      } catch { fail(); }
    },
  };
}

const safeErrors = new Set([
  "Expected an exported main() function.", "Expected main() to return an object or void.",
  "Expected close to be a function.", "Service build timed out.", "Service startup timed out.",
  "Expected a stable, regular service file.", "Service path is outside the approved directories",
]);

export function reportLine(root: string, failures: Failures): string {
  const prefix = '{"type":"report","failures":[';
  const suffix = "]}\n";
  const overflow = JSON.stringify({ kind: "failed", path: services, error: "Additional service failures omitted." });
  let length = prefix.length + suffix.length;
  const entries: string[] = [];
  const pathPrefix = `${root === "/" ? "" : root}/${services}`;
  for (const { path, error } of failures) {
    const tail = path.startsWith(`${pathPrefix}/`) ? path.slice(pathPrefix.length + 1) : "";
    const name = tail.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/[0-9a-f]{32,}/gi, "[redacted]").slice(0, 512).toWellFormed();
    const entry = JSON.stringify({
      kind: "failed", path: name ? `${services}/${name}` : services,
      error: safeErrors.has(error) ? error : error.startsWith("Build failed with ")
        ? "Service build failed." : "Service could not start or stop.",
    });
    const size = Buffer.byteLength(entry) + (entries.length ? 1 : 0);
    if (length + size > limit) {
      while (length + overflow.length + (entries.length ? 1 : 0) > limit) {
        length -= Buffer.byteLength(entries.pop()!) + (entries.length ? 1 : 0);
      }
      entries.push(overflow);
      break;
    }
    entries.push(entry);
    length += size;
  }
  return prefix + entries.join(",") + suffix;
}

export function output(write: (line: string, done: (error?: Error | null) => void) => void, fail: () => void) {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let last: string | undefined;
  let report: string | undefined;
  let alive = false;
  let lastType: Pulse | "report" | undefined;

  function send(line: string, type: typeof lastType, done?: () => void) {
    lastType = type;
    const deadline = performance.now() + writeMs;
    timer = setTimeout(fail, writeMs);
    try {
      write(line, error => {
        if (stopped) return;
        clearTimeout(timer);
        timer = undefined;
        if (error || performance.now() >= deadline) fail();
        else { done?.(); flush(); }
      });
    } catch { fail(); }
  }

  function flush() {
    if (timer || stopped) return;
    if (alive && (lastType !== "alive" || report === undefined)) {
      alive = false;
      send('{"type":"alive"}\n', "alive");
    } else if (report !== undefined) {
      last = report;
      report = undefined;
      send(last, "report");
    }
  }

  return {
    start(done: () => void) { send('{"type":"started"}\n', "started", done); },
    report(root: string, failures: Failures) {
      if (stopped) return;
      const line = reportLine(root, failures);
      report = line === last ? undefined : line;
      flush();
    },
    alive() { if (!stopped) { alive = true; flush(); } },
    stop() { stopped = true; report = undefined; clearTimeout(timer); },
  };
}
