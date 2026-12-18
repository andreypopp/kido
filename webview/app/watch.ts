import { watch, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import type { BuildFailure } from "esbuild";

export function buildErrors(error: unknown): BuildFailure["errors"] {
  return error instanceof Error && Array.isArray((error as BuildFailure).errors) ? (error as BuildFailure).errors : [];
}

export function failedInputs(root: string, failures: BuildFailure["errors"]) {
  return failures.flatMap(({ location, notes, text }) => [
    location?.file, ...notes.map(note => note.location?.file), /^(.*?\.[cm]?[jt]sx?):/.exec(text)?.[1],
  ]).flatMap(file => file && !file.startsWith("<") ? [resolve(root, file)] : []);
}

export async function inputsChanged(files: string[], baseline: number, missing: boolean): Promise<boolean> {
  return (await Promise.all(files.map(path => stat(path).then(info => Math.max(info.mtimeMs, info.ctimeMs) > baseline, () => missing)))).includes(true);
}

export function watchApp(rebuild: (generation: number) => Promise<void>, report: (error: unknown) => void) {
  const watchers = new Map<string, { watch: FSWatcher; names: Set<string> | null }>();
  let running = true, dirty = false, closed = false, generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      running = true;
      dirty = false;
      try { await rebuild(generation); }
      catch (error) { report(error); }
      finally { ready(); }
    }, 50);
  }
  function changed() {
    if (closed) return;
    generation++;
    dirty = true;
    if (!running) schedule();
  }
  function ready() {
    running = false;
    if (!closed && dirty) schedule();
  }
  return {
    changed,
    ready,
    get generation() { return generation; },
    update(files: string[], mode: "replace" | "extend", recursiveDirs: string[] = []) {
      if (closed) return [];
      const dirs = new Map<string, Set<string> | null>(recursiveDirs.map(dir => [dir, null]));
      const added: string[] = [];
      for (const file of files) {
        const directory = dirname(file);
        const names = dirs.get(directory);
        const name = basename(file), record = watchers.get(directory);
        if (names !== null && !names?.has(name) && (!record || record.names !== null && !record.names.has(name))) added.push(file);
        if (names) names.add(name);
        else if (names === undefined) dirs.set(directory, new Set([name]));
      }
      for (const [directory, names] of dirs) {
        const record = watchers.get(directory);
        if (record) {
          record.names = mode === "replace" ? names : names && record.names && new Set([...record.names, ...names]);
          continue;
        }
        try {
          const watcher = watch(directory, (_event, file) => {
            const names = watchers.get(directory)?.names;
            if (file === null || names === null || names?.has(file)) changed();
          });
          watchers.set(directory, { watch: watcher, names });
          watcher.on("error", error => { watcher.close(); watchers.delete(directory); report(error); });
        } catch (error) { report(error); }
      }
      if (mode === "replace") {
        for (const [directory, record] of watchers) {
          if (!dirs.has(directory)) { record.watch.close(); watchers.delete(directory); }
        }
      }
      return added;
    },
    close() {
      closed = true;
      dirty = false;
      clearTimeout(timer);
      for (const record of watchers.values()) record.watch.close();
      watchers.clear();
    },
  };
}
