"use server";
import { readFile } from "node:fs/promises";
import { onInit, onRestart, prepareRestart, stop, UsageError } from "ko:app";

let value: unknown;
let initialized = false;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
if (process.env.APP_CONFLICT === "order") onInit({ positionals: [{ name: "last", type: "rest", help: "Last" }, { name: "early", type: "one", help: "Early" }] }, async () => {});
onInit({ options: {
  flag: { type: "flag", short: "f", help: "Flag help" },
  a: { type: "flag", short: "a", help: "Alias help" },
  text: { type: "value", short: "t", value: "TEXT", help: "Text help" },
  list: { type: "values", short: "l", value: "ITEM", help: "List help" },
  mode: { type: "value", value: "MODE", help: "Mode help" },
}, positionals: [
  { type: "one", name: "first", help: "First help" },
  { type: "optional", name: "next", help: "Next help" },
  { type: "rest", name: "tail", help: "Tail help" },
] }, async (args, { argv, view }) => {
  if (process.env.APP_OPEN_LOG && (await readFile(process.env.APP_OPEN_LOG, "utf8")).trim() !== view.url) throw new Error("Browser did not open before init");
  [true, true, true, true, true, true] satisfies [Equal<typeof args.flag, boolean>, Equal<typeof args.text, string | undefined>,
    Equal<typeof args.list, string[]>, Equal<typeof args.first, string>, Equal<typeof args.next, string | undefined>, Equal<typeof args.tail, string[]>];
  console.log("first init");
  const { mode: _, ...values } = args;
  value = { ...values, argv };
  if (args.mode === 'restart' || args.mode === 'duplicate') {
    const answer = () => { console.log('restart answer'); return { args: [args.first], env: { APP_REPLACEMENT: 'exec only' } }; };
    onRestart(answer);
    if (args.mode === 'duplicate') onRestart(answer);
    const restart = prepareRestart();
    setImmediate(restart);
  }
  return async reason => {
    console.log(`first ${reason}`);
    if (args.mode === 'restart' && process.env.APP_REPLACEMENT) console.log('replacement environment leaked');
    if (args.mode === "restart") await new Promise(() => {});
    if (args.mode === "teardown") await new Promise<void>(resolve => process.stdin.once("data", () => resolve()));
  };
});
onInit({ options: { other: { type: "flag", help: "Other help" } } }, async (args, { argv }) => {
  if ("flag" in args) throw new Error("Foreign option");
  if (argv.includes("--mode=fail")) throw new Error("Init failed");
  if (argv.includes("--mode=usage")) throw new UsageError("Invalid combination");
  console.log("second init");
  if (argv.includes("--mode=wait") || argv.includes("--mode=held-fail")) await new Promise<void>(resolve => process.stdin.once("data", () => resolve()));
  if (argv.includes("--mode=held-fail")) throw new Error("Held init failed");
  initialized = true;
  return reason => { console.log(`second ${reason}`); };
});
const conflict = process.env.APP_CONFLICT;
if (conflict === "flag" || conflict === "help" || conflict === "ko-reserved" || conflict === "first") {
  onInit({ options: { [conflict]: { type: "flag", help: "Conflict" } } }, async () => {});
} else if (conflict === "f" || conflict === "h" || conflict === "ab") {
  onInit({ options: { conflict: { type: "flag", short: conflict, help: "Conflict" } } }, async () => {});
}

if (conflict === "two-positionals") onInit({ positionals: [{ name: "more", type: "one", help: "Conflict" }] }, async () => {});

export async function read(): Promise<string> {
  if (!initialized) throw new Error("RPC ran before init finished");
  return JSON.stringify(value);
}
export async function* events() { yield await read(); }
export async function late() { onInit(async () => {}); }
export async function quit() { setImmediate(() => stop("user")); }
