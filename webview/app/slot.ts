import { createHash, randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export const pageOnlyFlag = "--ko-page-only";
export type BuildFlags =
  | { pageOnly?: false; external: string[]; plugins: string[]; shared?: { vars: string[]; hostFiles: string[] } }
  | { pageOnly: true; external?: never; plugins?: never; shared?: never };
export type Stamp = { tree: string; cli: string; page: string; flags: string[];
  inputs: Record<string, { size: string; mtime: string; hash: string } | null> };

const cacheKey = (value: string) => /^[0-9a-f]{64}$/.test(value);
export const treesPath = (dir: string) => join(dir, "trees");
export const treePath = (dir: string, tree: string) => join(treesPath(dir), tree);
export const treeSlot = (tree: string) => dirname(dirname(tree));
export const checkDir = (o: Parameters<typeof slot>[0]) => join(slot(o), "check");
const watchPath = (dir: string) => join(dir, "watch");
const watchId = (name: string) => /^run-[\w-]+$/.test(name);

export async function watchDirectory(dir: string, prepared?: string) {
  await mkdir(watchPath(dir), { recursive: true });
  const root = await realpath(watchPath(dir));
  if (prepared && (dirname(prepared) !== root || !watchId(basename(prepared)))) throw new Error("Invalid prepared watch build");
  const path = prepared ?? await mkdtemp(join(root, "run-"));
  if (!await touchTree(path)) throw new Error(`Missing watch directory: ${path}`);
  const timer = keepUsed(path);
  const remove = () => {
    process.off("exit", remove);
    clearInterval(timer);
    rmSync(path, { recursive: true, force: true });
  };
  process.once("exit", remove);
  return { path, remove };
}

export function missing(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
}

export function buildFlags(o: BuildFlags) {
  if (o.pageOnly) return [pageOnlyFlag];
  return [...o.external.map(value => `--ko-external=${value}`), ...o.plugins.map(path => `--ko-plugin=${path}`), ...(o.shared ? [
    `--ko-shared${o.shared.vars.length ? `=${o.shared.vars.join(",")}` : ""}`,
    ...o.shared.hostFiles.map(path => `--ko-host-file=${path}`),
  ] : [])];
}

export const cacheDirectory = () => resolve(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "koapp");

export function slot(o: BuildFlags & { root: string; entry: string }, flags = buildFlags(o)) {
  const key = createHash("sha256").update(JSON.stringify([resolve(o.root, o.entry), flags])).digest("hex");
  return join(cacheDirectory(), key);
}

function decodeStamp(text: string): Stamp {
  const stamp = JSON.parse(text) as Stamp;
  if (!stamp || typeof stamp.tree !== "string" || !cacheKey(stamp.tree) || typeof stamp.cli !== "string" ||
    typeof stamp.page !== "string" || !Array.isArray(stamp.flags) || !stamp.inputs) throw new Error("Invalid source install stamp");
  return stamp;
}

export async function readCurrent(dir: string) {
  return decodeStamp(await readFile(join(dir, "current"), "utf8"));
}

export function readCurrentSync(dir: string) {
  return decodeStamp(readFileSync(join(dir, "current"), "utf8"));
}

export async function replaceCurrent(dir: string, stamp: Stamp) {
  const temporary = join(dir, `.current-${randomUUID()}`);
  try {
    await writeFile(temporary, JSON.stringify(stamp), { flag: "wx" });
    await rename(temporary, join(dir, "current"));
  } finally { await rm(temporary, { force: true }); }
}

export async function touchTree(tree: string) {
  const now = new Date();
  return utimes(tree, now, now).then(() => true, error => { missing(error); return false; });
}

export function keepUsed(path: string) {
  return setInterval(() => { void touchTree(path).catch(() => {}); }, 86400 * 1000).unref();
}

export async function publishTree(dir: string, stage: string, stamp: Stamp) {
  const tree = treePath(dir, stamp.tree);
  if (!await touchTree(tree)) {
    await rename(stage, tree).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST" && error.code !== "ENOTEMPTY") throw error;
    });
    if (!await touchTree(tree)) throw new Error(`Missing published app tree: ${tree}`);
  }
  await replaceCurrent(dir, stamp);
  return tree;
}

export async function sweep(dir: string) {
  const cache = dirname(dir), cutoff = Date.now() - 30 * 86400 * 1000;
  const old = async (path: string) => (await stat(path)).mtimeMs < cutoff;
  for (const entry of await readdir(cache, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || !cacheKey(entry.name)) continue;
    const dir = join(cache, entry.name);
    try {
      const watch = watchPath(dir);
      const watches = () => readdir(watch).catch(error => { missing(error); return []; });
      for (const name of (await watches()).filter(watchId)) {
        const path = join(watch, name);
        if (!await old(path).catch(() => false)) continue;
        const retired = join(watch, `.retired-${randomUUID()}`);
        try {
          await rename(path, retired);
          if (await old(retired)) await rm(retired, { recursive: true, force: true });
          else await rename(retired, path);
        } catch {}
      }
      const current = await readCurrent(dir).catch(missing);
      const entries = (await readdir(treesPath(dir)).catch(error => { missing(error); return []; })).filter(cacheKey);
      const expired = await Promise.all(entries.map(name => old(treePath(dir, name))));
      if (expired.every(Boolean) && (entries.length || await old(dir))) {
        const pointer = join(dir, "current"), saved = join(dir, `.sweep-${randomUUID()}`);
        const retired = join(cache, `.retired-${randomUUID()}`);
        try {
          await rename(pointer, saved).catch(missing);
          const remaining = await readdir(treesPath(dir)).catch(error => { missing(error); return []; });
          const busy = (await readdir(dir)).some(name => name === "current" || name.startsWith(".build-") || name.startsWith(".current-"));
          if (!busy && !(await watches()).length && (await Promise.all(remaining.map(name => old(treePath(dir, name))))).every(Boolean)) {
            await rename(dir, retired);
            await rm(retired, { recursive: true, force: true });
          }
        } finally {
          await link(saved, pointer).catch(() => {});
          await rm(saved, { force: true });
        }
      } else {
        for (const [i, name] of entries.entries()) {
          if (!expired[i] || name === current?.tree) continue;
          const tree = treePath(dir, name), retired = treePath(dir, `.retired-${randomUUID()}`);
          await rename(tree, retired);
          const discard = await (async () => await old(retired) && (await readCurrent(dir).catch(missing))?.tree !== name)().catch(() => false);
          if (!discard) {
            await rename(retired, tree).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== "EEXIST" && error.code !== "ENOTEMPTY") throw error;
            });
          }
          await rm(retired, { recursive: true, force: true });
        }
      }
    } catch { }
  }
}
