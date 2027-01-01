import type { ChildProcess } from "node:child_process";
import type { components } from "../webview/ko-api.d.ts";
import { isRelation, type AgentRef, type InProcessMessage } from "./records.ts";
import { reconnectBackoff } from "./agents.ts";
import { lineReader, openStream } from "./runtime-exec.ts";
import { personOf } from "./extension/entries.ts";
import { isRecord, isString } from "./text.ts";
import type { Person } from "./koa-records.ts";
import { later } from "./koa-timer.ts";

type Api = components["schemas"];

export type Inbox = { close(): void };

type Dispatch = {
  user(record: string, text: string, topic: string | undefined, id: string, images: Api["PromptImage"][] | undefined, person: Person | undefined): Promise<"ack" | "refuse">;
  message(target: string | undefined, message: InProcessMessage, id: string): Promise<"ack" | "refuse">;
  close(record: string): Promise<"ack" | "refuse">;
  stop(): void;
};

function isSender(value: unknown): value is Api["Sender"] {
  return isRecord(value) && (value.type === "user" || (value.type === "pane" && isString(value.pane)));
}

const MESSAGE_KINDS = ["message", "steer", "interrupt", "stop", "notice", "close", "user"];

const isImages = (value: unknown): boolean => Array.isArray(value) && value.every(image => isRecord(image) && isString(image.data) && (image.name === undefined || isString(image.name)));

function isMessage(value: unknown): value is Api["Message"] {
  if (!isRecord(value) || typeof value.seq !== "number" || !isString(value.id) || !isSender(value.from)) return false;
  if (value.from.type === "pane" && !isRelation(value.relation)) return false;
  return isString(value.kind) && MESSAGE_KINDS.includes(value.kind) && isString(value.text) && (value.kind !== "user" || isString(value.record) && (value.topic === undefined || isString(value.topic)) && (value.images === undefined || isImages(value.images)));
}

type Data = { to?: string; from?: { session: string; name: string }; runtime?: string };

function decodeData(data: unknown): Data | undefined {
  if (data === undefined || data === null) return {};
  if (!isRecord(data)) return undefined;
  const out: Data = {};
  if (data.to !== undefined) { if (typeof data.to !== "string" || !data.to) return undefined; out.to = data.to; }
  if (data.runtime !== undefined) { if (typeof data.runtime !== "string") return undefined; out.runtime = data.runtime; }
  if (data.from !== undefined) {
    if (!isRecord(data.from) || typeof data.from.session !== "string" || !data.from.session || typeof data.from.name !== "string" || !data.from.name) return undefined;
    out.from = { session: data.from.session, name: data.from.name };
  }
  return out;
}

const writer = (from: Api["Sender"]): Person | undefined => from.type === "user" ? personOf(from.person) : undefined;

const label = (from: Api["Sender"]): string => (from.type === "pane" ? from.name || from.session || from.pane : "the user");

function senderOf(m: Api["Message"], data: Data): { agent: AgentRef; returnTo?: { session: string; pane: string } } {
  if (m.from.type !== "pane") return { agent: { name: label(m.from) } };
  if (data.from) return { agent: { name: data.from.name, session: data.from.session, pane: m.from.pane }, returnTo: { session: data.from.session, pane: m.from.pane } };
  return { agent: { name: label(m.from), ...(m.from.session ? { session: m.from.session } : {}), pane: m.from.pane } };
}

export async function handleMessage(m: Api["Message"], dispatch: Dispatch): Promise<"ack" | "refuse"> {
  if (m.kind === "user") return typeof m.record === "string" ? dispatch.user(m.record, m.text, m.topic, m.id, m.images, writer(m.from)) : "refuse";
  const data = decodeData(m.data);
  if (!data) return "refuse";
  switch (m.kind) {
    case "message": case "steer": case "interrupt": {
      const sender = senderOf(m, data);
      const runtime = data.runtime, person = writer(m.from);
      return dispatch.message(data.to, { kind: m.kind, text: m.text, agent: sender.agent, relation: m.relation, ...(person && { person }), ...(runtime ? { runtime } : {}), ...(sender.returnTo && m.from.type === "pane" ? { returnTo: sender.returnTo } : {}) }, m.id);
    }
    case "notice": return m.text ? dispatch.message(data.to, m.from.type === "pane" ? { kind: "notice", text: m.text, agent: senderOf(m, data).agent } : { kind: "system", text: m.text }, m.id) : "ack";
    case "stop":
      if (data.to !== undefined) return "refuse";
      dispatch.stop();
      return "ack";
    case "close":
      return m.from.type === "user" ? dispatch.close(m.text) : "refuse";
    default: return "refuse";
  }
}

export function openInbox(ko: string, pane: string, env: NodeJS.ProcessEnv, dispatch: Dispatch, gate: () => Promise<void>): Inbox {
  let child: ChildProcess | undefined;
  let timer: NodeJS.Timeout | undefined;
  let backoff = 0;
  let active = true;
  let queue: Promise<void> = Promise.resolve();
  const answer = (id: string, type: "ack" | "refuse"): void => {
    child?.stdin?.write(JSON.stringify({ type, id } satisfies Api["StreamRequest"]) + "\n");
  };
  const onLine = (line: string): void => {
    let decoded: unknown;
    try { decoded = JSON.parse(line); } catch { return; }
    if (!isMessage(decoded)) {
      if (isRecord(decoded) && typeof decoded.id === "string") answer(decoded.id, "refuse");
      return;
    }
    const message = decoded;
    queue = queue.then(async () => {
      let verdict: "ack" | "refuse";
      try { await gate(); verdict = await handleMessage(message, dispatch); } catch { verdict = "refuse"; }
      answer(message.id, verdict);
    });
  };
  const open = (): void => {
    timer = undefined;
    if (!active) return;
    const next = openStream(ko, `/panes/${pane}/messages?images=true`, env);
    child = next;
    next.stdout?.on("data", lineReader({ partial: Buffer.alloc(0) }, line => { backoff = 0; onLine(line); }));
    const exited = (): void => {
      if (child === next) child = undefined;
      if (!active || timer) return;
      backoff = reconnectBackoff(backoff, env);
      timer = later(open, backoff);
      timer.unref();
    };
    next.once("exit", exited);
    next.once("error", exited);
  };
  open();
  return { close() { active = false; clearTimeout(timer); child?.stdin?.end(); child?.kill(); child = undefined; } };
}
