import { createView } from "./view.ts";
import { createTree } from "./tree.ts";
import { totals } from "./files.ts";
import { deliveryTime, directoryLabel } from "./text.ts";
import { markdown } from "../markdown.ts";
import type { Agents, AgentRow, Sent, Failure, Source, State, ReviewAnswer } from "../records.ts";
import { add, edit, remove, restore, markViewed, type Review, type Comment, type Place } from "../review.ts";
import type { CommentActions } from "./comments.ts";
import { binding, bindings, draftLocation, type Mode, type Action } from "./keys.ts";
import { move, cursorFile, type Cursor } from "./rows.ts";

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
function toast(text: string, action?: { label: string; run: () => void }, lifetime?: number) {
  clearTimeout(expiry); deleted = undefined;
  const message = document.createElement("span"); message.textContent = text;
  element("toast").replaceChildren(...(text ? [message] : []));
  if (action) { const button = document.createElement("button"); button.textContent = action.label; button.setAttribute("aria-label", action.label); button.onclick = action.run; element("toast").append(button); }
  if (lifetime !== undefined) expiry = setTimeout(() => toast(""), lifetime);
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
  document.documentElement.append(probe);
  const values = ["--code", "--lh-code", "--h-header", "--h-control", "--h-row"].map(name => {
    probe.style.width = `var(${name})`;
    return probe.getBoundingClientRect().width;
  });
  probe.remove();
  return { px: values[0] / 13, line: values[1], header: values[2], control: values[3], row: values[4] };
}
let metrics = readMetrics();
let resizeTheme = () => {};
function appearance(): "light" | "dark" {
  if (!("ko" in window)) document.documentElement.toggleAttribute("data-browser-dark", dark.matches);
  return getComputedStyle(document.documentElement).getPropertyValue("--ko-appearance").trim() === "dark" ? "dark" : "light";
}
function theme() {
  const themeType = appearance();
  diff?.setThemeType(themeType);
  metrics = readMetrics();
  diff?.setMetrics(metrics);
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
    case "empty": {
      title.textContent = "No changes";
      const range = document.createElement("code"); range.textContent = source;
      sentence.append(range, " has no difference to show.");
      break;
    }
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
  diff?.setDraft(mode); updateReviewControls();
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
    const previous = origin;
    if (previous?.type === "comment" && current.type === "composer"
      && !accepted.review.comments.some(comment => comment.id === previous.id)) {
      const { file, place } = draftLocation(current, accepted.review.comments);
      origin = place.type === "file" ? { type: "header", file }
        : { type: "line", file, side: place.side, line: place.last };
    }
    mode = { type: "diff" };
    diff?.setDraft(undefined); updateReviewControls();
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
    mode = { type: "diff" }; updateReviewControls(); host.focus({ preventScroll: true });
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
  const patch = await fetch("/patch").then(response => response.text());
  const folded = foldedFiles;
  let tree: ReturnType<typeof createTree> | undefined;
  try {
    diff = createView(host, patch, source, appearance(), metrics, setFileFolded, index => tree?.selectFile(index), cursor => {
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
    const removed = document.createElement("span");
    added.className = "add";
    added.textContent = `+${total.additions}`;
    removed.className = "del";
    removed.textContent = `−${total.deletions}`;
    const directory = document.createElement("span");
    directory.className = "dir";
    const directoryText = document.createElement("bdi");
    directoryText.textContent = source.type === "git" ? directoryLabel(source.directory, source.home) : "";
    directory.append(directoryText);
    if (source.type === "git") directory.title = source.directory;
    const leftOut = source.type === "git" && source.untrackedLeftOut ? ` · ${source.untrackedLeftOut} untracked files left out` : "";
    const sum = document.createElement("span"); sum.className = "sum";
    sum.append(`${source.type === "git" ? "\u00a0· " : ""}${files.length} files `, added, " ", removed, leftOut);
    element("totals").append(directory, sum);
    filesButton.textContent = `Files ${files.length}`;
    const onTreeFile = (index: number, input: "pointer" | "keyboard") => {
      if (view.getDisplay() === "comments" && !view.context.files.some(file => file.index === index)) view.setDisplay("full");
      view.setCursor({ type: "header", file: index }, input === "pointer" ? "target" : "keyboard");
      if (mode.type !== "composer") {
        mode = { type: "diff" };
        host.focus({ preventScroll: true });
      }
      sidebar.classList.remove("over");
      filesButton.setAttribute("aria-expanded", "false");
    };
    tree = createTree(element("tree"), files, view.treeInput, metrics.row, onTreeFile);
    resizeTheme = () => { tree?.setRowHeight(metrics.row); resize(); };
    element("filter").addEventListener("input", event => {
      if (event.target instanceof HTMLInputElement) tree?.filter(event.target.value);
    });
    filesButton.setAttribute("aria-expanded", "false");
    filesButton.onclick = () => filesButton.setAttribute("aria-expanded", String(sidebar.classList.toggle("over")));
    const viewedTotal = document.createElement("span"); sum.append(viewedTotal);
    let agentList: Agents | undefined;
    let pending = false;
    let message: string | undefined;
    let closeUntil = 0;
    function button(id: string): HTMLButtonElement {
      const node = element(id); if (!(node instanceof HTMLButtonElement)) throw Error(`Missing button: ${id}`); return node;
    }
    const commentsButton = button("comments-button");
    const sendButton = button("send-button");
    const arrow = button("send-arrow");
    const controls = element("review-controls");
    const footer = element("sidebar").querySelector("footer");
    if (!footer) throw Error("Missing review footer");
    const menu = document.createElement("div"); menu.className = "send-menu"; menu.hidden = true; menu.setAttribute("role", "menu"); document.body.append(menu);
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
      commentsButton.textContent = `Comments${count ? ` ${count}` : ""}`; commentsButton.disabled = !count;
      commentsButton.setAttribute("aria-pressed", String(view.getDisplay() === "comments"));
      const agent = chosen();
      sendButton.textContent = agent ? document.body.clientWidth < 560 * metrics.px ? "Send" : `Send to @${agent.title.replace(/^@/, "")}` : agentList ? "No agent" : "";
      sendButton.setAttribute("aria-label", agent ? `Send review to @${agent.title.replace(/^@/, "")}` : "No agent");
      sendButton.disabled = !agent || !unsent().length || pending || message === undefined || mode.type === "composer";
      arrow.disabled = mode.type === "composer";
      const latest = accepted.review.comments.flatMap(comment => comment.sent ? [comment.sent] : []).sort((a, b) => b.at - a.at)[0];
      const summary = element("sent-summary"); summary.hidden = document.body.clientWidth < 560 * metrics.px || !latest || !!unsent().length;
      const split = element("send-controls").querySelector<HTMLElement>(".send-split");
      if (split) split.hidden = !summary.hidden;
      if (latest) summary.textContent = `${accepted.review.comments.filter(comment => comment.sent?.at === latest.at).length} sent to @${latest.title.replace(/^@/, "")} ${deliveryTime(latest.at)}`;
    }
    updateReviewControls = updateControls;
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
    function closeMenu() { menu.hidden = true; arrow.setAttribute("aria-expanded", "false"); mode = { type: "diff" }; opener.focus({ preventScroll: true }); }
    function send(target = chosen()?.target) {
      if (!target || pending || message === undefined || !unsent().length || mode.type === "composer") return;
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
      [...menu.querySelectorAll<HTMLButtonElement>("button")].forEach((button, index) => {
        button.classList.toggle("marked", mode.type === "send_menu" && index === mode.marked);
        button.setAttribute("aria-selected", String(mode.type === "send_menu" && index === mode.marked));
      });
    }
    async function openMenu(keyboard = false) {
      if (mode.type === "composer") return;
      const openingMode = mode;
      opener = document.activeElement instanceof HTMLElement ? document.activeElement : host;
      await refreshAgents();
      if (mode !== openingMode) return;
      menu.replaceChildren(); menuRows = [];
      if (agentList?.type === "agents") {
        let group = "";
        for (const agent of agentList.rows) {
          const label = agent.window === "this" ? "This window" : `Session ${agent.session}`;
          if (label !== group) { const heading = document.createElement("p"); heading.textContent = label; menu.append(heading); group = label; }
          const index = menuRows.length; menuRows.push({ type: "agent", agent });
          const button = document.createElement("button"); button.setAttribute("role", "menuitem"); button.append(`@${agent.title.replace(/^@/, "")}`);
          const state = document.createElement("span"); state.textContent = agent.state?.type === "running" ? "working" : agent.state?.type ?? ""; button.append(state);
          button.classList.toggle("chosen", agent.target === chosen()?.target);
          button.onclick = () => selectMenu(index); menu.append(button);
        }
      }
      const index = menuRows.length; menuRows.push({ type: "copy" });
      const button = document.createElement("button"); button.className = "copy-row"; button.textContent = "Copy as Markdown"; button.setAttribute("role", "menuitem"); button.onclick = () => selectMenu(index); menu.append(button);
      mode = { type: "send_menu", marked: 0 }; menu.hidden = false; arrow.setAttribute("aria-expanded", "true");
      const rect = arrow.getBoundingClientRect(), width = menu.offsetWidth;
      menu.style.left = `${Math.max(8, Math.min(rect.right - width, innerWidth - width - 8))}px`;
      menu.style.top = `${rect.top > innerHeight / 2 ? Math.max(4, rect.top - menu.offsetHeight - 4) : rect.bottom + 4}px`;
      const selected = menuRows.findIndex(row => row.type === "agent" && row.agent.target === chosen()?.target);
      if (keyboard || selected >= 0) markMenu(Math.max(0, selected));
    }
    function toggleComments() {
      if (!accepted.review.comments.length || message === undefined) return;
      view.setDisplay(view.getDisplay() === "full" ? "comments" : "full"); updateControls(); host.focus({ preventScroll: true });
    }
    commentsButton.onclick = toggleComments; sendButton.onclick = () => send(); arrow.onclick = () => { if (!menu.hidden) closeMenu(); else void openMenu(); };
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
      element("wrap").setAttribute("aria-pressed", String(accepted.review.wrap));
      tree?.setReview(accepted.review);
      viewedTotal.textContent = accepted.review.viewed.length ? ` · ${accepted.review.viewed.length} viewed` : "";
      for (const button of document.querySelectorAll<HTMLButtonElement>("[data-layout]")) {
        button.setAttribute("aria-pressed", String(button.dataset.layout === accepted.review.layout));
      }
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
      document.body.classList.toggle("narrow", width < 560 * metrics.px);
      document.body.classList.toggle("compact", width < 700 * metrics.px);
      bar.hidden = width >= 560 * metrics.px;
      const parent = width < 560 * metrics.px ? bar : footer;
      if (parent && controls.parentElement !== parent) parent.prepend(controls);
      const message = element("toast");
      if (width < 560 * metrics.px) { bar.prepend(filesButton); element("body").append(message); }
      else footer?.prepend(message);
      const wrapButton = element("wrap");
      if (width < 560 * metrics.px) { if (wrapButton.parentElement !== footer) footer?.append(wrapButton); }
      else if (wrapButton.parentElement !== controls) controls.insertBefore(wrapButton, element("send-controls"));
      updateControls();
      view.setLayout(width < 700 * metrics.px ? "stacked" : accepted.review.layout);
    }
    for (const button of document.querySelectorAll<HTMLButtonElement>("[data-layout]")) button.onclick = () => {
      const layout = button.dataset.layout;
      if (layout === "split" || layout === "stacked") mutate(review => ({ ...review, layout }));
    };
    element("wrap").onclick = () => mutate(review => ({ ...review, wrap: !review.wrap }));
    new ResizeObserver(resize).observe(document.body);
    applyReview();
    view.setCursor(view.getCursor(), false);
    await new Promise<void>(resolve => requestAnimationFrame(() => { view.setCursor(view.getCursor()); resolve(); }));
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
    title.textContent = "Keys";
    card.append(title);
    const groups = document.createElement("div");
    groups.className = "key-groups";
    for (const group of new Set(bindings.flatMap(entry => entry.group ? [entry.group] : []))) {
      const section = document.createElement("section");
      section.dataset.keyGroup = group;
      const heading = document.createElement("h3");
      heading.textContent = group;
      section.append(heading);
      const table = document.createElement("dl");
      for (const entry of bindings.filter(entry => entry.group === group)) {
        const key = document.createElement("dt");
        for (const name of entry.keys) {
          const chips = name.replaceAll("Meta+", "⌘ ").replaceAll("Shift+", "Shift ")
            .replaceAll("ArrowDown", "↓").replaceAll("ArrowUp", "↑").replaceAll("ArrowLeft", "←")
            .replaceAll("ArrowRight", "→").replaceAll("Enter", "Return").replaceAll("Backspace", "⌫")
            .replace(/ $/, " Space").trim().split(/\s+/);
          for (const chip of chips) {
            const kbd = document.createElement("kbd");
            kbd.textContent = chip;
            key.append(kbd);
          }
        }
        const description = document.createElement("dd");
        description.textContent = entry.label;
        table.append(key, description);
      }
      section.append(table);
      groups.append(section);
    }
    card.append(groups);
    const close = document.createElement("button");
    close.className = "keys-close";
    close.textContent = "✕";
    close.setAttribute("aria-label", "Close");
    function closeCard() {
      card.close();
      mode = { type: "diff" };
      returnFocus.focus({ preventScroll: true });
    }
    close.onclick = closeCard;
    title.append(close);
    document.body.append(card);
    card.addEventListener("cancel", event => { event.preventDefault(); closeCard(); });
    function outsideCard(event: MouseEvent) {
      const rect = card.getBoundingClientRect();
      return event.clientX < rect.left || event.clientX > rect.right
        || event.clientY < rect.top || event.clientY > rect.bottom;
    }
    let pressedOutside = false;
    card.addEventListener("pointerdown", event => { pressedOutside = outsideCard(event); });
    card.addEventListener("pointercancel", () => { pressedOutside = false; });
    card.addEventListener("click", event => {
      const close = pressedOutside && event.target === card && outsideCard(event);
      pressedOutside = false;
      if (close) closeCard();
    });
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
      if (mode.type === "composer" || mode.type === "keys" || mode.type === "send_menu") return;
      const path = event.composedPath();
      mode = path.includes(filter) ? { type: "filter" } : path.includes(treeHost) ? { type: "tree" } : { type: "diff" };
    });
    function tab(backwards: boolean) {
      if (mode.type === "send_menu") closeMenu();
      let controls: HTMLElement[];
      if (mode.type === "keys") controls = [close];
      else if (mode.type === "composer") {
        controls = [...host.querySelectorAll<HTMLElement>(".composer textarea,.composer button:not(:disabled)")];
      } else {
        const narrow = document.body.classList.contains("narrow");
        controls = [host, filter, treeHost, ...(narrow ? [element("wrap")] : []), commentsButton, ...document.querySelectorAll<HTMLElement>("[data-layout]"), ...(!narrow ? [element("wrap")] : []), sendButton, arrow, ...element("toast").querySelectorAll<HTMLButtonElement>("button")]
          .filter(control => !(control instanceof HTMLButtonElement && control.disabled) && (control === treeHost || control === filter || control.getClientRects().length > 0));
      }
      const active = document.activeElement;
      let index = controls.findIndex(control => control === active || control === treeHost && treeHost.contains(active));
      index = (index + (backwards ? controls.length - 1 : 1)) % controls.length;
      const target = controls[index];
      if (target === treeHost) {
        showFiles();
        const firstMatch = mode.type === "filter" && filter.value.length > 0;
        mode = { type: "tree" };
        tree?.focus(firstMatch ? undefined : cursorFile(view.context, view.getCursor()));
      } else {
        if (target === filter || target === element("wrap") && document.body.classList.contains("narrow")) showFiles();
        else if (mode.type !== "composer" && mode.type !== "keys") backToDiff();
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
            if (!mode.text || mode.discard === "asked") actions.cancel();
            else { mode.discard = "asked"; view.updateComposer(); }
          } else if (activeMode === "filter") {
            filter.value = "";
            tree?.filter("");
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
          if (mode.type === "send_menu") selectMenu(mode.marked);
          else if (activeMode === "tree") tree?.activate();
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
          if (document.body.clientWidth >= 700 * metrics.px) mutate(review => ({ ...review, layout: review.layout === "split" ? "stacked" : "split" }));
          break;
        case "filter": showFiles(); filter.focus(); break;
        case "tree":
          showFiles();
          mode = { type: "tree" };
          tree?.focus(activeMode === "filter" ? undefined : file);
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
        case "quit":
          if (!unsent().length || performance.now() < closeUntil) quit();
          else { closeUntil = performance.now() + 3000; toast(`${unsent().length} ${unsent().length === 1 ? "comment is" : "comments are"} not sent. q again closes.`); }
          break;
        case "submit": actions.submit(); break;
        case "tab": tab(false); break;
        case "backtab": tab(true); break;
        default: { const unreachable: never = action; return unreachable; }
      }
    }
    window.addEventListener("keydown", event => {
      if (event.repeat && event.key === "q") return;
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
    Object.assign(window, { kodiff: { ...view.debug, get tree() { return tree?.debug.tree; }, files } });
  }
}
document.documentElement.dataset.ready = "true";
