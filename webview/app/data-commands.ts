// The commands which use the database and the tools of the running dashboard.
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { checkSql, MAX_JSON_BYTES, MAX_SQL_BYTES, parseJsonObject, usageError, UsageError, type DataCommand, type DataCommandName } from "./args.ts";
import { diffLines, diffRows } from "./row-diff.ts";
import type { JsonObject } from "./tools/definitions.ts";
import { servicePort } from "./tools/client.ts";
import { requestData } from "./tools/data-access.ts";
import { MAX_FRAME_BYTES } from "./tools/wire.ts";
import { onlyReads, SqlResultError, UnsafeIntegerError, type SqlRow } from "./tools/data-values.ts";
import { isToolName } from "./tools/invoke-wire.ts";
import { paneClient } from "./tools/pane-client.ts";
import { NoBrokerError } from "./tools/pane.ts";
import type { Service } from "./tools/service-types.ts";
import { isTableName } from "./tools/table-wire.ts";

const NO_DASHBOARD = 'No dashboard runs in this ko session. Start "koapp dashboard" in this session.';
const LOST = "The connection to the dashboard is lost.";
const CHECK = "Check before you";
const CLOSE_MS = 2000;
const CANCEL_MS = 3000;

function onPath(name: string, path: string): string | undefined {
  return path.split(delimiter).filter(dir => isAbsolute(dir)).map(dir => join(dir, name)).find(file => {
    try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; }
  });
}

function hostFacts(env: NodeJS.ProcessEnv) {
  const { KO_SOCKET, KO_PANE, KO_PANE_TOKEN, KO_RUNTIME, XDG_STATE_HOME, HOME, PATH = "" } = env;
  const ko = onPath("ko", PATH);
  if (KO_RUNTIME || !KO_SOCKET || !KO_PANE || !KO_PANE_TOKEN || !ko) {
    throw new Error("Run this command in a pane of a ko session on this host, not in a runtime.");
  }
  const stateHome = XDG_STATE_HOME || (HOME && isAbsolute(HOME) ? join(HOME, ".local/state") : "");
  if (!isAbsolute(stateHome) || resolve(stateHome) !== stateHome) throw new Error("Set HOME or XDG_STATE_HOME to an absolute path.");
  return { facts: { ko: realpathSync(ko), KO_SOCKET, KO_PANE, KO_PANE_TOKEN }, stateHome };
}

async function readInput(name: DataCommandName, limit: number, signal: AbortSignal): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  const abort = () => { process.stdin.destroy(); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    for await (const chunk of process.stdin) {
      bytes += (chunk as Buffer).length;
      if (bytes > limit) throw usageError(name, `The input on stdin is longer than ${limit / 1024} KiB.`);
      chunks.push(chunk as Buffer);
    }
  } finally { signal.removeEventListener("abort", abort); }
  signal.throwIfAborted();
  try { return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)); }
  catch { throw usageError(name, "The input on stdin is not UTF-8."); }
}

const kindOf = (error: unknown) => error instanceof Error && "kind" in error ? error.kind : undefined;
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const SEE = "See it with: koapp describe NAME";
const UNKNOWN_MIGRATION = `The outcome is unknown: the migration can have run. ${SEE}`;

function errorText(command: DataCommand, error: unknown): string {
  const { name } = command;
  if (error instanceof NoBrokerError) return NO_DASHBOARD;
  const message = messageOf(error), kind = kindOf(error);
  if (error instanceof SqlResultError) {
    const unsafe = error instanceof UnsafeIntegerError;
    if (command.name !== "query" || onlyReads(command.sql)) return unsafe ? `${message} CAST the column to TEXT.` : message;
    return `The statement ran and a write is saved. Do not run it again. ${message}${unsafe ? " For a read, CAST the column to TEXT." : ""}`;
  }
  if (kind === "unknown_outcome" && (name === "query" || name === "call")) {
    return `The outcome is unknown: the ${name === "query" ? "statement" : "tool"} can have run and saved changes. ${CHECK} ${name === "query" ? "run it" : "call it"} again.`;
  }
  if (name === "migrate" && kind === "unknown_outcome") return UNKNOWN_MIGRATION;
  if (name === "call" && kind === "failed") return `${message}\nThe tool can have run and saved changes. ${CHECK} call it again.`;
  if (name === "call" && kind === "invalid") return `${message}\nThe tool did not run.`;
  return message;
}

type Run = {
  service: Service;
  signal: AbortSignal;
  print(text: string): Promise<void>;
  note(text: string): Promise<void>;
};

async function watch({ service, signal, print, note }: Run, { sql, params, initial, removed }: Extract<DataCommand, { name: "watch" }>) {
  let previous: readonly SqlRow[] | undefined;
  try {
    for await (const rows of service.watch(sql, params, { signal })) {
      const diff = diffRows(previous ?? (initial ? [] : rows), rows);
      if (!previous && process.stderr.isTTY) await note(`watching, ${rows.length} rows`);
      previous = rows;
      for (const line of diffLines(removed ? diff : { ...diff, removed: [] })) await print(`${line}\n`);
    }
  } catch (error) {
    throw service.signal.aborted ? new Error(LOST) : error;
  }
  throw new Error(service.signal.aborted ? LOST : "The watch ended.");
}

async function search({ service, signal, print }: Run, text: string) {
  const [tools, tables, services] = await Promise.all([
    service.search(text, { signal }), service.tables(text, { signal }), service.listServices({ signal })]);
  const ready = new Set(services.filter(row => row.ready).map(row => row.name));
  const found = [
    ...tools.map(({ name, description }) => ({ kind: "tool", name: name as string, description, ready: ready.has(name.slice(0, name.lastIndexOf("."))) })),
    ...tables.map(({ name, title, description, args }) => ({ kind: args ? "function" : "table", name, title, description })),
  ].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  await print(found.map(item => `${JSON.stringify(item)}\n`).join(""));
}

async function describe({ service, signal, print }: Run, target: string) {
  const lookups = await Promise.allSettled([
    isToolName(target) ? service.describe(target, { signal }).then(tool => ({ kind: "tool", ...tool })) : undefined,
    isTableName(target) ? service.describeTable(target, { signal }).then(table => ({ kind: table.args ? "function" : "table", ...table })) : undefined,
  ]);
  const unknown = lookups.flatMap(lookup => lookup.status === "rejected" ? [lookup.reason as unknown] : []);
  const other = unknown.find(error => kindOf(error) !== "unavailable");
  if (other) throw other;
  const found = lookups.flatMap(lookup => lookup.status === "fulfilled" && lookup.value ? [lookup.value] : []);
  if (found.length) return print(found.map(item => `${JSON.stringify(item, undefined, 2)}\n`).join(""));
  const names: string[] = (await Promise.all([service.search("", { signal }), service.tables("", { signal })])).flat().map(item => item.name);
  if (names.includes(target) && unknown.length) throw unknown[0];
  const part = target.slice(target.lastIndexOf(".") + 1).toLowerCase();
  const near = part ? [...new Set(names)].filter(name => name.toLowerCase().includes(part)).sort().slice(0, 5) : [];
  throw new Error(`No tool or table has the name "${target}".${near.length ? ` Near names: ${near.join(", ")}.` : ""}`);
}

async function query({ service, signal, print, note }: Run, { sql, params }: Extract<DataCommand, { name: "query" }>) {
  const { columns, rows, rowCount } = await service.execute(sql, params, { signal });
  if (columns.length) await print(rows.map(row => `${JSON.stringify(row)}\n`).join(""));
  else await note(`${rowCount} ${rowCount === 1 ? "row" : "rows"} changed`);
}

async function call({ service, signal, print }: Run, tool: string, args: JsonObject) {
  await print(`${JSON.stringify(await service.call(tool, args, { signal }))}\n`);
}

function execute(run: Run, command: Exclude<DataCommand, { name: "migrate" }>) {
  switch (command.name) {
    case "watch": return watch(run, command);
    case "search": return search(run, command.text);
    case "describe": return describe(run, command.target);
    case "query": return query(run, command);
    case "call": return call(run, command.tool, command.args as JsonObject);
  }
}

/** Ends the process. SIGINT, SIGTERM and a failure of stdout stop the work. */
export async function runDataCommand(command: DataCommand): Promise<never> {
  const { name } = command;
  const stop = new AbortController(), life = new AbortController();
  let closed = false, sent = false;
  const interrupted = () => {
    if (closed || !sent) return "";
    // The broker rolls back a large copy for longer than this command waits.
    if (name === "migrate") return `Stopped before the broker answered. ${UNKNOWN_MIGRATION}`;
    return `Stopped. The ${name === "query" ? "statement" : "tool"} can have run and saved changes. ${CHECK} ${name === "query" ? "run it" : "call it"} again.`;
  };
  const status = () => closed || name === "watch" ? 0 : 1;
  let failure: Error | undefined;
  // EIO is a terminal which is gone.
  const stdout = (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE" || error.code === "EIO") closed = true;
    else failure ??= error;
    stop.abort();
  };
  process.stdout.on("error", stdout);
  process.stderr.on("error", () => {});
  const write = async (stream: NodeJS.WriteStream, text: string) => {
    stop.signal.throwIfAborted();
    const written = Promise.withResolvers<void>();
    const abort = () => written.reject(stop.signal.reason);
    stop.signal.addEventListener("abort", abort, { once: true });
    stream.write(text, error => {
      if (error && stream === process.stdout) stdout(error);
      written.resolve();
    });
    try { await written.promise; }
    finally { stop.signal.removeEventListener("abort", abort); }
    stop.signal.throwIfAborted();
  };
  const end = async (code: number, text: string): Promise<never> => {
    if (text) await new Promise<void>(done => { process.stderr.write(`${text}\n`, () => done()); setTimeout(done, CLOSE_MS).unref(); });
    process.exit(code);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      stop.abort();
      // A cancelled request waits for the answer of the broker.
      setTimeout(() => { void end(status(), interrupted()); }, CANCEL_MS).unref();
    });
  }

  let code = 0, text = "";
  let client: ReturnType<typeof paneClient> | undefined;
  try {
    if ((command.name === "query" || command.name === "watch") && command.sql === "-") {
      command = { ...command, sql: checkSql(name, await readInput(name, MAX_SQL_BYTES, stop.signal)) };
    } else if (command.name === "call" && command.args === "-") {
      command = { ...command, args: parseJsonObject(await readInput(name, MAX_JSON_BYTES, stop.signal)) };
    }
    let migration;
    if (command.name === "migrate") {
      const { prepareMigration } = await import("./migrate.ts");
      const { file } = command;
      const sql = file === "-" ? await readInput(name, MAX_FRAME_BYTES, stop.signal) : undefined;
      migration = await prepareMigration(process.cwd(), command, sql, stop.signal);
    }
    const { facts, stateHome } = hostFacts(process.env);
    client = paneClient(facts, { stateHome, name: "koapp:cli", title: "koapp command", description: "Use the dashboard from a command.", signal: life.signal });
    const service = await client.get(stop.signal);
    sent = name === "query" || name === "call";
    if (migration) {
      const op = migration.request();
      sent = true;
      const port = servicePort(service);
      const done = await requestData({ signal: port.signal, request: (op, signal) => port.data(op, signal) }, op, { signal: stop.signal })
        .catch(error => {
          if (kindOf(error) === "cancelled") throw new Error("Stopped. Nothing was changed.");
          throw port.signal.aborted ? new Error(UNKNOWN_MIGRATION) : error;
        });
      sent = false;
      // A Control-C after the commit still shows what was done, so `write` is not for this.
      const failed = await new Promise<Error | null | undefined>(written => { process.stdout.write(migration.report(done), written); });
      if (failed) {
        code = 1;
        const saved = done.type === "migrated" && done.backup !== undefined ? ` Backup: ${done.backup}` : "";
        text = `Cannot write to stdout: ${failed.message}. ${command.name === "migrate" && command.check
          ? "Nothing was changed." : `The migration is committed.${saved}`}`;
      }
    } else if (command.name !== "migrate") {
      await execute({ service, signal: stop.signal,
        print: line => write(process.stdout, line), note: line => write(process.stderr, `${line}\n`) }, command);
    }
  } catch (error) {
    if (failure) {
      code = 1;
      text = `Cannot write to stdout: ${failure.message}.${command.name === "query" ? ` The statement ran.${onlyReads(command.sql) ? "" : " Do not run it again only for the output."}`
        : name === "call" ? " The tool ran. Do not call it again only for the output." : ""}`;
    } else if (stop.signal.aborted && !(name === "migrate" && sent && !(error instanceof Error && error.name === "AbortError"))) [code, text] = [status(), interrupted()];
    else [code, text] = [error instanceof UsageError ? 124 : 1, errorText(command, error)];
  }
  if (client) await Promise.race([client.close(), new Promise<void>(done => setTimeout(done, CLOSE_MS).unref())]);
  return end(code, text);
}
