import type { Comment, Place } from "../review.ts";
import type { Motion } from "./rows.ts";

type Draft = { type: "new"; file: number; place: Place } | { type: "edit"; id: string; saved: { file: number; place: Place } };
export type Mode =
  | { type: "diff" }
  | { type: "composer"; target: Draft; discard: "idle" | "asked"; text: string; caret: [number, number] }
  | { type: "filter" }
  | { type: "tree" }
  | { type: "keys" }
  | { type: "send_menu"; marked: number };
export type Action = { type: "move"; motion: Motion } | {
  type: "range" | "escape" | "comment" | "file_comment" | "activate" | "edit" | "delete" | "undo" | "viewed"
    | "comments" | "send_menu" | "copy" | "menu_next" | "menu_previous" | "layout" | "filter" | "tree" | "help" | "quit" | "submit" | "tab" | "backtab";
};
type Binding = { mode: Mode["type"] | "everywhere"; keys: string[]; action: Action; label: string };
export function draftLocation(draft: Extract<Mode, { type: "composer" }>, comments: Comment[]): { file: number; place: Place } {
  const target = draft.target;
  return target.type === "new" ? target : comments.find(comment => comment.id === target.id) ?? target.saved;
}
export const bindings: Binding[] = [
  { mode: "diff", keys: ["j", "ArrowDown"], action: { type: "move", motion: { type: "row", direction: 1 } }, label: "The next row" },
  { mode: "diff", keys: ["k", "ArrowUp"], action: { type: "move", motion: { type: "row", direction: -1 } }, label: "The previous row" },
  { mode: "diff", keys: ["h", "ArrowLeft"], action: { type: "move", motion: { type: "side", side: "old" } }, label: "The old side; on a header, fold" },
  { mode: "diff", keys: ["l", "ArrowRight"], action: { type: "move", motion: { type: "side", side: "new" } }, label: "The new side; on a header, unfold" },
  { mode: "diff", keys: ["n"], action: { type: "move", motion: { type: "hunk", direction: 1 } }, label: "The next hunk" },
  { mode: "diff", keys: ["p"], action: { type: "move", motion: { type: "hunk", direction: -1 } }, label: "The previous hunk" },
  { mode: "diff", keys: ["J"], action: { type: "move", motion: { type: "file", direction: 1 } }, label: "The next file's header" },
  { mode: "diff", keys: ["K"], action: { type: "move", motion: { type: "file", direction: -1 } }, label: "The previous file's header" },
  { mode: "diff", keys: ["]"], action: { type: "move", motion: { type: "comment", direction: 1 } }, label: "The next comment" },
  { mode: "diff", keys: ["["], action: { type: "move", motion: { type: "comment", direction: -1 } }, label: "The previous comment" },
  { mode: "diff", keys: [" "], action: { type: "move", motion: { type: "page", direction: 1, rows: 1 } }, label: "A page down" },
  { mode: "diff", keys: ["Shift+ "], action: { type: "move", motion: { type: "page", direction: -1, rows: 1 } }, label: "A page up" },
  { mode: "diff", keys: ["g"], action: { type: "move", motion: { type: "first" } }, label: "The first row" },
  { mode: "diff", keys: ["G"], action: { type: "move", motion: { type: "last" } }, label: "The last row" },
  { mode: "diff", keys: ["V"], action: { type: "range" }, label: "Start a range" },
  { mode: "diff", keys: ["Shift+ArrowDown"], action: { type: "move", motion: { type: "range", direction: 1 } }, label: "Grow or shrink the range down" },
  { mode: "diff", keys: ["Shift+ArrowUp"], action: { type: "move", motion: { type: "range", direction: -1 } }, label: "Grow or shrink the range up" },
  { mode: "diff", keys: ["c"], action: { type: "comment" }, label: "Comment on the line or range" },
  { mode: "diff", keys: ["C"], action: { type: "file_comment" }, label: "Comment on the file" },
  { mode: "diff", keys: ["Enter"], action: { type: "activate" }, label: "The row's action" },
  { mode: "diff", keys: ["e"], action: { type: "edit" }, label: "Edit the comment" },
  { mode: "diff", keys: ["Backspace", "Delete"], action: { type: "delete" }, label: "Delete the comment" },
  { mode: "diff", keys: ["u"], action: { type: "undo" }, label: "Bring back the deleted comment" },
  { mode: "diff", keys: ["v"], action: { type: "viewed" }, label: "Mark the file viewed" },
  { mode: "diff", keys: ["r"], action: { type: "comments" }, label: "Comments only or the whole diff" },
  { mode: "diff", keys: ["S"], action: { type: "send_menu" }, label: "The Send menu" },
  { mode: "diff", keys: ["y"], action: { type: "copy" }, label: "Copy as Markdown" },
  { mode: "send_menu", keys: ["ArrowDown"], action: { type: "menu_next" }, label: "The next agent or Copy" },
  { mode: "send_menu", keys: ["ArrowUp"], action: { type: "menu_previous" }, label: "The previous agent or Copy" },
  { mode: "send_menu", keys: ["Enter"], action: { type: "activate" }, label: "Send to the agent or Copy" },
  { mode: "send_menu", keys: ["Escape"], action: { type: "escape" }, label: "Close the Send menu" },
  { mode: "diff", keys: ["s"], action: { type: "layout" }, label: "Split or stacked" },
  { mode: "diff", keys: ["/"], action: { type: "filter" }, label: "The files' filter" },
  { mode: "diff", keys: ["t"], action: { type: "tree" }, label: "The tree" },
  { mode: "diff", keys: ["?"], action: { type: "help" }, label: "The list of keys" },
  { mode: "diff", keys: ["q"], action: { type: "quit" }, label: "Close kodiff" },
  { mode: "diff", keys: ["Escape"], action: { type: "escape" }, label: "Drop the range" },
  { mode: "composer", keys: ["Meta+Enter"], action: { type: "submit" }, label: "Add or save the comment" },
  { mode: "composer", keys: ["Escape"], action: { type: "escape" }, label: "Cancel; Escape again discards text" },
  { mode: "filter", keys: ["ArrowDown", "Enter"], action: { type: "tree" }, label: "The first matching file" },
  { mode: "filter", keys: ["Escape"], action: { type: "escape" }, label: "Clear the filter; return to the diff" },
  { mode: "tree", keys: ["j", "ArrowDown"], action: { type: "move", motion: { type: "row", direction: 1 } }, label: "The next row" },
  { mode: "tree", keys: ["k", "ArrowUp"], action: { type: "move", motion: { type: "row", direction: -1 } }, label: "The previous row" },
  { mode: "tree", keys: ["h", "ArrowLeft"], action: { type: "move", motion: { type: "side", side: "old" } }, label: "Fold the directory" },
  { mode: "tree", keys: ["l", "ArrowRight"], action: { type: "move", motion: { type: "side", side: "new" } }, label: "Unfold the directory" },
  { mode: "tree", keys: ["Enter", " "], action: { type: "activate" }, label: "Go to the file in the diff" },
  { mode: "tree", keys: ["v"], action: { type: "viewed" }, label: "Mark the file viewed" },
  { mode: "tree", keys: ["Escape"], action: { type: "escape" }, label: "Return to the diff" },
  { mode: "keys", keys: ["?", "Escape"], action: { type: "help" }, label: "Close the list of keys" },
  { mode: "everywhere", keys: ["Tab"], action: { type: "tab" }, label: "The next region or control" },
  { mode: "everywhere", keys: ["Shift+Tab"], action: { type: "backtab" }, label: "The previous region or control" },
];
export function binding(mode: Mode["type"], event: {
  key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; isComposing: boolean;
}): Action | undefined {
  if (event.isComposing) return;
  const modifiers = `${event.metaKey ? "Meta+" : ""}${event.ctrlKey ? "Control+" : ""}${event.altKey ? "Alt+" : ""}`;
  const shift = event.shiftKey && (event.key.length !== 1 || event.key === " ") ? "Shift+" : "";
  return bindings.find(binding => (binding.mode === mode || binding.mode === "everywhere")
    && binding.keys.includes(`${modifiers}${shift}${event.key}`))?.action;
}
