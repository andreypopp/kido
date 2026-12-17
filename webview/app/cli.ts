import { basename, extname, resolve } from "node:path";
import { assemble, buildApp, checkApp, installApp } from "./build.ts";

function parseArgs([command, entry, ...options]: string[]) {
  const flags = "[--main F] [--html F] [--tsconfig F] [--external P]… [--node-path DIR]…";
  const usage = `Usage: koapp build ENTRY --out DIR [--name N] [--watch] ${flags}\n       koapp check ENTRY ${flags}\n       koapp dev ENTRY ${flags}`;
  if ((command !== "build" && command !== "check" && command !== "dev") || !entry || entry.startsWith("-") || !/\.tsx?$/.test(entry)) throw new Error(usage);
  const external: string[] = [], nodePaths: string[] = [];
  const values = new Map<string, string>();
  const resume = command === "dev" && options.at(-1) === "--resume";
  if (resume) options.pop();
  let watch = false;
  for (let i = 0; i < options.length; i++) {
    const option = options[i];
    if (command === "build" && option === "--watch" && !watch) { watch = true; continue; }
    const value = options[++i];
    if (!value || value.startsWith("--")) throw new Error(usage);
    if (option === "--external") external.push(value);
    else if (option === "--node-path") nodePaths.push(resolve(value));
    else if (option && (["--main", "--html", "--out", "--tsconfig"].includes(option) || command === "build" && option === "--name")
      && !values.has(option)) values.set(option, value);
    else throw new Error(usage);
  }
  const out = values.get("--out");
  const app = { root: process.cwd(), entry, main: values.get("--main"), html: values.get("--html"),
    tsconfig: values.get("--tsconfig"), external, nodePaths };
  if (command === "build") {
    if (!out) throw new Error(usage);
    return { command, app, watch, out: resolve(out), name: values.get("--name") ?? basename(entry, extname(entry)) } as const;
  }
  if (out !== undefined) throw new Error(usage);
  return { command, app, resume } as const;
}

function report(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  process.stderr.write(`koapp: ${text}\n`);
  return text;
}

try {
  const options = parseArgs(process.argv.slice(2));
  if (options.command === "dev") {
    const { dev } = await import("./dev.ts");
    await dev({ ...options.app, runtime: "external" }, options.resume, report);
  } else {
    const build = { ...options.app, runtime: "bundled" as const };
    if (options.command === "build" && options.watch) {
      const { watchBuild } = await import("./watch.ts");
      watchBuild({ ...build, out: options.out, name: options.name }, report);
    } else {
      const result = await buildApp(build);
      await checkApp(build, result);
      if (options.command === "build") await installApp(options, await assemble(build, result));
    }
  }
} catch (error) {
  report(error);
  process.exitCode = 1;
}
