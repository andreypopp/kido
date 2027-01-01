// Each notes/*.md file of the project is one row of the table "notes.Note".
// Copy this file to .koapp/services/notes.ts.
import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { on } from "node:events";
import { watch } from "node:fs";
import { chmod, link, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { service, str, table } from "ko:app/data";

const directory = fileURLToPath(new URL("../../notes", import.meta.url));
const isName = (name: string) => name === basename(name) && name.endsWith(".md") && !name.includes("\0");

/** The text of a note, null if nothing has the name, undefined if it is not a note. */
async function read(name: string): Promise<string | null | undefined> {
  const path = join(directory, name);
  try {
    if (!(await lstat(path)).isFile()) return undefined;
    // A disk which ignores case also opens README.md for readme.md: only the real name counts.
    if (basename(await realpath(path)) !== name) return null;
    const bytes = await readFile(path);
    // `toString` keeps a byte order mark, so that `write` finds the same text.
    if (isUtf8(bytes)) return bytes.toString();
    console.error(`notes/${name} is not valid UTF-8`);
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function readAll() {
  const notes: { id: string; text: string }[] = [];
  for (const id of (await readdir(directory)).filter(isName)) {
    const text = await read(id);
    if (typeof text === "string") notes.push({ id, text });
  }
  return notes;
}

const note = table("Note", { id: str({ minLength: 1 }), text: str() }, {
  source: {
    async start(rows, signal) {
      await mkdir(directory, { recursive: true });
      const { ino } = await stat(directory);
      // Watch before the first read, or a change between the two is lost.
      const watcher = watch(directory, { signal });
      const events = on(watcher, "change", { signal });
      // On macOS a watcher can lose an event when another one of the process opens or closes.
      const again = setInterval(() => watcher.emit("change", "rename", null), 60_000);
      signal.addEventListener("abort", () => clearInterval(again));
      await rows.replace(await readAll());
      // One event after the other: a slow read must not overwrite a newer one.
      for await (const [, name] of events) {
        if (name !== null && isName(name)) {
          const text = await read(name);
          await (typeof text === "string" ? rows.put({ id: name, text }) : rows.delete(name));
          continue;
        }
        // The watch stays with a moved directory: fail, so that the service starts again.
        if ((await stat(directory)).ino !== ino) throw new Error("notes/ was moved");
        if (name === null) await rows.replace(await readAll());
      }
    },
    async write(changes) {
      // Check all files before the first write, so that a refusal changes nothing.
      for (const { before, after } of changes) {
        const id = (before ?? after)!.id;
        if (!isName(id)) throw new Error(`"${id}" is not a file name which ends in .md`);
        if (await read(id) !== (before ? before.text : null)) throw new Error(`${id} changed on disk. Read it again.`);
      }
      for (const { before, after } of changes) {
        if (!after) continue;
        const path = join(directory, after.id);
        const temporary = join(directory, `.${randomUUID()}.tmp`);
        try {
          await writeFile(temporary, after.text);
          // A rename replaces the file in one step, so nobody reads half of a note. A new note must
          // not replace a file, also not one whose name differs only in case: a link fails then.
          if (before) {
            await chmod(temporary, (await stat(path)).mode);
            await rename(temporary, path);
          } else await link(temporary, path);
        } finally {
          await rm(temporary, { force: true });
        }
      }
      // Last, so that a failed change of an id does not lose the text.
      for (const { before, after } of changes) if (!after) await rm(join(directory, before!.id));
    },
  },
});

export default service("notes", { title: "Notes", tables: [note] });
