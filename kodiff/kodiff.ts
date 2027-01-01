"use server";

import { randomUUID } from "node:crypto";
import { onInit, RpcError, UsageError } from "ko:app";
import { closeDecision, initial, markSent } from "./review.ts";
import type { Review } from "./review.ts";
import { label, validOpener, validFileOpen, validReview, validSend } from "./records.ts";
import type { Agents, Contents, DraftEditorState, EditorOpen, Event, FileOpen, Input, ReviewAnswer, Sent, State } from "./records.ts";
import { agentAccess } from "./agents.ts";
import { draftEditor, fileEditor } from "./editor.ts";
import { readGit, contents, type GitInput } from "./git.ts";
import workerText from "../build/kodiff-worker/worker.txt" with { type: "text" };

let data: Omit<GitInput, "patch"> & { patch?: Blob }, env: NodeJS.ProcessEnv, stop: () => void;
const workerBlob = new Blob([workerText], { type: "text/javascript" });
let editorAccess: State["editor"], agent: ReturnType<typeof agentAccess>;
let files: ReturnType<typeof fileEditor>, editor: ReturnType<typeof draftEditor>;
let current = initial, revision = 0, editorRevision = 0, closeRevision = 0, sending = false, stopping = false;
let closeUntil: number | undefined;
const subscribers = new Set<() => void>();
function broadcast() { for (const wake of subscribers) wake(); }

onInit({ title: false, positionals: [{ name: "args", type: "rest", help: "[RANGE] [-- PATH...]" }] }, async (_, ctx) => {
  const end = ctx.argv.indexOf("--");
  const ranges = end < 0 ? ctx.argv : ctx.argv.slice(0, end);
  if (ranges.length > 1) throw new UsageError("Expected at most one range");
  const [range] = ranges;
  const paths = end < 0 ? [] : ctx.argv.slice(end + 1);
  env = ctx.env;
  let inputData: GitInput;
  if (range !== undefined || ctx.view.surface?.type === "page" || process.stdin.isTTY) inputData = await readGit(ctx.cwd, range, paths, env);
  else {
    if (paths.length) throw new UsageError("Paths cannot be used with a patch from stdin");
    const chunks: Buffer[] = [];
    const limit = 64 * 1024 * 1024;
    let bytes = 0;
    for await (const chunk of process.stdin) { bytes += chunk.length; if (bytes <= limit) chunks.push(chunk); else chunks.length = 0; }
    const patch = bytes <= limit ? Buffer.concat(chunks).toString() : undefined;
    const input: Input = bytes > limit
      ? { type: "failed", label: "patch from stdin", failure: { type: "too_large", bytes } }
      : bytes === 0 ? { type: "failed", label: "patch from stdin", failure: { type: "empty" } }
      : !/^diff --git |^--- .+\r?\n\+\+\+ /m.test(patch ?? "") ? { type: "failed", label: "patch from stdin", failure: { type: "not_a_patch", message: "No file header in patch" } }
      : { type: "diff", source: { type: "stdin" } };
    inputData = { input, patch, files: [] };
  }
  const { input, patch, files: entries } = inputData;
  data = { input, files: entries, patch: input.type === "diff" ? new Blob([patch ?? ""], { type: "text/plain" }) : undefined };
  const pane = env.KO_PANE;
  editorAccess = pane && /^pane_[a-z0-9]+$/i.test(pane) && !env.KO_RUNTIME ? { pane, run: randomUUID() } : undefined;
  agent = agentAccess(pane, editorAccess?.pane);
  files = fileEditor(agent, env);
  editor = draftEditor(agent, editorAccess?.pane, ctx.cwd, env, () => { editorRevision++; broadcast(); });
  stop = () => ctx.stop("user");
  if (ctx.tty) {
    ctx.write("\x1b]0;kodiff\x1b\\");
    if (!ctx.view.supported) ctx.write("kodiff: waiting for a client with webview support\n");
  }
  function close() {
    if (subscribers.size) {
      closeUntil = undefined;
      closeRevision++;
      broadcast();
      return;
    }
    const decision = closeDecision(performance.now(), closeUntil, current.comments.some(comment => !comment.sent));
    if (decision.type === "close") stop();
    else closeUntil = decision.deadline;
  }
  if (ctx.view.surface?.type === "page") {
    ctx.view.on("close", close);
    const source = input.type === "failed" ? input.label : label(input.source);
    const title = new TextDecoder().decode(Buffer.from(`kodiff: ${source.replace(/\p{Cc}/gu, "")}`).subarray(0, 192), { stream: true });
    await ctx.view.status({ app: "kodiff", state: "idle", closeable: true, title });
  }
  return { async stop() { ctx.view.off("close", close); stopping = true; broadcast(); await editor.cancel(); } };
});

export async function worker(): Promise<Blob> { return workerBlob; }
export async function state(): Promise<State> { return { input: data.input, review: current, revision, editor: editorAccess }; }
export async function* events(signal?: AbortSignal): AsyncGenerator<Event> {
  let seenReview: number | undefined, seenEditor: number | undefined, seenClose = closeRevision;
  let pending = Promise.withResolvers<void>();
  const wake = () => pending.resolve();
  subscribers.add(wake);
  signal?.addEventListener("abort", wake, { once: true });
  try {
    while (!stopping && !signal?.aborted) {
      if (seenReview !== revision) { seenReview = revision; yield { type: "review", revision }; }
      else if (seenEditor !== editorRevision) { seenEditor = editorRevision; yield { type: "editor" }; }
      else if (seenClose < closeRevision) { seenClose++; yield { type: "close" }; }
      else { await pending.promise; pending = Promise.withResolvers<void>(); }
    }
  } finally { subscribers.delete(wake); signal?.removeEventListener("abort", wake); }
}
export async function review(at: number, next: Review): Promise<ReviewAnswer> {
  if (!validReview(at, next)) throw new RpcError("Invalid review");
  if (at !== revision) return { type: "stale", revision, review: current };
  current = next; revision++; broadcast();
  return { type: "saved", revision };
}
export async function agents(): Promise<Agents> { return agent.list(); }
export async function send(at: number, target: string, text: string, comments: string[]): Promise<Sent> {
  if (!validSend(at, target, comments)) throw new RpcError("Invalid send");
  if (at !== revision) return { type: "stale", revision, review: current };
  if (sending) return { type: "refused", message: "A send is already pending." };
  const ids = new Set(comments);
  const snapshot = current.comments.filter(comment => ids.has(comment.id) && !comment.sent).map(({ id, text }) => ({ id, text }));
  if (snapshot.length !== comments.length) throw new RpcError("Comments are not available to send");
  sending = true;
  try {
    const result = await agent.send(target, text);
    if (result.type !== "sent") return result;
    current = markSent(current, snapshot, { at: result.at, target, title: result.title }); revision++; broadcast();
    return { type: "sent" };
  } finally { sending = false; }
}
export async function patch(): Promise<Blob> {
  if (!data.patch) throw new RpcError("No patch");
  return data.patch;
}
export async function file(entry: number): Promise<Contents | null> {
  return validFileOpen(entry) ? await contents(data, entry, env) ?? null : null;
}
export async function fileOpen(entry: number, line?: number): Promise<FileOpen> {
  if (!validFileOpen(entry, line)) throw new RpcError("Invalid file or line");
  const source = data.input.type === "diff" && data.input.source.type === "git" ? data.input.source : undefined;
  const item = source?.entries[entry];
  if (!source || !item || !editorAccess) throw new RpcError("File is not available");
  return files.open(source.directory, item.path, line);
}
export async function filePreview(token: string): Promise<File> {
  const item = await files.preview(token);
  if (!item) throw new RpcError("Preview is not available");
  return new File([item.bytes], item.name);
}
function editorFor(opener: string) {
  if (!editorAccess || !validOpener(opener)) throw new RpcError("Invalid editor opener");
  return editor;
}
export async function editorOpen(opener: string, text: string, _signal?: AbortSignal): Promise<EditorOpen | { type: "busy" }> {
  return editorFor(opener).open(opener, text);
}
export async function editorStatus(opener: string, _signal?: AbortSignal): Promise<DraftEditorState | { type: "busy" }> {
  return editorFor(opener).status(opener);
}
export async function editorAck(opener: string, _signal?: AbortSignal): Promise<{ type: "acknowledged" } | { type: "busy" }> {
  return { type: editorFor(opener).acknowledge(opener) ? "acknowledged" : "busy" };
}
export async function quit(): Promise<void> { setImmediate(stop); }
