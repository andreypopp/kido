import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { dataCommands, isDataCommand, parseDataCommand, reservedName, UsageError } from "./args.ts";
import type { AppInput } from "./build.ts";
import { formatCheck } from "./dev-diagnostics.ts";
import { pageOnlyFlag } from "./slot.ts";

const flags = "[--ko-external PKG]… [--ko-shared[=VAR,…]] [--ko-host-file=PATH]… [--ko-plugin=PATH]…";
const usage = `Usage: koapp build PAGE --out DIR [--name N] [--ko-command=NAME,…] [--ko-own-flag=NAME] ${flags}\n       koapp check PAGE ${flags}\n       koapp schema PAGE ${flags}\n       koapp run PAGE [--ko-watch] ${flags} [args…]`;

const dataUsage = `Commands which need a running dashboard:\n${Object.entries(dataCommands).map(([name, { usage, help }]) => `  koapp ${name} ${usage}\n      ${help}`).join("\n")}`;

const launcherName = /^[a-z][a-z0-9-]*$/;
const real = (path: string) => existsSync(path) ? realpathSync(path) : path;

function parseArgs([command, page, ...options]: string[]) {
  if ((command !== "build" && command !== "check" && command !== "schema" && command !== "run") || !page || page.startsWith("-") || !/\.tsx?$/.test(page)) throw new UsageError(usage);
  const given = resolve(page), entry = real(given), pageDir = dirname(entry);
  let root = pageDir;
  while (!existsSync(join(root, "package.json"))) {
    const parent = dirname(root);
    if (parent === root) { root = pageDir; break; }
    root = parent;
  }
  const external: string[] = [], args: string[] = [];
  const values = new Map<string, string>();
  const hostFiles: string[] = [], plugins: string[] = [];
  let vars: string[] | undefined, commands: string[] | undefined, ownFlag: string | undefined;
  let watch = false, pageOnly = false, prepared: string | undefined;
  for (let i = 0; i < options.length; i++) {
    const option = options[i];
    if (command === "run" && option === "--") { args.push(...options.slice(i)); break; }
    const [flag, inline] = option.split(/=(.*)/s, 2);
    if (flag === pageOnlyFlag) {
      if (command !== "run" || pageOnly || inline !== undefined) throw new UsageError(usage);
      pageOnly = true;
      continue;
    }
    if (command === "run" && flag === "--ko-watch") {
      if (watch || inline !== undefined) throw new UsageError(usage);
      watch = true;
      continue;
    }
    if (command === "run" && flag === "--ko-watch-restart") {
      if (prepared || !inline) throw new UsageError(usage);
      prepared = inline;
      continue;
    }
    if (flag === "--ko-external") {
      const value = inline ?? options[++i];
      if (!value || inline === undefined && value.startsWith("-")) throw new UsageError(usage);
      external.push(value);
    } else if (flag === "--ko-shared") {
      if (vars) throw new UsageError(usage);
      vars = inline === undefined ? [] : inline.split(",");
      if (!vars.every(value => /^[A-Z_][A-Z0-9_]*$/.test(value) && !["PATH", "KO_PANE", "KO_PANE_TOKEN", "KO_SOCKET"].includes(value))) throw new UsageError(usage);
    } else if (command === "build" && flag === "--ko-command") {
      commands = inline?.split(",");
      if (!commands?.every(value => launcherName.test(value))) throw new UsageError(usage);
    } else if (flag === "--ko-own-flag") {
      if (command !== "build" || ownFlag || !inline || !launcherName.test(inline) || reservedName(inline)) throw new UsageError(usage);
      ownFlag = inline;
    } else if (flag === "--ko-host-file") {
      if (!inline) throw new UsageError(usage);
      hostFiles.push(real(resolve(inline)));
    } else if (flag === "--ko-plugin") {
      if (!inline) throw new UsageError(usage);
      plugins.push(resolve(inline));
    } else if (command === "run") args.push(option);
    else if (command === "build" && (option === "--out" || option === "--name") && !values.has(option)) {
      const value = options[++i];
      if (!value || value.startsWith("-")) throw new UsageError(usage);
      values.set(option, value);
    } else throw new UsageError(usage);
  }
  const name = basename(given, extname(given));
  if (pageOnly) {
    const end = args.indexOf("--");
    const host = args.some((arg, i) => (end < 0 || i < end) && arg.startsWith("--ko-host="));
    if (prepared && !watch || plugins.length || vars || hostFiles.length || external.length || host) throw new UsageError(usage);
    return { command: "run", app: { root, entry, pageOnly }, args, watch, prepared } as const;
  }
  const html = join(pageDir, `${basename(entry, extname(entry))}.html`);
  if (!vars && (hostFiles.length || ownFlag)) throw new UsageError(usage);
  const app = { root, entry, html: existsSync(html) ? html : undefined, external, plugins, shared: vars && { vars, hostFiles } } satisfies AppInput;
  if (command === "run") {
    if (prepared && !watch) throw new UsageError(usage);
    return { command, app: { ...app, candidateHtml: html }, args, watch, prepared } as const;
  }
  const bundled = { ...app, runtime: "bundled" } as const;
  if (command === "build") {
    const out = values.get("--out");
    if (!out) throw new UsageError(usage);
    return { command, app: bundled, out: resolve(out), name: values.get("--name") ?? name, commands, ownFlag } as const;
  }
  return { command, app: bundled, name } as const;
}

function report(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  process.stderr.write(`koapp: ${text}\n`);
  return text;
}

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    process.stdout.write(`${usage}\n${dataUsage}\nGuide: ${join(import.meta.dirname, "README.md")}\n`);
  } else if (args.length === 1 && args[0] === "--version") {
    const { version } = JSON.parse(readFileSync(join(import.meta.dirname, "package.json"), "utf8")) as { version: string };
    process.stdout.write(`koapp ${version}\n`);
  } else if (isDataCommand(args[0])) {
    const command = parseDataCommand(args[0], args.slice(1));
    const { runDataCommand } = await import("./data-commands.ts");
    await runDataCommand(command);
  } else {
    const options = parseArgs(args);
    if (options.command === "run") {
      const { run } = await import("./run.ts");
      await run(options.app, options.args, options.watch ? { prepared: options.prepared, report } : undefined);
    } else {
      const { appSchema, assemble, buildApp, checkApp, installApp } = await import("./build.ts");
      const result = await buildApp(options.app);
      const diagnostics = await checkApp(options.app, result);
      if (diagnostics.length) throw new Error(formatCheck(diagnostics));
      if (options.command === "build") await installApp({ ...options, shared: options.app.shared }, await assemble(options.app, result));
      if (options.command === "schema") process.stdout.write(await appSchema(options.app, result, options.name));
    }
  }
} catch (error) {
  report(error);
  process.exitCode = error instanceof UsageError ? 124 : 1;
}
