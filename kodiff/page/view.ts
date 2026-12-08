import { CodeView, i18n, parsePatchFiles, registerCustomCSSVariableTheme, setLanguageOverride, getFiletypeFromFileName, type CodeViewDiffItem, type CodeViewOptions } from "@pierre/diffs";
import { bundledLanguages } from "./langs.ts";
import { makeFiles } from "./files.ts";
import type { Contents, Source } from "../records.ts";

type Annotation = { type: "notice"; text: string };

export function createView(host: HTMLElement, patch: string, source: Source, themeType: "light" | "dark", onFold: (index: number, folded: boolean) => void, onFileInView: (index: number) => void) {
  i18n.set({ messages: { unmodifiedLines: `{count, plural, one {# unchanged line} other {# unchanged lines}}${source.type === "git" ? " · Show" : ""}`, unknownUnmodifiedLines: `Unchanged lines below${source.type === "git" ? " · Show" : ""}` } });
  registerCustomCSSVariableTheme("kodiff", {});
  const metadata = parsePatchFiles(patch, { throwOnError: true, disableLineMatching: true }).flatMap(patch => patch.files).map(file => file.unifiedLineCount <= 20_000 && getFiletypeFromFileName(file.name) in bundledLanguages ? file : setLanguageOverride(file, "text"));
  const files = makeFiles(metadata, source.type === "git" ? source.entries : undefined, patch);
  const items: CodeViewDiffItem<Annotation>[] = metadata.map((fileDiff, index) => {
    const file = files[index];
    let text: string | undefined;
    if (file.body.type === "rename_only") text = "Renamed with no change in its content.";
    else if (file.body.type === "binary") {
      const size = file.body.bytes === undefined ? "" : `, ${Math.round(file.body.bytes / 1024)} KB`;
      text = `Binary file${size}. No text diff.`;
    }
    return { id: String(index), type: "diff", fileDiff, version: 0, collapsed: false,
      annotations: text ? [{ side: file.status === "D" ? "deletions" : "additions", lineNumber: 0, metadata: { type: "notice", text } }] : [] };
  });
  const options: CodeViewOptions<Annotation, undefined> = {
    theme: "kodiff", themeType, diffStyle: "split", diffIndicators: "classic", overflow: "wrap", stickyHeaders: true,
    parseDiffOptions: { disableLineMatching: true }, searchOptions: { disableShortcuts: true },
    itemMetrics: { lineHeight: 19, diffHeaderHeight: 28, hunkSeparatorHeight: 26, spacing: 0, paddingBottom: 0 },
    layout: { paddingTop: 0, paddingBottom: 0, gap: 0 },
    tokenizeMaxLength: 20_000_000, tokenizeMaxLineLength: 1000, maxLineDiffLength: 1000,
    hunkSeparators: "line-info",
    unsafeCSS: `
:host{border-bottom:1px solid var(--hair)}
[data-separator]{font:11px/24px -apple-system,system-ui,sans-serif;height:24px!important;background:var(--well);border-block:1px solid var(--hair)}
[data-separator-wrapper],[data-separator-content]{background:var(--well)!important}
[data-expand-button]{display:none!important}
[data-deletions] [data-gutter] [data-separator-wrapper],[data-unified] [data-gutter] [data-separator-wrapper]{display:flex!important;justify-content:center;width:100cqi}
[data-separator-content]{justify-content:center!important}
[data-deletions] [data-gutter]{z-index:4}
[data-indicators]{--diffs-gap-style:0}
[data-column-number]{color:var(--faint)!important;font-size:11px;line-height:19px;font-weight:400!important}
[data-line-number-content]{font-weight:400}
[data-line]{overflow-wrap:anywhere;padding-inline-start:18px!important}
[data-indicators="classic"] [data-line]::before{left:6px}
[data-indicators="classic"] [data-line][data-line-type="change-deletion"]::before{content:"−"}
[data-content-buffer]{background-image:repeating-linear-gradient(-45deg,transparent 0 4px,var(--well) 4px 8px);background-size:auto;background-position:0}
[data-line-type="change-addition"]{--diffs-computed-diff-line-bg:var(--addbg)!important}
[data-line-type="change-deletion"]{--diffs-computed-diff-line-bg:var(--delbg)!important}
${source.type === "stdin" ? "[data-separator-content]{pointer-events:none;cursor:default!important}" : ""}
`,
    ...(source.type === "git" ? { async loadDiffFiles(fileDiff) {
      const index = metadata.indexOf(fileDiff);
      if (files[index]?.body.type !== "text") throw Error("No text contents for this file");
      const response = await fetch(`/file?entry=${index}`);
      if (!response.ok) throw Error(`kodiff: no contents for entry ${index}`);
      const contents: Contents = await response.json();
      return { oldFile: { name: fileDiff.prevName ?? fileDiff.name, contents: contents.old ?? "" }, newFile: { name: fileDiff.name, contents: contents.new ?? "" } };
    } } : {}),
    renderCustomHeader(_diff, context) {
      const item = context.item;
      const file = files[Number(item.id)];
      const header = document.createElement("div");
      header.className = "fh";
      header.dataset.file = item.id;
      const fold = document.createElement("button");
      fold.className = "fold";
      fold.textContent = item.collapsed ? "›" : "⌄";
      fold.setAttribute("aria-label", item.collapsed ? "Unfold file" : "Fold file");
      fold.setAttribute("aria-expanded", String(!item.collapsed));
      fold.onclick = () => onFold(Number(item.id), !item.collapsed);
      const status = document.createElement("span");
      status.className = `status ${file.status}`;
      status.textContent = file.status;
      const path = document.createElement("span");
      path.className = "path";
      path.title = file.status === "R" ? `${file.oldPath} → ${file.path}` : file.path;
      if (file.status === "R") path.append(`${file.oldPath} → `);
      const slash = file.path.lastIndexOf("/") + 1;
      const dir = document.createElement("span");
      dir.className = "dir";
      dir.textContent = file.path.slice(0, slash);
      const name = document.createElement("b");
      name.textContent = file.path.slice(slash);
      path.append(dir, name);
      const counts = document.createElement("span");
      counts.className = "counts";
      const add = document.createElement("span");
      const del = document.createElement("span");
      add.className = "add";
      add.textContent = `+${file.additions}`;
      del.className = "del";
      del.textContent = `−${file.deletions}`;
      if (file.additions) counts.append(add);
      if (file.additions && file.deletions) counts.append(" ");
      if (file.deletions) counts.append(del);
      header.append(fold, status, path);
      if (file.additions || file.deletions) header.append(counts);
      if (item.collapsed) {
        const info = document.createElement("span");
        info.className = "fold-info";
        info.textContent = file.status === "D" ? `deleted · ${file.deletions} lines · ` : `${file.additions + file.deletions} changed lines · `;
        const show = document.createElement("button");
        show.className = "show";
        show.textContent = "Show";
        show.onclick = () => onFold(Number(item.id), false);
        info.append(show);
        header.append(info);
      }
      const viewed = document.createElement("label");
      const box = document.createElement("input");
      viewed.className = "viewed";
      box.type = "checkbox";
      box.disabled = true;
      viewed.append(box, "Viewed");
      const comment = document.createElement("button");
      comment.className = "comment";
      comment.disabled = true;
      comment.setAttribute("aria-label", "Comment on file");
      const bubble = document.createElement("span");
      bubble.className = "bubble";
      comment.append(bubble);
      header.append(viewed, comment);
      return header;
    },
    renderAnnotation(annotation) {
      const element = document.createElement("div");
      element.textContent = annotation.metadata.text;
      element.className = "notice";
      return element;
    },
    onPostRender() {
      synchronizeSelection();
      window.dispatchEvent(new Event("kodiff-render"));
    },
    onItemCollapsedChange(_item, next) {
      if (next.type !== "diff") return;
      items[Number(next.id)] = next;
      onFold(Number(next.id), next.collapsed ?? false);
    },
  };
  const view = new CodeView<Annotation>(options);
  function synchronizeSelection() {
    const anchor = view.getScrollAnchor(view.getScrollTop());
    const id = anchor?.id ?? view.getRenderedItems()[0]?.id;
    if (id !== undefined) onFileInView(Number(id));
  }
  view.setup(host);
  view.setItems(items);
  view.subscribeToScroll(synchronizeSelection);
  return {
    files,
    setFolded(folded: ReadonlySet<number>) {
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index];
        if (item.collapsed === folded.has(index)) continue;
        items[index] = { ...item, collapsed: folded.has(index), version: Number(item.version) + 1 };
        view.updateItem(items[index]);
      }
    },
    scrollToFile(index: number) {
      view.scrollTo({ type: "item", id: String(index), align: "start" });
    },
    setLayout(layout: "split" | "stacked") {
      const diffStyle = layout === "stacked" ? "unified" : "split";
      if (options.diffStyle === diffStyle) return;
      view.setOptions({ ...options, diffStyle });
      options.diffStyle = diffStyle;
    },
    setThemeType(themeType: "light" | "dark") {
      view.setOptions({ ...options, themeType });
      options.themeType = themeType;
    },
    debug: { view, items, options },
  };
}
