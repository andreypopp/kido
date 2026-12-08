import { CodeView, i18n, parsePatchFiles, registerCustomCSSVariableTheme, setLanguageOverride, getFiletypeFromFileName, type CodeViewDiffItem, type CodeViewOptions, type SelectedLineRange, type DiffLineAnnotation } from "@pierre/diffs";
import { bundledLanguages } from "./langs.ts";
import { makeFiles, selectionRegions } from "./files.ts";
import { initial, cutRange, type Review, type Comment, type Place } from "../review.ts";
import { createComments, type Draft, type CommentActions } from "./comments.ts";
import type { Contents, Source } from "../records.ts";

type Annotation = { content: { type: "notice"; text: string } | { type: "comment"; comment: Comment } | { type: "composer"; draft: Draft; missing: boolean } };

export function createView(host: HTMLElement, patch: string, source: Source, themeType: "light" | "dark", onFold: (index: number, folded: boolean) => void, onFileInView: (index: number) => void, actions: CommentActions) {
  const comments = createComments(actions);
  let review = initial;
  let draft: Draft | undefined;
  const loaded = new Map<number, Contents>();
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
      annotations: text ? [{ side: file.status === "D" ? "deletions" : "additions", lineNumber: 0, metadata: { content: { type: "notice", text } } }] : [] };
  });
  const options: CodeViewOptions<Annotation, undefined> = {
    enableLineSelection: true, controlledSelection: true, enableGutterUtility: true,
    onLineSelectionStart(range, context) { select(range, Number(context.item.id), false); },
    onLineSelectionChange(range, context) { select(range, Number(context.item.id), false); },
    onLineSelectionEnd(range, context) { select(range, Number(context.item.id), true); },
    onGutterUtilityClick(range, context) { select(range, Number(context.item.id), true); },
    theme: "kodiff", themeType, diffStyle: "split", diffIndicators: "classic", overflow: "wrap", stickyHeaders: true,
    parseDiffOptions: { disableLineMatching: true }, searchOptions: { disableShortcuts: true },
    itemMetrics: { lineHeight: 19, diffHeaderHeight: 28, hunkSeparatorHeight: 26, spacing: 0, paddingBottom: 0 },
    layout: { paddingTop: 0, paddingBottom: 0, gap: 0 },
    tokenizeMaxLength: 20_000_000, tokenizeMaxLineLength: 1000, maxLineDiffLength: 1000,
    hunkSeparators: "line-info",
    unsafeCSS: `
:host{border-bottom:1px solid var(--hair)}
[data-utility-button] svg{display:none}
[data-utility-button]::after{content:"+"}
[data-utility-button]{width:16px!important;height:16px!important;border-radius:4px!important;background:var(--ko-color-4)!important;color:var(--ko-bg)!important;font:600 13px/15px -apple-system,system-ui,sans-serif!important}
[data-column-number][data-kodiff-comment],[data-column-number][data-kodiff-draft],[data-gutter-buffer="annotation"][data-kodiff-comment]{box-shadow:inset 2px 0 var(--ko-color-4)}
[data-gutter-buffer="annotation"][data-kodiff-comment]{background:var(--ko-bg)!important}
[data-gutter-buffer="annotation"][data-kodiff-composer]{border-block:1px solid var(--ko-color-4)}
[data-gutter-buffer="annotation"][data-kodiff-band]{background:color-mix(in srgb,var(--ko-color-4) 8%,var(--ko-bg))!important}
[data-kodiff-draft]{background:color-mix(in srgb,var(--ko-color-4) 14%,var(--ko-bg))!important}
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
      loaded.set(index, contents);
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
      if (item.collapsed && !review.viewed.includes(file.index)) {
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
      box.checked = review.viewed.includes(file.index);
      box.onchange = () => actions.viewed(file.index, box.checked);
      viewed.append(box, "Viewed");
      const comment = document.createElement("button");
      comment.className = "comment";
      comment.onclick = () => actions.start(file.index, { type: "file" });
      comment.setAttribute("aria-label", "Comment on file");
      const bubble = document.createElement("span");
      bubble.className = "bubble";
      comment.append(bubble);
      const count = review.comments.filter(comment => comment.file === file.index).length;
      if (count) comment.append(String(count));
      header.append(viewed, comment);
      return header;
    },
    renderAnnotation(annotation) {
      const data = annotation.metadata.content;
      switch (data.type) {
        case "notice": {
          const element = document.createElement("div");
          element.textContent = data.text; element.className = "notice";
          return element;
        }
        case "comment": return comments.comment(data.comment);
        case "composer": return comments.composer(data.draft, data.missing);
        default: { const unreachable: never = data; return unreachable; }
      }
    },
    onPostRender(node, _instance, _phase, context) {
      synchronizeSelection();
      markRows(node, Number(context.item.id));
      window.dispatchEvent(new Event("kodiff-render"));
    },
    onItemCollapsedChange(_item, next) {
      if (next.type !== "diff") return;
      items[Number(next.id)] = next;
      onFold(Number(next.id), next.collapsed ?? false);
    },
  };
  const view = new CodeView<Annotation>(options);
  function select(range: SelectedLineRange | null, file: number, open: boolean) {
    if (!range) return;
    const side = range.side === "deletions" ? "old" : "new";
    const focusSide = (range.endSide ?? range.side) === "deletions" ? "old" : "new";
    const mounted = view.getRenderedItems().find(item => Number(item.id) === file);
    const instance = mounted?.type === "diff" ? mounted.instance : undefined;
    const place = cutRange(selectionRegions(files[file], options.diffStyle === "split" ? "split" : "stacked", loaded.get(file)), { side, line: range.start }, { side: focusSide, line: range.end }, point => !instance?.isLineInCollapsedContext(point.line, point.side === "old" ? "deletions" : "additions"));
    if (!place || place.type !== "lines") return;
    view.setSelectedLines({ id: String(file), range: { start: place.first, end: place.last, side: place.side === "old" ? "deletions" : "additions" } }, { notify: false });
    if (open) actions.start(file, place);
  }
  function update(index: number, open = false) {
    if (draft?.file === index) comments.prepare(open);
    const item = items[index];
    const annotations: DiffLineAnnotation<Annotation>[] = (item.annotations ?? []).filter(annotation => annotation.metadata.content.type === "notice");
    function append(place: Place, content: Annotation["content"]) {
      annotations.push({ side: place.type === "lines" ? place.side === "old" ? "deletions" : "additions" : files[index].status === "D" ? "deletions" : "additions", lineNumber: place.type === "lines" ? place.last : 0, metadata: { content } });
    }
    for (const comment of review.comments) if (comment.file === index && !(draft?.target.type === "edit" && draft.target.id === comment.id)) append(comment.place, { type: "comment", comment });
    if (draft?.file === index) append(draft.place, { type: "composer", draft, missing: draft.target.type === "edit" && !review.comments.some(comment => draft?.target.type === "edit" && comment.id === draft.target.id) });
    items[index] = { ...item, annotations, version: Number(item.version) + 1 };
    view.updateItem(items[index]);
  }
  function markRows(node: HTMLElement, index: number) {
    const root = node.shadowRoot;
    if (!root) return;
    for (const marked of root.querySelectorAll<HTMLElement>("[data-kodiff-comment],[data-kodiff-draft],[data-kodiff-band],[data-kodiff-composer]")) {
      delete marked.dataset.kodiffComment; delete marked.dataset.kodiffDraft; delete marked.dataset.kodiffBand; delete marked.dataset.kodiffComposer;
    }
    const notes = review.comments.filter(comment => comment.file === index);
    const place = draft?.file === index ? draft.place : undefined;
    if (!notes.length && !place) return;
    const ranges = notes.flatMap(comment => comment.place.type === "lines" ? [comment.place] : []);
    const oldByNew = new Map<number, number>();
    if (options.diffStyle !== "split" && (ranges.some(place => place.side === "old") || place?.type === "lines" && place.side === "old")) {
      for (const region of selectionRegions(files[index], "stacked", loaded.get(index))) for (const row of region.rows) if (row.old !== undefined && row.new !== undefined) oldByNew.set(row.new, row.old);
    }
    for (const column of root.querySelectorAll<HTMLElement>("[data-code]")) {
      const gutters = column.querySelector("[data-gutter]")?.children;
      const contents = column.querySelector("[data-content]")?.children;
      if (!gutters || !contents) continue;
      for (let row = 0; row < gutters.length; row++) {
        const gutter = gutters[row], content = contents[row];
        if (!(gutter instanceof HTMLElement) || !(content instanceof HTMLElement)) continue;
        if (gutter.hasAttribute("data-column-number")) {
          const line = Number(gutter.dataset.columnNumber);
          const side = column.hasAttribute("data-deletions") || gutter.dataset.lineType === "change-deletion" ? "old" : "new";
          const context = column.hasAttribute("data-unified") && (gutter.dataset.lineType === "context" || gutter.dataset.lineType === "context-expanded");
          const matches = (place: Place) => {
            if (place.type !== "lines") return false;
            const projected = context && place.side === "old" ? oldByNew.get(line) : line;
            return (context || place.side === side) && projected !== undefined && projected >= place.first && projected <= place.last;
          };
          if (ranges.some(matches)) gutter.dataset.kodiffComment = "";
          if (place && matches(place)) { gutter.dataset.kodiffDraft = ""; content.dataset.kodiffDraft = ""; }
        } else if (gutter.matches('[data-gutter-buffer="annotation"]') && content.matches("[data-line-annotation]")) {
          const elements = [...content.querySelectorAll("slot")].flatMap(slot => slot.assignedElements());
          if (elements.some(element => element.matches(".comment-band,.composer") || element.querySelector(".comment-band,.composer"))) gutter.dataset.kodiffComment = "";
          if (elements.some(element => element.matches(".comment-band") || element.querySelector(".comment-band"))) gutter.dataset.kodiffBand = "";
          if (elements.some(element => element.matches(".composer") || element.querySelector(".composer"))) gutter.dataset.kodiffComposer = "";
        }
      }
    }
  }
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
    setReview(next: Review) {
      const previous = review; review = next;
      for (let index = 0; index < items.length; index++) if (previous.viewed.includes(index) !== next.viewed.includes(index) || JSON.stringify(previous.comments.filter(comment => comment.file === index)) !== JSON.stringify(next.comments.filter(comment => comment.file === index))) update(index);
    },
    setDraft(next: Draft | undefined) {
      const previous = draft; draft = next;
      if (previous === next) return;
      if (previous && previous.file !== next?.file) update(previous.file);
      if (next) update(next.file, true);
      if (!next) view.clearSelectedLines({ notify: false });
    },
    setFolded(folded: ReadonlySet<number>) {
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index];
        if (item.collapsed === folded.has(index)) continue;
        items[index] = { ...item, collapsed: folded.has(index), version: Number(item.version) + 1 };
        if (draft?.file === index) comments.prepare();
        view.updateItem(items[index]);
      }
    },
    scrollToFile(index: number) {
      view.scrollTo({ type: "item", id: String(index), align: "start" });
    },
    setLayout(layout: "split" | "stacked") {
      const diffStyle = layout === "stacked" ? "unified" : "split";
      if (options.diffStyle === diffStyle) return;
      comments.prepare();
      view.setOptions({ ...options, diffStyle });
      options.diffStyle = diffStyle;
    },
    setThemeType(themeType: "light" | "dark") {
      comments.prepare();
      view.setOptions({ ...options, themeType });
      options.themeType = themeType;
    },
    debug: { view, items, options },
  };
}
