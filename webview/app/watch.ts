import { watch, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import type { BuildFailure } from "esbuild";
import { assemble, buildApp, checkApp, installApp, type AppOptions } from "./build.ts";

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

export function watchApp(rebuild: (generation: number) => Promise<void>, report: (error: unknown) => void, invalidate?: () => void) {
  const watchers = new Map<string, { watch: FSWatcher; names: Set<string> }>();
  let running = true, dirty = false, generation = 0;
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
    generation++;
    dirty = true;
    invalidate?.();
    if (!running) schedule();
  }
  function ready() {
    running = false;
    if (dirty) schedule();
  }
  return {
    changed,
    ready,
    get generation() { return generation; },
    update(files: string[], mode: "replace" | "extend") {
      const dirs = new Map<string, Set<string>>();
      const added: string[] = [];
      for (const file of files) {
        const directory = dirname(file);
        const names = dirs.get(directory) ?? new Set<string>();
        const name = basename(file);
        if (!names.has(name) && !watchers.get(directory)?.names.has(name)) added.push(file);
        names.add(name);
        dirs.set(directory, names);
      }
      for (const [directory, names] of dirs) {
        const record = watchers.get(directory);
        if (record) { record.names = mode === "replace" ? names : new Set([...record.names, ...names]); continue; }
        try {
          const watcher = watch(directory, (_event, file) => {
            if (file === null || watchers.get(directory)?.names.has(file)) changed();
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
      clearTimeout(timer);
      for (const record of watchers.values()) record.watch.close();
      watchers.clear();
    },
  };
}

export function watchBuild(options: AppOptions & { out: string; name: string }, report: (error: unknown) => void) {
  const { root, entry, main, html, name } = options;
  const fixed = [entry, main, html].flatMap(file => file ? [resolve(root, file)] : []);

  let checking: AbortController | undefined;
  const watcher = watchApp(async generation => {
    const started = performance.now();
    const baseline = Date.now();
    try {
      const result = await buildApp(options);
      const added = watcher.update([...fixed, ...result.browserInputs, ...result.serverInputs], "extend");
      if (await inputsChanged(added, baseline, true)) watcher.changed();
      const assembled = await assemble(options, result);
      if (generation !== watcher.generation) return;
      const stop = new AbortController();
      checking = stop;
      try {
        await checkApp(options, result, stop.signal);
      } catch (error) {
        if (error === stop.signal.reason && stop.signal.aborted) return;
        const paths = [resolve(root, options.tsconfig ?? "tsconfig.json")];
        if (error instanceof Error) for (const match of error.message.matchAll(/^(.+?)\(\d+,\d+\): error TS\d+:/gm)) {
          paths.push(resolve(root, match[1]!));
        }
        const added = watcher.update(paths, "extend");
        if (await inputsChanged(added, baseline, false)) watcher.changed();
        throw error;
      } finally {
        checking = undefined;
      }
      if (generation !== watcher.generation) return;
      watcher.update([...fixed, ...result.browserInputs, ...result.serverInputs], "replace");
      const build = await installApp(options, assembled);
      process.stderr.write(`koapp: built ${name} ${build.slice(0, 12)} in ${Math.round(performance.now() - started)} ms\n`);
    } catch (error) {
      watcher.update(failedInputs(root, buildErrors(error)), "extend");
      report((error instanceof Error ? error.message : String(error)).replaceAll(/\s*\n\s*/g, " "));
    }
  }, report, () => checking?.abort());
  watcher.update(fixed, "replace");
  watcher.changed();
  watcher.ready();
}
