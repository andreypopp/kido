type Item = { help: string };
type Option = Item & { short?: string } & ({ type: "flag" } | { type: "value" | "values"; value: string });
type Positional = Item & { name: string; type: "one" | "optional" | "rest" };
export type Command = { usage: string; help: string; run(args: string[], ctx: { env: NodeJS.ProcessEnv; cwd: string; write(text: string): void }): Promise<number> };
export type ArgSpec = { take?: readonly string[]; options?: Record<string, Option>; positionals?: readonly Positional[]; commands?: Record<string, Command> };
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
