"use server";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import * as app from "ko:app";

const { onInit, restart, UsageError } = app;
if (Object.hasOwn(app, "onRestart") || Object.hasOwn(app, "prepareRestart")) throw new Error("Old lifecycle exports");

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
], take: ["X"] }, async (args, { argv, view, taken, env }) => {
  if (args.mode === "take") {
    const child = execFileSync(process.execPath, ["-p", "String(process.env.X)"], { encoding: "utf8" }).trim();
    console.log("taken", JSON.stringify([taken.X, env.X, child]));
  }
  if (process.env.APP_OPEN_LOG && (await readFile(process.env.APP_OPEN_LOG, "utf8")).trim() !== view.url) throw new Error("Browser did not open before init");
  [true, true, true, true, true, true] satisfies [Equal<typeof args.flag, boolean>, Equal<typeof args.text, string | undefined>,
    Equal<typeof args.list, string[]>, Equal<typeof args.first, string>, Equal<typeof args.next, string | undefined>, Equal<typeof args.tail, string[]>];
  console.log("first init");
  const { mode: _, ...values } = args;
  value = { ...values, argv };
  if (args.mode === "restart") setImmediate(() => restart());
  return {
    restart() {
      if (args.mode === "throw-restart") throw new Error("Restart callback failed");
      console.log("restart answer");
      return { args: [args.first], env: { APP_REPLACEMENT: "exec only" } };
    },
    async stop(reason) {
      console.log(`first ${reason}`);
      if (args.mode === "restart" && process.env.APP_REPLACEMENT) console.log("replacement environment leaked");
      if (args.mode === "restart") await new Promise(() => {});
      if (args.mode === "teardown") await new Promise<void>(resolve => process.stdin.once("data", () => resolve()));
    },
  };
});
const instance = onInit({ options: { other: { type: "flag", help: "Other help" } } }, async (args, { argv, taken, stop }) => {
  if (argv.includes("--mode=take")) console.log("other taken", JSON.stringify(Object.keys(taken)));
  if ("flag" in args) throw new Error("Foreign option");
  if (argv.includes("--mode=fail")) throw new Error("Init failed");
  if (argv.includes("--mode=usage")) throw new UsageError("Invalid combination");
  console.log("second init");
  if (argv.includes("--mode=wait") || argv.includes("--mode=held-fail")) await new Promise<void>(resolve => process.stdin.once("data", () => resolve()));
  if (argv.includes("--mode=held-fail")) throw new Error("Held init failed");
  initialized = true;
  return {
    value: { argument: argv[0], stop },
    stop(reason) { console.log(`second ${reason}`); },
    restart: argv.includes("--mode=duplicate") ? () => ({ args: [], env: {} }) : undefined,
  };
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
export async function access(signal: AbortSignal) {
  const value = instance(signal).argument;
  try { instance(new AbortController().signal); }
  catch { return { value, foreign: "refused" }; }
  return { value, foreign: "accepted" };
}
export async function* events() { yield await read(); }
export async function late() { onInit(async () => {}); }
export async function quit(signal: AbortSignal) { const { stop } = instance(signal); setImmediate(() => stop("user")); }

let pending: PromiseWithResolvers<void>;
export async function requestRestart(mode: "missing" | "cancel" | "go") {
  const path = process.env.PATH;
  try {
    if (mode === "missing") process.env.PATH = "";
    pending = Promise.withResolvers<void>();
    restart(pending.promise);
    if (mode === "cancel") pending.reject(new Error("Canceled"));
    if (mode === "go") process.env.PATH = "";
    return "queued";
  } catch (error) {
    return (error as Error).message;
  } finally {
    if (mode !== "go") process.env.PATH = path;
  }
}
export async function releaseRestart() { setImmediate(pending.resolve); }
export async function restartReady() { restart(Promise.resolve()); }
