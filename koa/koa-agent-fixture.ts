import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { appendFileSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, existsSync, symlinkSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join, delimiter } from "node:path";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { fauxAssistantMessage, type AssistantMessage } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Extension } from "@earendil-works/pi-durable";
import { Agents, conversationOf } from "./koa-agent.ts";
import { endRuns } from "./koa-run-fixture.ts";
import { attachments } from "./koa-attach.ts";
import type { Agent, RootStart, Tree } from "./koa-agents.ts";
import type { Input, Plugins, StoredEntry } from "./koa-contract.ts";
import { createView, type AgentView, type TopicModels } from "./koa-view.ts";
import type { RowFeedRecord } from "./koa-records.ts";
import { openStore, sessionFile } from "./koa-store.ts";
import { noTopics, storedLine, topicSnapshot } from "./koa-topics.ts";
import { parseTopicId } from "./records.ts";
import { call, open, treeFixture, type Answer, type Asked, type TreeFixture } from "./koa-tree-fixture.ts";
import type { components } from "../webview/ko-api.d.ts";
import { contentText, isRecord } from "./text.ts";

export function at<T>(items: readonly T[], index: number): T {
  const item = items.at(index);
  if (item === undefined) throw new Error(`no item at ${index} of ${items.length}`);
  return item;
}

export function get(value: unknown, ...path: string[]): unknown {
  let current = value;
  for (const [i, key] of path.entries()) {
    if (!isRecord(current)) throw new Error(`${path.slice(0, i).join(".") || "value"} is not an object`);
    current = current[key];
  }
  return current;
}

export function getStr(value: unknown, ...path: string[]): string {
  const found = get(value, ...path);
  if (typeof found !== "string") throw new Error(`${path.join(".")} is not a string`);
  return found;
}

export function getList(value: unknown, ...path: string[]): unknown[] {
  const found = get(value, ...path);
  if (!Array.isArray(found)) throw new Error(`${path.join(".")} is not a list`);
  return found;
}

export function getRecord(value: unknown, ...path: string[]): Record<string, unknown> {
  const found = get(value, ...path);
  if (!isRecord(found)) throw new Error(`${path.join(".")} is not an object`);
  return found;
}

export function getRows(value: unknown, ...path: string[]): Array<Record<string, unknown>> {
  return getList(value, ...path).map((row) => {
    if (!isRecord(row)) throw new Error(`${path.join(".")} holds a row that is not an object`);
    return row;
  });
}

export const jsonRows = (result: ToolResult): Array<Record<string, unknown>> => getRows(JSON.parse(text(result)));

export const envOf = (body: Record<string, unknown>, name: string): unknown => getRows(body, "env").find((variable) => variable.name === name)?.value;

export function rowWhere(rows: Array<Record<string, unknown>>, key: string, value: unknown): Record<string, unknown> {
  const row = rows.find((candidate) => candidate[key] === value);
  if (!row) throw new Error(`no row with ${key} ${String(value)}`);
  return row;
}

export type ToolResult = { content: Array<{ type: string; text?: string }>; isError?: boolean; details?: unknown; structuredContent?: unknown };
const statusRecords: string[] = [];
const stdoutWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk: string | Uint8Array, encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void): boolean => {
  const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
  if (text.startsWith("\x1b]7501;")) { statusRecords.push(text); return true; }
  return typeof encodingOrCallback === "string" ? stdoutWrite(chunk, encodingOrCallback, callback) : stdoutWrite(chunk, encodingOrCallback);
};

export function captureStatusRecords(t: TestContext): string[] {
  t.after(() => { statusRecords.length = 0; });
  return statusRecords;
}

interface PaneRow {
  id: string;
  session?: string;
  window?: string;
  float?: Omit<components["schemas"]["Float"], "pane">;
  parent?: string;
  close?: string;
  inbox?: boolean;
  dead?: unknown;
  cwd?: string;
  title?: string;
  command?: string[];
  fixed_title?: string;
  vars?: Record<string, unknown>;
  program_status?: unknown;
  runtime?: string;
  status?: unknown;
}

type ApiCall = { method: string; path: string; body: string };

const koaStatus = (state = "idle") => ({ serial: 1, records: [{ id: "", state, app: "koa" }] });
const koaKind = (session: string) => ({ kind: { type: "host", pane: { type: "koa_agent", session, status: { since: 0, state: { type: "idle" } } } } });

export const exited = (code: number) => ({ at: 1, cause: { type: "exited", code } });

function paneRow(row: PaneRow): PaneRow {
  return {
    session: "session_1",
    ...(!row.float ? { window: `window_${row.id.replace("pane_", "")}` } : {}),
    cwd: "/tmp",
    title: "",
    dead: null,
    program_status: koaStatus(),
    status: { kind: { type: "host", pane: { type: "terminal", phase: { type: "unknown" } } } },
    ...row,
    vars: row.vars ?? {},
  };
}

export function selfPane(row: Partial<PaneRow> = {}): PaneRow {
  return paneRow({ id: "pane_1", title: "π - Self", status: koaKind(String(row.vars?.["koa.session"] ?? "self-session")), ...row, vars: { "koa.session": "self-session", "koa.name": "Self", ...row.vars } });
}

export function agentPane(row: {
  pane: string;
  session: string;
  name?: string;
  inbox?: boolean;
  state?: string;
  koSession?: string;
  parent?: string;
  close?: string;
  title?: string;
  cwd?: string;
  dead?: unknown;
  vars?: Record<string, unknown>;
}): PaneRow {
  return paneRow({
    id: row.pane,
    session: row.koSession ?? "session_1",
    parent: row.parent,
    close: row.close,
    inbox: row.inbox ?? true,
    dead: row.dead ?? null,
    program_status: koaStatus(row.state ?? "idle"),
    status: koaKind(row.session),
    title: row.title ?? "",
    cwd: row.cwd ?? "/tmp",
    vars: { "koa.session": row.session, "koa.name": row.name ?? "", ...row.vars },
  });
}

type FeedMessage = {
  id: string;
  kind: string;
  text?: string;
  record?: string;
  data?: unknown;
  relation?: string;
  from?: unknown;
  end?: unknown;
};

export interface Fixture {
  dir: string;
  binDir: string;
  sessions: Array<() => Promise<unknown>>;
  setPi(script: string): void;
  setPanes(panes: PaneRow[]): void;
  setClientPanes(panes: PaneRow[]): void;
  clientEvent(event: components["schemas"]["ClientEvent"]): void;
  dropClient(): void;
  clientLayouts(): Array<{ panes: unknown[] }>;
  panes(): PaneRow[];
  row(pane: string): PaneRow | undefined;
  apiCalls(): ApiCall[];
  posts(path: string): Array<Record<string, unknown>>;
  streamOpens(path: string): number;
  feed(message: FeedMessage): void;
  feedRaw(message: FeedMessage): void;
  serve(message: components["schemas"]["ServeOut"]): void;
  webviewActions(): string[];
  acks(): Array<{ type: string; id: string }>;
  forgetAcks(): void;
  dropStream(): void;
  setScreen(name: string, text: string): void;
  scriptSends(replies: Array<{ status: number; body: unknown }>): void;
  setRuntimes(runtimes: Record<string, Record<string, unknown>>): void;
  execLog(): Array<{ runtime: string; request: Record<string, unknown> }>;
  running(): number;
  restore(): Promise<void>;
}

function jsonLines<T>(file: string, parse: (value: unknown) => T): T[] {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return raw
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => parse(JSON.parse(l)));
}

const commandWork = new Map<string, Set<childProcess.ChildProcess>>();

let barePathWork: Set<childProcess.ChildProcess> | undefined;

const spawn = childProcess.spawn;

Reflect.set(childProcess, "spawn", (command: string, args: string[] = [], options: childProcess.SpawnOptions = {}) => {
  const child = spawn(command, args, options);
  const work = commandWork.get(command) ?? (command === "ko" ? barePathWork : undefined) ?? args?.map((arg) => commandWork.get(arg)).find(Boolean);
  if (work) {
    work.add(child);
    child.once("close", () => work.delete(child));
  }
  return child;
});

syncBuiltinESMExports();

let cachedFakeKo: string | null = null;

export function makeFixture(): Fixture {
  statusRecords.length = 0;
  cachedFakeKo ??= process.env.KO_FAKE_KO ?? null;
  if (!cachedFakeKo || !existsSync(cachedFakeKo)) {
    throw new Error("KO_FAKE_KO is not set or not built; run make -C koa test");
  }
  const dir = mkdtempSync(join("/tmp", "koa-agent-test-"));
  const binDir = join(dir, "bin");
  mkdirSync(binDir);
  const command = join(binDir, "ko");
  symlinkSync(cachedFakeKo, command);
  const work = new Set<childProcess.ChildProcess>();
  commandWork.set(command, work);
  barePathWork = work;
  const sessions: Array<() => Promise<unknown>> = [];
  const file = (name: string) => join(dir, name);
  const [apiLog, panesFile, feedFile, acksFile, dropFile, sendScript, runtimesFile, execLog] = [
    "api.jsonl", "panes.json", "feed.jsonl", "acks.jsonl", "drop", "sends.json", "runtimes.json", "exec.jsonl",
  ].map(file);
  const screens = file("screens");
  mkdirSync(screens);
  for (const empty of [apiLog, feedFile, acksFile, file("ko.jsonl"), execLog]) writeFileSync(empty, "");
  writeFileSync(runtimesFile, "{}");
  writeFileSync(panesFile, JSON.stringify([selfPane()]));
  writeFileSync(sendScript, "[]");
  writeFileSync(file("sent.json"), "[]");

  const saved: Record<string, string | undefined> = { TMPDIR: process.env.TMPDIR, HOME: process.env.HOME };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("KO_") || key === "PATH") saved[key] = process.env[key];
  }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("KO_")) delete process.env[key];
  }
  process.env.PATH = binDir + delimiter + (saved.PATH ?? "");
  process.env.TMPDIR = dir;
  mkdirSync(file("home"));
  process.env.HOME = file("home");
  process.env.KO_SOCKET = "/tmp/koa-agent-test/socket";
  process.env.KO_PANE = "pane_1";
  process.env.KO_FAKE_KO = cachedFakeKo;
  process.env.KO_FAKE_API_LOG = apiLog;
  process.env.KO_FAKE_PANES = panesFile;
  process.env.KO_FAKE_CLIENT_PANES = file("client-panes.json");
  process.env.KO_FAKE_CLIENT_FEED = file("client-feed.jsonl");
  process.env.KO_FAKE_CLIENT_FED = file("client-fed.jsonl");
  process.env.KO_FAKE_CLIENT_DROP = file("client-drop");
  process.env.KO_FAKE_CLIENT_LAYOUTS = file("client-layouts.jsonl");
  process.env.KO_FAKE_FEED = feedFile;
  process.env.KO_FAKE_ACKS = acksFile;
  process.env.KO_FAKE_SERVE = file("serve.jsonl");
  writeFileSync(file("serve.jsonl"), JSON.stringify({ type: "surface", surface: { type: "terminal" } }) + "\n" + JSON.stringify({ type: "supported", supported: false }) + "\n");
  process.env.KO_FAKE_STREAM_DROP = dropFile;
  process.env.KO_FAKE_SEND_SCRIPT = sendScript;
  process.env.KO_FAKE_SENT = file("sent.json");
  process.env.KO_FAKE_SCREENS = screens;
  process.env.KO_FAKE_INSTANCE = "a".repeat(32);
  process.env.KO_FAKE_LOG = file("ko.jsonl");
  process.env.KO_FAKE_RUNTIMES = runtimesFile;
  process.env.KO_FAKE_EXEC_LOG = execLog;
  process.env.KO_RESEND_MS = "5";
  process.env.KO_RECEIVER_BACKOFF_MS = "5";
  process.env.KO_JOB_KILL_MS = "50";
  process.env.KO_STREAM_INTERVAL_MS = "5";

  let seq = 0;
  const calls = (): ApiCall[] => jsonLines(apiLog, (v) => ({ method: getStr(v, "method"), path: getStr(v, "path"), body: getStr(v, "body") }));
  const feed = (message: FeedMessage, raw: boolean) => {
    seq++;
    const from = message.from ?? { type: "pane", pane: "pane_2", session: "boss-session", name: "boss" };
    const pane = typeof from === "object" && from !== null && "type" in from && from.type === "pane";
    const record = { seq, text: "", relation: pane ? "sibling" : undefined, ...message, from };
    appendFileSync(feedFile, JSON.stringify(raw ? { id: message.id, fake_raw: JSON.stringify(record) } : record) + "\n");
  };

  return {
    dir,
    binDir,
    sessions,
    setPi(script) {
      writeFileSync(join(binDir, "pi"), script, { mode: 0o755 });
    },
    setPanes(panes) {
      writeFileSync(panesFile, JSON.stringify(panes));
    },
    setClientPanes(panes) {
      writeFileSync(file("client-panes.json"), JSON.stringify(panes));
    },
    clientEvent(event) {
      appendFileSync(file("client-feed.jsonl"), JSON.stringify(event) + "\n");
    },
    dropClient() {
      writeFileSync(file("client-drop"), "");
    },
    clientLayouts() {
      return jsonLines(file("client-layouts.jsonl"), (v) => ({ panes: getList(v, "panes") }));
    },
    panes() {
      return JSON.parse(readFileSync(panesFile, "utf8"));
    },
    row(pane) {
      return this.panes().find((row) => row.id === pane);
    },
    apiCalls: calls,
    posts(path) {
      return calls().filter((call) => call.method === "POST" && call.path === path).map((call) => JSON.parse(call.body));
    },
    streamOpens(path) {
      return calls().filter((call) => call.method === "STREAM" && call.path === path).length;
    },
    feed(message) {
      feed(message, false);
    },
    feedRaw(message) {
      feed(message, true);
    },
    serve(message) { appendFileSync(file("serve.jsonl"), JSON.stringify(message) + "\n"); },
    webviewActions() { return jsonLines(file("ko.jsonl"), getList).filter((args) => args[0] === "webview" && args[1] !== "serve").map((args) => String(args[1])); },
    acks() {
      return jsonLines(acksFile, (v) => ({ type: getStr(v, "type"), id: getStr(v, "id") }));
    },
    forgetAcks() {
      writeFileSync(acksFile, "");
    },
    dropStream() {
      writeFileSync(dropFile, "");
    },
    setScreen(name, text) {
      writeFileSync(join(screens, name), text);
    },
    scriptSends(replies) {
      writeFileSync(sendScript, JSON.stringify(replies));
    },
    setRuntimes(runtimes) {
      writeFileSync(runtimesFile, JSON.stringify(runtimes));
    },
    execLog() {
      return jsonLines(execLog, (v) => ({ runtime: getStr(v, "runtime"), request: getRecord(v, "request") }));
    },
    running() {
      return [...work].filter((child) => !child.spawnargs.includes("/client")).length;
    },
    async restore() {
      let first: unknown;
      for (const shutdown of sessions.reverse()) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([shutdown(), new Promise<never>((_, reject) => { timer = setTimeout(reject, 5000, new Error("timed out waiting for session shutdown")); })]);
        } catch (error) { first ??= error; } finally { clearTimeout(timer); }
      }
      try {
        await endRuns(dir);
        await pollUntil(() => work.size === 0, 15000, "all fake commands to close");
      } catch (error) { first ??= error; } finally {
        commandWork.delete(command);
        barePathWork = undefined;
        for (const key of Object.keys(process.env)) {
          if (key.startsWith("KO_")) delete process.env[key];
        }
        for (const [k, v] of Object.entries(saved)) {
          if (v !== undefined) process.env[k] = v;
          else delete process.env[k];
        }
        rmSync(dir, { recursive: true, force: true });
      }
      if (first) throw first;
    },
  };
}

// A tree member that has only the fields a test names; the extension reads no others.
export const stubAgent = (fields: object): Agent => {
  const agent: Agent = Object.assign(Object.create(null), { id: randomUUID() }, fields);
  if (agent.view) {
    agent.view.life ??= { type: "ready" };
    if (!agent.view.topics) Object.assign(agent.view, { topics: noTopics() });
    agent.view.unreadCounts ??= () => new Map();
    agent.view.topicsState ??= () => topicSnapshot(agent.view.topics);
    agent.view.root.message ??= "";
  }
  return agent;
};

type Of<T extends RowFeedRecord["type"]> = Extract<RowFeedRecord, { type: T }>;

export const isType = <T extends RowFeedRecord["type"]>(record: RowFeedRecord, type: T): record is Of<T> => record.type === type;

export const ofType = <T extends RowFeedRecord["type"]>(type: T, where: (record: Of<T>) => unknown = () => true) => (record: RowFeedRecord): record is Of<T> => isType(record, type) && !!where(record);

export const lastOf = <T extends RowFeedRecord["type"]>(records: RowFeedRecord[], type: T): Of<T> => at(records.filter(ofType(type)), -1);

export function sse<Record extends { type: string } = RowFeedRecord>(input: NodeJS.ReadableStream, state: { text: string; records: Record[]; ended: boolean } = { text: "", records: [], ended: false }) {
  const changes = new EventEmitter();
  const decoder = new TextDecoder();
  let partial = "";
  input.on("data", (bytes: Uint8Array | string) => {
    const text = typeof bytes === "string" ? bytes : decoder.decode(bytes, { stream: true });
    state.text += text; partial += text;
    let end: number;
    while ((end = partial.indexOf("\n\n")) >= 0) {
      const line = partial.slice(0, end); partial = partial.slice(end + 2);
      if (line === "event: end\ndata:") continue;
      assert.match(line, /^data: [^\r\n]*$/);
      state.records.push(JSON.parse(line.slice(6)));
    }
    changes.emit("record");
  });
  const end = () => { state.ended = true; changes.emit("record"); };
  input.once("end", end); input.once("error", end); input.once("close", end);
  function until<T extends Record>(predicate: (record: Record) => record is T, after?: number, signal?: AbortSignal): Promise<T>;
  function until(predicate: (record: Record) => boolean, after?: number, signal?: AbortSignal): Promise<Record>;
  async function until(predicate: (record: Record) => boolean, after = 0, signal = AbortSignal.timeout(5000)): Promise<Record> {
    for (;;) {
      signal.throwIfAborted();
      const record = state.records.slice(after).find(predicate);
      if (record) return record;
      if (state.ended) throw new Error("SSE stream ended before the expected record");
      try { await once(changes, "record", { signal }); }
      catch (cause) {
        const last: object = state.records.findLast(record => record.type === "state") ?? {}, life = "life" in last ? last.life : undefined, jobs = "jobs" in last ? last.jobs : undefined;
        throw new Error(`SSE wait timed out (after=${after}, count=${state.records.length}, last types: ${state.records.slice(-4).map(record => record.type).join(', ')}, last state: ${JSON.stringify({ life, jobs })})`, { cause });
      }
    }
  }
  return {
    state,
    until,
  };
}

export function assistant(stopReason: string, text?: string, errorMessage?: string) {
  return { role: "assistant", stopReason, errorMessage, content: text === undefined ? [] : [{ type: "text", text }] };
}

export async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

export async function pollUntil(cond: () => boolean | Promise<boolean>, ms = 2000, what = "a condition"): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms}ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export function gatedCommand(gate: string, before = "", after = "", code = 0): string {
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const body = `printf '%s' ${quote(before)}; i=0; while [ ! -e ${quote(gate)} ]; do i=$((i+1)); [ "$i" -le 1500 ] || exit 99; /bin/sleep 0.01; done; printf '%s' ${quote(after)} >&2; exit ${code}`;
  return `exec /bin/sh -c ${quote(body)}`;
}

// The command prints the text of open(). A FIFO is no gate: macOS can lose the reader of one that opens and closes with no data.
export const fileGate = (path: string) => ({
  wait: `i=0; until [ -e '${path}' ]; do i=$((i+1)); [ "$i" -le 3000 ] || exit 99; /bin/sleep 0.01; done; cat '${path}'`,
  async open(text = "") { await writeFile(`${path}.new`, text); await rename(`${path}.new`, path); },
});

export const processGone = (marker: string): Promise<boolean> => new Promise((resolve) => {
  childProcess.execFile("/usr/bin/pgrep", ["-f", marker], (error) => resolve(error !== null));
});

export function movedId(result: Parameters<typeof text>[0] & { isError?: boolean }): string {
  assert.notEqual(result.isError, true);
  const id = text(result).match(/continues as job (j[a-z0-9]{7})/)?.[1];
  if (!id) throw new Error("no moved job in " + text(result));
  return id;
}

export const logHas = (path: string, value: string): boolean => existsSync(path) && readFileSync(path, "utf8").includes(value);

export function text(result: ToolResult): string {
  const block = at(result.content, 0);
  if (block.text === undefined) throw new Error(`a ${block.type} block has no text`);
  return block.text;
}

type Reply = AssistantMessage | string;
export type Step = Reply | ((asked: Asked) => Reply | Promise<Reply>);
type Script = { on: string; steps: Step[] };

// A reply that waits until the test opens it.
export function hold(reply: Reply) {
  const entered = Promise.withResolvers<void>(), opened = Promise.withResolvers<void>();
  return { step: async () => { entered.resolve(); await opened.promise; return reply; }, entered: entered.promise, open: () => opened.resolve() };
}

export const failing = (errorMessage: string): AssistantMessage => fauxAssistantMessage([], { stopReason: "error", errorMessage });

export type AgentFixture = Awaited<ReturnType<typeof agentFixture>>;

// The extensions that a user's plugins give to an agent.
export type Bind = (plan: Parameters<Plugins["bind"]>[0]) => Extension[];

// A real tree in a fake ko. Each script gives the replies that follow the newest user text that contains its `on`; every other reply is "ok".
export async function agentFixture(t: TestContext, { panes = [selfPane()], runtimes, selection = { type: "new", id: "self-session" }, env, plugins, ...plan }: Omit<TreeFixture, "answer" | "dir"> & { panes?: PaneRow[]; runtimes?: Parameters<Fixture["setRuntimes"]>[0]; selection?: RootStart; plugins?: Bind } = {}) {
  const fx = makeFixture(), scripts: Script[] = [], dir = realpathSync(fx.dir);
  t.after(() => fx.restore());
  fx.setPanes(panes);
  if (runtimes) fx.setRuntimes(runtimes);
  let tree: Tree | undefined, serial = 0, notices: string[] = [];
  const current = (): Tree => { assert.ok(tree); return tree; };
  const answer: Answer = asked => {
    const { messages } = asked.context, last = messages.findLastIndex(message => message.role === "user"), user = messages[last];
    const said = user ? contentText(user.content, "") : "", script = scripts.findLast(({ on }) => said.includes(on));
    const step = script?.steps[messages.slice(last).filter(message => message.role === "assistant").length] ?? "ok";
    return typeof step === "function" ? step(asked) : step;
  };
  const koEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("KO_")));
  const warnings: unknown[] = [], models: { -readonly [K in keyof TopicModels]: TopicModels[K] } = { small: undefined, namingDeadlineMs: 5000, warning: error => { warnings.push(error); } };
  const realView = (own: () => Agent | undefined, root: boolean, name: string, cwd: string): AgentView => {
    const view = createView({
      root: root ? () => models : undefined, dir: join(dir, `view-${randomUUID()}`), metrics: false, attached: attachments(() => dir), name, cwd, home: dir,
      compose: state => ({ ...state, jobs: [], topics: [], merged: [], agents: [], children: [], pathEditor: false, view: { id: "root", path: [], type: "root" } }),
      status() {}, title() {}, closed: () => false, abortCommand() {}, cancelEditor() {}, shutdown() {}, changed() { own()?.host.records.changed(); },
    });
    t.after(() => view.close());
    return view;
  };
  const base = await treeFixture(t, { ...plan, answer, dir, env: { ...koEnv, ...env }, options: {
    get rootView() { return realView(() => tree?.root, true, "Self", dir); },
    makeView: (own, name, cwd) => realView(own, false, name, cwd), ...plan.options,
  } }), { start, ...rest } = base;
  if (plugins) {
    const { loadPlugins } = base.kit;
    base.kit.loadPlugins = async from => {
      const loaded = await loadPlugins(from);
      return { ...loaded, bind: own => { const bound = loaded.bind(own); return { ...bound, extensions: [...bound.extensions, ...plugins(own)] }; } };
    };
  }
  const begin = async (from: RootStart, more?: NodeJS.ProcessEnv) => {
    const made = await start(from, more);
    fx.sessions.push(() => made.tree.close("quit"));
    notices = made.notices;
    return made.tree;
  };
  tree = await begin(selection);

  const on = (text: string, ...steps: Step[]): void => { scripts.push({ on: text, steps }); };
  const lineOf = (agent: Agent, given?: string) => { const topic = parseTopicId(given); return topic ? { topic, line: storedLine(agent.view.topics, topic) } : {}; };
  const say = (agent: Agent, text: string, { mode = "prompt", topic }: { mode?: Input["mode"]; topic?: string } = {}) => open(agent).submit({ type: "user", id: `say-${++serial}`, mode, text, images: [], ...lineOf(agent, topic) });
  const entries = (agent: Agent): Promise<StoredEntry[]> => open(agent).store.since(0);
  const run = async (agent: Agent, name: string, params: Parameters<typeof call>[1]): Promise<ToolResult> => {
    const id = `call-${++serial}-${name}`;
    let found: ToolResult | undefined;
    on(id, call(name, params, id));
    await say(agent, id);
    await pollUntil(async () => {
      for (const entry of await entries(agent)) if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === id) found = entry.message;
      return found !== undefined;
    }, 5000, `the result of ${name}`);
    assert.ok(found);
    return found;
  };
  const agent = (name: string): Agent => {
    const found = current().all().find(member => member.parent && member.name === name);
    if (!found) throw new Error(`no subagent ${name}`);
    return found;
  };
  return {
    ...rest, fx, dir, on, say, run, entries, agent,
    get tree() { return current(); }, get root() { return current().root; }, get notices() { return notices; }, warnings, models,
    async spawn(name: string, task: string, ...steps: Step[]): Promise<Agent> {
      on(task, ...steps);
      const result = await run(current().root, "spawn_agent", { topic: "work", name, task });
      assert.match(text(result), /^spawned /);
      return agent(name);
    },
    // The commit that ends a run comes before its hooks.
    idle: (agent: Agent) => pollUntil(() => { const session = open(agent); return !session.working && session.queued.length === 0; }, 5000, `${agent.name || "the root"} to be idle`),
    async custom(agent: Agent, customType: string) { return (await entries(agent)).flatMap(entry => entry.type === "custom_message" && entry.customType === customType ? [{ text: contentText(entry.content), details: entry.details }] : []); },
    async data(agent: Agent, customType: string) { return (await entries(agent)).flatMap(entry => entry.type === "custom" && entry.customType === customType && isRecord(entry.data) ? [entry.data] : []); },
    // A session of another koa that ended.
    async saved(id: string, name?: string): Promise<string> {
      const file = sessionFile(base.agentDir, "root", dir, id), store = await openStore(file, { id, cwd: dir, ...(name ? { name } : {}) });
      assert.ok(!("type" in store));
      await store.storage.close(BACKGROUND_CONTEXT);
      return file;
    },
    async peers(): Promise<Record<string, unknown>[]> {
      const session = open(current().root), doc = await session.harness.snapshot(Agents, (await conversationOf(session)).id, BACKGROUND_CONTEXT);
      return Object.entries(doc?.peers ?? {}).map(([id, peer]) => ({ session: id, ...peer }));
    },
    gate(name: string) {
      return fileGate(join(dir, name));
    },
    async open(from: RootStart) {
      await current().close("quit");
      tree = await begin(from);
    },
    async reopen(reason: "reload" | "quit" | "lost" = "reload", more: NodeJS.ProcessEnv = {}) {
      const { root } = current();
      await current().close(reason);
      tree = await begin({ type: "session", file: String(root.file) }, { ...(reason === "reload" ? { KOA_RELOAD: "1" } : {}), ...more });
    },
  };
}
