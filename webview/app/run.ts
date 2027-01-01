import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import type { AppInput, assemble, PageOnlyInput } from "./build.ts";
import { buildFlags, missing, publishTree, readCurrent, replaceCurrent, slot, sweep, touchTree, treePath, treesPath, type Stamp } from "./slot.ts";

const cli = join(import.meta.dirname, "cli.ts");
type Input = NonNullable<Stamp["inputs"][string]>;

export class InputChanged extends Error {}

async function fingerprint(path: string, before?: Input | null, started?: bigint): Promise<Input | null> {
  const info = await stat(path, { bigint: true }).catch(missing);
  if (!info) return null;
  if (started !== undefined && info.ctimeNs > started) throw new InputChanged(`App input changed during build: ${path}`);
  const size = info.size.toString(), mtime = info.mtimeNs.toString();
  if (before && before.size === size && before.mtime === mtime) return before;
  const data = await readFile(path);
  return { size, mtime, hash: createHash("sha256").update(data).digest("hex") };
}

export async function hit(dir: string) {
  try {
    const stamp = await readCurrent(dir);
    if (stamp.cli !== cli) return;
    const inputs = await Promise.all(Object.entries(stamp.inputs).map(async ([path, before]) => ({ path, before, after: await fingerprint(path, before) })));
    if (inputs.some(({ before, after }) => before?.hash !== after?.hash)) return;
    const tree = treePath(dir, stamp.tree);
    if (!await touchTree(tree)) return;
    if (inputs.some(({ before, after }) => before !== after)) {
      await replaceCurrent(dir, { ...stamp, inputs: Object.fromEntries(inputs.map(({ path, after }) => [path, after])) });
    }
    return tree;
  } catch (error) { missing(error as NodeJS.ErrnoException); }
}

export type RunInput = AppInput & { candidateHtml: string };

/** Publishes a build as the current tree of the slot `dir`. `stage` is in a `.build-` directory of the slot.
 * `koapp` has the files of koapp whose code the caller runs. */
export async function publish(dir: string, stage: string, o: RunInput | PageOnlyInput, assembled: Awaited<ReturnType<typeof assemble>>,
  { tracked, started, flags, koapp = [], sources = [], state }:
    { tracked: Set<string>; started: bigint; flags: string[]; koapp?: string[]; sources?: string[]; state?: string }) {
  const { buildSources, schemaPath, writeApp } = await import("./build.ts");
  // The process loaded koapp's own code at its start, so a later file is not what built the app.
  const loaded = BigInt(Math.floor(performance.timeOrigin * 1000)) * 1000n;
  const own = new Set([cli, import.meta.filename, ...buildSources, ...koapp]);
  const inputs = new Set([o.entry, ...own, ...(o.plugins ?? []), ...sources]);
  const optional = new Set([...(o.pageOnly ? [] : [o.candidateHtml]), schemaPath(o.root), join(o.root, "tsconfig.json"), join(import.meta.dirname, "node_modules/.package-lock.json")]);
  if (o.html) inputs.add(o.html);
  for (const input of tracked) {
    const parts = input.split(sep);
    const index = parts.indexOf("node_modules");
    if (index < 0) inputs.add(input);
    else for (let i = index; i < parts.length; i++) {
      if (parts[i] === "node_modules") optional.add(join(parts.slice(0, i + 1).join(sep), ".package-lock.json"));
    }
  }
  // A tree with a state is laid out as the run directory of a watch.
  const app = state === undefined ? stage : join(stage, "app");
  await mkdir(app, { recursive: true });
  const { document, map } = await writeApp(app, assembled, { type: "app" });
  if (state !== undefined) await writeFile(join(stage, "dev.json"), state);
  const key = createHash("sha256").update(JSON.stringify([assembled.build, document, map, ...(state === undefined ? [] : [state])])).digest("hex");
  const records: [string, Input | null][] = [];
  const paths = [...new Set([...inputs, ...optional])].sort();
  for (let i = 0; i < paths.length; i += 32) {
    records.push(...await Promise.all(paths.slice(i, i + 32).map(async path => {
      const record = await fingerprint(path, undefined, own.has(path) ? loaded : started);
      if (!record && inputs.has(path)) throw new InputChanged(`Missing app input: ${path}`);
      return [path, record] as [string, Input | null];
    })));
  }
  return publishTree(dir, stage, { tree: key, cli, page: o.entry, flags, inputs: Object.fromEntries(records) });
}

export async function run(o: RunInput | PageOnlyInput, args: string[], watch?: {
  prepared?: string; report(error: unknown): string;
}) {
  if (watch) {
    const { watchRun } = await import("./dev.ts");
    return watchRun(o, args, watch.prepared, watch.report);
  }
  const dir = slot(o);
  if (!process.execve) throw new Error("Node does not support starting this app in place");
  let tree = await hit(dir);
  if (!tree) {
    const { assemble, buildApp } = await import("./build.ts");
    await mkdir(treesPath(dir), { recursive: true });
    const temporary = await mkdtemp(join(dir, ".build-"));
    try {
      const started = BigInt(Date.now()) * 1_000_000n + 999_999n;
      const tracked = new Set<string>();
      const source = { ...o, runtime: "source", dir: temporary, inputs: tracked } as const;
      const assembled = await assemble(source, await buildApp(source));
      tree = await publish(dir, join(temporary, "app"), o, assembled, { tracked, started, flags: buildFlags(o) });
    } finally { await rm(temporary, { recursive: true, force: true }); }
    await sweep(dir);
  }
  process.execve(process.execPath, [process.execPath, "--enable-source-maps", join(tree, "server.js"), ...args], process.env);
}
