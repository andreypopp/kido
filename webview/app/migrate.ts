// `koapp migrate`: the definitions of the service files and the SQL for the broker.
import { existsSync, readFileSync, realpathSync, statfsSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { approveProject, type Approved } from "./dashboard-trust.ts";
import { evaluate, serviceFiles, ServiceInputs, type Entry } from "./dashboard-services/compiler.ts";
import { errorText } from "./dashboard-services/errors.ts";
import { serviceConsole } from "./dashboard-services/log.ts";
import { usageError, type DataCommand } from "./args.ts";
import { serviceModule } from "./tools/client.ts";
import { tableDefinition } from "./tools/data-client.ts";
import { isTableName } from "./tools/table-wire.ts";
import { isDataOperation, type DataOperation, type DataResult } from "./tools/data-wire.ts";

type Migrate = Extract<DataOperation, { type: "migrate" }>;

function projectRoot(cwd: string): string {
  let root = realpathSync(cwd);
  while (!existsSync(join(root, ".koapp"))) {
    const parent = dirname(root);
    if (parent === root) throw new Error(`No directory above ${cwd} has .koapp. Run this command in the project of the dashboard.`);
    root = parent;
  }
  return root;
}

async function serviceTables(project: Approved, signal: AbortSignal) {
  const directory = join(project.root, ".koapp", "services");
  const found = new Map<string, Entry>();
  const named = (path: string, error: unknown) => `${relative(project.root, path)}: ${errorText(error, { root: project.root, secrets: new Set() }).error}`;
  const find = (files: Map<string, Entry>) => {
    if (existsSync(directory)) serviceFiles(project, directory, files, (path, error) => { throw new Error(named(path, error)); });
    return files;
  };
  find(found);
  const services = new Map<string, Migrate["services"][number]>();
  const inputs: { path: string; files: ServiceInputs }[] = [];
  for (const entry of found.values()) {
    const files = new ServiceInputs(project, entry);
    inputs.push({ path: entry.path, files });
    try {
      const { script } = await files.compile(signal);
      files.check();
      const { name, tables } = evaluate(script, entry.target, serviceModule, serviceConsole((_level, text) => { process.stderr.write(`${text}\n`); }));
      if (services.has(name)) throw new Error(`Another file has the service "${name}" too.`);
      services.set(name, { name, tables: tables.map(({ name, schema, indexes, unique }) =>
        tableDefinition(name, schema, { ...indexes !== undefined && { indexes }, ...unique !== undefined && { unique } })) });
    } catch (error) { throw new Error(named(entry.path, error)); }
  }
  const check = () => {
    const now = find(new Map());
    for (const [target, { path }] of now) {
      if (!found.has(target)) throw new Error(`${relative(project.root, path)}: the file is new since the command read the services.`);
    }
    for (const [target, { path }] of found) {
      if (!now.has(target)) throw new Error(`${relative(project.root, path)}: the file is gone since the command read it.`);
    }
    for (const { path, files } of inputs) {
      try { files.check(); }
      catch (error) { throw new Error(named(path, error)); }
    }
  };
  return { services: [...services.values()], check };
}

const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

const freeBytes = (path: string) => {
  const { bavail, bsize } = statfsSync(path);
  return bavail * bsize;
};

function checkSpace(root: string, free: number) {
  const size = ["db", "db-wal"].reduce((sum, name) => sum + (statSync(join(root, ".koapp", name), { throwIfNoEntry: false })?.size ?? 0), 0);
  if (free >= size) return;
  throw new Error(`There is not enough free space for the backup: the database has ${mib(size)} and the disk has ${mib(free)} free. Free some space, or run with --no-backup.`);
}

const rows = (count: bigint) => `${count} ${count === 1n ? "row" : "rows"}`;

export function migrationReport(result: DataResult, check: boolean): string {
  if (result.type !== "migrated") throw new Error("Invalid migrate reply.");
  const lines = check ? ["Check only: nothing was changed. The migration would do this:"] : [];
  for (const { name, kind, old, new: now, kept } of result.tables) {
    const before = BigInt(old), after = BigInt(now), copied = BigInt(kept);
    if (kind === "created") lines.push(`${name}: new, ${rows(after)}`);
    else if (kind === "dropped") lines.push(`${name}: dropped, ${rows(before)}`);
    else lines.push(`${name}: ${rows(before)}, ${copied} copied${copied < before ? `, ${before - copied} not copied` : ""}${after > copied ? `, ${after - copied} added` : ""}`);
  }
  if (result.backup !== undefined) lines.push(`Backup: ${result.backup}`);
  return lines.map(line => `${line}\n`).join("");
}

/** `request` checks the service files again, directly before the send. */
export async function prepareMigration(cwd: string, command: Extract<DataCommand, { name: "migrate" }>,
  input: string | undefined, signal: AbortSignal, free = freeBytes) {
  const { file, drop, empty, check, backup } = command;
  const wrong = [...drop, ...empty].find(name => !isTableName(name));
  if (wrong !== undefined) throw usageError("migrate", `"${wrong}" is not the name of a table, as in todo.Todo.`);
  const root = projectRoot(cwd);
  const project = approveProject(root);
  let sql = input ?? "";
  if (input === undefined && file !== undefined) {
    try { sql = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(resolve(cwd, file))); }
    catch (error) { throw new Error(`Cannot read ${file}: ${(error as Error).message}`); }
  }
  const tables = await serviceTables(project, signal);
  if (backup && !check) checkSpace(root, free(join(root, ".koapp")));
  const op: Migrate = { type: "migrate", root: project.root, sql, services: tables.services, drop, empty, check, backup };
  if (!isDataOperation(op)) {
    throw new Error("The migration is larger than one request can be, 16 MiB of SQL and table definitions. Move rows in the SQL from the old tables instead of writing them as text.");
  }
  return {
    request(): Migrate {
      tables.check();
      return op;
    },
    report: (result: DataResult) => migrationReport(result, check),
  };
}
