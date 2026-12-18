import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import type { AppInput } from "./build.ts";
import { buildFlags, missing, publishTree, readCurrent, replaceCurrent, slot, sweep, touchTree, treePath, treesPath, type Stamp } from "./slot.ts";

const cli = join(import.meta.dirname, "cli.ts");
type Input = NonNullable<Stamp["inputs"][string]>;

async function fingerprint(path: string, before?: Input | null, started?: bigint): Promise<Input | null> {
  const info = await stat(path, { bigint: true }).catch(missing);
  if (!info) return null;
  if (started !== undefined && info.ctimeNs > started) throw new Error(`App input changed during build: ${path}`);
  const size = info.size.toString(), mtime = info.mtimeNs.toString();
  if (before && before.size === size && before.mtime === mtime) return before;
  const data = info.isDirectory() ? JSON.stringify((await readdir(path)).sort()) : await readFile(path);
  return { size, mtime, hash: createHash("sha256").update(data).digest("hex") };
}

async function hit(dir: string) {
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

export async function run(o: AppInput & { candidates: readonly string[] }, args: string[], watch?: {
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
    const { assemble, buildApp, buildSources, writeApp } = await import("./build.ts");
    const files = o.files ?? [];
    await mkdir(treesPath(dir), { recursive: true });
    const temporary = await mkdtemp(join(dir, ".build-")), stage = join(temporary, "app");
    try {
      const started = BigInt(Date.now()) * 1_000_000n + 999_999n;
      const inputs = new Set([o.entry, cli, import.meta.filename, ...buildSources]);
      const optional = new Set([...o.candidates, join(import.meta.dirname, "node_modules/.package-lock.json")]);
      const tracked = new Set<string>();
      const source = { ...o, runtime: "source", dir: temporary, inputs: tracked } as const;
      const result = await buildApp(source);
      const assembled = await assemble(source, result);
      if (o.html) inputs.add(o.html);
      if (o.tsconfig) inputs.add(o.tsconfig);
      for (const input of tracked) {
        const parts = input.split(sep);
        const index = parts.indexOf("node_modules");
        if (index < 0) inputs.add(input);
        else for (let i = index; i < parts.length; i++) {
          if (parts[i] === "node_modules") optional.add(join(parts.slice(0, i + 1).join(sep), ".package-lock.json"));
        }
      }
      await mkdir(stage);
      const { document, map } = await writeApp(stage, assembled, { type: "app", files });
      const support = new Map<string, { name: string; hash: string }>();
      for (const file of [...files].sort()) {
        const copied = join(stage, basename(file));
        const names = ["", ...((await stat(copied)).isDirectory() ? (await readdir(copied, { recursive: true })).sort() : [])];
        for (let i = 0; i < names.length; i += 32) {
          const records = await Promise.all(names.slice(i, i + 32).map(async item => {
            const copy = join(copied, item), record = await fingerprint(copy);
            if (!record) throw new Error(`Missing staged app file: ${copy}`);
            return [join(file, item), { name: relative(stage, copy), hash: record.hash }] as const;
          }));
          for (const [path, record] of records) { inputs.add(path); support.set(path, record); }
        }
      }
      const key = createHash("sha256").update(JSON.stringify([assembled.build, document, map, [...support.values()]])).digest("hex");
      const records: [string, Input | null][] = [];
      const paths = [...new Set([...inputs, ...optional])].sort();
      for (let i = 0; i < paths.length; i += 32) {
        records.push(...await Promise.all(paths.slice(i, i + 32).map(async path => {
          const record = await fingerprint(path, undefined, started);
          if (!record && inputs.has(path)) throw new Error(`Missing app input: ${path}`);
          const copied = support.get(path);
          if (copied && copied.hash !== record?.hash) throw new Error(`App file changed during build: ${path}`);
          return [path, record] as [string, Input | null];
        })));
      }
      tree = await publishTree(dir, stage, { tree: key, cli, page: o.entry, flags: buildFlags(o), inputs: Object.fromEntries(records) });
    } finally { await rm(temporary, { recursive: true, force: true }); }
    await sweep(dir);
  }
  process.execve(process.execPath, [process.execPath, "--enable-source-maps", join(tree, "server.js"), ...args], process.env);
}
