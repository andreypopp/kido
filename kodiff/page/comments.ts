import { inline, deliveryTime } from "./text.ts";
import type { Comment, Place } from "../review.ts";

export type Draft = Extract<import("./keys.ts").Mode, { type: "composer" }>;
export type CommentActions = {
  start(file: number, place: Place): void;
  edit(id: string): void;
  remove(id: string): void;
  viewed(file: number, value: boolean): void;
  input(text: string, caret: [number, number]): void;
  cancel(): void;
  submit(): void;
};
function placeLabel(place: Place): string {
  return place.type === "file" ? "On the file" : place.first === place.last ? `Line ${place.first}` : `Lines ${place.first}–${place.last}`;
}
export function createComments(actions: CommentActions) {
  let input: HTMLTextAreaElement | undefined;
  let restoreFocus = false;
  let warning: HTMLElement | undefined;
  function updateWarning(draft: Draft, missing: boolean) {
    if (!warning) return;
    warning.textContent = draft.discard === "asked" ? "Discard the comment? Escape again discards, any other key goes on"
      : missing ? "This comment was deleted in another page" : "";
  }
  return {
    updateWarning,
    prepare(open = false) {
      restoreFocus = open || input !== undefined && document.activeElement === input;
      if (input && document.activeElement === input) actions.input(input.value, [input.selectionStart, input.selectionEnd]);
    },
    comment(comment: Comment) {
      const element = document.createElement("div");
      element.className = "comment-band";
      element.dataset.commentId = comment.id;
      const text = document.createElement("div");
      text.className = "comment-text";
      for (const part of inline(comment.text)) {
        if (part.type === "code") {
          const code = document.createElement("code"); code.textContent = part.text; text.append(code);
        } else text.append(part.text);
      }
      if (comment.sent) element.classList.add("sent");
      const controls = document.createElement("div"); controls.className = "comment-controls";
      controls.append(placeLabel(comment.place));
      if (comment.sent) controls.append(` · sent ${deliveryTime(comment.sent.at)}`);
      for (const [label, action] of [["Edit", () => actions.edit(comment.id)], ["Delete", () => actions.remove(comment.id)]] as const) {
        const button = document.createElement("button"); button.tabIndex = -1; button.textContent = label; button.onclick = action; controls.append(button);
      }
      element.append(text, controls);
      return element;
    },
    composer(draft: Draft, place: Place, missing: boolean) {
      const element = document.createElement("div"); element.className = "composer";
      const label = document.createElement("div"); label.className = "composer-label"; label.textContent = placeLabel(place);
      const textarea = document.createElement("textarea");
      textarea.placeholder = "Comment for the agent";
      textarea.setAttribute("aria-label", "Comment for the agent");
      textarea.value = draft.text;
      input = textarea;
      const footer = document.createElement("div"); footer.className = "composer-footer";
      const message = document.createElement("span");
      message.className = "discard-warning";
      warning = message;
      const cancel = document.createElement("button"); cancel.className = "btn"; cancel.textContent = "Cancel"; cancel.onclick = actions.cancel;
      const submit = document.createElement("button"); submit.className = "btn primary"; submit.append(draft.target.type === "edit" ? "Save" : "Comment");
      const hint = document.createElement("kbd"); hint.textContent = "⌘↵"; submit.append(hint);
      submit.disabled = !draft.text.trim() || missing; submit.onclick = actions.submit;
      updateWarning(draft, missing);
      const resize = () => { textarea.style.height = "auto"; textarea.style.height = `${textarea.scrollHeight}px`; };
      textarea.oninput = () => {
        resize();
        actions.input(textarea.value, [textarea.selectionStart, textarea.selectionEnd]);
        submit.disabled = !textarea.value.trim() || missing;
      };
      textarea.onselect = () => actions.input(textarea.value, [textarea.selectionStart, textarea.selectionEnd]);
      footer.append(message, cancel, submit); element.append(label, textarea, footer);
      const focus = restoreFocus;
      queueMicrotask(() => {
        if (element.isConnected) resize();
        if (element.isConnected && focus && input === textarea) {
          textarea.focus({ preventScroll: true });
          textarea.setSelectionRange(...draft.caret);
        }
      });
      return element;
    },
  };
}
