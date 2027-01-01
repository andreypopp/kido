import { accessSync, constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { documentHash } from "../document.ts";
import { appDocument, assemble, buildApp, checkApp, defaultDocument, schemaPath, writeApp } from "./build.ts";
import { prepareAppRestart, start } from "./lifecycle.ts";
import type { PageOnlyInput } from "./build.ts";
import { hit, InputChanged, publish, type RunInput } from "./run.ts";
import { buildFlags, missing, readCurrent, slot, sweep, treePath, treesPath, watchDirectory } from "./slot.ts";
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
  // The watch builds another app than a plain run, so it has its own slot.
  const flags = [...buildFlags(o), "--ko-watch"];
  const appSlot = resolve(slot(o, flags));
  const work = await watchDirectory(appSlot, prepared);
  const dir = join(work.path, "app");
  const options = { ...o, runtime: "external", dir: work.path, inputs: new Set<string>() } as const;
  const server = join(dir, "server.js");
  const html = join(dir, "index.html");
  const saved = join(work.path, "dev.json");
  const cli = resolve(process.argv[1]!);
  const runtime = devRuntime();
  let esbuild: ReturnType<typeof privateEsbuild> | undefined;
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
  /** `since` is from before the first read of an input: a build with a later edit is not published. */
  async function build(since: number) {
    const html = candidateHtml === undefined ? undefined : await stat(candidateHtml).then(() => candidateHtml, () => undefined);
    const started = BigInt(since) * 1_000_000n;
    const tracked = new Set<string>();
    const paths = { runtime: "external" as const, dir: work.path, inputs: tracked };
    const app = o.pageOnly ? { ...o, ...paths } : { ...o, html, ...paths };
    // esbuild's idle service costs each watched app about 25 MiB; the next build starts it again.
    const bundler = esbuild ??= privateEsbuild();
    const { script: page, style, code, serverMap, dir, ...graph } = await buildApp(app, bundler)
      .finally(() => bundler.stop());
    const assembled = await assemble(app, { ...graph, style, code, serverMap, dir, script: script + page });
    const inBundle = new Set(bundled(graph));
    const types = JSON.stringify(await Promise.all(graph.appSources.filter(path => !inBundle.has(path))
      .map(path => readFile(path).then(data => documentHash([data]), () => null))));
    const newer: State = { ...graph, build: assembled.build, server: assembled.server, types };
    return { assembled, newer, html, tracked, started };
  }
  async function publishBuild({ assembled, newer, html, tracked, started }: Awaited<ReturnType<typeof build>>) {
    try {
      await mkdir(treesPath(appSlot), { recursive: true });
      const previous = await readCurrent(appSlot).then(stamp => stamp.tree, missing);
      const temporary = await mkdtemp(join(appSlot, ".build-"));
      try {
        const app = o.pageOnly ? o : { ...o, html };
        const tree = await publish(appSlot, join(temporary, "tree"), app, assembled, { tracked, started, flags,
          koapp: [import.meta.filename, join(import.meta.dirname, "dev-page.ts")], sources: newer.appSources,
          state: JSON.stringify({ state: newer, plugins }) });
        // Each start copies its tree, so no process runs from an older one.
        if (previous && treePath(appSlot, previous) !== tree) {
          // A kill during the removal must not leave a partial tree under its key.
          const retired = treePath(appSlot, `.retired-${randomUUID()}`);
          await rename(treePath(appSlot, previous), retired).then(() => rm(retired, { recursive: true, force: true }), missing);
        }
      } finally { await rm(temporary, { recursive: true, force: true }); }
    } catch (error) {
      // The watcher builds again after an input of the app changes, and that build publishes.
      // After a change of koapp itself, this process publishes nothing more.
      if (!(error instanceof InputChanged)) report(error);
    }
  }
  async function reuse(tree: string) {
    try {
      await mkdir(dir, { recursive: true });
      await Promise.all(["app/index.html", "app/server.js", "app/server.js.map", "app/build.json", "dev.json"]
        .map(name => copyFile(join(tree, name), join(work.path, name))));
      return true;
    } catch (error) {
      missing(error as NodeJS.ErrnoException);
      return false;
    }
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
  // The files of a first build which failed.
  let failed: string[] = [];
  // An edit can give no event: on macOS a watch runs only some time after fs.watch() returns.
  const edited = async (missing: boolean) => await inputsChanged(state ? inputs(state) : failed, baseline, missing && Boolean(state))
    || await inputsChanged(updateInputs, baseline, false);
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
            // The check can have read a file whose event is still to come.
            if (checked === watcher.generation && await edited(false)) watcher.changed();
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
      const made = await build(started);
      const { assembled, newer } = made;
      if (watcher.closed) return;
      const added = watcher.update([...inputs(newer), ...updateInputs], "replace");
      if (await inputsChanged(added, started, false)) watcher.changed();
      if (!state || newer.server !== state.server) {
        const restart = prepareAppRestart("prepared");
        if (checking) { checking.stop.abort(); await checking.task; }
        await writeApp(dir, assembled, { type: "app" });
        await writeFile(saved, JSON.stringify({ state: newer, plugins }));
        await utimes(saved, started / 1000, started / 1000);
        await publishBuild(made);
        restart();
        return;
      }
      if (newer.build !== state.build || newer.types !== state.types) {
        await writeApp(dir, assembled, { type: "page" });
        runtime.replace(assembled.build, assembled.document);
      }
      state = newer;
      baseline = started;
      builtGeneration = built;
      await publishBuild(made);
      if (builtGeneration === watcher.generation) check();
    } catch (error) {
      watcher.update(buildError(error), "extend");
    }
  }
  let publishing: Promise<void> | undefined;
  try {
    let files: string[];
    const tree = prepared ? undefined : await hit(appSlot);
    const reused = tree !== undefined && await reuse(tree);
    let first: Awaited<ReturnType<typeof build>> | undefined;
    if (prepared || reused) {
      ({ state, plugins } = JSON.parse(await readFile(saved, "utf8")) as { state: State; plugins: string });
      if (prepared) baseline = (await stat(saved)).mtimeMs;
      files = inputs(state);
    } else {
      plugins = await pluginHash();
      try {
        first = await build(baseline);
        await mkdir(dir, { recursive: true });
        await writeApp(dir, first.assembled, { type: "app" });
        state = first.newer;
        files = inputs(state);
      } catch (error) {
        first = undefined;
        files = failed = [entry, ...buildError(error)];
      }
    }
    watcher.update([...files, ...updateInputs], "replace");
    const watching = {
      entry,
      async stop() {
        const rebuilding = watcher.close();
        const pending = checking;
        pending?.stop.abort();
        runtime.close();
        await rebuilding;
        await publishing;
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
      register(bundle.modules, { type: "watch", server: bundle.server, title: state.title, watching }, pathToFileURL(html), bundle.pageTools);
    } else {
      const build = documentHash([script]);
      const document = appDocument(defaultDocument(""),
        "", script, build);
      await mkdir(dir, { recursive: true });
      await writeFile(html, document);
      register({}, { type: "placeholder", build, watching }, pathToFileURL(html));
    }
    await start(args, state ? "app" : "placeholder");
    if (first && !watcher.closed) publishing = publishBuild(first);
    if (await edited(true) || plugins !== await pluginHash()
      // A file which is gone has no time, so the inputs of a reused build are checked again.
      || reused && await hit(appSlot) !== tree) watcher.changed();
    await publishing;
    if (!prepared && !reused && !watcher.closed) void sweep(appSlot).catch(report);
  } catch (error) {
    watcher.close();
    runtime.close();
    work.remove();
    throw error;
  }
  watcher.ready();
  // The type check uses the synchronous TypeScript API, which blocks the server while the page loads.
  if (!watcher.generation) setTimeout(() => {
    if (watcher.generation) return;
    void edited(true).then(changed => { if (changed) watcher.changed(); else check(); }).catch(report);
  }, 1000).unref();
}
