import { createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { BuildFailure } from "esbuild";
import { inlineDocument } from "../document.ts";
import { assemble, buildApp, checkApp, checkDir, writeApp, type AppOptions } from "./build.ts";
import type { Diagnostic } from "./dev-diagnostics.ts";
import { devOverlay } from "./dev-page.ts";
import { devRuntime, register, serve } from "./server.ts";

type State = Parameters<typeof checkApp>[1] & { build: string; server: string; html?: string };

export async function dev(o: AppOptions & { runtime: "external" }, resume: boolean, report: (error: unknown) => string): Promise<void> {
  const dir = checkDir(o);
  const server = join(dir, "server.js");
  const html = join(dir, "index.html");
  const saved = join(dir, "dev.json");
  const htmlInput = o.html && resolve(o.root, o.html);
  const runtime = devRuntime();
  process.setSourceMapsEnabled(true);
  const script = `(${devOverlay.toString()})(__APP_BUILD__);\n`;
  let baseline = Date.now();
  let state: State | undefined;
  let builtGeneration = 0;
  const hash = (code: string) => createHash("sha256").update(code).digest("hex");
  const entry = resolve(o.root, o.entry);
  const appPath = (file: string) => relative(o.root, resolve(o.root, file));
  const inputs = ({ browserInputs, serverInputs, html }: State) => [...browserInputs, ...serverInputs, ...(html ? [html] : [])];
  async function build() {
    const { code, map, script: page, style, ...next } = await buildApp(o);
    const assembled = await assemble(o, { ...next, code, map, script: script + page, style });
    const newer: State = { ...next, build: assembled.build, server: hash(code), html: htmlInput };
    return { assembled, newer };
  }
  function buildError(error: unknown) {
    const text = report(error);
    const failures = error instanceof Error && Array.isArray((error as BuildFailure).errors) ? (error as BuildFailure).errors : [];
    const files = failures.flatMap(({ location, notes, text }) => [
      location?.file, ...notes.map(note => note.location?.file), /^(.*?\.[cm]?[jt]sx?):/.exec(text)?.[1],
    ]).flatMap(file => file && !file.startsWith("<") ? [resolve(o.root, file)] : []);
    const items: Diagnostic[] = failures.map(({ location, text: message }) => ({
      location: location?.file && !location.file.startsWith("<") ? `${appPath(location.file)}:${location.line}` : appPath(entry),
      message, ...(location?.lineText ? { excerpt: location.lineText } : {}),
    }));
    runtime.diagnostics({ source: "build", items: items.length ? items : [{ location: appPath(entry), message: text }] });
    return files;
  }
  const watchers = new Map<string, { watch: FSWatcher; names: Set<string> }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = true;
  let dirty = false;
  let generation = 0;
  let checking: { task: Promise<void>; stop: AbortController } | undefined;
  function check() {
    if (checking || !state) return;
    const stop = new AbortController();
    const task = (async () => {
      let checked = -1;
      try {
        while (state && !stop.signal.aborted && builtGeneration === generation && checked !== generation) {
          checked = generation;
          try {
            await checkApp(o, state, stop.signal);
            if (checked === generation) runtime.diagnostics();
          } catch (error) {
            if (stop.signal.aborted) { if (error !== stop.signal.reason) throw error; }
            else if (checked === generation) {
              const items: Diagnostic[] = [];
              for (const line of report(error).trimEnd().split("\n")) {
                const match = /^(?:(.*?)\((\d+,\s*\d+)\):\s*)?error (TS\d+):\s*(.*)$/.exec(line);
                if (match) {
                  const location = match[1] ? `${appPath(match[1])}(${match[2]})` : appPath(entry);
                  items.push({ location, message: `${match[3]}: ${match[4]}` });
                } else if (items.length) items.at(-1)!.message += `\n${line}`;
                else items.push({ location: appPath(entry), message: line });
              }
              runtime.diagnostics({ source: "type check", items });
            }
          }
        }
      } finally { checking = undefined; }
    })();
    checking = { task, stop };
    void task.catch(() => {});
  }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => { void rebuild(); }, 50);
  }
  function changed() {
    generation++;
    dirty = true;
    if (!running) schedule();
  }
  function watchInputs(files: string[], replace: boolean) {
    const dirs = new Map<string, Set<string>>();
    for (const file of files) {
      const directory = dirname(file);
      const names = dirs.get(directory) ?? new Set<string>();
      names.add(basename(file));
      dirs.set(directory, names);
    }
    for (const [directory, names] of dirs) {
      const record = watchers.get(directory);
      if (record) { record.names = replace ? names : new Set([...record.names, ...names]); continue; }
      try {
        const watcher = watch(directory, (_event, file) => {
          if (file === null || watchers.get(directory)?.names.has(file)) changed();
        });
        watchers.set(directory, { watch: watcher, names });
        watcher.on("error", error => { watcher.close(); watchers.delete(directory); report(error); });
      } catch (error) { report(error); }
    }
    if (replace) {
      for (const [directory, record] of watchers) {
        if (!dirs.has(directory)) { record.watch.close(); watchers.delete(directory); }
      }
    }
  }
  async function rebuild() {
    running = true;
    dirty = false;
    const started = Date.now();
    const built = generation;
    try {
      const { assembled, newer } = await build();
      watchInputs(inputs(newer), true);
      if (!state || newer.server !== state.server) {
        if (!process.execve) throw new Error("Node does not support restarting this app in place");
        if (checking) { checking.stop.abort(); await checking.task; }
        await writeApp(dir, assembled);
        await writeFile(saved, JSON.stringify(newer));
        await utimes(saved, started / 1000, started / 1000);
        await runtime.close();
        process.execve(process.execPath, [process.execPath, ...process.execArgv, ...process.argv.slice(1), ...(resume ? [] : ["--resume"])], process.env);
      } else if (newer.build !== state.build) {
        await writeFile(html, assembled.document);
        runtime.replace(assembled.build, assembled.document);
      }
      state = newer;
      builtGeneration = built;
      if (builtGeneration === generation) check();
    } catch (error) {
      watchInputs(buildError(error), false);
    } finally {
      running = false;
      if (dirty) schedule();
    }
  }
  try {
    let files: string[];
    if (resume) {
      state = JSON.parse(await readFile(saved, "utf8")) as State;
      baseline = (await stat(saved)).mtimeMs;
      files = inputs(state);
    } else {
      try {
        const { assembled, newer } = await build();
        await writeApp(dir, assembled);
        state = newer;
        files = inputs(state);
      } catch (error) {
        files = [entry, ...buildError(error)];
        if (htmlInput) files.push(htmlInput);
      }
    }
    watchInputs(files, true);
    if (state) await import(pathToFileURL(server).href);
    else {
      const build = hash(script);
      const document = inlineDocument('<!doctype html><html><head><meta charset="utf-8"><!-- style --></head><body><!-- script --></body></html>',
        "", `const __APP_BUILD__ = ${JSON.stringify(build)};\n${script}`);
      await mkdir(dir, { recursive: true });
      await writeFile(html, document);
      register({}, build, pathToFileURL(html));
      const view = await serve();
      if (view.url) process.stdout.write(`${view.url}\n`);
    }
    const touched = await Promise.all(files.map(file => stat(file).then(info => Math.max(info.mtimeMs, info.ctimeMs) > baseline, () => Boolean(state))));
    if (touched.includes(true)) changed();
  } catch (error) {
    for (const record of watchers.values()) record.watch.close();
    await runtime.close();
    throw error;
  }
  running = false;
  if (dirty) schedule();
  else check();
}
