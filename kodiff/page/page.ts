import { createView } from "./view.ts";
import { createTree } from "./tree.ts";
import { totals } from "./files.ts";
import type { Failure, Source, State, ReviewAnswer } from "../records.ts";
import { add, edit, remove, restore, markViewed, type Review, type Comment, type Place } from "../review.ts";
import type { CommentActions } from "./comments.ts";
import { binding, bindings, draftLocation, type Mode, type Action } from "./keys.ts";
import { move, cursorFile, type Cursor } from "./rows.ts";

let accepted: State;
let queue = Promise.resolve();
function serialize(action: () => Promise<void>) { queue = queue.then(action).catch(error => { element("toast").textContent = String(error); }); }
let applyReview = () => {};
function mutate(operation: (review: Review) => Review) {
  serialize(async () => {
    const review = operation(accepted.review);
    const response = await fetch("/review", { method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision: accepted.revision, review }) });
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
let mode: Mode = { type: "diff" };
let origin: Cursor | undefined;
function start(file: number, place: Place, id?: string) {
  if (mode.type === "composer" && mode.text) return;
  const comment = id ? accepted.review.comments.find(comment => comment.id === id) : undefined;
  setFileFolded(file, false);
  origin = diff?.getCursor();
  mode = {
    type: "composer", target: id ? { type: "edit", id, saved: { file, place } } : { type: "new", file, place },
    text: comment?.text ?? "", discard: "idle", caret: [comment?.text.length ?? 0, comment?.text.length ?? 0],
  };
  diff?.setDraft(mode);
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
  viewed(file, value) { setFileFolded(file, value); mutate(review => markViewed(review, file, value)); },
  input(text, caret) { if (mode.type === "composer") { mode.text = text; mode.caret = caret; } },
  cancel() {
    const current = mode;
    const previous = origin;
    if (previous?.type === "comment" && current.type === "composer"
      && !accepted.review.comments.some(comment => comment.id === previous.id)) {
      const { file, place } = draftLocation(current, accepted.review.comments);
      origin = place.type === "file" ? { type: "header", file }
        : { type: "line", file, side: place.side, line: place.last };
    }
    mode = { type: "diff" };
    diff?.setDraft(undefined);
    if (origin) diff?.setCursor(origin);
    host.focus({ preventScroll: true });
  },
  submit() {
    if (mode.type !== "composer") return;
    const current = mode;
    if (!current.text.trim()) return;
    const target = current.target;
    if (target.type === "edit" && !accepted.review.comments.some(comment => comment.id === target.id)) return;
    const id = target.type === "edit" ? target.id : crypto.randomUUID();
    const { file, place } = draftLocation(current, accepted.review.comments);
    const previous: Cursor | undefined = origin?.type !== "comment" ? origin
      : place.type === "file" ? { type: "header", file }
      : { type: "line", file, side: place.side, line: place.last };
    mutate(review => target.type === "edit" ? edit(review, target.id, current.text)
      : add(review, { id, file, place, text: current.text }));
    mode = { type: "diff" }; diff?.setDraft(undefined); host.focus({ preventScroll: true });
    void queue.then(() => {
      if (accepted.review.comments.some(comment => comment.id === id)) diff?.setCursor({ type: "comment", id });
      else if (previous) diff?.setCursor(previous);
    });
  },
};
const foldedFiles = new Set<number>();
function setFileFolded(index: number, collapsed: boolean) {
  if (collapsed) foldedFiles.add(index);
  else foldedFiles.delete(index);
  diff?.setFolded(foldedFiles);
}
if (state.input.type === "failed") showFailure(state.input.label, state.input.failure);
else {
  const source = state.input.source;
  const patch = await fetch("/patch").then(response => response.text());
  const folded = foldedFiles;
  let tree: ReturnType<typeof createTree> | undefined;
  try {
    diff = createView(host, patch, source, appearance(), setFileFolded, index => tree?.selectFile(index), cursor => {
      if (mode.type === "composer") return;
      mode = { type: "diff" };
      diff?.setCursor(cursor, false);
      host.focus({ preventScroll: true });
    }, actions);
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
      view.setCursor({ type: "header", file: index });
      if (mode.type !== "composer") {
        mode = { type: "diff" };
        host.focus({ preventScroll: true });
      }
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
      for (const button of document.querySelectorAll<HTMLButtonElement>("[data-layout]")) {
        button.setAttribute("aria-pressed", String(button.dataset.layout === accepted.review.layout));
      }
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
    view.setCursor(view.getCursor());
    host.focus({ preventScroll: true });
    const input = element("filter");
    if (!(input instanceof HTMLInputElement)) throw Error("Missing filter input");
    const filter = input;
    const treeHost = element("tree");
    let returnFocus: HTMLElement = host;
    const card = document.createElement("dialog");
    card.className = "keys-card";
    card.tabIndex = -1;
    card.setAttribute("aria-label", "Keyboard shortcuts");
    const title = document.createElement("h2");
    title.textContent = "Keyboard shortcuts";
    card.append(title);
    const groups = document.createElement("div");
    groups.className = "key-groups";
    for (const [type, label] of [
      ["diff", "Diff"], ["composer", "Composer"], ["filter", "Filter"], ["tree", "Tree"],
      ["keys", "Card"], ["everywhere", "Everywhere"],
    ] as const) {
      const section = document.createElement("section");
      section.dataset.keyGroup = type;
      const heading = document.createElement("h3");
      heading.textContent = label;
      section.append(heading);
      const table = document.createElement("dl");
      for (const entry of bindings.filter(entry => entry.mode === type)) {
        const key = document.createElement("dt");
        key.textContent = entry.keys.map(key => key.replaceAll("Meta+", "⌘ ").replaceAll("Shift+", "Shift ")
          .replaceAll("ArrowDown", "↓").replaceAll("ArrowUp", "↑").replaceAll("ArrowLeft", "←")
          .replaceAll("ArrowRight", "→").replaceAll("Enter", "Return").replace(/ $/, " Space").trim())
          .join(entry.keys.includes("Backspace") ? ", " : " ");
        const description = document.createElement("dd");
        description.textContent = entry.label;
        table.append(key, description);
      }
      section.append(table);
      groups.append(section);
    }
    card.append(groups);
    const close = document.createElement("button");
    close.className = "btn";
    close.textContent = "Close";
    function closeCard() {
      card.close();
      mode = { type: "diff" };
      returnFocus.focus({ preventScroll: true });
    }
    close.onclick = closeCard;
    card.append(close);
    document.body.append(card);
    card.addEventListener("cancel", event => { event.preventDefault(); closeCard(); });
    function backToDiff() {
      sidebar.classList.remove("over");
      filesButton.setAttribute("aria-expanded", "false");
      mode = { type: "diff" };
      host.focus({ preventScroll: true });
    }
    function showFiles() {
      if (!document.body.classList.contains("narrow")) return;
      sidebar.classList.add("over");
      filesButton.setAttribute("aria-expanded", "true");
    }
    window.addEventListener("focusin", event => {
      if (mode.type === "composer" || mode.type === "keys") return;
      const path = event.composedPath();
      mode = path.includes(filter) ? { type: "filter" } : path.includes(treeHost) ? { type: "tree" } : { type: "diff" };
    });
    function tab(backwards: boolean) {
      let controls: HTMLElement[];
      if (mode.type === "keys") controls = [close];
      else if (mode.type === "composer") {
        controls = [...host.querySelectorAll<HTMLElement>(".composer textarea,.composer button:not(:disabled)")];
      } else {
        controls = [host, filter, treeHost, ...document.querySelectorAll<HTMLElement>("[data-layout]")]
          .filter(control => control === treeHost || control.getClientRects().length > 0);
        if (document.body.classList.contains("narrow")) controls = [host, filter, treeHost];
      }
      const active = document.activeElement;
      let index = controls.findIndex(control => control === active || control === treeHost && treeHost.contains(active));
      index = (index + (backwards ? controls.length - 1 : 1)) % controls.length;
      const target = controls[index];
      if (target === treeHost) {
        showFiles();
        const firstMatch = mode.type === "filter" && filter.value.length > 0;
        mode = { type: "tree" };
        navigation.focus(firstMatch ? undefined : cursorFile(view.context, view.getCursor()));
      } else {
        if (target === filter) showFiles();
        else if (mode.type !== "composer" && mode.type !== "keys") backToDiff();
        target?.focus({ preventScroll: true });
      }
    }
    function dispatch(action: Action) {
      const activeMode = mode.type;
      const cursor = view.getCursor();
      const file = cursorFile(view.context, cursor);
      switch (action.type) {
        case "move":
          if (activeMode === "tree") {
            if (action.motion.type === "row") navigation.move(action.motion.direction);
            else if (action.motion.type === "side") navigation.expand(action.motion.side === "new");
          } else if (action.motion.type === "side" && cursor.type === "header") {
            setFileFolded(file, action.motion.side === "old");
          } else view.moveCursor(action.motion);
          break;
        case "range":
          if (cursor.type === "line") view.setCursor({ ...cursor, anchor: cursor.line }, false);
          break;
        case "escape":
          if (mode.type === "composer") {
            if (!mode.text || mode.discard === "asked") actions.cancel();
            else { mode.discard = "asked"; view.updateComposer(); }
          } else if (activeMode === "filter") {
            filter.value = "";
            navigation.filter("");
            backToDiff();
          } else if (activeMode === "tree") backToDiff();
          else if (cursor.type === "line") {
            const { anchor: _anchor, ...line } = cursor;
            view.setCursor(line, false);
          }
          break;
        case "file_comment": start(file, { type: "file" }); break;
        case "comment":
          if (cursor.type === "header") start(file, { type: "file" });
          else if (cursor.type === "line") {
            start(file, { type: "lines", side: cursor.side,
              first: Math.min(cursor.anchor ?? cursor.line, cursor.line), last: Math.max(cursor.anchor ?? cursor.line, cursor.line) });
          }
          break;
        case "activate":
          if (activeMode === "tree") navigation.activate();
          else if (cursor.type === "header") setFileFolded(file, !folded.has(file));
          else if (cursor.type === "gap") view.expandGap();
          else if (cursor.type === "comment") actions.edit(cursor.id);
          else dispatch({ type: "comment" });
          break;
        case "edit": if (cursor.type === "comment") actions.edit(cursor.id); break;
        case "delete": if (cursor.type === "comment") actions.remove(cursor.id); break;
        case "undo": undo(); break;
        case "viewed": {
          const index = activeMode === "tree" ? navigation.focusedFile() : file;
          if (index === undefined) break;
          const value = !accepted.review.viewed.includes(index);
          actions.viewed(index, value);
          if (value && activeMode !== "tree") view.setCursor(move(view.context, { type: "header", file: index }, { type: "file", direction: 1 }));
          break;
        }
        case "layout":
          if (document.body.clientWidth >= 700) mutate(review => ({ ...review, layout: review.layout === "split" ? "stacked" : "split" }));
          break;
        case "filter": showFiles(); filter.focus(); break;
        case "tree":
          showFiles();
          mode = { type: "tree" };
          navigation.focus(activeMode === "filter" ? undefined : file);
          break;
        case "help":
          if (mode.type === "keys") closeCard();
          else {
            returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : host;
            mode = { type: "keys" };
            card.showModal();
            card.focus({ preventScroll: true });
            card.scrollTop = 0;
          }
          break;
        case "quit": quit(); break;
        case "submit": actions.submit(); break;
        case "tab": tab(false); break;
        case "backtab": tab(true); break;
        default: { const unreachable: never = action; return unreachable; }
      }
    }
    window.addEventListener("keydown", event => {
      if (event.isComposing || event.repeat && event.key === "Escape" && mode.type === "composer") return;
      if (mode.type === "composer" && !host.querySelector(".composer textarea")) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (!event.isTrusted && mode.type === "diff" && event.composedPath().includes(treeHost)) return;
      if (mode.type === "composer" && mode.discard === "asked" && event.key !== "Escape") {
        mode.discard = "idle";
        view.updateComposer();
      }
      const action = binding(mode.type, event);
      if (!action) return;
      const active = document.activeElement;
      if (mode.type === "diff" && active instanceof HTMLButtonElement && action.type !== "tab" && action.type !== "backtab"
        && (event.key === "Enter" || event.key === " ")) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      dispatch(action);
    }, { capture: true });
    Object.assign(window, { kodiff: { ...view.debug, ...navigation.debug, files } });
  }
}
document.documentElement.dataset.ready = "true";
