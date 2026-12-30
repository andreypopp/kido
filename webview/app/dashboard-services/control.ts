import { isUtf8 } from "node:buffer";
import type { serviceHost } from "./host.ts";

const limit = 65_536;
const services = ".koapp/services";
const initMs = 5000;
const writeMs = 3000;
// An uncaught error must not delay the end of the host.
const fatalMs = 500;
export type Rows = Parameters<Parameters<typeof serviceHost>[1]["report"]>[0];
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

function shownPath(root: string, path: string): string {
  const prefix = `${root === "/" ? "" : root}/${services}`;
  const tail = path.startsWith(`${prefix}/`) ? path.slice(prefix.length + 1) : "";
  const name = tail.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/[0-9a-f]{32,}/gi, "[redacted]").slice(0, 512).toWellFormed();
  return name ? `${services}/${name}` : services;
}

export function fatalLine(root: string, failure: Extract<Rows[number], { kind: "failed" }>): string {
  return JSON.stringify({ type: "fatal", failure: { ...failure, path: shownPath(root, failure.path) } }) + "\n";
}

export function reportLine(root: string, rows: Rows): string {
  const prefix = '{"type":"report","failures":[';
  const suffix = "]}\n";
  const overflow = JSON.stringify({ kind: "failed", path: services, error: "Additional service failures omitted." });
  const shown = rows.map(row => ({ ...row, path: shownPath(root, row.path) }));
  let entries = shown.map(row => JSON.stringify(row));
  const size = () => Buffer.byteLength(prefix + entries.join(",") + suffix);
  if (size() > limit) entries = shown.map(row => JSON.stringify(row.kind === "failed" ? { ...row, stack: undefined } : row));
  if (size() > limit) {
    let length = prefix.length + suffix.length + overflow.length;
    let kept = 0;
    for (const entry of entries) {
      length += Buffer.byteLength(entry) + 1;
      if (length > limit) break;
      kept++;
    }
    entries = [...entries.slice(0, kept), overflow];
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
  let afterWrite: (() => void) | undefined;

  function send(line: string, type: typeof lastType, done?: () => void) {
    lastType = type;
    const deadline = performance.now() + writeMs;
    timer = setTimeout(fail, writeMs);
    try {
      write(line, error => {
        if (stopped) { afterWrite?.(); return; }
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
    report(root: string, rows: Rows) {
      if (stopped) return;
      const line = reportLine(root, rows);
      report = line === last ? undefined : line;
      flush();
    },
    /** The last message. `done` runs one time, when it is written or after its limit. */
    fatal(line: string, done: () => void) {
      if (stopped) return;
      stopped = true;
      report = undefined;
      clearTimeout(timer);
      let ended = false;
      const end = () => {
        if (ended) return;
        ended = true;
        clearTimeout(deadline);
        done();
      };
      const deadline = setTimeout(end, fatalMs);
      const send = () => {
        try { write(line, end); }
        catch { end(); }
      };
      if (timer) afterWrite = send;
      else send();
    },
    alive() { if (!stopped) { alive = true; flush(); } },
    stop() { stopped = true; report = undefined; clearTimeout(timer); },
  };
}
