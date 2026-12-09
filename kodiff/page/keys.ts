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
    | "wrap" | "scroll_left" | "scroll_right" | "first_column" | "comments" | "send_menu" | "copy" | "menu_next" | "menu_previous" | "layout" | "filter" | "tree" | "help" | "quit" | "submit" | "tab" | "backtab";
};
type Group = "Move" | "Comment" | "In the composer" | "Review" | "View" | "In the filter" | "In the tree" | "Everywhere";
type Binding = { keys: string[]; action: Action; label: string } & (
  | { mode: Exclude<Mode["type"], "send_menu" | "keys"> | "everywhere"; group: Group }
  | { mode: "send_menu" | "keys"; group?: never }
);
export function draftLocation(draft: Extract<Mode, { type: "composer" }>, comments: Comment[]): { file: number; place: Place } {
  const target = draft.target;
  return target.type === "new" ? target : comments.find(comment => comment.id === target.id) ?? target.saved;
}
export const bindings: Binding[] = [
  { mode: "diff", keys: ["j", "ArrowDown"], group: "Move", action: { type: "move", motion: { type: "row", direction: 1 } }, label: "Next row" },
  { mode: "diff", keys: ["k", "ArrowUp"], group: "Move", action: { type: "move", motion: { type: "row", direction: -1 } }, label: "Previous row" },
  { mode: "diff", keys: ["h", "ArrowLeft"], group: "Move", action: { type: "move", motion: { type: "side", side: "old" } }, label: "Old side, or fold a file" },
  { mode: "diff", keys: ["l", "ArrowRight"], group: "Move", action: { type: "move", motion: { type: "side", side: "new" } }, label: "New side, or unfold a file" },
  { mode: "diff", keys: ["H"], group: "Move", action: { type: "scroll_left" }, label: "Scroll left" },
  { mode: "diff", keys: ["L"], group: "Move", action: { type: "scroll_right" }, label: "Scroll right" },
  { mode: "diff", keys: ["0"], group: "Move", action: { type: "first_column" }, label: "First column" },
  { mode: "diff", keys: ["n"], group: "Move", action: { type: "move", motion: { type: "hunk", direction: 1 } }, label: "Next hunk" },
  { mode: "diff", keys: ["p"], group: "Move", action: { type: "move", motion: { type: "hunk", direction: -1 } }, label: "Previous hunk" },
  { mode: "diff", keys: ["J"], group: "Move", action: { type: "move", motion: { type: "file", direction: 1 } }, label: "Next file" },
  { mode: "diff", keys: ["K"], group: "Move", action: { type: "move", motion: { type: "file", direction: -1 } }, label: "Previous file" },
  { mode: "diff", keys: ["]"], group: "Move", action: { type: "move", motion: { type: "comment", direction: 1 } }, label: "Next comment" },
  { mode: "diff", keys: ["["], group: "Move", action: { type: "move", motion: { type: "comment", direction: -1 } }, label: "Previous comment" },
  { mode: "diff", keys: [" "], group: "Move", action: { type: "move", motion: { type: "page", direction: 1, rows: 1 } }, label: "Page down" },
  { mode: "diff", keys: ["Shift+ "], group: "Move", action: { type: "move", motion: { type: "page", direction: -1, rows: 1 } }, label: "Page up" },
  { mode: "diff", keys: ["g"], group: "Move", action: { type: "move", motion: { type: "first" } }, label: "First row" },
  { mode: "diff", keys: ["G"], group: "Move", action: { type: "move", motion: { type: "last" } }, label: "Last row" },
  { mode: "diff", keys: ["c"], group: "Comment", action: { type: "comment" }, label: "Comment on line or range" },
  { mode: "diff", keys: ["C"], group: "Comment", action: { type: "file_comment" }, label: "Comment on the file" },
  { mode: "diff", keys: ["V"], group: "Comment", action: { type: "range" }, label: "Start a range" },
  { mode: "diff", keys: ["Shift+ArrowDown"], group: "Comment", action: { type: "move", motion: { type: "range", direction: 1 } }, label: "Extend the range down" },
  { mode: "diff", keys: ["Shift+ArrowUp"], group: "Comment", action: { type: "move", motion: { type: "range", direction: -1 } }, label: "Extend the range up" },
  { mode: "diff", keys: ["Escape"], group: "Comment", action: { type: "escape" }, label: "Drop the range" },
  { mode: "diff", keys: ["Enter"], group: "Comment", action: { type: "activate" }, label: "Comment, fold, show or edit" },
  { mode: "diff", keys: ["e"], group: "Comment", action: { type: "edit" }, label: "Edit the comment" },
  { mode: "diff", keys: ["Backspace", "Delete"], group: "Comment", action: { type: "delete" }, label: "Delete the comment" },
  { mode: "diff", keys: ["u"], group: "Comment", action: { type: "undo" }, label: "Undo the delete" },
  { mode: "composer", keys: ["Meta+Enter"], group: "In the composer", action: { type: "submit" }, label: "Add or save the comment" },
  { mode: "composer", keys: ["Escape"], group: "In the composer", action: { type: "escape" }, label: "Cancel; twice discards text" },
  { mode: "diff", keys: ["v"], group: "Review", action: { type: "viewed" }, label: "Mark the file viewed" },
  { mode: "diff", keys: ["r"], group: "Review", action: { type: "comments" }, label: "Comments only, or all" },
  { mode: "diff", keys: ["S"], group: "Review", action: { type: "send_menu" }, label: "Send menu" },
  { mode: "diff", keys: ["y"], group: "Review", action: { type: "copy" }, label: "Copy as Markdown" },
  { mode: "diff", keys: ["w"], group: "View", action: { type: "wrap" }, label: "Wrap long lines" },
  { mode: "diff", keys: ["s"], group: "View", action: { type: "layout" }, label: "Split or stacked" },
  { mode: "diff", keys: ["/"], group: "View", action: { type: "filter" }, label: "Filter the files" },
  { mode: "diff", keys: ["t"], group: "View", action: { type: "tree" }, label: "Go to the tree" },
  { mode: "diff", keys: ["?"], group: "View", action: { type: "help" }, label: "This list" },
  { mode: "diff", keys: ["q"], group: "View", action: { type: "quit" }, label: "Close kodiff" },
  { mode: "filter", keys: ["ArrowDown", "Enter"], group: "In the filter", action: { type: "tree" }, label: "First matching file" },
  { mode: "filter", keys: ["Escape"], group: "In the filter", action: { type: "escape" }, label: "Clear; back to the diff" },
  { mode: "tree", keys: ["j", "ArrowDown"], group: "In the tree", action: { type: "move", motion: { type: "row", direction: 1 } }, label: "Next row" },
  { mode: "tree", keys: ["k", "ArrowUp"], group: "In the tree", action: { type: "move", motion: { type: "row", direction: -1 } }, label: "Previous row" },
  { mode: "tree", keys: ["h", "ArrowLeft"], group: "In the tree", action: { type: "move", motion: { type: "side", side: "old" } }, label: "Fold the directory" },
  { mode: "tree", keys: ["l", "ArrowRight"], group: "In the tree", action: { type: "move", motion: { type: "side", side: "new" } }, label: "Unfold the directory" },
  { mode: "tree", keys: ["Enter", " "], group: "In the tree", action: { type: "activate" }, label: "Go to the file in the diff" },
  { mode: "tree", keys: ["v"], group: "In the tree", action: { type: "viewed" }, label: "Mark the file viewed" },
  { mode: "tree", keys: ["Escape"], group: "In the tree", action: { type: "escape" }, label: "Back to the diff" },
  { mode: "everywhere", keys: ["Tab"], group: "Everywhere", action: { type: "tab" }, label: "Next region or control" },
  { mode: "everywhere", keys: ["Shift+Tab"], group: "Everywhere", action: { type: "backtab" }, label: "Previous region or control" },
  { mode: "send_menu", keys: ["ArrowDown"], action: { type: "menu_next" }, label: "The next agent or Copy" },
  { mode: "send_menu", keys: ["ArrowUp"], action: { type: "menu_previous" }, label: "The previous agent or Copy" },
  { mode: "send_menu", keys: ["Enter"], action: { type: "activate" }, label: "Send to the agent or Copy" },
  { mode: "send_menu", keys: ["Escape"], action: { type: "escape" }, label: "Close the Send menu" },
  { mode: "keys", keys: ["?", "Escape"], action: { type: "help" }, label: "Close the list of keys" },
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
