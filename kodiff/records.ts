import type { Review } from "./review.ts";

export type Source = { type: "stdin" } | { type: "git"; label: string; directory: string; home: string; entries: Entry[]; untrackedLeftOut: number };
export function label(source: Source): string { return source.type === "stdin" ? "patch from stdin" : source.label; }
export type Entry = { path: string; binary?: { bytes: number } };
export type Failure = { type: "empty" } | { type: "bad_range"; message: string } | { type: "no_repository"; message: string; directory: string } | { type: "not_a_patch"; message: string } | { type: "too_large"; bytes: number } | { type: "git"; message: string };
export type Input = { type: "diff"; source: Source } | { type: "failed"; label: string; failure: Failure };
export type State = { input: Input; review: Review; revision: number; editor?: { pane: string; run: string } };
type Stale = { type: "stale"; revision: number; review: Review };
export type ReviewAnswer = { type: "saved"; revision: number } | Stale;
export type Event = { type: "review"; revision: number } | { type: "editor" } | { type: "close" };
export type Contents = { old?: string; new?: string };
export type AgentRow = { target: string; title: string; window: "this" | "other"; session: string; state?: import("../webview/ko-api.d.ts").components["schemas"]["AgentState"] };
export type EditorOpen = { type: "opened"; pane: string } | { type: "refused"; message: string };
export type FileOpen = EditorOpen | { type: "preview"; token: string };
export type EditorResult = { type: "unchanged" } | { type: "changed"; text: string } | { type: "failed"; message: string };
export type DraftEditorState = { type: "idle" } | { type: "editing"; pane?: string } | { type: "finished"; result: EditorResult };
export type Agents = { type: "agents"; rows: AgentRow[]; nearest?: string } | { type: "unavailable"; message: string };
export type DeliveryResult = { type: "too_large" } | { type: "refused" | "uncertain"; message: string };
export type Sent = { type: "sent" } | DeliveryResult | Stale;

function integer(value: number): boolean { return Number.isSafeInteger(value) && value >= 0; }
export function validOpener(opener: string): boolean { return opener.length <= 128 && opener.trim().length > 0; }
export function validFileOpen(entry: number, line?: number): boolean {
  return integer(entry) && (line === undefined || integer(line) && line > 0);
}
export function validSend(revision: number, target: string, comments: string[]): boolean {
  return integer(revision) && target.length > 0 && comments.length > 0 && comments.every(id => id.length > 0) && new Set(comments).size === comments.length;
}
export function validReview(revision: number, review: Review): boolean {
  if (!integer(revision) || !review.viewed.every(integer) || new Set(review.viewed).size !== review.viewed.length) return false;
  const ids = new Set<string>();
  for (const { id, file, place, sent } of review.comments) {
    if (!id || ids.has(id) || !integer(file) || (sent && !integer(sent.at))) return false;
    if (place.type === "lines" && (!integer(place.first) || place.first === 0 || !integer(place.last) || place.last < place.first)) return false;
    ids.add(id);
  }
  return true;
}
