import { Console } from "node:console";
import { closeSync, constants, lstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { lstat, mkdir, open, rename } from "node:fs/promises";
import { basename, join } from "node:path";
import { Writable } from "node:stream";
import type { Approved } from "../dashboard-trust.ts";
import type { LogEntry, LogTarget } from "../dashboard-types.ts";
import { cut, redact } from "./errors.ts";

export type Level = LogEntry["level"];
export const fileBytes = 5 * 1024 * 1024;
export const queueBytes = 1024 * 1024;
export const textBytes = 16 * 1024;
const tailBytes = 256 * 1024;
const shownEntries = 200;
const { O_APPEND, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_TRUNC, O_WRONLY } = constants;

/** The path is not one we read or write. */
class Refused extends Error {}

/** The header of an entry ends at its first two spaces. */
export function logFile(path: string): string {
  return basename(path).replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, 512).toWellFormed() || "-";
}

function entry(level: Level, file: string, name: string, text: string, secrets: Iterable<string>): string {
  let body = redact(text.toWellFormed(), secrets).replace(/[^\P{Cc}\n\t]|\p{Cf}/gu, " ");
  if (Buffer.byteLength(body) > textBytes) body = `${cut(body, textBytes - Buffer.byteLength("…"))}…`;
  return `${new Date().toISOString()} ${level} ${file} ${name}  ${body.replaceAll("\n", "\n    ")}\n`;
}

/** Faults of the path which stay until a person acts. Others pass, and a later entry tries again. */
function refuse(reason: string) {
  return (error: NodeJS.ErrnoException): never => {
    if (error.code === "EACCES" || error.code === "EPERM") throw new Refused(reason);
    throw error;
  };
}

async function identity(path: string, shown: string) {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory()) throw new Refused(`${shown} is not a directory`);
  return { path, shown, dev: stat.dev, ino: stat.ino };
}

/** The project directory is not ours: each use checks the way to the file again. */
async function directory(project: Approved, create: boolean) {
  const root = await identity(project.root, "the project directory");
  if (String(root.dev) !== project.device || String(root.ino) !== project.inode) throw new Refused("the project directory changed");
  const app = await identity(join(project.root, ".koapp"), ".koapp");
  const path = join(app.path, "logs");
  if (create) {
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") refuse("no permission to create .koapp/logs")(error);
    });
  }
  const logs = await identity(path, ".koapp/logs");
  return { path, way: [root, app, logs] };
}

async function unchanged({ way }: { way: Awaited<ReturnType<typeof identity>>[] }) {
  for (const { path, shown, dev, ino } of way) {
    const now = await identity(path, shown);
    if (now.dev !== dev || now.ino !== ino) throw new Refused(`${shown} changed`);
  }
}

async function openLog(logs: Awaited<ReturnType<typeof directory>>, name: string, flags: number) {
  const shown = `.koapp/logs/${name}`;
  const file = await open(join(logs.path, name), flags | O_NOFOLLOW | O_NONBLOCK, 0o600).catch((error: NodeJS.ErrnoException) => {
    // A link, a directory and a pipe without a reader.
    if (["ELOOP", "EISDIR", "ENXIO"].includes(error.code!)) throw new Refused(`${shown} is not a regular file`);
    return refuse(`no permission for ${shown}`)(error);
  });
  try {
    await unchanged(logs);
    const stat = await file.stat();
    if (!stat.isFile()) throw new Refused(`${shown} is not a regular file`);
    if (stat.nlink !== 1) throw new Refused(`${shown} has more than one link`);
    if (stat.uid !== process.geteuid!()) throw new Refused(`${shown} belongs to another user`);
    return { file, size: stat.size };
  } catch (error) {
    await file.close();
    throw error;
  }
}

/** `written` gets the count of bytes which are in the file, also when a later write fails. */
async function append(project: Approved, data: Buffer, written: (bytes: number) => void) {
  const logs = await directory(project, true);
  const flags = O_WRONLY | O_APPEND | O_CREAT;
  let log = await openLog(logs, "services.log", flags);
  try {
    if (log.size && log.size + data.length > fileBytes) {
      await log.file.close();
      await unchanged(logs);
      await rename(join(logs.path, "services.log"), join(logs.path, "services.log.1")).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOSPC" || error.code === "EIO") throw error;
        throw new Refused("cannot rename .koapp/logs/services.log");
      });
      log = await openLog(logs, "services.log", flags);
    }
    for (let at = 0; at < data.length;) {
      at += (await log.file.write(data, at, data.length - at)).bytesWritten;
      written(at);
    }
  } finally { await log.file.close(); }
}

/** The only writer of the log. No call waits for the disk, and no error of the disk comes back. */
export function serviceLog(project: Approved, secrets: Iterable<string>) {
  let queue: string[] = [];
  let waiting = 0;
  let omitted = 0;
  let writing: Promise<void> | undefined;
  let problem: string | undefined;
  let closed = false;
  // The file can end in a part of a line: of an earlier host, or of a write which failed.
  let torn = true;
  let queued = 0;
  let settled = 0;
  let flushes: { upTo: number; done(): void }[] = [];

  function release(upTo: number) {
    flushes = flushes.filter(flush => flush.upTo > upTo || (flush.done(), false));
  }

  async function drain() {
    await undefined;
    try {
      while (queue.length || omitted) {
        const batch = queue;
        const dropped = omitted;
        queue = [];
        omitted = 0;
        const lines = dropped ? [...batch, entry("warn", "-", "-", `${dropped} entries omitted`, secrets)] : batch;
        const start = torn ? "\n" : "";
        let written = 0;
        try {
          await append(project, Buffer.from(start + lines.join("")), bytes => { written = bytes; });
          torn = false;
          problem = undefined;
        } catch (error) {
          if (written) torn = true;
          let end = start.length;
          const lost = batch.filter(line => (end += Buffer.byteLength(line)) > written).length;
          // The notice itself was not written.
          omitted += lost + (dropped && written < end + Buffer.byteLength(lines.at(-1)!) ? dropped : 0);
          if (error instanceof Refused) problem = `Service log is off: ${error.message}.`;
          return;
        } finally {
          waiting -= batch.reduce((sum, line) => sum + Buffer.byteLength(line), 0);
          settled += batch.length;
          release(settled);
        }
      }
    } finally {
      writing = undefined;
      release(Infinity);
    }
  }

  /** Waits for the entries which are here now, not for later ones. */
  function flush(): Promise<void> {
    if (!writing && queue.length) writing = drain();
    if (!writing) return Promise.resolve();
    return new Promise(done => { flushes.push({ upTo: queued, done }); });
  }

  return {
    /** Why the last write was refused. */
    get problem() { return problem; },
    write(level: Level, file: string, name: string, text: string) {
      if (closed) return;
      const line = entry(level, file, name, text, secrets);
      const size = Buffer.byteLength(line);
      if (waiting + size > queueBytes) omitted++;
      else {
        queue.push(line);
        queued++;
        waiting += size;
      }
      writing ??= drain();
    },
    flush,
    /** Takes no more entries: a service which still prints must not hold the stop. */
    close(): Promise<void> {
      closed = true;
      return flush();
    },
  };
}

async function tail(logs: Awaited<ReturnType<typeof directory>>, name: string, bytes: number): Promise<{ text: string; size: number }> {
  let log;
  try { log = await openLog(logs, name, O_RDONLY); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { text: "", size: 0 };
    throw error;
  }
  try {
    const start = Math.max(0, log.size - bytes);
    const data = Buffer.alloc(log.size - start);
    const { bytesRead } = await log.file.read(data, 0, data.length, start);
    let text = data.toString("utf8", 0, bytesRead);
    // The first line of a cut can look like the start of an entry.
    if (start) text = text.slice(text.indexOf("\n") + 1 || text.length);
    return { text, size: log.size };
  } finally { await log.file.close(); }
}

type Parsed = LogEntry & { name: string };

/** Linear for any line: services write the file, and so can others. */
function header(line: string): Parsed | undefined {
  const end = line.indexOf("  ");
  if (end < 0) return;
  const [time, level, ...rest] = line.slice(0, end).split(" ");
  const name = rest.pop();
  if (!time?.endsWith("Z") || !["debug", "info", "warn", "error"].includes(level!) || !name || !rest.length) return;
  return { time: Date.parse(time), level: level as Level, file: rest.join(" "), name, text: line.slice(end + 2) };
}

function parse(text: string): Parsed[] {
  const entries: Parsed[] = [];
  let open: Parsed | undefined;
  for (const line of text.split("\n")) {
    if (!line) continue;
    if (line.startsWith("    ")) {
      if (open) open.text += `\n${line.slice(4)}`;
      continue;
    }
    open = header(line);
    if (open) entries.push(open);
  }
  return entries;
}

/** The last entries of a service file, or of each file which exports the name. */
export async function readLog(project: Approved, target: LogTarget): Promise<LogEntry[]> {
  let logs;
  try { logs = await directory(project, false); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const last = await tail(logs, "services.log", tailBytes);
  const older = last.size < tailBytes ? (await tail(logs, "services.log.1", tailBytes - last.size)).text : "";
  const all = parse(`${older}\n${last.text}`);
  const files = new Set("file" in target ? [logFile(target.file)]
    : all.filter(item => item.name === target.name).map(item => item.file));
  const found = all.filter(item => files.has(item.file)).slice(-shownEntries);
  let size = 0;
  let from = found.length;
  while (from && (size += Buffer.byteLength(JSON.stringify(found[from - 1]))) <= tailBytes) from--;
  return found.slice(from).map(({ name: _, ...item }) => item);
}

const levels = {
  debug: "debug", log: "info", info: "info", dir: "info", dirxml: "info", table: "info", group: "info",
  groupCollapsed: "info", timeEnd: "info", timeLog: "info", count: "info", countReset: "warn", warn: "warn",
  error: "error", assert: "error",
} as const;

/** A console of Node which gives each call to `write` as one entry. */
export function serviceConsole(write: (level: Level, text: string) => void) {
  let chunk = "";
  let inside = false;
  const emit = (level: Level, text: string) => {
    const shown = text.replace(/\n$/, "");
    if (shown) write(level, shown);
  };
  // A package can write to the streams of a console, past its methods.
  const sink = (level: Level) => new Writable({
    decodeStrings: false,
    write(data, _, done) {
      if (inside) chunk += data;
      else emit(level, String(data));
      done();
    },
  });
  const console = new Console({ stdout: sink("info"), stderr: sink("error"), colorMode: false });
  const methods = console as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const [method, level] of Object.entries(levels)) {
    const original = methods[method]!;
    methods[method] = (...args) => {
      // assert() calls another method. trace() calls error(), and a wrapper would be in its stack.
      if (inside) return original(...args);
      inside = true;
      try { original(...args); }
      finally {
        inside = false;
        const text = chunk;
        chunk = "";
        emit(level, text);
      }
    };
  }
  // The members of the global console which are for an inspector.
  const none = () => {};
  return Object.assign(console, {
    Console, profile: none, profileEnd: none, timeStamp: none, context: () => console,
    createTask: () => ({ run: <T>(work: () => T) => work() }),
  });
}

/** Keeps the data of the project out of git. A file which exists stays as it is. */
export function ignoreData(project: Approved) {
  try {
    const path = join(project.root, ".koapp/.gitignore");
    const old = "/db\n/db-wal\n/db-shm\n/logs/\n";
    // Only a file with the text of an earlier koapp gets the new line.
    const stat = lstatSync(path, { throwIfNoEntry: false });
    const replace = !!stat?.isFile() && stat.size === old.length && readFileSync(path, "utf8") === old;
    const fd = openSync(path, O_WRONLY | O_NOFOLLOW | (replace ? O_TRUNC : O_CREAT | O_EXCL));
    try { writeFileSync(fd, `${old}/backups/\n`); }
    finally { closeSync(fd); }
  } catch {}
}
