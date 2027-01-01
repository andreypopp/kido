import type { Diagnostics } from "./dev-diagnostics.ts";

export function devOverlay(build: string) {
  (globalThis as { __koDevStream?: true }).__koDevStream = true;
  const frame = globalThis.__koappFrame;
  const source = new EventSource(`${frame?.base ?? ""}/@rpc/@dev?b=${encodeURIComponent(build)}`);
  source.addEventListener("reload", () => {
    source.close();
    if (frame) frame.reload();
    else location.reload();
  });
  const host = document.createElement("div");
  host.setAttribute("data-koapp-errors", "");
  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = `
    :host {
      all: initial;
      font: normal 400 12px/18px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      position: fixed; left: 8px; right: 8px; bottom: 8px; max-width: 720px; z-index: 2147483647;
      pointer-events: none; user-select: text;
      --surface: var(--ko-bg, #FFF9EC); --text: var(--ko-fg, #424242); --error: var(--ko-color-1, #a4002e);
      --secondary: color-mix(in srgb, var(--text) 60%, var(--surface));
      --border: color-mix(in srgb, var(--text) 18%, var(--surface));
      --shadow: 0 4px 12px color-mix(in srgb, var(--text) 18%, transparent);
      --mono: var(--ko-font-family, ui-monospace, "SF Mono", Menlo, monospace);
    }
    :host([data-dark]) {
      color-scheme: dark;
      --surface: var(--ko-bg, #171717); --text: var(--ko-fg, #C9C9C9); --error: var(--ko-color-1, #d4003c);
      --border: color-mix(in srgb, var(--text) 30%, var(--surface)); --shadow: none;
    }
    [hidden] { display: none !important; }
    section, .tab {
      box-sizing: border-box; pointer-events: auto; color: var(--text); background: var(--surface);
      border: 1px solid var(--border); box-shadow: var(--shadow);
    }
    section { padding: 8px 12px; border-radius: 8px; }
    header { display: flex; align-items: center; gap: 8px; height: 28px; }
    .count, .tab { color: var(--error); font-weight: 600; }
    .source, .location, .more, .hide { color: var(--secondary); }
    button { font: inherit; cursor: pointer; }
    .hide { margin-inline-start: auto; margin-inline-end: -4px; min-height: 24px; padding: 0 4px; background: none; border: 0; }
    .hide:hover { color: var(--text); }
    .tab { height: 22px; padding: 0 8px; border-radius: 6px; }
    .list { box-sizing: border-box; padding-top: 8px; border-top: 1px solid var(--border);
      max-height: min(40vh, 320px); overflow: auto; overscroll-behavior: contain; }
    @media (height < 200px) { .list { max-height: 50vh; } }
    article { font: normal 400 12px/18px var(--mono); }
    article + article, .more { margin-top: 8px; }
    .location { direction: rtl; text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .message { white-space: pre-wrap; overflow-wrap: anywhere; }
    pre { margin: 0; overflow-x: auto; font: inherit; white-space: pre; }
  `;
  const panel = document.createElement("section");
  panel.setAttribute("role", "region");
  panel.setAttribute("aria-label", "Build errors");
  const header = document.createElement("header");
  const count = document.createElement("span");
  count.className = "count";
  count.setAttribute("aria-live", "polite");
  const label = document.createElement("span");
  label.className = "source";
  const hide = document.createElement("button");
  hide.className = "hide";
  hide.type = "button";
  hide.textContent = "hide";
  const tab = document.createElement("button");
  tab.className = "tab";
  tab.type = "button";
  tab.hidden = true;
  const list = document.createElement("div");
  list.className = "list";
  header.append(count, label, hide);
  panel.append(header, list);
  shadow.append(style, panel, tab);

  const scheme = matchMedia("(prefers-color-scheme: dark)");
  const theme = () => host.toggleAttribute("data-dark", scheme.matches || document.documentElement.hasAttribute("data-browser-dark"));
  scheme.addEventListener("change", theme);
  new MutationObserver(theme).observe(document.documentElement, { attributes: true, attributeFilter: ["data-browser-dark"] });
  theme();
  let current = "";
  let first = "";
  let scroll = 0;
  function dismiss() {
    scroll = list.scrollTop;
    panel.hidden = true;
    tab.hidden = false;
  }
  function show() {
    panel.hidden = false;
    tab.hidden = true;
    list.scrollTop = scroll;
  }
  hide.addEventListener("click", dismiss);
  tab.addEventListener("click", show);
  panel.addEventListener("keydown", event => {
    if (event.key === "Escape") { event.stopPropagation(); dismiss(); }
  });
  source.addEventListener("errors", event => {
    if (event.data === current) return;
    current = event.data;
    const report: Diagnostics | undefined = current ? JSON.parse(current) : undefined;
    if (!report?.items.length) {
      host.remove();
      first = "";
      scroll = 0;
      return;
    }
    if (!panel.hidden) scroll = list.scrollTop;
    const nextFirst = JSON.stringify(report.items[0]);
    if (first !== nextFirst) scroll = 0;
    first = nextFirst;
    const total = report.items.length;
    const description = `${total} ${total === 1 ? "error" : "errors"}`;
    count.textContent = description;
    tab.textContent = description;
    label.textContent = report.source;
    list.replaceChildren(...report.items.slice(0, 20).map(item => {
      const block = document.createElement("article");
      const location = document.createElement("div");
      location.className = "location";
      const path = document.createElement("span");
      path.dir = "ltr";
      path.textContent = item.location;
      location.append(path);
      const message = document.createElement("div");
      message.className = "message";
      message.textContent = item.code === undefined ? item.message : `TS${item.code}: ${item.message}`;
      block.append(location, message);
      if (item.excerpt !== undefined) {
        const excerpt = document.createElement("pre");
        excerpt.textContent = item.excerpt;
        block.append(excerpt);
      }
      return block;
    }));
    if (total > 20) {
      const more = document.createElement("div");
      more.className = "more";
      more.textContent = `and ${total - 20} more`;
      list.append(more);
    }
    if (!host.isConnected) document.documentElement.append(host);
    show();
  });
}
