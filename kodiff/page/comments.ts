import { dateAttributes, messageTime } from "../../webview/ui/date-label.ts";
import { inline } from "./text.ts";
import { band, textButton } from "./slotted.ts";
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
  let fields: { input: HTMLTextAreaElement; warning: HTMLElement; cancel: HTMLButtonElement; submit: HTMLButtonElement; resize(): void } | undefined;
  let restoreFocus = false;
  function updateDraft(draft: Draft, missing: boolean) {
    if (!fields) return;
    const locked = draft.editor.type !== "local";
    if (fields.input.value !== draft.text) {
      fields.input.value = draft.text;
      fields.input.setSelectionRange(...draft.caret);
      if (fields.input.isConnected) fields.resize();
    }
    fields.input.readOnly = locked;
    fields.submit.disabled = locked || !draft.text.trim() || missing;
    fields.cancel.disabled = locked;
    fields.warning.textContent = draft.discard === "asked" ? "Escape again discards"
      : missing ? "This comment was deleted in another page" : "";
  }
  return {
    updateDraft,
    prepare(open = false) {
      const input = fields?.input;
      restoreFocus = open || input !== undefined && document.activeElement === input;
      if (input && document.activeElement === input) actions.input(input.value, [input.selectionStart, input.selectionEnd]);
    },
    comment(comment: Comment) {
      const { element, content } = band();
      element.classList.add("comment-band");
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
      const label = document.createElement("span");
      label.textContent = placeLabel(comment.place);
      if (comment.sent) {
        const { at } = comment.sent;
        const time = Object.assign(document.createElement("time"), dateAttributes(at), {
          className: "ko-time", textContent: messageTime(at),
        });
        label.append(" · sent ", time);
      }
      controls.append(label);
      for (const [label, action] of [["Edit", () => actions.edit(comment.id)], ["Delete", () => actions.remove(comment.id)]] as const) {
        const button = textButton("rest"); button.tabIndex = -1; button.textContent = label; button.onclick = action; controls.append(button);
      }
      content.append(text, controls);
      return element;
    },
    composer(draft: Draft, place: Place, missing: boolean) {
      const { element, content } = band(); element.classList.add("composer");
      const label = document.createElement("div"); label.className = "composer-label"; label.textContent = placeLabel(place);
      const textarea = document.createElement("textarea");
      textarea.placeholder = "Comment for the agent";
      textarea.setAttribute("aria-label", "Comment for the agent");
      textarea.value = draft.text;
      const footer = document.createElement("div"); footer.className = "composer-footer";
      const message = document.createElement("span");
      message.className = "discard-warning";
      const cancel = textButton("rest"); cancel.textContent = "Cancel"; cancel.onclick = actions.cancel;
      const submit = textButton("main"); submit.classList.add("primary"); submit.append(draft.target.type === "edit" ? "Save" : "Comment");
      const hint = document.createElement("kbd"); hint.textContent = "⌘↵"; submit.append(hint);
      submit.onclick = actions.submit;
      const resize = () => { textarea.style.height = "auto"; textarea.style.height = `${textarea.scrollHeight}px`; };
      fields = { input: textarea, warning: message, cancel, submit, resize };
      updateDraft(draft, missing);
      textarea.oninput = () => {
        resize();
        actions.input(textarea.value, [textarea.selectionStart, textarea.selectionEnd]);
        updateDraft(draft, missing);
      };
      textarea.onselect = () => actions.input(textarea.value, [textarea.selectionStart, textarea.selectionEnd]);
      footer.append(message, cancel, submit); content.append(label, textarea, footer);
      const focus = restoreFocus;
      queueMicrotask(() => {
        if (element.isConnected) resize();
        if (element.isConnected && focus && fields?.input === textarea) {
          textarea.focus({ preventScroll: true });
          textarea.setSelectionRange(...draft.caret);
        }
      });
      return element;
    },
  };
}
