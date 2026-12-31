import { accessSync, constants } from "node:fs";
import { mkdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { documentHash } from "../document.ts";
import { appDocument, assemble, buildApp, checkApp, schemaPath, writeApp } from "./build.ts";
import { prepareAppRestart, start } from "./lifecycle.ts";
import type { PageOnlyInput } from "./build.ts";
import type { RunInput } from "./run.ts";
import { buildFlags, slot, sweep, watchDirectory } from "./slot.ts";
import { formatCheck, type Diagnostic } from "./dev-diagnostics.ts";
import { devOverlay } from "./dev-page.ts";
import { devRuntime, register, type RestartMode } from "./server.ts";
import { buildErrors, failedInputs, inputsChanged, watchApp } from "./watch.ts";

type State = Parameters<typeof checkApp>[1] & { build: string; server: string; types: string };

/** An instance for the watch alone: its stop() ends no build of the app's own code. */
function privateEsbuild(): Pick<typeof import("esbuild"), "build" | "stop"> {
  const require = createRequire(import.meta.url);
  const path = require.resolve("esbuild");
  const shared = require.cache[path];
  delete require.cache[path];
  const own = require(path);
  delete require.cache[path];
  if (shared) require.cache[path] = shared;
  return own;
}

export async function watchRun(o: RunInput | PageOnlyInput, args: string[],
  prepared: string | undefined, report: (error: unknown) => string): Promise<void> {
  const appSlot = resolve(slot(o));
  const work = await watchDirectory(appSlot, prepared);
  const sweeping = prepared ? undefined : sweep(appSlot);
  const dir = join(work.path, "app");
  const options = { ...o, runtime: "external", dir: work.path } as const;
  const server = join(dir, "server.js");
  const html = join(dir, "index.html");
  const saved = join(work.path, "dev.json");
  const cli = resolve(process.argv[1]!);
  const runtime = devRuntime();
  const esbuild = privateEsbuild();
  process.setSourceMapsEnabled(true);
  const script = `(${devOverlay.toString()})(__APP_BUILD__);\n`;
  let baseline = Date.now();
  let state: State | undefined;
  let plugins: string;
  let builtGeneration = 0;
  const entry = resolve(o.root, o.entry);
  const appPath = (file: string) => relative(o.root, resolve(o.root, file));
  const bundled = ({ browserInputs, serverInputs, config }: Parameters<typeof checkApp>[1]) =>
    [...browserInputs, ...serverInputs.map(({ path }) => path), ...config.declarations];
  const inputs = (state: State) => [...bundled(state), ...state.appSources];
  // A page-only app has no companion file.
  const candidateHtml = o.pageOnly ? undefined : o.candidateHtml;
  const updateInputs = [...candidateHtml === undefined ? [] : [candidateHtml], schemaPath(o.root), join(o.root, "tsconfig.json"), ...o.plugins ?? []];
  const pluginHash = async () => JSON.stringify(await Promise.all((o.plugins ?? []).map(path =>
    readFile(path).then(data => documentHash([data]), () => null))));
  async function build() {
    const html = candidateHtml === undefined ? undefined : await stat(candidateHtml).then(() => candidateHtml, () => undefined);
    const app = o.pageOnly ? { ...o, runtime: "external" as const, dir: work.path } : { ...o, html, runtime: "external" as const, dir: work.path };
    // esbuild's idle service costs each watched app about 25 MiB; the next build starts it again.
    const { script: page, style, code, serverMap, dir, ...graph } = await buildApp(app, esbuild)
      .finally(() => esbuild.stop());
    const assembled = await assemble(app, { ...graph, style, code, serverMap, dir, script: script + page });
    const inBundle = new Set(bundled(graph));
    const types = JSON.stringify(await Promise.all(graph.appSources.filter(path => !inBundle.has(path))
      .map(path => readFile(path).then(data => documentHash([data]), () => null))));
    const newer: State = { ...graph, build: assembled.build, server: assembled.server, types };
    return { assembled, newer };
  }
  function buildError(error: unknown) {
    const text = report(error);
    const failures = buildErrors(error);
    const items: Diagnostic[] = failures.map(({ location, text: message }) => ({
      location: location?.file && !location.file.startsWith("<") ? `${appPath(location.file)}:${location.line}` : appPath(entry),
      message, ...(location?.lineText ? { excerpt: location.lineText } : {}),
    }));
    runtime.diagnostics({ source: "build", items: items.length ? items : [{ location: appPath(entry), message: text }] });
    return failedInputs(o.root, failures);
  }
  const watcher = watchApp(rebuild, report);
  let checking: { task: Promise<void>; stop: AbortController } | undefined;
  function check() {
    if (watcher.closed || checking || !state) return;
    const stop = new AbortController();
    const task = (async () => {
      let checked = -1;
      try {
        while (state && !stop.signal.aborted && builtGeneration === watcher.generation && checked !== watcher.generation) {
          checked = watcher.generation;
          try {
            const items = await checkApp(options, state, stop.signal);
            if (checked === watcher.generation) {
              if (items.length) report(new Error(formatCheck(items)));
              runtime.diagnostics(items.length ? { source: "type check", items } : undefined);
            }
          } catch (error) {
            if (stop.signal.aborted) { if (error !== stop.signal.reason) throw error; }
            else if (checked === watcher.generation) {
              runtime.diagnostics({ source: "type check", items: [{ location: appPath(entry), message: report(error) }] });
            }
          }
        }
      } finally { checking = undefined; }
    })();
    checking = { task, stop };
    void task.catch(() => {});
  }
  async function rebuild(built: number) {
    const started = Date.now();
    try {
      if (plugins !== await pluginHash()) {
        prepareAppRestart("fresh")();
        return;
      }
      const { assembled, newer } = await build();
      if (watcher.closed) return;
      const added = watcher.update([...inputs(newer), ...updateInputs], "replace");
      if (await inputsChanged(added, started, false)) watcher.changed();
      if (!state || newer.server !== state.server) {
        const restart = prepareAppRestart("prepared");
        if (checking) { checking.stop.abort(); await checking.task; }
        await writeApp(dir, assembled, { type: "app" });
        await writeFile(saved, JSON.stringify({ state: newer, plugins }));
        await utimes(saved, started / 1000, started / 1000);
        restart();
        return;
      }
      if (newer.build !== state.build || newer.types !== state.types) {
        await writeApp(dir, assembled, { type: "page" });
        runtime.replace(assembled.build, assembled.document);
      }
      state = newer;
      builtGeneration = built;
      if (builtGeneration === watcher.generation) check();
    } catch (error) {
      watcher.update(buildError(error), "extend");
    }
  }
  try {
    let files: string[];
    if (prepared) {
      ({ state, plugins } = JSON.parse(await readFile(saved, "utf8")) as { state: State; plugins: string });
      baseline = (await stat(saved)).mtimeMs;
      files = inputs(state);
    } else {
      plugins = await pluginHash();
      try {
        const { assembled, newer } = await build();
        await mkdir(dir, { recursive: true });
        await writeApp(dir, assembled, { type: "app" });
        state = newer;
        files = inputs(state);
      } catch (error) {
        files = [entry, ...buildError(error)];
      }
    }
    await sweeping;
    watcher.update([...files, ...updateInputs], "replace");
    const watching = {
      entry,
      async stop() {
        const rebuilding = watcher.close();
        const pending = checking;
        pending?.stop.abort();
        runtime.close();
        await rebuilding;
        await pending?.task.catch(report);
      },
      remove: work.remove,
      command(mode: RestartMode) {
        accessSync(cli, constants.R_OK);
        return [process.execPath, ...process.execArgv, cli, "run", entry, ...buildFlags(o), "--ko-watch",
          ...(mode === "prepared" ? [`--ko-watch-restart=${work.path}`] : [])];
      },
    };
    if (state) {
      const bundle: { modules: Parameters<typeof register>[0]; server: string; pageTools: Parameters<typeof register>[3] } = await import(pathToFileURL(server).href);
      register(bundle.modules, { type: "watch", server: bundle.server, watching }, pathToFileURL(html), bundle.pageTools);
    } else {
      const build = documentHash([script]);
      const document = appDocument('<!doctype html><html><head><meta charset="utf-8"><!-- style --></head><body><!-- script --></body></html>',
        "", script, build);
      await mkdir(dir, { recursive: true });
      await writeFile(html, document);
      register({}, { type: "placeholder", build, watching }, pathToFileURL(html));
    }
    await start(args, state ? "app" : "placeholder");
    if (await inputsChanged(files, baseline, Boolean(state)) || await inputsChanged(updateInputs, baseline, false) || plugins !== await pluginHash()) watcher.changed();
  } catch (error) {
    watcher.close();
    runtime.close();
    work.remove();
    throw error;
  }
  watcher.ready();
  if (!watcher.generation) check();
}
