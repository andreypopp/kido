import { isUtf8 } from "node:buffer";
import { type BigIntStats, constants } from "node:fs";
import fs from "node:fs/promises";
import { join } from "node:path";
import { type Approved, checkProject } from "./dashboard-trust.ts";

export type DashboardApp = { kind: "file" | "directory"; id: string; name: string; description: string };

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

export async function listApps(project: Approved): Promise<{
  apps: DashboardApp[]; issues: { id: string; message: string }[];
}> {
  checkProject(project);
  const root = join(project.root, ".koapp", "apps");
  const apps: DashboardApp[] = [];
  const issues: { id: string; message: string }[] = [];
  const rootError = new Error("Cannot list the apps directory.");
  function publish(kind: DashboardApp["kind"], id: string, name: unknown, description: unknown) {
    if (typeof name !== "string" || !name.trim() || Buffer.byteLength(name) > 256 || /[\p{Cc}\p{Cs}]/u.test(name)) {
      issues.push({ id, message: "Invalid app name." });
    } else if (typeof description !== "string") {
      issues.push({ id, message: "Invalid app description." });
    } else {
      apps.push({ kind, id, name, description });
    }
  }
  try {
    const initial = await metadata(root);
    if (!initial) return { apps, issues };
    await checkDirectory(root, initial);
    const buffer = Buffer.allocUnsafe(16 * 1024 + 1);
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
          publish("file", id, id.slice(0, -3), "");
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
        let data: Record<string, unknown> = {};
        if (manifest) {
          if (!manifest.isFile()) throw new Error();
          const file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          let length = 0;
          try {
            await checkApp();
            const stat = await file.stat({ bigint: true });
            const current = await fs.lstat(path, { bigint: true });
            if (!stat.isFile() || !same(stat, manifest) || !current.isFile() || !same(stat, current)) throw new Error();
            while (length < buffer.length) {
              const { bytesRead } = await file.read(buffer, length, buffer.length - length);
              if (!bytesRead) break;
              length += bytesRead;
            }
          } finally { await file.close(); }
          const bytes = buffer.subarray(0, length);
          if (length === buffer.length || !isUtf8(bytes)) throw new Error();
          data = JSON.parse(bytes.toString());
          if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
        }
        const name = Object.hasOwn(data, "name") ? data.name : id;
        const description = Object.hasOwn(data, "description") ? data.description : "";
        message = "App directory or page.ts changed.";
        if (!(await fs.lstat(pagePath)).isFile()) throw new Error();
        await checkApp();
        publish("directory", id, name, description);
      } catch (error) {
        if (error === rootError) throw error;
        issues.push({ id, message });
      }
    }
    await checkDirectory(root, initial);
  } catch { throw rootError; }
  finally { checkProject(project); }
  apps.sort((a, b) => compare(a.name, b.name) || compare(a.id, b.id));
  issues.sort((a, b) => compare(a.id, b.id));
  return { apps, issues };
}
