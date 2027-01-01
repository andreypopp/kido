import { isUtf8 } from "node:buffer";
import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { type Approved, checkProject } from "./dashboard-trust.ts";
import type { DashboardApp } from "./dashboard-types.ts";
import { type AppExport, checkNames, manifestLimit, parseApps, parseManifest, readRegular, sourceLimit } from "./metadata.ts";

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function metadata(path: string | Buffer) {
  try { return await fs.lstat(path, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function same(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

async function checkDirectory(path: string, initial: BigIntStats) {
  const stat = await fs.lstat(path, { bigint: true });
  if (!stat.isDirectory() || !same(stat, initial) || !(await fs.realpath(path, "buffer")).equals(Buffer.from(path))) {
    throw new Error();
  }
}

/** The last read of each app by its path: the good values stay while an edit is wrong. */
const read = new Map<string, { version: string; good: AppExport; problem?: string }>();
type FileApp = { id: string; path: string; version: string; stat: BigIntStats };

async function readTitles(files: readonly FileApp[], issues: { id: string; message: string }[]) {
  const changed: (FileApp & { text: string })[] = [];
  for (const file of files) {
    if (read.get(file.path)?.version === file.version) continue;
    try {
      changed.push({ ...file, text: (await readRegular(file.path, file.stat, sourceLimit)).toString() });
    } catch {
      issues.push({ id: file.id, message: "Cannot read the app file." });
    }
  }
  if (!changed.length) return;
  try {
    const parsed = await parseApps(changed);
    changed.forEach(({ id, path, version }, i) => {
      const result = parsed[i]!, good = read.get(path)?.good ?? {};
      read.set(path, result.type === "ok" ? { version, good: result.app }
        : result.type === "syntax" ? { version, good }
        : { version, good, problem: `${id}:${result.line}:${result.column}: ${result.message}` });
    });
  } catch {
    for (const { id } of changed) issues.push({ id, message: "Cannot read the title of this app." });
  }
}

/** Without `titles`, no compiler starts: a file app which was not read yet has the name of its file. */
export async function listApps(project: Approved, titles = true): Promise<{
  apps: DashboardApp[]; issues: { id: string; message: string }[];
}> {
  checkProject(project);
  const root = join(project.root, ".koapp", "apps");
  const apps: DashboardApp[] = [];
  const issues: { id: string; message: string }[] = [];
  const rootError = new Error("Cannot list the apps directory.");
  const files: FileApp[] = [];
  const directories = new Set<string>();
  /** An app stays in the list with its last good values, or with `fallback`. */
  function publish(kind: DashboardApp["kind"], id: string, path: string, fallback: string) {
    const { good } = read.get(path) ?? { good: {} as AppExport };
    const description = (good.description ?? "").toWellFormed().replace(/\p{Cc}/gu, " ");
    apps.push({ kind, id, name: good.title ?? fallback, description });
  }
  try {
    const initial = await metadata(root);
    if (!initial) return { apps, issues };
    await checkDirectory(root, initial);
    for (const entry of await fs.readdir(root, { encoding: "buffer" })) {
      await checkDirectory(root, initial);
      const id = isUtf8(entry) ? entry.toString() : "";
      let message = "Invalid app entry.";
      try {
        const raw = Buffer.concat([Buffer.from(root + "/"), entry]);
        const app = await fs.lstat(raw, { bigint: true });
        if (app.isFile()) {
          const suffix = entry.subarray(-5).toString("latin1");
          if (!suffix.endsWith(".ts") || suffix === ".d.ts") continue;
        }
        if (!id) {
          if (app.isDirectory() && !await metadata(Buffer.concat([raw, Buffer.from("/page.ts")]))) continue;
          throw new Error();
        }
        const dir = join(root, id);
        if (app.isFile()) {
          message = "Expected a regular TypeScript file.";
          const current = await fs.lstat(dir, { bigint: true });
          if (!current.isFile() || !same(app, current)) throw new Error();
          // The runtime reads a `page.ts` as the entry of a directory app.
          if (id === "page.ts") {
            issues.push({ id, message: "Give this file another name, or move it into a directory." });
            continue;
          }
          // A file name which is no app name stays out, with or without a title.
          const fallback = checkNames(id.slice(0, -3), "");
          if ("error" in fallback) issues.push({ id, message: fallback.error });
          else files.push({ id, path: dir, stat: current, version: [current.dev, current.ino, current.mtimeNs, current.size].join(" ") });
          continue;
        }
        const checkApp = async () => {
          try { await checkDirectory(root, initial); } catch { throw rootError; }
          await checkDirectory(dir, app);
        };
        await checkApp();
        const pagePath = join(dir, "page.ts");
        message = "Expected a regular page.ts file.";
        const page = await metadata(pagePath);
        if (!page) continue;
        if (!page.isFile()) throw new Error();
        message = "Invalid app directory name.";
        if (/\p{Cc}/u.test(id)) throw new Error();
        message = "Invalid app.json file.";
        const path = join(dir, "app.json");
        const manifest = await metadata(path);
        let bytes: Buffer | undefined;
        if (manifest) {
          if (!manifest.isFile()) throw new Error();
          bytes = await readRegular(path, manifest, manifestLimit, checkApp);
        }
        const checked = parseManifest(bytes, id);
        message = "App directory or page.ts changed.";
        if (!(await fs.lstat(pagePath)).isFile()) throw new Error();
        await checkApp();
        directories.add(dir);
        if ("error" in checked) issues.push({ id, message: checked.error });
        else read.set(dir, { version: "", good: { title: checked.name, description: checked.description } });
        // A directory whose name is no app name has nothing to show.
        if (read.has(dir) || !("error" in checkNames(id, ""))) publish("directory", id, dir, id);
      } catch (error) {
        if (error === rootError) throw error;
        issues.push({ id, message });
      }
    }
    await checkDirectory(root, initial);
    if (titles) await readTitles(files, issues);
    for (const { id, path } of files) {
      const problem = read.get(path)?.problem;
      if (problem !== undefined) issues.push({ id, message: problem });
      publish("file", id, path, id.slice(0, -3));
    }
    const listed = new Set([...directories, ...files.map(file => file.path)]);
    for (const path of read.keys()) if (dirname(path) === root && !listed.has(path)) read.delete(path);
  } catch { throw rootError; }
  finally { checkProject(project); }
  apps.sort((a, b) => compare(a.name, b.name) || compare(a.id, b.id));
  issues.sort((a, b) => compare(a.id, b.id));
  return { apps, issues };
}
