import type { Comment, Place } from "../review.ts";
import type { Motion } from "./rows.ts";

type Draft = { type: "new"; file: number; place: Place } | { type: "edit"; id: string; saved: { file: number; place: Place } };
export type Mode =
  | { type: "diff" }
  | { type: "composer"; target: Draft; discard: "idle" | "asked"; text: string; caret: [number, number]; editor: { type: "local" } | { type: "opening"; opener: string } | { type: "editing"; opener: string; pane: string } }
  | { type: "filter" }
  | { type: "tree" }
  | { type: "keys" }
  | { type: "send_menu"; marked: number };
export type Action = { type: "move"; motion: Motion } | {
  type: "range" | "escape" | "comment" | "file_comment" | "activate" | "edit" | "delete" | "undo" | "viewed"
    | "tree_toggle" | "column_toggle" | "wrap" | "scroll_left" | "scroll_right" | "first_column" | "comments" | "send_menu" | "copy" | "menu_next" | "menu_previous" | "layout" | "filter" | "tree" | "help" | "quit" | "submit" | "external_editor" | "tab" | "backtab";
};
type Group = "Move" | "Comment" | "In the composer" | "Review" | "View" | "In the filter" | "In the tree" | "Everywhere";
type Binding = { keys: string[]; action: Action; label: string } & (
  | { modes: (Exclude<Mode["type"], "send_menu" | "keys"> | "everywhere")[]; group: Group }
  | { modes: ("send_menu" | "keys")[]; group?: never }
);
export function draftLocation(draft: Extract<Mode, { type: "composer" }>, comments: Comment[]): { file: number; place: Place } {
  const target = draft.target;
  return target.type === "new" ? target : comments.find(comment => comment.id === target.id) ?? target.saved;
}
export const bindings: Binding[] = [
  { modes: ["diff"], keys: ["j", "ArrowDown"], group: "Move", action: { type: "move", motion: { type: "row", direction: 1 } }, label: "Next row" },
  { modes: ["diff"], keys: ["k", "ArrowUp"], group: "Move", action: { type: "move", motion: { type: "row", direction: -1 } }, label: "Previous row" },
  { modes: ["diff"], keys: ["h", "ArrowLeft"], group: "Move", action: { type: "move", motion: { type: "side", side: "old" } }, label: "Old side, or fold a file" },
  { modes: ["diff"], keys: ["l", "ArrowRight"], group: "Move", action: { type: "move", motion: { type: "side", side: "new" } }, label: "New side, or unfold a file" },
  { modes: ["diff"], keys: ["H"], group: "Move", action: { type: "scroll_left" }, label: "Scroll left" },
  { modes: ["diff"], keys: ["L"], group: "Move", action: { type: "scroll_right" }, label: "Scroll right" },
  { modes: ["diff"], keys: ["0"], group: "Move", action: { type: "first_column" }, label: "First column" },
  { modes: ["diff"], keys: ["n"], group: "Move", action: { type: "move", motion: { type: "hunk", direction: 1 } }, label: "Next hunk" },
  { modes: ["diff"], keys: ["p"], group: "Move", action: { type: "move", motion: { type: "hunk", direction: -1 } }, label: "Previous hunk" },
  { modes: ["diff"], keys: ["J"], group: "Move", action: { type: "move", motion: { type: "file", direction: 1 } }, label: "Next file" },
  { modes: ["diff"], keys: ["K"], group: "Move", action: { type: "move", motion: { type: "file", direction: -1 } }, label: "Previous file" },
  { modes: ["diff"], keys: ["]"], group: "Move", action: { type: "move", motion: { type: "comment", direction: 1 } }, label: "Next comment" },
  { modes: ["diff"], keys: ["["], group: "Move", action: { type: "move", motion: { type: "comment", direction: -1 } }, label: "Previous comment" },
  { modes: ["diff"], keys: ["Control+d"], group: "Move", action: { type: "move", motion: { type: "page", direction: 1 } }, label: "Half a page down" },
  { modes: ["diff"], keys: ["Control+u"], group: "Move", action: { type: "move", motion: { type: "page", direction: -1 } }, label: "Half a page up" },
  { modes: ["diff"], keys: ["g"], group: "Move", action: { type: "move", motion: { type: "first" } }, label: "First row" },
  { modes: ["diff"], keys: ["G"], group: "Move", action: { type: "move", motion: { type: "last" } }, label: "Last row" },
  { modes: ["diff"], keys: ["c"], group: "Comment", action: { type: "comment" }, label: "Comment on line or range" },
  { modes: ["diff"], keys: ["C"], group: "Comment", action: { type: "file_comment" }, label: "Comment on the file" },
  { modes: ["diff"], keys: ["V"], group: "Comment", action: { type: "range" }, label: "Start a range" },
  { modes: ["diff"], keys: ["Shift+ArrowDown"], group: "Comment", action: { type: "move", motion: { type: "range", direction: 1 } }, label: "Extend the range down" },
  { modes: ["diff"], keys: ["Shift+ArrowUp"], group: "Comment", action: { type: "move", motion: { type: "range", direction: -1 } }, label: "Extend the range up" },
  { modes: ["diff"], keys: ["Escape"], group: "Comment", action: { type: "escape" }, label: "Drop the range" },
  { modes: ["diff"], keys: ["Enter", " "], group: "Comment", action: { type: "activate" }, label: "Comment, fold, show or edit" },
  { modes: ["diff"], keys: ["e"], group: "Comment", action: { type: "edit" }, label: "Edit the comment" },
  { modes: ["diff"], keys: ["Backspace", "Delete"], group: "Comment", action: { type: "delete" }, label: "Delete the comment" },
  { modes: ["diff"], keys: ["u"], group: "Comment", action: { type: "undo" }, label: "Undo the delete" },
  { modes: ["composer"], keys: ["Meta+Enter"], group: "In the composer", action: { type: "submit" }, label: "Add or save the comment" },
  { modes: ["composer"], keys: ["Control+g"], group: "In the composer", action: { type: "external_editor" }, label: "Open the draft in an editor" },
  { modes: ["composer"], keys: ["Escape"], group: "In the composer", action: { type: "escape" }, label: "Cancel; twice discards text" },
  { modes: ["diff"], keys: ["v"], group: "Review", action: { type: "viewed" }, label: "Mark the file viewed" },
  { modes: ["diff", "tree"], keys: ["r"], group: "Review", action: { type: "comments" }, label: "Comments only, or all" },
  { modes: ["diff", "tree"], keys: ["S"], group: "Review", action: { type: "send_menu" }, label: "Send menu" },
  { modes: ["diff"], keys: ["y"], group: "Review", action: { type: "copy" }, label: "Copy as Markdown" },
  { modes: ["diff", "tree"], keys: ["w"], group: "View", action: { type: "wrap" }, label: "Wrap long lines" },
  { modes: ["diff", "tree"], keys: ["s"], group: "View", action: { type: "layout" }, label: "Split or stacked" },
  { modes: ["diff", "tree"], keys: ["/"], group: "View", action: { type: "filter" }, label: "Filter the files" },
  { modes: ["diff", "tree"], keys: ["t"], group: "View", action: { type: "tree_toggle" }, label: "Open or close the tree" },
  { modes: ["diff", "tree"], keys: ["T"], group: "View", action: { type: "column_toggle" }, label: "Hide or show the tree column" },
  { modes: ["diff"], keys: ["?"], group: "View", action: { type: "help" }, label: "This list" },
  { modes: ["diff"], keys: ["q"], group: "View", action: { type: "quit" }, label: "Close kodiff" },
  { modes: ["filter"], keys: ["ArrowDown"], group: "In the filter", action: { type: "tree" }, label: "First match in the tree" },
  { modes: ["filter"], keys: ["Enter"], group: "In the filter", action: { type: "activate" }, label: "Go to the first match" },
  { modes: ["filter"], keys: ["Escape"], group: "In the filter", action: { type: "escape" }, label: "Clear; back to the diff" },
  { modes: ["tree"], keys: ["j", "ArrowDown"], group: "In the tree", action: { type: "move", motion: { type: "row", direction: 1 } }, label: "Next row" },
  { modes: ["tree"], keys: ["k", "ArrowUp"], group: "In the tree", action: { type: "move", motion: { type: "row", direction: -1 } }, label: "Previous row" },
  { modes: ["tree"], keys: ["h", "ArrowLeft"], group: "In the tree", action: { type: "move", motion: { type: "side", side: "old" } }, label: "Fold the directory" },
  { modes: ["tree"], keys: ["l", "ArrowRight"], group: "In the tree", action: { type: "move", motion: { type: "side", side: "new" } }, label: "Unfold the directory" },
  { modes: ["tree"], keys: ["Enter", " "], group: "In the tree", action: { type: "activate" }, label: "Go to the file in the diff" },
  { modes: ["tree"], keys: ["v"], group: "In the tree", action: { type: "viewed" }, label: "Mark the file viewed" },
  { modes: ["tree"], keys: ["Escape"], group: "In the tree", action: { type: "escape" }, label: "Back to the diff" },
  { modes: ["everywhere"], keys: ["Tab"], group: "Everywhere", action: { type: "tab" }, label: "Next region or control" },
  { modes: ["everywhere"], keys: ["Shift+Tab"], group: "Everywhere", action: { type: "backtab" }, label: "Previous region or control" },
  { modes: ["send_menu"], keys: ["ArrowDown"], action: { type: "menu_next" }, label: "The next agent or Copy" },
  { modes: ["send_menu"], keys: ["ArrowUp"], action: { type: "menu_previous" }, label: "The previous agent or Copy" },
  { modes: ["send_menu"], keys: ["Enter"], action: { type: "activate" }, label: "Send to the agent or Copy" },
  { modes: ["send_menu"], keys: ["Escape"], action: { type: "escape" }, label: "Close the Send menu" },
  { modes: ["keys"], keys: ["?", "Escape"], action: { type: "help" }, label: "Close the list of keys" },
];
export function keyGroups(entries: readonly Binding[]): { name: string; rows: { chips: string[]; label: string }[] }[] {
  const groups: ReturnType<typeof keyGroups> = [];
  for (const entry of entries) {
    if (!entry.group) continue;
    let group = groups.find(group => group.name === entry.group);
    if (!group) { group = { name: entry.group, rows: [] }; groups.push(group); }
    group.rows = [...group.rows, { label: entry.label, chips: entry.keys.flatMap(name => name
      .replaceAll("Meta+", "⌘ ").replaceAll("Control+", "Ctrl ").replaceAll("Shift+", "Shift ")
      .replaceAll("ArrowDown", "↓").replaceAll("ArrowUp", "↑").replaceAll("ArrowLeft", "←")
      .replaceAll("ArrowRight", "→").replaceAll("Enter", "Return").replaceAll("Backspace", "⌫")
      .replace(/ $/, " Space").trim().split(/\s+/)) }];
  }
  return groups;
}
type KeyEvent = { key: string; code: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean };
export function isControlC(event: KeyEvent): boolean {
  return event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
    && (event.key.toLowerCase() === "c" || /[^\x00-\x7f]/.test(event.key) && event.code === "KeyC");
}
export function binding(mode: Mode["type"], event: KeyEvent & { isComposing: boolean; keyCode: number }, available = bindings): Action | undefined {
  if (event.isComposing || event.keyCode === 229) return;
  const modifiers = `${event.metaKey ? "Meta+" : ""}${event.ctrlKey ? "Control+" : ""}${event.altKey ? "Alt+" : ""}`;
  const shift = event.shiftKey && (event.key.length !== 1 || event.key === " ") ? "Shift+" : "";
  const key = isControlC(event) ? "Escape" : `${modifiers}${shift}${event.key}`;
  return available.find(binding => binding.modes.some(candidate => candidate === mode || candidate === "everywhere")
    && binding.keys.includes(key))?.action;
}
