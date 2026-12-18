import { existsSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { AppInput } from "./build.ts";

function parseArgs([command, page, ...options]: string[]) {
  const flags = "[--ko-node-path DIR]… [--ko-external PKG]… [--ko-file PATH]…";
  const usage = `Usage: koapp build PAGE --out DIR [--name N] [--watch] ${flags}\n       koapp check PAGE ${flags}\n       koapp run PAGE ${flags} [args…]\n       koapp dev PAGE ${flags}`;
  if ((command !== "build" && command !== "check" && command !== "dev" && command !== "run") || !page || page.startsWith("-") || !/\.tsx?$/.test(page)) throw new Error(usage);
  const entry = resolve(page), pageDir = dirname(entry);
  let root = pageDir;
  while (!existsSync(join(root, "package.json"))) {
    const parent = dirname(root);
    if (parent === root) { root = pageDir; break; }
    root = parent;
  }
  const external: string[] = [], nodePaths: string[] = [], files: string[] = [], args: string[] = [];
  const values = new Map<string, string>();
  const resume = command === "dev" && options.at(-1) === "--resume";
  if (resume) options.pop();
  let watch = false;
  for (let i = 0; i < options.length; i++) {
    const option = options[i];
    if (command === "run" && option === "--") { args.push(...options.slice(i)); break; }
    if (command === "build" && option === "--watch" && !watch) { watch = true; continue; }
    const [flag, inline] = option.split(/=(.*)/s, 2);
    const list = flag === "--ko-external" ? external : flag === "--ko-node-path" ? nodePaths : flag === "--ko-file" ? files : undefined;
    if (list) {
      const value = inline ?? options[++i];
      if (!value || inline === undefined && value.startsWith("-")) throw new Error(usage);
      list.push(flag === "--ko-external" ? value : resolve(value));
    } else if (command === "run") args.push(option);
    else if (command === "build" && (option === "--out" || option === "--name") && !values.has(option)) {
      const value = options[++i];
      if (!value || value.startsWith("-")) throw new Error(usage);
      values.set(option, value);
    } else throw new Error(usage);
  }
  if (new Set(files.map(file => basename(file))).size !== files.length) throw new Error("App files must have distinct names");
  const name = basename(entry, extname(entry));
  const html = join(pageDir, `${name}.html`), tsconfig = join(pageDir, "tsconfig.json");
  const app = { root, entry, html: existsSync(html) ? html : undefined, tsconfig: existsSync(tsconfig) ? tsconfig : undefined,
    external, nodePaths, files } satisfies AppInput;
  if (command === "run") return { command, app: { ...app, candidates: [html, tsconfig, join(root, "tsconfig.json")] }, args } as const;
  if (command === "dev") return { command, app: { ...app, runtime: "external" }, resume } as const;
  const bundled = { ...app, runtime: "bundled" } as const;
  if (command === "build") {
    const out = values.get("--out");
    if (!out) throw new Error(usage);
    return { command, app: bundled, watch, out: resolve(out), name: values.get("--name") ?? name } as const;
  }
  return { command, app: bundled } as const;
}

function report(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  process.stderr.write(`koapp: ${text}\n`);
  return text;
}

try {
  const options = parseArgs(process.argv.slice(2));
  if (options.command === "run") {
    const { run } = await import("./run.ts");
    await run(options.app, options.args);
  } else if (options.command === "dev") {
    const { dev } = await import("./dev.ts");
    await dev(options.app, options.resume, report);
  } else if (options.command === "build" && options.watch) {
    const { watchBuild } = await import("./watch.ts");
    watchBuild({ ...options.app, out: options.out, name: options.name }, report);
  } else {
    const { assemble, buildApp, checkApp, installApp } = await import("./build.ts");
    const result = await buildApp(options.app);
    await checkApp(options.app, result);
    if (options.command === "build") await installApp({ ...options, files: options.app.files }, await assemble(options.app, result));
  }
} catch (error) {
  report(error);
  process.exitCode = 1;
}
