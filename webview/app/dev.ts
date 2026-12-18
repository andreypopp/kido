import { mkdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { documentHash, inlineDocument } from "../document.ts";
import { assemble, buildApp, checkApp, writeApp, type AppOptions } from "./build.ts";
import { checkDir } from "./slot.ts";
import type { Diagnostic } from "./dev-diagnostics.ts";
import { devOverlay } from "./dev-page.ts";
import { devRuntime, register, serve } from "./server.ts";
import { buildErrors, failedInputs, inputsChanged, watchApp } from "./watch.ts";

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
  const entry = resolve(o.root, o.entry);
  const appPath = (file: string) => relative(o.root, resolve(o.root, file));
  const inputs = ({ browserInputs, serverInputs, html }: State) => [...browserInputs, ...serverInputs, ...(html ? [html] : [])];
  async function build() {
    const result = await buildApp(o);
    const { modules, browserInputs, serverInputs } = result;
    const assembled = await assemble(o, { ...result, script: script + result.script });
    const newer: State = { modules, browserInputs, serverInputs, build: assembled.build, server: assembled.server, html: htmlInput };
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
            await checkApp(o, state, stop.signal);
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
      const added = watcher.update(inputs(newer), "replace");
      if (await inputsChanged(added, started, true)) watcher.changed();
      if (!state || newer.server !== state.server) {
        if (!process.execve) throw new Error("Node does not support restarting this app in place");
        if (checking) { checking.stop.abort(); await checking.task; }
        await writeApp(dir, assembled);
        await writeFile(saved, JSON.stringify(newer));
        await utimes(saved, started / 1000, started / 1000);
        await runtime.close();
        process.execve(process.execPath, [process.execPath, ...process.execArgv, ...process.argv.slice(1), ...(resume ? [] : ["--resume"])], process.env);
      } else if (newer.build !== state.build) {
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
    watcher.update(files, "replace");
    if (state) await import(pathToFileURL(server).href);
    else {
      const build = documentHash([script]);
      const document = inlineDocument('<!doctype html><html><head><meta charset="utf-8"><!-- style --></head><body><!-- script --></body></html>',
        "", `const __APP_BUILD__ = ${JSON.stringify(build)};\n${script}`);
      await mkdir(dir, { recursive: true });
      await writeFile(html, document);
      register({}, { type: "placeholder", build }, pathToFileURL(html));
      const view = await serve();
      if (view.url) process.stdout.write(`${view.url}\n`);
    }
    if (await inputsChanged(files, baseline, Boolean(state))) watcher.changed();
  } catch (error) {
    watcher.close();
    await runtime.close();
    throw error;
  }
  watcher.ready();
  if (!watcher.generation) check();
}
