import type { Comment, Place } from "../review.ts";

export type Draft = { target: { type: "new" } | { type: "edit"; id: string }; file: number; place: Place; text: string; discard: boolean; caret: [number, number] };
export type CommentActions = {
  start(file: number, place: Place): void;
  edit(id: string): void;
  remove(id: string): void;
  viewed(file: number, value: boolean): void;
  input(text: string, caret: [number, number]): void;
  cancel(): void;
  submit(): void;
  discard(value: boolean): void;
};
function placeLabel(place: Place): string {
  return place.type === "file" ? "On the file" : place.first === place.last ? `Line ${place.first}` : `Lines ${place.first}–${place.last}`;
}
export function createComments(actions: CommentActions) {
  let input: HTMLTextAreaElement | undefined;
  let restoreFocus = false;
  return {
    prepare(open = false) {
      restoreFocus = open || input !== undefined && document.activeElement === input;
      if (input && document.activeElement === input) actions.input(input.value, [input.selectionStart, input.selectionEnd]);
    },
    comment(comment: Comment) {
      const element = document.createElement("div");
      element.className = "comment-band";
      element.dataset.commentId = comment.id;
      const text = document.createElement("div");
      text.className = "comment-text"; text.textContent = comment.text;
      const controls = document.createElement("div"); controls.className = "comment-controls";
      controls.append(placeLabel(comment.place));
      for (const [label, action] of [["Edit", () => actions.edit(comment.id)], ["Delete", () => actions.remove(comment.id)]] as const) {
        const button = document.createElement("button"); button.textContent = label; button.onclick = action; controls.append(button);
      }
      element.append(text, controls);
      return element;
    },
    composer(draft: Draft, missing: boolean) {
      const element = document.createElement("div"); element.className = "composer";
      const label = document.createElement("div"); label.className = "composer-label"; label.textContent = placeLabel(draft.place);
      const textarea = document.createElement("textarea"); textarea.placeholder = "Comment for the agent"; textarea.setAttribute("aria-label", "Comment for the agent"); textarea.value = draft.text;
      input = textarea;
      const footer = document.createElement("div"); footer.className = "composer-footer";
      const warning = document.createElement("span"); warning.className = "discard-warning";
      const cancel = document.createElement("button"); cancel.className = "btn"; cancel.textContent = "Cancel"; cancel.onclick = actions.cancel;
      const submit = document.createElement("button"); submit.className = "btn primary"; submit.append(draft.target.type === "edit" ? "Save" : "Comment");
      const hint = document.createElement("kbd"); hint.textContent = "⌘↵"; submit.append(hint);
      submit.disabled = !draft.text.trim() || missing; submit.onclick = actions.submit;
      function warningText() { warning.textContent = draft.discard ? "Discard the comment? Escape again discards, any other key goes on" : missing ? "This comment was deleted in another page" : ""; }
      warningText();
      textarea.oninput = () => { actions.input(textarea.value, [textarea.selectionStart, textarea.selectionEnd]); submit.disabled = !textarea.value.trim() || missing; };
      textarea.onselect = () => actions.input(textarea.value, [textarea.selectionStart, textarea.selectionEnd]);
      textarea.onkeydown = event => {
        if (event.key === "Escape") {
          event.preventDefault();
          if (!textarea.value || draft.discard) actions.cancel();
          else { actions.discard(true); warningText(); }
        } else {
          actions.discard(false); warningText();
          if (event.key === "Enter" && event.metaKey) { event.preventDefault(); if (!submit.disabled) actions.submit(); }
        }
      };
      footer.append(warning, cancel, submit); element.append(label, textarea, footer);
      const focus = restoreFocus;
      queueMicrotask(() => { if (element.isConnected && focus && input === textarea) { textarea.focus({ preventScroll: true }); textarea.setSelectionRange(...draft.caret); } });
      return element;
    },
  };
}
