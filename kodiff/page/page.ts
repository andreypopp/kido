import { createView } from "./view.ts";
import { createTree } from "./tree.ts";
import { totals } from "./files.ts";
import type { Failure, Source, State } from "../records.ts";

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
if (state.input.type === "failed") showFailure(state.input.label, state.input.failure);
else {
  const source = state.input.source;
  const patch = await fetch("/patch").then(response => response.text());
  const folded = new Set<number>();
  let tree: ReturnType<typeof createTree> | undefined;
  try {
    diff = createView(host, patch, source, appearance(), (index, collapsed) => {
      if (collapsed) folded.add(index);
      else folded.delete(index);
      diff?.setFolded(folded);
    }, index => tree?.selectFile(index));
  } catch (error) {
    showFailure(label(source), { type: "not_a_patch", message: error instanceof Error ? error.message : String(error) });
  }
  if (diff) {
    const view = diff;
    const files = view.files;
    for (const file of files) if (file.folded) folded.add(file.index);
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
    let layout: "split" | "stacked" = "split";
    function resize() {
      const width = document.body.clientWidth;
      document.body.classList.toggle("narrow", width < 560);
      document.body.classList.toggle("compact", width < 700);
      bar.hidden = width >= 560;
      view.setLayout(width < 700 ? "stacked" : layout);
    }
    for (const button of document.querySelectorAll<HTMLButtonElement>("[data-layout]")) button.onclick = () => {
      if (button.dataset.layout === "split" || button.dataset.layout === "stacked") layout = button.dataset.layout;
      for (const sibling of document.querySelectorAll("[data-layout]")) sibling.setAttribute("aria-pressed", String(sibling === button));
      resize();
    };
    new ResizeObserver(resize).observe(document.body);
    resize();
    Object.assign(window, { kodiff: { ...view.debug, ...navigation.debug, files } });
  }
}
document.documentElement.dataset.ready = "true";
