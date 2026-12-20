import type { Review, Comment, Place, Delivery } from "./review.ts";

export type Source = { type: "stdin" } | { type: "git"; label: string; directory: string; home: string; entries: Entry[]; untrackedLeftOut: number };
export type Entry = { path: string; binary?: { bytes: number } };
export type Failure = { type: "empty" } | { type: "bad_range"; message: string } | { type: "no_repository"; message: string; directory: string } | { type: "not_a_patch"; message: string } | { type: "too_large"; bytes: number } | { type: "git"; message: string };
export type Input = { type: "diff"; source: Source } | { type: "failed"; label: string; failure: Failure };
export type State = { input: Input; review: Review; revision: number; editor?: { pane: string; run: string } };
type ReviewPut = { revision: number; review: Review };
export type ReviewAnswer = { revision: number; review?: Review };
export type Contents = { old?: string; new?: string };
export type AgentRow = { target: string; title: string; window: "this" | "other"; session: string; state?: import("../webview/ko-api.d.ts").components["schemas"]["AgentState"] };
export type EditorOpen = { type: "opened"; pane: string } | { type: "refused"; message: string };
export type FileOpen = EditorOpen | { type: "preview"; url: string };
export type EditorResult = { type: "unchanged" } | { type: "changed"; text: string } | { type: "failed"; message: string };
export type DraftEditorState = { type: "idle" } | { type: "editing"; pane?: string } | { type: "finished"; result: EditorResult };
export type Agents = { type: "agents"; rows: AgentRow[]; nearest?: string } | { type: "unavailable"; message: string };
type SendRequest = { revision: number; target: string; text: string; comments: string[] };
export type Sent = { type: "sent"; at: number; revision: number } | { type: "too_large" } | { type: "refused" | "uncertain"; message: string };
function record(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function integer(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) >= 0; }
export function editorOpener(value: unknown): value is string { return typeof value === "string" && value.length <= 128 && value.trim().length > 0; }
export function editorRequest(value: unknown): { opener: string; text: string } | undefined {
  if (record(value) && editorOpener(value.opener) && typeof value.text === "string") return { opener: value.opener, text: value.text };
}
export function fileOpenRequest(value: unknown): { entry: number; line?: number } | undefined {
  if (!record(value) || !integer(value.entry) || value.line !== undefined && (!integer(value.line) || value.line === 0)) return;
  return { entry: value.entry, line: value.line };
}
export function sendRequest(value: unknown): SendRequest | undefined {
  if (!record(value)) return;
  const body = value;
  if (!integer(body.revision) || typeof body.target !== "string" || !body.target
    || typeof body.text !== "string" || !Array.isArray(body.comments) || !body.comments.length
    || !body.comments.every(id => typeof id === "string" && id.length > 0) || new Set(body.comments).size !== body.comments.length) return;
  return { revision: Number(body.revision), target: body.target, text: body.text, comments: body.comments };
}

export function reviewPut(value: unknown): ReviewPut | undefined {
  if (!record(value) || !integer(value.revision) || !record(value.review)) return;
  const review = value.review;
  if (typeof review.wrap !== "boolean" || review.tree !== "column" && review.tree !== "hidden") return;
  if (review.layout !== "split" && review.layout !== "stacked" || review.agent !== undefined && typeof review.agent !== "string") return;
  if (!Array.isArray(review.viewed) || !review.viewed.every(integer) || new Set(review.viewed).size !== review.viewed.length || !Array.isArray(review.comments)) return;
  const ids = new Set<string>();
  const comments: Comment[] = [];
  for (const comment of review.comments) {
    if (!record(comment) || typeof comment.id !== "string" || !comment.id || ids.has(comment.id) || !integer(comment.file) || typeof comment.text !== "string" || !record(comment.place)) return;
    ids.add(comment.id);
    const place = comment.place;
    let checked: Place;
    if (place.type === "file") checked = { type: "file" };
    else if (place.type === "lines" && (place.side === "old" || place.side === "new") && integer(place.first) && place.first > 0 && integer(place.last) && place.last >= place.first) checked = { type: "lines", side: place.side, first: place.first, last: place.last };
    else return;
    let sent: Delivery | undefined;
    if (comment.sent !== undefined) {
      if (!(record(comment.sent) && integer(comment.sent.at) && typeof comment.sent.target === "string" && typeof comment.sent.title === "string")) return;
      sent = { at: comment.sent.at, target: comment.sent.target, title: comment.sent.title };
    }
    comments.push({ id: comment.id, file: comment.file, place: checked, text: comment.text, ...(sent ? { sent } : {}) });
  }
  return { revision: value.revision, review: { comments, viewed: review.viewed, layout: review.layout, wrap: review.wrap, tree: review.tree, ...(typeof review.agent === "string" ? { agent: review.agent } : {}) } };
}
