import { execFile } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Webview } from "../index.ts";

const maxTitle = 192;

/** The title goes into an OSC sequence of a terminal, so no control character can stay. */
export function cleanTitle(text: string, most = maxTitle): string {
  let cut = "", size = 0;
  for (const char of text.toWellFormed().replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/gu, " ").trim()) {
    size += Buffer.byteLength(char);
    if (size > most) break;
    cut += char;
  }
  return cut.trimEnd();
}

export const validAppName = (name: unknown): name is string =>
  typeof name === "string" && !!cleanTitle(name) && Buffer.byteLength(name) <= 256 && !/[\p{Cc}\p{Cs}]/u.test(name);

export function entryName(entry: string): string {
  if (basename(entry) !== "page.ts") return basename(entry).replace(/\.tsx?$/, "");
  const dir = dirname(entry);
  try {
    const manifest = join(dir, "app.json");
    const stat = lstatSync(manifest);
    if (stat.isFile() && stat.size <= 16 * 1024) {
      const { name } = JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown };
      if (validAppName(name)) return name;
    }
  } catch {}
  return basename(dir);
}

/** One write at a time, always of the latest title. A writer which `waits` writes only after the page reported. */
export function titleWriter(name: string, write: (title: string) => Promise<void>, waits = false) {
  let page: string | undefined;
  let armed = false, stopped = false;
  let sent: string | undefined;
  let work: Promise<void> | undefined;
  function pump() {
    if (!armed || stopped || work || waits && page === undefined) return;
    const next = cleanTitle(page ?? "") || cleanTitle(name);
    if (next === sent) return;
    sent = next;
    work = write(next).catch(() => {}).finally(() => {
      work = undefined;
      pump();
    });
  }
  return {
    page(title: string) { page = title; pump(); },
    arm() { armed = true; pump(); },
    /** No more writes. Gives the write which is in work. */
    stop(): Promise<void> | undefined {
      stopped = true;
      return work;
    },
  };
}

function paneTitle(env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise(resolve => {
    execFile("ko", ["api", `/panes/${env.KO_PANE}`], { env, timeout: 2000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      try {
        const { title } = JSON.parse(error ? "" : stdout) as { title?: unknown };
        resolve(typeof title === "string" ? title.toWellFormed().replace(/\p{Cc}/gu, "") : "");
      } catch { resolve(""); }
    });
  });
}

const osc = (title: string) => `\x1b]0;${title}\x1b\\`;
// A shell with integration shows the title of a root record, not the OSC title.
const record = (title: string) => `\x1b]7501;state=idle:title=${Buffer.from(title).toString("base64")}\x1b\\`;
const cleared = "\x1b]7501;state=clear\x1b\\";

/**
 * The titles of one view: the status of a page pane, the OSC title of a terminal pane, nothing in
 * a browser. `saved` is the shell's title which the process before this one read.
 */
export function viewTitle({ view, name, env, write, saved, waits }: {
  view: Webview; name: string; env: NodeJS.ProcessEnv; write(text: string): void; saved?: string; waits?: boolean;
}) {
  const surface = view.surface?.type;
  if (!surface) return;
  const status = view.status;
  let shell = saved === undefined ? undefined : Promise.resolve(saved);
  let resolved = saved;
  let wrote = false;
  // The app's own status replaced the record.
  let released = false;
  const restored = (title: string) => osc(title) + (released ? "" : cleared);
  const writer = titleWriter(name, surface === "page" ? title => status({ state: "idle", title }) : async title => {
    await (shell ??= paneTitle(env).then(title => resolved = title));
    wrote = true;
    write(osc(title) + record(title));
  }, waits);
  return {
    ...writer,
    shell: () => shell,
    /** No more writes, and the record is the app's from now on. */
    release() {
      released = surface === "terminal";
      return writer.stop();
    },
    /** For a crash: writes the shell's title back at once, through `direct`. */
    restore(direct: (text: string) => void) {
      writer.stop();
      if (wrote && resolved !== undefined) direct(restored(resolved));
    },
    async end() {
      await writer.stop();
      if (wrote) write(restored(await shell!));
    },
  };
}

export type ViewTitle = NonNullable<ReturnType<typeof viewTitle>>;
