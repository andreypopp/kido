import type { SqlValue } from "./tools/data-values.ts";

type Item = { help: string };
type Option = Item & { short?: string } & ({ type: "flag" } | { type: "value" | "values"; value: string });
type Positional = Item & { name: string; type: "one" | "optional" | "rest" };
export type Command = { usage: string; help: string; run(args: string[], ctx: { env: NodeJS.ProcessEnv; cwd: string; write(text: string): void }): Promise<number> };
export type ArgSpec = { take?: readonly string[]; options?: Record<string, Option>; positionals?: readonly Positional[]; commands?: Record<string, Command>; title?: false };
export type Args<S extends ArgSpec> = {
  [K in keyof S["options"]]: S["options"][K] extends { type: "flag" } ? boolean
    : S["options"][K] extends { type: "values" } ? string[] : string | undefined;
} & {
  [P in NonNullable<S["positionals"]>[number] as P["name"]]: P extends { type: "one" } ? string
    : P extends { type: "rest" } ? string[] : string | undefined;
};

export class UsageError extends Error {}

type Values = Record<string, boolean | string | string[] | undefined>;
type Entry = { scope: "app"; name: string; item: Option; values: Values }
  | { scope: "runtime"; name: "help" | "ko-browser"; item: Option & { type: "flag" } };

export function usesBrowser(args: readonly string[]) {
  const end = args.indexOf("--");
  return (end === -1 ? args : args.slice(0, end)).includes("--ko-browser");
}

export function findCommand(specs: readonly ArgSpec[], name: string | undefined) {
  const [found, second] = specs.flatMap(({ commands = {} }) => name !== undefined && Object.hasOwn(commands, name) ? [commands[name]!] : []);
  if (second) throw new Error(`Conflicting command name: ${name}`);
  return found;
}

export const reservedName = (name: string) => name === "help" || name.startsWith("ko-");

export function parse(specs: readonly ArgSpec[], raw: readonly string[]) {
  const names = new Set<string>();
  const add = (name: string) => {
    if (reservedName(name) || names.has(name)) throw new Error(`Conflicting argument name: ${name}`);
    names.add(name);
  };
  const options = new Map<string, Entry>();
  const addOption = (entry: Entry) => {
    options.set(`--${entry.name}`, entry);
    const { short } = entry.item;
    if (short !== undefined) {
      if (!/^[a-zA-Z]$/.test(short)) throw new Error(`Invalid short argument name: ${short}`);
      if (options.has(`-${short}`)) throw new Error(`Conflicting short argument name: ${short}`);
      options.set(`-${short}`, entry);
    }
  };
  addOption({ scope: "runtime", name: "help", item: { type: "flag", short: "h", help: "Show this help" } });
  addOption({ scope: "runtime", name: "ko-browser", item: { type: "flag", help: "Open the app in a browser" } });
  let positionals: { items: readonly Positional[]; values: Values } | undefined;
  const args = specs.map(spec => {
    const values: Values = Object.create(null);
    for (const [name, item] of Object.entries(spec.options ?? {})) {
      add(name);
      addOption({ scope: "app", name, item, values });
      values[name] = item.type === "flag" ? false : item.type === "values" ? [] : undefined;
    }
    if (spec.positionals?.length) {
      if (positionals) throw new Error("Positionals are declared in more than one argument spec");
      positionals = { items: spec.positionals, values };
      let previous: Positional["type"] | undefined;
      for (const { name, type } of spec.positionals) {
        add(name);
        if (previous === "rest" || previous === "optional" && type === "one") throw new Error(`Positional argument is out of order: ${name}`);
        previous = type;
      }
    }
    return values;
  });
  const argv: string[] = [], positional: string[] = [];
  let showHelp = false;
  for (let i = 0; i < raw.length; i++) {
    const word = raw[i]!;
    if (word === "--") { argv.push(...raw.slice(i)); positional.push(...raw.slice(i + 1)); break; }
    if (!word.startsWith("-") || word === "-") { argv.push(word); positional.push(word); continue; }
    const equals = word.startsWith("--") ? word.indexOf("=") : -1;
    const key = equals === -1 ? word : word.slice(0, equals);
    const entry = options.get(key);
    if (!entry) throw new UsageError(`Unknown ${key.startsWith("--ko-") ? "runtime " : ""}option: ${key}`);
    const { name, item } = entry;
    if (item.type === "flag" && equals !== -1) throw new UsageError(`Option ${key} does not take a value`);
    if (entry.scope === "runtime") {
      if (entry.name === "help") showHelp = true;
      continue;
    }
    argv.push(word);
    const { values } = entry;
    if (item.type === "flag") { values[name] = true; continue; }
    let value = equals !== -1 ? word.slice(equals + 1) : undefined;
    if (value === undefined) {
      value = raw[++i];
      if (value === undefined || value.startsWith("-")) throw new UsageError(`Option ${key} requires ${item.value}`);
      argv.push(value);
    }
    if (item.type === "values") (values[name] as string[]).push(value);
    else {
      if (values[name] !== undefined) throw new UsageError(`Option ${key} cannot repeat`);
      values[name] = value;
    }
  }
  if (showHelp) {
    const items = positionals?.items ?? [];
    const usage = ["Usage: [options]", ...items.map(({ name, type }) =>
      type === "one" ? `<${name}>` : type === "optional" ? `[${name}]` : `[${name}…]`)].join(" ");
    const help = [usage];
    for (const [key, { item }] of options) if (key.startsWith("--")) {
      help.push(`  ${key}${item.short ? `, -${item.short}` : ""}${item.type === "flag" ? "" : ` ${item.value}`}  ${item.help}`);
    }
    for (const { name, help: description } of items) help.push(`  ${name}  ${description}`);
    const commands = specs.flatMap(({ commands = {} }) => Object.values(commands));
    if (commands.length) help.push("Commands, as the first word:", ...commands.map(({ usage, help }) => `  ${usage}  ${help}`));
    return { type: "help" as const, text: help.join("\n") };
  }
  let i = 0;
  if (positionals) for (const { name, type } of positionals.items) {
    if (type === "rest") { positionals.values[name] = positional.slice(i); i = positional.length; }
    else {
      const value = positional[i++];
      if (type === "one" && value === undefined) throw new UsageError(`Missing positional argument: ${name}`);
      positionals.values[name] = value;
    }
  }
  if (i < positional.length) throw new UsageError(`Extra positional argument: ${positional[i]}`);
  return { type: "run" as const, args, argv };
}

export const dataCommands = {
  query: { usage: "[--] SQL [PARAM...]", help: "Run one SQL statement. Prints one row on each line." },
  watch: { usage: "[--initial] [--no-removed] [--] SQL [PARAM...]", help: "Print the rows of a query when they change." },
  search: { usage: "[TEXT]", help: "Find tools and tables." },
  describe: { usage: "NAME", help: "Show a tool or a table." },
  call: { usage: "TOOL [JSON]", help: "Call a tool. JSON is an object, or - for stdin." },
  migrate: { usage: "[FILE.sql | -] [--drop NAME]... [--empty NAME]... [--check] [--no-backup]", help: "Change stored tables to the definitions of the service files." },
};
export type DataCommandName = keyof typeof dataCommands;
export type SqlParam = SqlValue;
export type DataCommand =
  | { name: "query"; sql: string; params: SqlParam[] }
  | { name: "watch"; sql: string; params: SqlParam[]; initial: boolean; removed: boolean }
  | { name: "search"; text: string }
  | { name: "describe"; target: string }
  | { name: "call"; tool: string; args: Record<string, unknown> | "-" }
  | { name: "migrate"; file?: string; drop: string[]; empty: string[]; check: boolean; backup: boolean };

export const MAX_SQL_BYTES = 64 * 1024;
export const MAX_JSON_BYTES = 1024 * 1024;

export const isDataCommand = (name: string | undefined): name is DataCommandName => name !== undefined && Object.hasOwn(dataCommands, name);

export function usageError(name: DataCommandName, text: string): UsageError {
  return new UsageError(`${text}\nUsage: koapp ${name} ${dataCommands[name].usage}`);
}

/** The value of a JSON text, or undefined if it is not JSON or has a number which would change. */
function parseJson(text: string): unknown {
  const reviver = (_key: string, value: unknown, { source }: { source: string }) => {
    if (typeof value === "number" && !(Number.isFinite(value) && (!/^-?\d+$/.test(source) || Number.isSafeInteger(value)))) throw new Error();
    return value;
  };
  try { return JSON.parse(text, reviver as (key: string, value: unknown) => unknown); } catch { return undefined; }
}

function sqlParam(name: DataCommandName, text: string): SqlParam {
  const value = parseJson(text);
  if (value !== undefined && (typeof value !== "string" || value.isWellFormed())) return value as SqlValue;
  throw usageError(name, `The parameter ${text} is not a JSON value with safe numbers. Write text with JSON quotes inside shell quotes: '"ana"'.`);
}

export function checkSql(name: DataCommandName, sql: string): string {
  if (Buffer.byteLength(sql) > MAX_SQL_BYTES) throw usageError(name, "The statement is longer than 64 KiB.");
  return sql;
}

export function parseJsonObject(text: string): Record<string, unknown> {
  const value = parseJson(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw usageError("call", "The arguments are not one JSON object with safe numbers. Write a large integer as a string.");
  }
  return value as Record<string, unknown>;
}

function parseMigrate(argv: readonly string[]): DataCommand {
  const tables = { "--drop": [] as string[], "--empty": [] as string[] };
  const files: string[] = [], flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const [option, inline] = arg.split(/=(.*)/s, 2) as [string, string?];
    if (option === "--drop" || option === "--empty") {
      const table = inline ?? argv[++i];
      if (!table || table.startsWith("-")) throw usageError("migrate", `${option} needs the name of a table.`);
      tables[option].push(table);
    } else if (arg === "--check" || arg === "--no-backup") flags.add(arg);
    else if (arg.startsWith("--")) throw usageError("migrate", `Unknown option: ${arg}`);
    else files.push(arg);
  }
  if (files.length > 1) throw usageError("migrate", "Give one SQL file.");
  return { name: "migrate", file: files[0], drop: tables["--drop"], empty: tables["--empty"],
    check: flags.has("--check"), backup: !flags.has("--no-backup") };
}

export function parseDataCommand(name: DataCommandName, argv: readonly string[]): DataCommand {
  if (name === "migrate") return parseMigrate(argv);
  const words: string[] = [], flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") { words.push(...argv.slice(i + 1)); break; }
    if (!arg.startsWith("--")) words.push(arg);
    else if (name === "watch" && (arg === "--initial" || arg === "--no-removed")) flags.add(arg);
    else throw usageError(name, `Unknown option: ${arg}`);
  }
  const [first, ...rest] = words;
  if (name === "search") {
    if (rest.length) throw usageError(name, "Too many arguments.");
    return { name, text: first ?? "" };
  }
  if (first === undefined) throw usageError(name, "An argument is missing.");
  if (name === "describe") {
    if (rest.length) throw usageError(name, "Too many arguments.");
    return { name, target: first };
  }
  if (name === "call") {
    const [json = "{}", ...more] = rest;
    if (more.length) throw usageError(name, "Too many arguments.");
    return { name, tool: first, args: json === "-" ? json : parseJsonObject(json) };
  }
  if (rest.length > 256) throw usageError(name, "Too many parameters.");
  const sql = checkSql(name, first), params = rest.map(text => sqlParam(name, text));
  return name === "query" ? { name, sql, params } : { name, sql, params, initial: flags.has("--initial"), removed: !flags.has("--no-removed") };
}
