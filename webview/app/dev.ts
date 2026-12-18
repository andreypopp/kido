import { accessSync, constants } from "node:fs";
import { mkdir, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { documentHash, inlineDocument } from "../document.ts";
import { assemble, buildApp, checkApp, writeApp, type AppInput } from "./build.ts";
import { prepareAppRestart, start } from "./lifecycle.ts";
import { buildFlags, slot, sweep, watchDirectory } from "./slot.ts";
import type { Diagnostic } from "./dev-diagnostics.ts";
import { devOverlay } from "./dev-page.ts";
import { devRuntime, register, type RestartMode } from "./server.ts";
import { buildErrors, failedInputs, inputsChanged, watchApp } from "./watch.ts";

async function supportInputs(files: string[]) {
  const paths = await Promise.all(files.map(async file => (await stat(file)).isDirectory()
    ? [file, ...(await readdir(file, { recursive: true })).sort().map(path => join(file, path))] : [file]));
  const entries = await Promise.all(paths.flat().map(async path => {
    const info = await stat(path, { bigint: true });
    return { path, directory: info.isDirectory(), revision: [info.ctimeNs.toString(), info.mtimeNs.toString()] };
  }));
  return { paths: entries.map(entry => entry.path), dirs: entries.filter(entry => entry.directory).map(entry => entry.path), revision: JSON.stringify(entries) };
}

type State = Parameters<typeof checkApp>[1] & { build: string; server: string; tsconfig?: string; support: Awaited<ReturnType<typeof supportInputs>> };

export async function watchRun(o: AppInput & { candidates: readonly string[] }, args: string[],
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
  process.setSourceMapsEnabled(true);
  const script = `(${devOverlay.toString()})(__APP_BUILD__);\n`;
  let baseline = Date.now();
  let state: State | undefined;
  let builtGeneration = 0;
  const entry = resolve(o.root, o.entry);
  const appPath = (file: string) => relative(o.root, resolve(o.root, file));
  const inputs = ({ browserInputs, serverInputs, support }: State) => [...browserInputs, ...serverInputs, ...support.paths];
  const supportFiles = o.files ?? [];
  const updateInputs = [...o.candidates, ...supportFiles];
  async function build() {
    const [html, tsconfig] = await Promise.all(o.candidates.slice(0, 2).map(async file => await stat(file).then(() => file, () => undefined)));
    const app = { ...options, html, tsconfig };
    const [result, support] = await Promise.all([buildApp(app), supportInputs(supportFiles)]);
    const { modules, browserInputs, serverInputs } = result;
    const assembled = await assemble(app, { ...result, script: script + result.script });
    const newer: State = { modules, browserInputs, serverInputs, build: assembled.build, server: assembled.server, tsconfig, support };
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
    if (checking || !state) return;
    const stop = new AbortController();
    const task = (async () => {
      let checked = -1;
      try {
        while (state && !stop.signal.aborted && builtGeneration === watcher.generation && checked !== watcher.generation) {
          checked = watcher.generation;
          try {
            await checkApp({ ...options, tsconfig: state.tsconfig }, state, stop.signal);
            if (checked === watcher.generation) runtime.diagnostics();
          } catch (error) {
            if (stop.signal.aborted) { if (error !== stop.signal.reason) throw error; }
            else if (checked === watcher.generation) {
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
  async function rebuild(built: number) {
    const started = Date.now();
    try {
      const { assembled, newer } = await build();
      const added = watcher.update([...inputs(newer), ...updateInputs], "replace", newer.support.dirs);
      if (await inputsChanged(added, started, false)) watcher.changed();
      if (!state || newer.server !== state.server) {
        const restart = prepareAppRestart("prepared");
        if (checking) { checking.stop.abort(); await checking.task; }
        await writeApp(dir, assembled, { type: "app", files: supportFiles });
        await writeFile(saved, JSON.stringify(newer));
        await utimes(saved, started / 1000, started / 1000);
        restart();
        return;
      }
      if (newer.support.revision !== state.support.revision) await writeApp(dir, assembled, { type: "support", files: supportFiles });
      if (newer.build !== state.build) {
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
      state = JSON.parse(await readFile(saved, "utf8")) as State;
      baseline = (await stat(saved)).mtimeMs;
      files = inputs(state);
    } else {
      try {
        const { assembled, newer } = await build();
        await mkdir(dir, { recursive: true });
        await writeApp(dir, assembled, { type: "app", files: supportFiles });
        state = newer;
        files = inputs(state);
      } catch (error) {
        files = [entry, ...buildError(error)];
      }
    }
    await sweeping;
    watcher.update([...files, ...updateInputs], "replace", state?.support.dirs);
    const watching = {
      stop() { watcher.close(); checking?.stop.abort(); runtime.close(); },
      remove: work.remove,
      command(mode: RestartMode) {
        accessSync(cli, constants.R_OK);
        return [process.execPath, ...process.execArgv, cli, "run", entry, ...buildFlags(o), "--ko-watch",
          ...(mode === "prepared" ? [`--ko-watch-restart=${work.path}`] : [])];
      },
    };
    if (state) {
      const bundle: { modules: Parameters<typeof register>[0]; server: string } = await import(pathToFileURL(server).href);
      register(bundle.modules, { type: "watch", server: bundle.server, watching }, pathToFileURL(html));
    } else {
      const build = documentHash([script]);
      const document = inlineDocument('<!doctype html><html><head><meta charset="utf-8"><!-- style --></head><body><!-- script --></body></html>',
        "", `const __APP_BUILD__ = ${JSON.stringify(build)};\n${script}`);
      await mkdir(dir, { recursive: true });
      await writeFile(html, document);
      register({}, { type: "placeholder", build, watching }, pathToFileURL(html));
    }
    await start(args, state ? "app" : "placeholder");
    if (await inputsChanged(files, baseline, Boolean(state)) || await inputsChanged(updateInputs, baseline, false)) watcher.changed();
  } catch (error) {
    watcher.close();
    runtime.close();
    work.remove();
    throw error;
  }
  watcher.ready();
  if (!watcher.generation) check();
}
