import { createView } from "./view.ts";
import { createTree } from "./tree.ts";
import { totals } from "./files.ts";
import type { Failure, Source, State, ReviewAnswer } from "../records.ts";
import { add, edit, remove, restore, markViewed, type Review, type Comment, type Place } from "../review.ts";
import type { Draft, CommentActions } from "./comments.ts";

let accepted: State;
let queue = Promise.resolve();
function serialize(action: () => Promise<void>) { queue = queue.then(action).catch(error => { element("toast").textContent = String(error); }); }
let applyReview = () => {};
function mutate(operation: (review: Review) => Review) {
  serialize(async () => {
    const review = operation(accepted.review);
    const response = await fetch("/review", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ revision: accepted.revision, review }) });
    if (!response.ok && response.status !== 409) throw Error(`kodiff: review ${response.status}`);
    const answer: ReviewAnswer = await response.json();
    accepted = { ...accepted, revision: answer.revision, review: answer.review ?? review };
    applyReview();
  });
}
let deleted: { comment: Comment; index: number } | undefined;
let expiry: ReturnType<typeof setTimeout> | undefined;
function undo() {
  const item = deleted; if (!item) return;
  clearTimeout(expiry); deleted = undefined; element("toast").replaceChildren();
  mutate(review => restore(review, item.comment, item.index));
}

const dark = matchMedia("(prefers-color-scheme: dark)");
let diff: ReturnType<typeof createView> | undefined;
function appearance(): "light" | "dark" {
  if (!("ko" in window)) document.documentElement.toggleAttribute("data-browser-dark", dark.matches);
  return getComputedStyle(document.documentElement).getPropertyValue("--ko-appearance").trim() === "dark" ? "dark" : "light";
}
function theme() {
  const themeType = appearance();
  diff?.setThemeType(themeType);
}
window.addEventListener("ko-theme", theme);
dark.addEventListener("change", theme);
theme();
function element(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!node) throw Error(`Missing page element: ${id}`);
  return node;
}
const host = element("diff");
const sidebar = element("sidebar");
const bar = element("bar");
const filesButton = element("files-button");
const quit = () => { void fetch("/quit", { method: "POST" }); };
function label(source: Source): string {
  return source.type === "stdin" ? "patch from stdin" : source.label;
}
function showFailure(source: string, failure: Failure) {
  sidebar.hidden = true;
  host.hidden = true;
  filesButton.hidden = true;
  bar.hidden = false;
  element("bar-source").textContent = source;
  const full = document.createElement("section");
  full.className = "full";
  const title = document.createElement("h2");
  const sentence = document.createElement("p");
  let detail: string | undefined;
  switch (failure.type) {
    case "empty":
      title.textContent = "No changes";
      sentence.textContent = `${source} has no difference to show.`;
      break;
    case "bad_range":
      title.textContent = "git could not read the range";
      sentence.textContent = "Run kodiff again with a range that git knows.";
      detail = failure.message;
      break;
    case "no_repository": {
      title.textContent = "Not a git repository";
      const directory = document.createElement("code");
      const command = document.createElement("code");
      directory.textContent = failure.directory;
      command.textContent = "git diff | kodiff";
      sentence.append("kodiff ran in ", directory, ". Run it inside a repository, or pipe a patch: ", command, ".");
      detail = failure.message;
      break;
    }
    case "not_a_patch":
      title.textContent = "The input is not a patch";
      sentence.textContent = "kodiff reads a unified diff from stdin.";
      detail = failure.message;
      break;
    case "too_large":
      title.textContent = "The patch is too large";
      sentence.textContent = `The patch is ${(failure.bytes / 1024 / 1024).toFixed(1)} MiB. The limit is 64 MiB.`;
      break;
    case "git":
      title.textContent = "git could not read the diff";
      sentence.textContent = "Check git's message, then run kodiff again.";
      detail = failure.message;
      break;
    default: {
      const unreachable: never = failure;
      return unreachable;
    }
  }
  full.append(title, sentence);
  if (detail !== undefined) {
    const message = document.createElement("pre");
    message.textContent = detail;
    full.append(message);
  }
  const close = document.createElement("button");
  close.className = "btn";
  close.textContent = "Close";
  close.onclick = quit;
  full.append(close);
  element("body").append(full);
}
const state: State = await fetch("/state").then(response => response.json());
accepted = state;
let draft: Draft | undefined;
function start(file: number, place: Place, id?: string) {
  if (draft?.text) return;
  const comment = id ? accepted.review.comments.find(comment => comment.id === id) : undefined;
  foldedFiles.delete(file); diff?.setFolded(foldedFiles);
  draft = { target: id ? { type: "edit", id } : { type: "new" }, file, place, text: comment?.text ?? "", discard: false, caret: [comment?.text.length ?? 0, comment?.text.length ?? 0] };
  diff?.setDraft(draft);
  if (place.type === "file") diff?.scrollToFile(file);
}
const actions: CommentActions = {
  start,
  edit(id) { const comment = accepted.review.comments.find(comment => comment.id === id); if (comment) start(comment.file, comment.place, id); },
  remove(id) {
    const index = accepted.review.comments.findIndex(comment => comment.id === id);
    if (index < 0) return;
    deleted = { comment: accepted.review.comments[index], index };
    mutate(review => remove(review, id));
    const toast = element("toast");
    const button = document.createElement("button"); button.textContent = "Undo"; button.onclick = undo;
    toast.replaceChildren("Comment deleted · ", button);
    clearTimeout(expiry);
    expiry = setTimeout(() => { deleted = undefined; toast.replaceChildren(); }, 5000);
  },
  viewed(file, value) { if (value) foldedFiles.add(file); else foldedFiles.delete(file); diff?.setFolded(foldedFiles); mutate(review => markViewed(review, file, value)); },
  input(text, caret) { if (draft) { draft.text = text; draft.caret = caret; } },
  cancel() { draft = undefined; diff?.setDraft(undefined); },
  discard(value) { if (draft) draft.discard = value; },
  submit() {
    const current = draft;
    if (!current?.text.trim()) return;
    if (current.target.type === "edit" && !accepted.review.comments.some(comment => current.target.type === "edit" && comment.id === current.target.id)) return;
    mutate(review => current.target.type === "edit" ? edit(review, current.target.id, current.text) : add(review, { id: crypto.randomUUID(), file: current.file, place: current.place, text: current.text }));
    actions.cancel();
  },
};
const foldedFiles = new Set<number>();
if (state.input.type === "failed") showFailure(state.input.label, state.input.failure);
else {
  const source = state.input.source;
  const patch = await fetch("/patch").then(response => response.text());
  const folded = foldedFiles;
  let tree: ReturnType<typeof createTree> | undefined;
  try {
    diff = createView(host, patch, source, appearance(), (index, collapsed) => {
      if (collapsed) folded.add(index);
      else folded.delete(index);
      diff?.setFolded(folded);
    }, index => tree?.selectFile(index), actions);
  } catch (error) {
    showFailure(label(source), { type: "not_a_patch", message: error instanceof Error ? error.message : String(error) });
  }
  if (diff) {
    const view = diff;
    const files = view.files;
    for (const file of files) if (file.folded || accepted.review.viewed.includes(file.index)) folded.add(file.index);
    view.setFolded(folded);
    element("source").textContent = label(source);
    element("bar-source").textContent = label(source);
    const total = totals(files);
    const added = document.createElement("span");
    const deleted = document.createElement("span");
    added.className = "add";
    added.textContent = `+${total.additions}`;
    deleted.className = "del";
    deleted.textContent = `−${total.deletions}`;
    const directory = source.type === "git" ? `${source.directory} · ` : "";
    const leftOut = source.type === "git" && source.untrackedLeftOut ? ` · ${source.untrackedLeftOut} untracked files left out` : "";
    element("totals").append(`${directory}${files.length} files `, added, " ", deleted, leftOut);
    filesButton.textContent = `Files ${files.length}`;
    tree = createTree(element("tree"), files, index => {
      view.scrollToFile(index);
      sidebar.classList.remove("over");
      filesButton.setAttribute("aria-expanded", "false");
    });
    const navigation = tree;
    element("filter").addEventListener("input", event => {
      if (event.target instanceof HTMLInputElement) navigation.filter(event.target.value);
    });
    filesButton.setAttribute("aria-expanded", "false");
    filesButton.onclick = () => filesButton.setAttribute("aria-expanded", String(sidebar.classList.toggle("over")));
    const viewedTotal = document.createElement("span"); element("totals").append(viewedTotal);
    let previousViewed = [...accepted.review.viewed];
    applyReview = () => {
      for (const index of accepted.review.viewed) if (!previousViewed.includes(index)) folded.add(index);
      for (const index of previousViewed) if (!accepted.review.viewed.includes(index)) folded.delete(index);
      previousViewed = [...accepted.review.viewed];
      view.setFolded(folded);
      view.setReview(accepted.review);
      navigation.setReview(accepted.review);
      viewedTotal.textContent = accepted.review.viewed.length ? ` · ${accepted.review.viewed.length} viewed` : "";
      for (const button of document.querySelectorAll<HTMLButtonElement>("[data-layout]")) button.setAttribute("aria-pressed", String(button.dataset.layout === accepted.review.layout));
      resize();
      window.dispatchEvent(new Event("kodiff-review"));
    };
    const events = new EventSource("/events");
    events.addEventListener("review", event => {
      const revision = Number(event.data);
      if (revision <= accepted.revision) return;
      serialize(async () => {
        if (revision <= accepted.revision) return;
        const next: State = await fetch("/state").then(response => response.json());
        if (next.revision <= accepted.revision) return;
        accepted = next; applyReview();
      });
    });
    function resize() {
      const width = document.body.clientWidth;
      document.body.classList.toggle("narrow", width < 560);
      document.body.classList.toggle("compact", width < 700);
      bar.hidden = width >= 560;
      view.setLayout(width < 700 ? "stacked" : accepted.review.layout);
    }
    for (const button of document.querySelectorAll<HTMLButtonElement>("[data-layout]")) button.onclick = () => {
      const layout = button.dataset.layout;
      if (layout === "split" || layout === "stacked") mutate(review => ({ ...review, layout }));
    };
    new ResizeObserver(resize).observe(document.body);
    applyReview();
    Object.assign(window, { kodiff: { ...view.debug, ...navigation.debug, files } });
  }
}
document.documentElement.dataset.ready = "true";
