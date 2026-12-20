import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { KeysCard } from "../../webview/ui/keys-card.tsx";
import { FailurePage } from "./failure.tsx";
import { Head, TreeButton } from "./head.tsx";
import { Foot, Toast, type ToastMessage } from "./foot.tsx";
import { createView } from "./view.ts";
import { createTree } from "./tree.ts";
import { totals } from "./files.ts";
import { markdown } from "../markdown.ts";
import type { Agents, AgentRow, DraftEditorState, EditorOpen, FileOpen, Sent, Failure, Source, State, ReviewAnswer } from "../records.ts";
import { add, edit, remove, restore, markViewed, type Review, type Comment, type Place } from "../review.ts";
import type { CommentActions, Draft } from "./comments.ts";
import { binding, bindings, isControlC, keyGroups, draftLocation, type Mode, type Action } from "./keys.ts";
import { move, cursorFile, type Cursor } from "./rows.ts";
import { selectionRange } from "./find.ts";

declare global {
  interface Window {
    __koComposer?: (state: { type: "focus" | "quote" }) => void;
    __koQuoteSelection?: () => void;
  }
}

let accepted: State;
let queue = Promise.resolve();
function serialize(action: () => Promise<void>) { queue = queue.then(action).catch(error => toast(String(error))); }
let applyReview = () => {};
let updateReviewControls = () => {};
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
let toastMessage: ToastMessage = { text: "" };
let renderToast = () => {};
function toast(text: string, action?: { label: string; run: () => void }, lifetime = 5000) {
  clearTimeout(expiry); deleted = undefined;
  toastMessage = { text, action };
  renderToast();
  if (text) expiry = setTimeout(() => toast(""), lifetime);
}
function undo() {
  const item = deleted; if (!item) return;
  toast("");
  mutate(review => restore(review, item.comment, item.index));
}

const dark = matchMedia("(prefers-color-scheme: dark)");
let diff: ReturnType<typeof createView> | undefined;
function readMetrics() {
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;visibility:hidden;pointer-events:none";
  document.body.append(probe);
  const values = ["--ko-font-size", "--lh-code", "--h-header", "--h-control", "--h-row"].map(name => {
    probe.style.width = `var(${name})`;
    return probe.getBoundingClientRect().width;
  });
  probe.remove();
  return { px: values[0] / 13, line: values[1], header: values[2], control: values[3], row: values[4] };
}
let metrics = readMetrics();
const widths = { stacked: 700, tree: { split: 1000, stacked: 720 }, headerToolbar: 560 };
let resizeTheme = () => {};
function fitToolbar() { document.body.classList.toggle("tight", document.body.clientWidth < widths.headerToolbar * metrics.px); }
new ResizeObserver(fitToolbar).observe(document.body);
function appearance(): "light" | "dark" {
  if (!("ko" in window)) document.documentElement.toggleAttribute("data-browser-dark", dark.matches);
  return getComputedStyle(document.documentElement).getPropertyValue("--ko-appearance").trim() === "dark" ? "dark" : "light";
}
function theme() {
  const themeType = appearance();
  diff?.setThemeType(themeType);
  metrics = readMetrics();
  diff?.setMetrics(metrics);
  fitToolbar();
  resizeTheme();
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
let treeButton: HTMLButtonElement;
let filter: HTMLInputElement;
const treeSurface = element("tree-surface");
const dialogNode = element("tree-dialog");
if (!(dialogNode instanceof HTMLDialogElement)) throw Error("Missing tree dialog");
const treeDialog = dialogNode;
const quit = () => { void fetch("/quit", { method: "POST" }); };
function label(source: Source): string {
  return source.type === "stdin" ? "patch from stdin" : source.label;
}
function showFailure(source: string, failure: Failure) {
  element("body").hidden = true;
  sidebar.hidden = true;
  host.hidden = true;
  treeSurface.hidden = true;
  element("failure").hidden = false;
  flushSync(() => createRoot(element("failure")).render(createElement(FailurePage, { source, failure, close: quit })));
}
window.addEventListener("keydown", event => {
  if (isControlC(event)) event.preventDefault();
}, { capture: true });
const state: State = await fetch("/state").then(response => response.json());
accepted = state;
let mode: Mode = { type: "diff" };
function markKeyOwner() {
  const owner = !document.hasFocus() ? undefined : mode.type === "diff" ? "diff"
    : mode.type === "composer" && mode.editor.type === "local" && document.activeElement?.matches(".composer textarea") ? "composer" : undefined;
  if (owner) document.body.dataset.keys = owner;
  else delete document.body.dataset.keys;
}
function setMode(next: Mode) {
  mode = next;
  markKeyOwner();
}
window.addEventListener("focus", markKeyOwner);
window.addEventListener("blur", markKeyOwner);
document.addEventListener("focusout", () => queueMicrotask(markKeyOwner));
let origin: Cursor | undefined;
function linePlace(cursor: Extract<Cursor, { type: "line" }>): Place {
  return { type: "lines", side: cursor.side,
    first: Math.min(cursor.anchor ?? cursor.line, cursor.line), last: Math.max(cursor.anchor ?? cursor.line, cursor.line) };
}
function start(file: number, place: Place, id?: string) {
  if (mode.type === "composer" && (mode.text || mode.editor.type !== "local")) return;
  const comment = id ? accepted.review.comments.find(comment => comment.id === id) : undefined;
  setFileFolded(file, false);
  const cursor = diff?.getCursor();
  origin = cursor?.type === "line" ? { type: "line", file: cursor.file, side: cursor.side, line: cursor.line } : cursor;
  const draft: Draft = {
    type: "composer", target: id ? { type: "edit", id, saved: { file, place } } : { type: "new", file, place },
    text: comment?.text ?? "", discard: "idle", editor: { type: "local" }, caret: [comment?.text.length ?? 0, comment?.text.length ?? 0],
  };
  setMode(draft);
  diff?.setDraft(draft); updateReviewControls();
}
function replaceDraftText(draft: Draft, text: string) {
  draft.text = text;
  draft.caret = [text.length, text.length];
  draft.discard = "idle";
  diff?.updateComposer();
}
const actions: CommentActions = {
  start,
  edit(id) { const comment = accepted.review.comments.find(comment => comment.id === id); if (comment) start(comment.file, comment.place, id); },
  remove(id) {
    const index = accepted.review.comments.findIndex(comment => comment.id === id);
    if (index < 0) return;
    toast("Comment deleted", { label: "Undo", run: undo }, 5000);
    deleted = { comment: accepted.review.comments[index], index };
    mutate(review => remove(review, id));
  },
  viewed(file, value) { setFileFolded(file, value); mutate(review => markViewed(review, file, value)); },
  input(text, caret) { if (mode.type === "composer") { mode.text = text; mode.caret = caret; } },
  cancel() {
    const current = mode;
    if (current.type === "composer" && current.editor.type !== "local") return;
    const previous = origin;
    if (previous?.type === "comment" && current.type === "composer"
      && !accepted.review.comments.some(comment => comment.id === previous.id)) {
      const { file, place } = draftLocation(current, accepted.review.comments);
      origin = place.type === "file" ? { type: "header", file }
        : { type: "line", file, side: place.side, line: place.last };
    }
    setMode({ type: "diff" });
    diff?.setDraft(undefined); updateReviewControls();
    if (origin) diff?.setCursor(origin, false);
    host.focus({ preventScroll: true });
  },
  submit() {
    if (mode.type !== "composer" || mode.editor.type !== "local") return;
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
    setMode({ type: "diff" }); updateReviewControls(); host.focus({ preventScroll: true });
    void queue.then(() => {
      if (diff?.getDraft() !== current) return;
      diff.setDraft(undefined);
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
  const bridge: { focus?(pane: string): void; preview?(url: string, rect: DOMRect): void } | undefined = Reflect.get(window, "ko");
  const editorBridge = state.editor && bridge?.focus ? bridge : undefined;
  const availableBindings = editorBridge ? bindings : bindings.filter(entry => entry.action.type !== "external_editor");
  const patch = await fetch("/patch").then(response => response.text());
  const folded = foldedFiles;
  let tree: ReturnType<typeof createTree> | undefined;
  try {
    diff = createView(host, element("diff-head"), patch, source, appearance(), metrics, setFileFolded, index => tree?.selectFile(index), cursor => {
      if (mode.type === "composer") return;
      setMode({ type: "diff" });
      diff?.setCursor(cursor, false);
      host.focus({ preventScroll: true });
    }, actions, source.type === "git" && editorBridge?.preview ? (entry, line, anchor) => {
      void (async () => {
        const response = await fetch("/file/open", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ entry, line }) });
        if (!response.ok) throw Error("The file is not available.");
        const action: FileOpen = await response.json();
        if (action.type === "opened") editorBridge.focus?.(action.pane);
        else if (action.type === "preview") editorBridge.preview?.(new URL(action.url, location.href).href, anchor);
        else toast(action.message);
      })().catch(error => toast(error instanceof Error ? error.message : String(error)));
    } : undefined);
  } catch (error) {
    showFailure(label(source), { type: "not_a_patch", message: error instanceof Error ? error.message : String(error) });
  }
  if (diff) {
    const view = diff;
    const files = view.files;
    for (const file of files) if (file.folded || accepted.review.viewed.includes(file.index)) folded.add(file.index);
    view.setFolded(folded);
    const total = totals(files);
    const headRoot = createRoot(element("head"));
    const treeButtonRoot = createRoot(element("tree-control"));
    let filterText = "";
    let columnForced = false;
    let overlay: "closed" | "tree" = "closed";
    let presentation: "column" | "hidden-closed" | "hidden-open" = "column";
    const onTreeFile = (index: number) => {
      if (view.getDisplay() === "comments" && !view.context.files.some(file => file.index === index)) view.setDisplay("full");
      backToDiff();
      view.setCursor({ type: "header", file: index }, "target");
    };
    tree = createTree(element("tree"), files, view.treeInput, metrics.row, view.getFileInView, onTreeFile);
    const currentFile = view.getFileInView();
    if (currentFile !== undefined) tree.selectFile(currentFile);
    resizeTheme = () => { tree?.setRowHeight(metrics.row); resize(); };
    treeSurface.onclick = event => { if (event.target instanceof Element && !event.target.closest("button")) treeButton.click(); };
    const inputRef = (node: HTMLInputElement | null) => { if (node) filter = node; };
    const buttonRef = (node: HTMLButtonElement | null) => { if (node) treeButton = node; };
    function renderHead() {
      headRoot.render(createElement(Head, {
        source, files: files.length, ...total, viewed: accepted.review.viewed.length,
        hidden: presentation !== "column", forced: columnForced, filter: filterText, inputRef,
        onFilter: value => { filterText = value; tree?.filter(value); flushSync(renderHead); },
        onColumn: toggleColumn,
      }));
    }
    let agentList: Agents | undefined;
    let pending = false;
    let message: string | undefined;
    let closeUntil = 0;
    const footerNode = element("sidebar").querySelector("footer");
    if (!footerNode) throw Error("Missing review footer");
    const footer = footerNode;
    const footRoot = createRoot(footer);
    const surfaceRoot = createRoot(element("surface-toast"));
    let opener: HTMLElement = host;
    let menuRows: ({ type: "agent"; agent: AgentRow } | { type: "copy" })[] = [];
    const unsent = () => accepted.review.comments.filter(comment => !comment.sent);
    const chosen = () => {
      const list = agentList;
      return list?.type === "agents" ? list.rows.find(row => row.target === accepted.review.agent)
        ?? list.rows.find(row => row.target === list.nearest) : undefined;
    };
    function updateControls() {
      const count = accepted.review.comments.length;
      const unsentCount = unsent().length;
      const agent = chosen();
      const latest = accepted.review.comments.flatMap(comment => comment.sent ? [comment.sent] : []).sort((a, b) => b.at - a.at)[0];
      flushSync(() => {
        renderHead();
        treeButtonRoot.render(createElement(TreeButton, {
          files: files.length, unsent: unsentCount, disabled: mode.type === "composer",
          expanded: presentation === "hidden-open", buttonRef,
          onClick: () => { showFiles(); setMode({ type: "tree" }); tree?.focus(cursorFile(view.context, view.getCursor())); },
        }));
        footRoot.render(createElement(Foot, {
          count, comments: view.getDisplay() === "comments", layout: accepted.review.layout, wrap: accepted.review.wrap,
          sendLabel: agent ? `Send to @${agent.title.replace(/^@/, "")}` : agentList ? "No agent" : "",
          sendDisabled: !agent || !unsentCount || pending || message === undefined || mode.type === "composer",
          composer: mode.type === "composer",
          menu: mode.type === "send_menu" ? (() => {
            const arrow = element("send-button").querySelector<HTMLButtonElement>("button[aria-haspopup]");
            if (!arrow) throw Error("Missing Send arrow");
            const rect = arrow.getBoundingClientRect();
            const parent = presentation === "column" ? sidebar : treeDialog;
            const origin = parent.getBoundingClientRect();
            let group = "";
            return { container: sidebar, opener: arrow,
              anchor: { left: rect.left - origin.left - parent.clientLeft, right: rect.right - origin.left - parent.clientLeft, top: rect.top - origin.top - parent.clientTop, bottom: rect.bottom - origin.top - parent.clientTop },
              marked: mode.marked, close: closeMenu, select: selectMenu,
              rows: menuRows.map(row => {
                if (row.type === "copy") return { label: "Copy as Markdown", rule: menuRows.length > 1 };
                const agent = row.agent, label = agent.window === "this" ? "This window" : `Session ${agent.session}`;
                const heading = label !== group ? label : undefined; group = label;
                return { label: `@${agent.title.replace(/^@/, "")}`, group: heading,
                  state: agent.state,
                  chosen: agent.target === chosen()?.target };
              }) };
          })() : undefined,
          summary: latest && !unsentCount ? {
            count: accepted.review.comments.filter(comment => comment.sent?.at === latest.at).length,
            title: latest.title, at: latest.at,
          } : undefined,
          toast: presentation === "hidden-closed" ? undefined : toastMessage,
          onComments: toggleComments, onLayout: layout => mutate(review => ({ ...review, layout })),
          onWrap: () => mutate(review => ({ ...review, wrap: !review.wrap })), onSend: () => send(),
          onMenu: () => { if (mode.type === "send_menu") closeMenu(); else void openMenu(); },
        }));
        surfaceRoot.render(presentation === "hidden-closed" ? createElement(Toast, { message: toastMessage }) : null);
      });
    }
    updateReviewControls = updateControls;
    renderToast = updateControls;
    async function refreshAgents() { agentList = await fetch("/agents").then(response => response.json()); updateControls(); }
    function copy() {
      const text = message;
      if (text === undefined) { toast("The comment context is not ready."); return; }
      const listener = (event: ClipboardEvent) => { event.clipboardData?.setData("text/plain", text); event.preventDefault(); };
      const active = document.activeElement;
      const textarea = document.createElement("textarea"); textarea.value = text; textarea.style.position = "fixed"; textarea.style.opacity = "0";
      document.body.append(textarea); textarea.select();
      document.addEventListener("copy", listener);
      const copied = document.execCommand("copy"); document.removeEventListener("copy", listener); textarea.remove();
      if (active instanceof HTMLElement) active.focus({ preventScroll: true });
      toast(copied ? "Copied" : "Could not copy the review.", undefined, 2000);
    }
    function closeMenu() { restoreFocus(opener); updateControls(); }
    function send(target = chosen()?.target) {
      if (!target || pending || message === undefined || !unsent().length || mode.type === "composer") return;
      backToDiff();
      pending = true; updateControls();
      serialize(async () => {
        const snapshot = accepted.review, revision = accepted.revision;
        const comments = snapshot.comments.filter(comment => !comment.sent), ids = comments.map(comment => comment.id);
        try {
          await view.prepareReview(snapshot);
          const text = markdown(source, files, comments, view.loaded);
          const response = await fetch("/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ revision, target, text, comments: ids }) });
          if (response.status === 409) {
            const answer: ReviewAnswer = await response.json(); accepted = { ...accepted, revision: answer.revision, review: answer.review ?? accepted.review }; applyReview();
            toast("The review changed. Check it before sending."); return;
          }
          if (!response.ok) throw Error(`Send failed: ${response.status}`);
          const result: Sent = await response.json();
          if (result.type === "sent") {
            accepted = await fetch("/state").then(response => response.json()); applyReview();
            toast(`Sent ${ids.length} ${ids.length === 1 ? "comment" : "comments"} to @${(agentList?.type === "agents" ? agentList.rows.find(row => row.target === target)?.title : target)?.replace(/^@/, "")}`, undefined, 4000);
          } else if (result.type === "too_large") toast("The review exceeds 1 MiB; it was not sent.", { label: "Copy", run: copy });
          else if (result.type === "refused") toast(result.message, { label: "Retry", run: () => send(target) });
          else toast(result.message, { label: "Copy", run: copy });
        } catch { toast("The review may have arrived; not resent.", { label: "Copy", run: copy }); }
        finally { pending = false; updateControls(); }
      });
    }
    function selectMenu(index: number) {
      const row = menuRows[index]; if (!row) return;
      closeMenu();
      if (row.type === "copy") copy();
      else { mutate(review => ({ ...review, agent: row.agent.target })); send(row.agent.target); }
    }
    function markMenu(marked: number) {
      if (mode.type !== "send_menu") return;
      mode.marked = (marked + menuRows.length) % menuRows.length;
      updateControls();
    }
    async function openMenu(keyboard = false) {
      if (mode.type === "composer") return;
      showFiles();
      const openingMode = mode;
      const openingOverlay = overlay;
      opener = keyboard ? document.activeElement instanceof HTMLElement ? document.activeElement : host
        : element("send-button").querySelector<HTMLButtonElement>("button[aria-haspopup]") ?? host;
      await refreshAgents();
      if (mode !== openingMode || overlay !== openingOverlay) return;
      menuRows = agentList?.type === "agents" ? agentList.rows.map(agent => ({ type: "agent", agent })) : [];
      menuRows.push({ type: "copy" });
      setMode({ type: "send_menu", marked: 0 }); updateControls();
      const selected = menuRows.findIndex(row => row.type === "agent" && row.agent.target === chosen()?.target);
      if (keyboard || selected >= 0) markMenu(Math.max(0, selected));
    }
    function toggleComments() {
      if (!accepted.review.comments.length || message === undefined) return;
      view.setDisplay(view.getDisplay() === "full" ? "comments" : "full"); updateControls();
      if (presentation !== "hidden-open") host.focus({ preventScroll: true });
    }
    void refreshAgents();
    let previousViewed = [...accepted.review.viewed];
    let previousComments = "";
    applyReview = () => {
      for (const index of accepted.review.viewed) if (!previousViewed.includes(index)) folded.add(index);
      for (const index of previousViewed) if (!accepted.review.viewed.includes(index)) folded.delete(index);
      previousViewed = [...accepted.review.viewed];
      view.setFolded(folded);
      view.setReview(accepted.review);
      view.setWrap(accepted.review.wrap);
      tree?.setReview(accepted.review);
      const stamp = JSON.stringify(accepted.review.comments);
      if (stamp !== previousComments) {
        previousComments = stamp; message = undefined;
        const current = accepted.review;
        void view.prepareReview(current).then(() => {
          if (JSON.stringify(accepted.review.comments) !== stamp) return;
          const comments = current.comments.filter(comment => !comment.sent);
          message = markdown(source, files, comments.length ? comments : current.comments, view.loaded); updateControls();
        }).catch(error => toast(String(error)));
      }
      updateControls();
      resize();
      window.dispatchEvent(new Event("kodiff-review"));
    };
    const events = new EventSource("/events");
    const storedEditor = state.editor && `kodiff-editor:${state.editor.pane}`;
    let readingEditor = false, editorChanged = false, postingEditor = false, restoringEditor = false;
    function updateEditor(draft: Draft) {
      if (storedEditor) try {
        if (draft.editor.type === "local") localStorage.removeItem(storedEditor);
        else localStorage.setItem(storedEditor, JSON.stringify({ run: state.editor?.run, draft }));
      } catch {}
      view.updateComposer();
      markKeyOwner();
    }
    async function editorRequest(url: string, method: "GET" | "DELETE") {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const response = await fetch(url, { method, signal: AbortSignal.timeout(3000) });
          if (response.ok) return response;
        } catch {}
        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 150 * (attempt + 1)));
      }
      throw Error("Could not check the draft editor. Press Control-G to try again.");
    }
    async function readEditor() {
      if (readingEditor) { editorChanged = true; return; }
      if (postingEditor || restoringEditor || mode.type !== "composer" || mode.editor.type === "local") return;
      const draft = mode, target = mode.editor;
      const url = `/editor?opener=${encodeURIComponent(target.opener)}`;
      readingEditor = true;
      try {
        const result: DraftEditorState = await (await editorRequest(url, "GET")).json();
        if (mode !== draft || draft.editor !== target) return;
        if (result.type === "editing") {
          if (result.pane) draft.editor = { type: "editing", opener: target.opener, pane: result.pane };
          updateEditor(draft);
          return;
        }
        if (result.type === "finished") {
          if (result.result.type === "changed") replaceDraftText(draft, result.result.text);
          updateEditor(draft);
          await editorRequest(url, "DELETE");
          if (mode !== draft || draft.editor !== target) return;
          if (result.result.type === "failed") toast(result.result.message);
        }
        draft.editor = { type: "local" };
        updateEditor(draft);
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error));
      } finally {
        readingEditor = false;
        if (editorChanged) { editorChanged = false; void readEditor(); }
      }
    }
    async function openEditor() {
      if (!editorBridge?.focus || postingEditor || mode.type !== "composer") return;
      const draft = mode;
      if (draft.editor.type !== "local") {
        if (draft.editor.type === "editing") editorBridge.focus(draft.editor.pane);
        void readEditor();
        return;
      }
      postingEditor = true;
      const opener = crypto.randomUUID();
      draft.editor = { type: "opening", opener };
      updateEditor(draft);
      try {
        const response = await fetch("/editor", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ opener, text: draft.text }), signal: AbortSignal.timeout(10000) });
        if (!response.ok && response.status !== 409) throw Error("The draft editor did not answer.");
        const result: EditorOpen = response.status === 409 ? { type: "refused", message: "The draft editor is busy." } : await response.json();
        if (mode !== draft) return;
        if (result.type === "opened") {
          draft.editor = { type: "editing", opener, pane: result.pane };
          editorBridge.focus(result.pane);
        } else {
          draft.editor = { type: "local" };
          toast(result.message);
        }
        updateEditor(draft);
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error));
      } finally { postingEditor = false; void readEditor(); }
    }
    if (editorBridge) events.addEventListener("editor", () => { void readEditor(); });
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
      const layout = width < widths.stacked * metrics.px ? "stacked" : accepted.review.layout;
      const forced = width < widths.tree[layout] * metrics.px;
      const hidden = forced || accepted.review.tree === "hidden";
      if (!hidden) overlay = "closed";
      const next = hidden ? overlay === "tree" ? "hidden-open" : "hidden-closed" : "column";
      if (next !== presentation && mode.type === "send_menu") closeMenu();
      const change = () => {
        document.body.classList.toggle("compact", width < widths.stacked * metrics.px);
        document.body.dataset.tree = next;
        columnForced = forced;
        presentation = next;
        flushSync(renderHead);
        if (next === "hidden-open") {
          sidebar.hidden = false;
          if (sidebar.parentElement !== treeDialog) treeDialog.append(sidebar);
          if (!treeDialog.open) treeDialog.showModal();
        } else {
          if (treeDialog.open) treeDialog.close();
          if (sidebar.parentElement !== element("body")) element("body").prepend(sidebar);
          sidebar.hidden = hidden;
        }
        treeSurface.hidden = !hidden;
      };
      const columnChanged = (presentation === "column") !== (next === "column");
      if (columnChanged || view.context.layout !== layout) view.resize(() => { change(); view.setLayout(layout); });
      else change();
      if (columnChanged) {
        if (mode.type === "tree" || mode.type === "filter") setMode({ type: "diff" });
        if (mode.type === "diff") host.focus({ preventScroll: true });
      }
      updateControls();
    }
    new ResizeObserver(resize).observe(document.body);
    applyReview();
    view.setCursor(view.getCursor(), false);
    await new Promise<void>(resolve => requestAnimationFrame(() => { view.setCursor(view.getCursor()); resolve(); }));
    host.focus({ preventScroll: true });
    if (editorBridge && storedEditor) {
      try {
        const raw = localStorage.getItem(storedEditor);
        const saved: { run: string; draft: Draft } | undefined = raw ? JSON.parse(raw) : undefined;
        if (saved && (saved.run !== state.editor?.run || saved.draft.editor.type === "local")) localStorage.removeItem(storedEditor);
        else if (saved) {
          const { draft } = saved;
          const { file } = draftLocation(draft, accepted.review.comments);
          if (files[file]) {
            restoringEditor = true;
            setFileFolded(file, false);
            setMode(draft);
            view.setDraft(draft);
            await view.restoreDraft(draft);
            const deadline = performance.now() + 3000;
            let input = host.querySelector<HTMLTextAreaElement>(".composer textarea");
            while (!input && performance.now() < deadline) {
              await new Promise(requestAnimationFrame);
              input = host.querySelector<HTMLTextAreaElement>(".composer textarea");
            }
            if (!input) throw Error("Could not restore the draft at its line.");
            input.focus({ preventScroll: true });
            updateControls();
            restoringEditor = false;
            void readEditor();
          }
        }
      } catch (error) {
        restoringEditor = false;
        view.setDraft(undefined);
        setMode({ type: "diff" });
        toast(error instanceof Error ? error.message : String(error));
      }
    }
    const treeHost = element("tree");
    let returnFocus: HTMLElement = host;
    const cardNode = element("keys-card");
    if (!(cardNode instanceof HTMLDialogElement)) throw Error("Missing keys dialog");
    const card = cardNode;
    function closeCard() {
      card.close();
      restoreFocus(returnFocus);
    }
    const cardRoot = createRoot(card);
    flushSync(() => cardRoot.render(createElement(KeysCard, { title: "Keys", groups: keyGroups(availableBindings), onClose: closeCard })));
    card.addEventListener("cancel", event => { event.preventDefault(); closeCard(); });
    function dismissOutside(dialog: HTMLDialogElement, close: () => void) {
      const outside = (event: MouseEvent) => {
        const rect = dialog.getBoundingClientRect();
        return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
      };
      let pressedOutside = false;
      dialog.addEventListener("pointerdown", event => { pressedOutside = outside(event); });
      dialog.addEventListener("pointercancel", () => { pressedOutside = false; });
      dialog.addEventListener("click", event => {
        const dismiss = pressedOutside && event.target === dialog && outside(event);
        pressedOutside = false;
        if (dismiss) close();
      });
    }
    dismissOutside(card, closeCard);
    function backToDiff() {
      if (mode.type === "send_menu") closeMenu();
      overlay = "closed";
      resize();
      if (mode.type === "composer") return;
      setMode({ type: "diff" }); host.focus({ preventScroll: true });
    }
    function showFiles() {
      if (presentation === "column") return;
      overlay = "tree";
      resize();
    }
    function toggleColumn() {
      const width = document.body.clientWidth;
      const layout = width < widths.stacked * metrics.px ? "stacked" : accepted.review.layout;
      if (width < widths.tree[layout] * metrics.px) return;
      mutate(review => ({ ...review, tree: review.tree === "column" ? "hidden" : "column" }));
    }
    treeDialog.addEventListener("cancel", event => { event.preventDefault(); if (mode.type === "send_menu") closeMenu(); else backToDiff(); });
    dismissOutside(treeDialog, backToDiff);
    function focusMode(target: Node): Mode {
      return filter.contains(target) ? { type: "filter" }
        : treeHost.contains(target) || presentation === "hidden-open" && treeDialog.contains(target) ? { type: "tree" } : { type: "diff" };
    }
    function restoreFocus(target: HTMLElement) {
      setMode(focusMode(target));
      target.focus({ preventScroll: true });
    }
    window.addEventListener("focusin", event => {
      if (mode.type === "composer" || mode.type === "keys" || mode.type === "send_menu") markKeyOwner();
      else if (event.target instanceof Node) setMode(focusMode(event.target));
    });
    function tab(backwards: boolean) {
      if (mode.type === "send_menu") closeMenu();
      let controls: HTMLElement[];
      if (mode.type === "keys") controls = [...card.querySelectorAll<HTMLButtonElement>("button")];
      else if (mode.type === "composer") {
        controls = [...host.querySelectorAll<HTMLElement>(".composer textarea,.composer button:not(:disabled)")];
      } else {
        controls = [...(presentation === "hidden-open" ? [] : [host]),
          ...(presentation === "hidden-closed" ? [treeButton, ...element("surface-toast").querySelectorAll<HTMLButtonElement>("button")] : [filter, treeHost, ...element("column-toggle").querySelectorAll<HTMLButtonElement>("button"),
            ...footer.querySelectorAll<HTMLButtonElement>("button")])]
          .filter(control => !(control instanceof HTMLButtonElement && control.disabled) && control.getClientRects().length > 0);
      }
      const active = document.activeElement;
      let index = controls.findIndex(control => control === active || control === treeHost && treeHost.contains(active));
      index = (index + (backwards ? controls.length - 1 : 1)) % controls.length;
      const target = controls[index];
      if (target === treeHost) {
        showFiles();
        const firstMatch = mode.type === "filter" && filter.value.length > 0;
        setMode({ type: "tree" });
        tree?.focus(firstMatch ? undefined : cursorFile(view.context, view.getCursor()));
      } else {
        if (target === filter) showFiles();
        target?.focus({ preventScroll: true });
      }
    }
    function dispatch(action: Action) {
      const activeMode = mode.type;
      const cursor = view.getCursor();
      const file = cursorFile(view.context, cursor);
      switch (action.type) {
        case "comments": toggleComments(); break;
        case "send_menu": if (unsent().length) void openMenu(true); break;
        case "copy": copy(); break;
        case "menu_next": if (mode.type === "send_menu") markMenu(mode.marked + 1); break;
        case "menu_previous": if (mode.type === "send_menu") markMenu(mode.marked - 1); break;
        case "move":
          if (activeMode === "tree") {
            if (action.motion.type === "row") tree?.move(action.motion.direction);
            else if (action.motion.type === "side") tree?.expand(action.motion.side === "new");
          } else if (action.motion.type === "side" && cursor.type === "header") {
            setFileFolded(file, action.motion.side === "old");
          } else view.moveCursor(action.motion);
          break;
        case "range":
          if (cursor.type === "line") view.setCursor({ ...cursor, anchor: cursor.line }, false);
          break;
        case "escape":
          if (mode.type === "send_menu") closeMenu();
          else if (mode.type === "composer") {
            if (mode.editor.type !== "local") break;
            if (!mode.text || mode.discard === "asked") actions.cancel();
            else { mode.discard = "asked"; view.updateComposer(); }
          } else if (activeMode === "filter") {
            filterText = "";
            flushSync(renderHead);
            tree?.filter("");
            backToDiff();
          } else if (activeMode === "tree" || presentation === "hidden-open") backToDiff();
          else if (cursor.type === "line") {
            const { anchor: _anchor, ...line } = cursor;
            view.setCursor(line, false);
          }
          break;
        case "file_comment": start(file, { type: "file" }); break;
        case "comment":
          if (cursor.type === "header") start(file, { type: "file" });
          else if (cursor.type === "line") start(file, linePlace(cursor));
          break;
        case "activate":
          if (mode.type === "send_menu") selectMenu(mode.marked);
          else if (activeMode === "filter") {
            tree?.focus();
            const first = tree?.focusedFile();
            if (first !== undefined) onTreeFile(first);
          } else if (activeMode === "tree") tree?.activate();
          else if (cursor.type === "header") setFileFolded(file, !folded.has(file));
          else if (cursor.type === "gap") view.expandGap();
          else if (cursor.type === "comment") actions.edit(cursor.id);
          else dispatch({ type: "comment" });
          break;
        case "edit": if (cursor.type === "comment") actions.edit(cursor.id); break;
        case "delete": if (cursor.type === "comment") actions.remove(cursor.id); break;
        case "undo": undo(); break;
        case "viewed": {
          const index = activeMode === "tree" ? tree?.focusedFile() : file;
          if (index === undefined) break;
          const value = !accepted.review.viewed.includes(index);
          actions.viewed(index, value);
          if (value && activeMode !== "tree") view.setCursor(move(view.context, { type: "header", file: index }, { type: "file", direction: 1 }), "keyboard");
          break;
        }
        case "wrap": mutate(review => ({ ...review, wrap: !review.wrap })); break;
        case "scroll_left": view.scrollColumns(-16); break;
        case "scroll_right": view.scrollColumns(16); break;
        case "first_column": view.firstColumn(); break;
        case "layout":
          if (document.body.clientWidth >= widths.stacked * metrics.px) mutate(review => ({ ...review, layout: review.layout === "split" ? "stacked" : "split" }));
          break;
        case "column_toggle": toggleColumn(); break;
        case "tree_toggle":
          if (presentation === "hidden-open" || activeMode === "tree") backToDiff();
          else { showFiles(); setMode({ type: "tree" }); tree?.focus(file); }
          break;
        case "filter": showFiles(); filter.focus(); break;
        case "tree":
          showFiles();
          setMode({ type: "tree" });
          tree?.focus(activeMode === "filter" ? undefined : file);
          break;
        case "help":
          if (mode.type === "keys") closeCard();
          else {
            returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : host;
            setMode({ type: "keys" });
            card.showModal();
            card.focus({ preventScroll: true });
            card.scrollTop = 0;
          }
          break;
        case "quit":
          if (!unsent().length || performance.now() < closeUntil) quit();
          else { closeUntil = performance.now() + 3000; toast(`${unsent().length} ${unsent().length === 1 ? "comment is" : "comments are"} not sent. q again closes.`, undefined, 3000); }
          break;
        case "submit": actions.submit(); break;
        case "external_editor": void openEditor(); break;
        case "tab": tab(false); break;
        case "backtab": tab(true); break;
        default: { const unreachable: never = action; return unreachable; }
      }
    }
    window.addEventListener("keydown", event => {
      if (event.repeat && event.key === "q") return;
      if (event.isComposing || event.keyCode === 229) return;
      const action = binding(mode.type, event, availableBindings);
      const escape = event.key === "Escape" || action?.type === "escape";
      if (event.repeat && escape && mode.type === "composer") return;
      if (mode.type === "composer" && !host.querySelector(".composer textarea")) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (!event.isTrusted && mode.type === "diff" && event.composedPath().includes(treeHost)) return;
      if (mode.type === "composer" && mode.discard === "asked" && !escape
        && !["Control", "Shift", "Meta", "Alt"].includes(event.key)) {
        mode.discard = "idle";
        view.updateComposer();
      }
      const control = mode.type === "diff"
        ? event.composedPath().some(node => node instanceof Element && node.matches("button,input,textarea,select,a[href],[contenteditable]"))
        : mode.type === "tree" && document.activeElement instanceof HTMLButtonElement;
      if (control && (event.key === "Enter" || event.key === " ")) return;
      if (!action) {
        if (mode.type === "diff" && event.key === " ") event.preventDefault();
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      dispatch(action);
    }, { capture: true });
    if (Reflect.get(window, "ko")) {
      function diffSelection() {
        const selection = document.getSelection();
        if (!selection || selection.rangeCount === 0 || selection.type === "Caret") return;
        const range = selectionRange(host);
        if (!range || range.collapsed) return;
        if ([range.startContainer, range.endContainer].every(node => {
          const root = node.getRootNode();
          return root instanceof ShadowRoot ? host.contains(root.host)
            : host.contains(node) && !node.parentElement?.closest(".composer");
        })) return range;
      }
      let composerAction: "quote" | "focus" | undefined;
      function reportComposer() {
        const type = diffSelection() ? "quote" : "focus";
        if (type !== composerAction && window.__koComposer) {
          composerAction = type;
          window.__koComposer({ type });
        }
      }
      window.__koQuoteSelection = () => {
        const selected = diffSelection();
        const selection = document.getSelection();
        let quote = selected && selection?.toString();
        if (selected && !quote && selected.startContainer.getRootNode() === selected.endContainer.getRootNode()) {
          const range = document.createRange();
          range.setStart(selected.startContainer, selected.startOffset);
          range.setEnd(selected.endContainer, selected.endOffset);
          quote = range.toString();
        }
        if (mode.type !== "composer") {
          if (mode.type === "keys") closeCard();
          backToDiff();
          const cursor = view.getCursor();
          const file = cursorFile(view.context, cursor);
          const place = cursor.type === "line" ? linePlace(cursor) : cursor.type === "comment" ? accepted.review.comments.find(comment => comment.id === cursor.id)?.place : undefined;
          start(file, place ?? { type: "file" });
        }
        if (mode.type !== "composer" || mode.editor.type !== "local") return;
        if (quote) {
          selection?.removeAllRanges();
          const text = mode.text;
          const separator = !text || text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
          replaceDraftText(mode, text + separator + quote.split("\n").map(line => line ? `> ${line}` : ">").join("\n") + "\n\n");
        }
        host.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus({ preventScroll: true });
        reportComposer();
      };
      document.addEventListener("selectionchange", reportComposer);
      window.addEventListener("kodiff-review", reportComposer);
      reportComposer();
    }
    markKeyOwner();
    Object.assign(window, { kodiff: { ...view.debug, get tree() { return tree?.debug.tree; }, files } });
  }
}
document.documentElement.dataset.ready = "true";
