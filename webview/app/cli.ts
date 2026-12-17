import { basename, extname, resolve } from "node:path";
import { buildApp, checkApp, installApp } from "./build.ts";

function parseArgs([command, entry, ...options]: string[]) {
  const flags = "[--name N] [--main F] [--html F] [--tsconfig F] [--external P]… [--node-path DIR]…";
  const usage = `Usage: koapp build ENTRY --out DIR ${flags}\n       koapp check ENTRY ${flags}`;
  if ((command !== "build" && command !== "check") || !entry || entry.startsWith("-") || !/\.tsx?$/.test(entry)) throw new Error(usage);
  const external: string[] = [], nodePaths: string[] = [];
  const values = new Map<string, string>();
  for (let i = 0; i < options.length; i += 2) {
    const [option, value] = options.slice(i, i + 2);
    if (!value || value.startsWith("--")) throw new Error(usage);
    if (option === "--external") external.push(value);
    else if (option === "--node-path") nodePaths.push(resolve(value));
    else if (option && ["--name", "--main", "--html", "--out", "--tsconfig"].includes(option) && !values.has(option)) values.set(option, value);
    else throw new Error(usage);
  }
  const out = values.get("--out");
  if (command === "build" ? !out : out !== undefined) throw new Error(usage);
  return { root: process.cwd(), entry, name: values.get("--name") ?? basename(entry, extname(entry)),
    out: out && resolve(out), main: values.get("--main"), html: values.get("--html"), tsconfig: values.get("--tsconfig"), external, nodePaths };
}

try {
  const options = parseArgs(process.argv.slice(2));
  const result = await buildApp(options);
  await checkApp(options, result);
  if (options.out) await installApp({ ...options, out: options.out }, result);
} catch (error) {
  process.stderr.write(`koapp: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
