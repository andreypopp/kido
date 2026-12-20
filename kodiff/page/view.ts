import {
  CodeView, VirtualizedFileDiff, i18n, parsePatchFiles, registerCustomCSSVariableTheme, setLanguageOverride, getFiletypeFromFileName,
  type CodeViewDiffItem, type CodeViewOptions, type SelectedLineRange, type FileDiff,
} from "@pierre/diffs";
import { WorkerPoolManager } from "@pierre/diffs/worker";
import { prepareFileTreeInput } from "@pierre/trees";
import { bundledLanguages } from "./langs.ts";
import { makeFiles, selectionRegions, line } from "./files.ts";
import { excerpt } from "./excerpt.ts";
import { initial, cutRange, type Review, type Comment, type Place, type Region } from "../review.ts";
import { createComments, type Draft, type CommentActions } from "./comments.ts";
import { textButton } from "./slotted.ts";
import type { Contents, Source } from "../records.ts";
import { first, normalize, move, same, cursorFile, type Cursor, type Context, type Motion } from "./rows.ts";
import { draftLocation } from "./keys.ts";
import { createFind } from "./find.ts";

type Annotation = { content:
  | { type: "notice"; text: string }
  | { type: "comment"; comment: Comment }
  | { type: "composer"; draft: Draft; missing: boolean }
};

export function createView(
  host: HTMLElement, head: HTMLElement, patch: string, source: Source, themeType: "light" | "dark",
  metrics: { px: number; line: number; header: number; control: number; row: number },
  onFold: (index: number, folded: boolean) => void, onFileInView: (index: number) => void,
  onRowClick: (cursor: Cursor) => void, actions: CommentActions,
  onPath?: (entry: number, line: number | undefined, anchor: DOMRect) => void,
) {
  const comments = createComments(actions);
  let wrap = true;
  const horizontal = document.createElement("div");
  horizontal.id = "horizontal-scroll";
  horizontal.tabIndex = -1;
  horizontal.hidden = true;
  horizontal.setAttribute("aria-hidden", "true");
  const extent = document.createElement("div");
  horizontal.append(extent);
  host.after(horizontal);
  function updateOffset() { host.style.setProperty("--kodiff-offset", `${horizontal.scrollLeft}px`); }
  horizontal.addEventListener("scroll", updateOffset);
  const measured = new Set<string>();
  let measurementQueued = false;
  let textExtent = 0;
  let columnWidth = Infinity;
  const measure = document.createElement("span");
  measure.style.cssText = "position:fixed;visibility:hidden;width:max-content;white-space:pre;tab-size:2;font:var(--ko-font-size)/var(--lh-code) var(--code);pointer-events:none";
  document.body.append(measure);
  function measureColumns(reset = false) {
    horizontal.style.left = `${host.offsetLeft}px`;
    if (wrap) return;
    if (reset) { textExtent = 0; columnWidth = Infinity; }
    const texts = reset ? [...measured] : [];
    for (const item of view.getRenderedItems()) for (const line of item.element.shadowRoot?.querySelectorAll<HTMLElement>("[data-line]") ?? []) {
      if (!line.clientWidth) continue;
      const text = line.textContent ?? "";
      if (!measured.has(text)) {
        measured.add(text);
        texts.push(text);
      }
      const style = getComputedStyle(line);
      columnWidth = Math.min(columnWidth, line.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
    }
    if (texts.length) {
      measure.textContent = texts.join("\n");
      textExtent = Math.max(textExtent, measure.getBoundingClientRect().width);
    }
    extent.style.width = `${host.clientWidth + Math.max(0, textExtent - columnWidth)}px`;
  }
  let review = initial;
  let draft: Draft | undefined;
  let pendingComposer: { draft: Draft; scrollTop: number } | undefined;
  const loaded = new Map<number, Contents>();
  const loading = new Map<number, Promise<Contents>>();
  let display: "full" | "comments" = "full";
  let fullFolded: ReadonlySet<number> = new Set();
  const excerpts = new Map<number, ReturnType<typeof makeFiles>[number]>();
  function loadContents(index: number): Promise<Contents> {
    const ready = loaded.get(index);
    if (ready) return Promise.resolve(ready);
    let pending = loading.get(index);
    if (!pending) {
      pending = fetch(`/file?entry=${files[index].entry}`).then(async response => {
        if (!response.ok) throw Error(`kodiff: no contents for entry ${index}`);
        const contents: Contents = await response.json(); loaded.set(index, contents); regions.delete(index); return contents;
      });
      loading.set(index, pending);
    }
    return pending;
  }
  // @pierre/diffs renderers/DiffHunksRenderer.js sets allRowsChanged for tokens; components/FileDiff.js
  // replaces the rows, but managers/InteractionManager.js keeps the detached hovered row.
  // Restore hover once after the render batch, and pressed controls without another pointer move.
  let pointer: { x: number; y: number } | undefined;
  let replayPending = false;
  const controls = 'button,input,label,a,[role="button"],[data-utility-button],[data-separator],.fh,.comment-band';
  let pressedControl: { element: HTMLElement; bounds: DOMRect } | undefined;
  function pointedElement() {
    if (!pointer) return;
    let element = document.elementFromPoint(pointer.x, pointer.y);
    while (element?.shadowRoot) {
      const inner = element.shadowRoot.elementFromPoint(pointer.x, pointer.y);
      if (!inner || inner === element) break;
      element = inner;
    }
    return element;
  }
  host.addEventListener("pointermove", event => {
    if (event.isTrusted && event.pointerType === "mouse") pointer = { x: event.clientX, y: event.clientY };
  }, { capture: true });
  host.addEventListener("pointerleave", () => { pointer = undefined; });
  host.addEventListener("pointerdown", event => {
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    const element = event.composedPath().find((node): node is HTMLElement => node instanceof HTMLElement && node.matches(controls));
    pressedControl = element ? { element, bounds: element.getBoundingClientRect() } : undefined;
  }, { capture: true });
  host.addEventListener("pointerup", event => {
    const pressed = pressedControl; pressedControl = undefined;
    const target = pointedElement()?.closest<HTMLElement>(controls);
    if (pressed && !pressed.element.isConnected && target
      && target.tagName === pressed.element.tagName && target.getAttribute("aria-label") === pressed.element.getAttribute("aria-label")
      && event.clientX >= pressed.bounds.left && event.clientX <= pressed.bounds.right
      && event.clientY >= pressed.bounds.top && event.clientY <= pressed.bounds.bottom) target.click();
  }, { capture: true });
  host.addEventListener("pointercancel", () => { pressedControl = undefined; });
  const instances = new Map<number, FileDiff<Annotation, undefined>>();
  let cursor: Cursor;
  const gapAnchors = new Map<number, { selected: Extract<Cursor, { type: "line" }>; follow: Extract<Cursor, { type: "line" }>; y: number; queued: boolean }>();
  const regions = new Map<number, Region[]>();
  const context: Context = {
    get display() { return display; },
    files: [], folded: new Set(), comments: [], layout: "split",
    regions(file) {
      let cached = regions.get(file);
      if (!cached) {
        cached = selectionRegions(excerpts.get(file) ?? files[file], context.layout, display === "full" ? loaded.get(file) : undefined);
        if (display === "comments") cached = cached.filter(region => region.type === "hunk");
        if (display === "full" && !loaded.has(file) && files[file].hunks.length
          && (metadata[file].type === "change" || metadata[file].type === "rename-changed")) cached.push({ type: "gap", rows: [] });
        regions.set(file, cached);
      }
      return cached;
    },
    shown(file, side, line) {
      const instance = instances.get(file);
      if (display === "full" && instance && loaded.has(file)) {
        return !instance.isLineInCollapsedContext(line, side === "old" ? "deletions" : "additions");
      }
      return (excerpts.get(file) ?? files[file]).hunks.some(hunk => {
        const start = side === "old" ? hunk.deletionStart : hunk.additionStart;
        return line >= start && line < start + (side === "old" ? hunk.deletionCount : hunk.additionCount);
      });
    },
  };
  i18n.set({ messages: {
    unmodifiedLines: `{count, plural, one {# unchanged line} other {# unchanged lines}}${source.type === "git" ? " · Show" : ""}`,
    unknownUnmodifiedLines: `Unchanged lines below${source.type === "git" ? " · Show" : ""}`,
  } });
  registerCustomCSSVariableTheme("kodiff", {});
  let metadata = parsePatchFiles(patch, { throwOnError: true, disableLineMatching: true }).flatMap(patch => patch.files)
    .map(file => file.unifiedLineCount <= 20_000 && getFiletypeFromFileName(file.name) in bundledLanguages
      ? file : setLanguageOverride(file, "text"));
  const parsedFiles = makeFiles(metadata, source.type === "git" ? source.entries : undefined, patch);
  const indices = new Map<string, number>();
  for (const file of parsedFiles) {
    let path = file.path;
    let occurrence = 1;
    while (indices.has(path)) path = `${file.path} (${++occurrence})`;
    indices.set(path, file.index);
  }
  const treeInput = prepareFileTreeInput([...indices.keys()], { flattenEmptyDirectories: true });
  const files = treeInput.paths.map((path, ordered) => {
    const index = indices.get(path);
    if (index === undefined) throw Error(`Missing tree file: ${path}`);
    return { ...parsedFiles[index], index: ordered };
  });
  metadata = files.map(file => metadata[file.entry]);
  context.files = files;
  cursor = first(context);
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
  function fileCommentOpen(file: number) {
    const location = draft ? draftLocation(draft, review.comments) : undefined;
    return location?.file === file && location.place.type === "file";
  }
  function itemMetrics(value: typeof metrics) {
    return { lineHeight: value.line, diffHeaderHeight: value.header, hunkSeparatorHeight: value.control, spacing: 0, paddingBottom: 0 };
  }
  let headItem: CodeViewDiffItem<Annotation> | undefined;
  let headerFocus: { control: HTMLElement; file: string; selector: string } | undefined;
  for (const event of ["keydown", "pointerdown", "wheel"]) document.addEventListener(event, () => {
    if (headerFocus && !headerFocus.control.isConnected) headerFocus = undefined;
  }, { capture: true });
  host.addEventListener("scroll", () => { headerFocus = undefined; });
  function renderHeaderRow(item: CodeViewDiffItem<Annotation>) {
    const hidden = item.id === headItem?.id || item.id === String(context.files[0]?.index);
    const row = hidden ? document.createElement("div") : renderHeader(item);
    row.classList.add("file-header-row");
    row.toggleAttribute("data-kodiff-file-line", !hidden);
    return row;
  }
  function renderHeader(item: CodeViewDiffItem<Annotation>) {
    const file = files[Number(item.id)];
    const header = document.createElement("div");
    header.className = "fh";
    header.onclick = event => {
      if (!(event.target instanceof HTMLElement) || !event.target.closest("button,input,label")) {
        onRowClick({ type: "header", file: file.index });
      }
    };
    header.dataset.file = item.id;
    const fold = document.createElement("button");
    fold.className = "fold";

    fold.setAttribute("aria-label", item.collapsed ? "Unfold file" : "Fold file");
    fold.setAttribute("aria-expanded", String(!item.collapsed));
    fold.onclick = () => onFold(Number(item.id), !item.collapsed);
    const status = document.createElement("span");
    status.className = `status ${file.status}`;
    status.textContent = file.status;
    const path = document.createElement("span");
    path.className = "path";
    if (onPath) {
      path.classList.add("path-link");
      let press: { x: number; y: number } | undefined;
      path.onmousedown = event => { press = event.button === 0 ? { x: event.clientX, y: event.clientY } : undefined; };
      path.onclick = event => {
        const start = press; press = undefined;
        if (!start || Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 3 || document.getSelection()?.isCollapsed === false) return;
        event.stopPropagation();
        const selected = cursor;
        const line = selected.type !== "line" || selected.file !== file.index ? undefined : selected.side === "new" ? selected.line
          : selectionRegions(file, "split", loaded.get(file.index)).flatMap(region => region.rows).find(row => row.old === selected.line)?.new;
        onPath(file.entry, line, path.getBoundingClientRect());
      };
    }
    path.title = file.status === "R" ? `${file.oldPath} → ${file.path}` : file.path;
    const pathText = document.createElement("bdi");
    pathText.dir = "ltr";
    if (file.status === "R") pathText.append(`${file.oldPath} → `);
    const slash = file.path.lastIndexOf("/") + 1;
    const dir = document.createElement("span");
    dir.className = "dir";
    dir.textContent = file.path.slice(0, slash);
    const name = document.createElement("b");
    name.textContent = file.path.slice(slash);
    pathText.append(dir, name);
    path.append(pathText);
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
    const viewed = document.createElement("label");
    const box = document.createElement("input");
    viewed.className = "viewed";
    box.type = "checkbox";
    box.className = "ko-checkbox";
    box.checked = review.viewed.includes(file.index);
    box.onchange = () => actions.viewed(file.index, box.checked);
    viewed.append(box, "Viewed");
    const comment = textButton("rest", "Comment on file");
    comment.classList.add("comment");
    comment.onclick = () => actions.start(file.index, { type: "file" });
    comment.setAttribute("aria-pressed", String(fileCommentOpen(file.index)));
    const bubble = document.createElement("span");
    bubble.className = "bubble";
    comment.append(bubble);
    const count = review.comments.filter(comment => comment.file === file.index).length;
    const countLabel = document.createElement("span");
    countLabel.className = "ko-count";
    countLabel.textContent = count ? String(count) : "";
    comment.append(countLabel);
    header.append(viewed, comment);
    if (item.collapsed) {
      const info = document.createElement("span");
      info.className = "fold-info";
      info.textContent = file.status === "D" ? `deleted · ${file.deletions} lines · ` : `${file.additions + file.deletions} changed lines · `;
      const show = textButton("rest");
      show.classList.add("show");
      show.textContent = "Show";
      show.onclick = () => onFold(Number(item.id), false);
      info.append(show);
      fold.title = info.textContent ?? "";
      header.append(info);
    }

    for (const control of header.querySelectorAll<HTMLElement>("button,input")) {
      control.tabIndex = -1;
      control.onblur = () => queueMicrotask(() => {
        if (control.isConnected && headerFocus?.control === control) headerFocus = undefined;
      });
      control.onfocus = () => {
        headerFocus = { control, file: item.id, selector: control === fold ? ".fold" : control === box ? "input" : control === comment ? ".comment" : ".show" };
      };
    }
    return header;
  }
  const options: CodeViewOptions<Annotation, undefined> = {
    enableLineSelection: true, controlledSelection: true, enableGutterUtility: true,
    onSearchStateChange(state) { find.onSearchStateChange(state); },
    onLineSelectionStart(range, context) { select(range, Number(context.item.id), false); },
    onLineSelectionChange(range, context) { select(range, Number(context.item.id), false); },
    onLineSelectionEnd(range, context) { select(range, Number(context.item.id), true); },
    onGutterUtilityClick(range, context) { select(range, Number(context.item.id), true); },
    theme: "kodiff", themeType, diffStyle: "split", diffIndicators: "classic", overflow: "wrap", stickyHeaders: false,
    parseDiffOptions: { disableLineMatching: true }, searchOptions: { disableShortcuts: true },
    itemMetrics: itemMetrics(metrics),
    layout: { paddingTop: 0, paddingBottom: 0, gap: 0 },
    tokenizeMaxLength: 20_000_000, tokenizeMaxLineLength: 1000, maxLineDiffLength: 1000,
    hunkSeparators: "line-info",
    unsafeCSS: `
:where([data-diff-type="split"]:has([data-deletions]) [data-additions]) [data-column-number],
:where([data-diff-type="split"]:has([data-deletions]) [data-additions]) [data-gutter-buffer][data-line-type]:not([data-gutter-buffer="annotation"]),
[data-kodiff-split-line]{box-shadow:inset var(--line-thin) 0 var(--line-color)}
[data-code]{scrollbar-gutter:auto}
:host{--diffs-scrollbar-gutter-override:0;--diffs-min-number-column-width:calc(var(--gutter) - var(--s-4))}
[data-utility-button] svg{display:none}
[data-utility-button]::after{content:"+"}
[data-utility-button]{width:var(--lh-small)!important;height:var(--lh-small)!important;border-radius:var(--r-1)!important;
background:var(--ko-bg)!important;color:var(--accent)!important;
font:600 var(--ko-font-size)/var(--lh-small) var(--prose)!important}
[data-column-number][data-kodiff-comment],[data-gutter-buffer="annotation"][data-kodiff-band]{box-shadow:inset 2px 0 var(--accent)}
[data-column-number][data-kodiff-draft],[data-gutter-buffer="annotation"][data-kodiff-composer]:not([data-kodiff-band]){box-shadow:inset 2px 0 var(--kodiff-draft-mark)}
[data-gutter-buffer="annotation"][data-kodiff-comment]{background:var(--ko-bg)!important}

[data-kodiff-draft],[data-kodiff-range]{background-color:color-mix(in srgb,var(--accent) 14%,var(--ko-bg))!important}
[data-kodiff-cursor="line"]{
background-image:linear-gradient(var(--kodiff-cursor),var(--kodiff-cursor)),linear-gradient(var(--kodiff-cursor),var(--kodiff-cursor));
background-size:100% 1px;background-position:top,bottom;background-repeat:no-repeat}
[data-line-annotation][data-kodiff-cursor="comment"]{position:relative;z-index:4}
[data-line-annotation][data-kodiff-cursor="comment"]::after{content:"";position:absolute;z-index:3;
inset:0 0 0 calc(-1 * var(--kodiff-band-gutter));box-shadow:inset 0 1px var(--kodiff-cursor),inset 0 -1px var(--kodiff-cursor);pointer-events:none}
[data-column-number][data-kodiff-cursor="line"]:not([data-kodiff-comment],[data-kodiff-draft]){box-shadow:inset 2px 0 var(--kodiff-cursor)}
:host([data-kodiff-keyboard]) [data-utility-button],:host(:has(.composer)) [data-utility-button]{display:none!important}
:host([data-kodiff-rename]) [data-content]{grid-column:1 / -1!important;width:100%}
:host([data-kodiff-rename]) [data-line-annotation]{grid-column:1 / -1!important;width:100%}
:host([data-kodiff-rename]) [data-gutter]{display:none}
[data-column-number][data-kodiff-cursor="line"],[data-kodiff-cursor="line"] [data-line-number-content]{color:var(--ko-fg)!important;font-weight:600!important}
[data-kodiff-cursor="gap"] [data-separator-wrapper]::after{content:"";position:absolute;inset:0;z-index:3;
box-shadow:inset 0 1px var(--kodiff-cursor),inset 0 -1px var(--kodiff-cursor);pointer-events:none}
[data-separator]{font:var(--fs-small)/var(--h-control) var(--prose)!important;height:var(--h-control)!important;background:var(--ko-bg);border:0;color:var(--faint-text)}
[data-separator-wrapper],[data-separator-content]{background:var(--ko-bg)!important}
[data-expand-button]{display:none!important}
[data-deletions] [data-gutter] [data-separator-wrapper],[data-unified] [data-gutter] [data-separator-wrapper]{
display:flex!important;justify-content:flex-start;width:100cqi;padding-inline-start:calc(var(--gutter) + var(--indent))}
[data-separator-content]{justify-content:flex-start!important;padding-inline-start:0}
[data-separator="line-info"] [data-separator-content]{color:var(--faint-text)}
[data-deletions] [data-gutter] [data-separator="metadata"] [data-separator-wrapper],
[data-unified] [data-gutter] [data-separator="metadata"] [data-separator-wrapper],
[data-diff-type="single"] [data-gutter] [data-separator="metadata"] [data-separator-wrapper],
[data-diff-type="split"]:not(:has([data-deletions])) [data-gutter] [data-separator="metadata"] [data-separator-wrapper]{
display:flex!important;justify-content:flex-start!important;inset-inline:0 auto!important;padding-inline:round(calc(var(--px) * 10),1px);width:100cqi;color:var(--secondary);gap:round(calc(var(--px) * 8),1px);font-family:var(--code)}
[data-separator="metadata"] [data-separator-wrapper]::after{content:attr(data-kodiff-context);color:var(--faint-text)}
[data-deletions] [data-gutter]{z-index:4}
[data-indicators]{--diffs-gap-style:0}
[data-column-number]{color:var(--secondary)!important;font-weight:400!important}
[data-line-number-content]{font-weight:400}
[data-line]{overflow-wrap:anywhere;padding-inline-start:var(--indent)!important}
[data-indicators="classic"] [data-line]::before{left:var(--s-3)}
[data-indicators="classic"] [data-line][data-line-type="change-deletion"]::before{content:"−"}
[data-content-buffer],[data-gutter-buffer]:not([data-gutter-buffer="annotation"]){background:var(--ko-bg)}
[data-line-type="change-addition"]{--diffs-computed-diff-line-bg:var(--addbg)!important}
[data-line-type="change-deletion"]{--diffs-computed-diff-line-bg:var(--delbg)!important}
[data-column-number],[data-gutter-buffer]{padding-inline:0 var(--s-4)!important;font-size:var(--fs-small)!important;line-height:var(--lh-code)!important}

[data-separator-first]{border-top-color:transparent}
[data-additions] [data-gutter]{border-left-color:transparent}
[data-kodiff-cursor="line"][data-kodiff-composer-line]{--kodiff-cursor:var(--kodiff-draft-mark);background-size:100% 1px,0 0}
[data-selected-line]{--diffs-computed-selected-line-bg:var(--diffs-computed-diff-line-bg)!important}
[data-line-annotation][data-selected-line],[data-gutter-buffer][data-selected-line]{background-color:var(--ko-bg)!important}
${source.type === "stdin" ? "[data-separator-content]{pointer-events:none;cursor:default!important}" : ""}
`,
    ...(source.type === "git" ? { async loadDiffFiles(fileDiff) {
      const index = metadata.indexOf(fileDiff);
      if (display === "comments") throw Error("No expansion in comments mode");
      if (files[index]?.body.type !== "text") throw Error("No text contents for this file");
      const contents = await loadContents(index);
      return { oldFile: { name: fileDiff.prevName ?? fileDiff.name, contents: contents.old ?? "" },
        newFile: { name: fileDiff.name, contents: contents.new ?? "" } };
    } } : {}),
    renderCustomHeader(_diff, { item }) {
      return renderHeaderRow(items[Number(item.id)]);
    },
    renderAnnotation(annotation) {
      const data = annotation.metadata.content;
      switch (data.type) {
        case "notice": {
          const element = document.createElement("div");
          element.textContent = data.text; element.className = "notice";
          return element;
        }
        case "comment": {
          const band = comments.comment(data.comment);
          band.addEventListener("click", () => onRowClick({ type: "comment", id: data.comment.id }));
          return band;
        }
        case "composer": return comments.composer(data.draft, draftLocation(data.draft, review.comments).place, data.missing);
        default: { const unreachable: never = data; return unreachable; }
      }
    },
    onPostRender(node, instance, phase, itemContext) {
      const file = Number(itemContext.item.id);
      if ("isLineInCollapsedContext" in instance) instances.set(file, instance);
      if (phase === "unmount") {
        gapAnchors.delete(file);
        if (headerFocus?.file === String(file)) headerFocus = undefined;
        return;
      }
      if (!measurementQueued) {
        measurementQueued = true;
        queueMicrotask(() => { measurementQueued = false; measureColumns(); });
      }
      if (pointer && !replayPending) {
        replayPending = true;
        queueMicrotask(() => {
          replayPending = false;
          if (!pointer) return;
          const target = pointedElement();
          const root = target?.getRootNode();
          if (root instanceof ShadowRoot && root.host.matches("diffs-container") && host.contains(root.host)) {
            target?.dispatchEvent(new PointerEvent("pointermove", {
              bubbles: true, composed: true, pointerType: "mouse", clientX: pointer.x, clientY: pointer.y,
            }));
          }
        });
      }
      const anchor = gapAnchors.get(file);
      if (anchor && !anchor.queued) {
        anchor.queued = true;
        queueMicrotask(() => {
          if (gapAnchors.get(file) !== anchor) return;
          const y = cursorElements(anchor.selected)[0]?.getBoundingClientRect().top;
          if (y !== undefined && Math.abs(y - anchor.y) >= 1) {
            view.scrollTo({ type: "line", id: String(file), lineNumber: anchor.selected.line,
              side: anchor.selected.side === "old" ? "deletions" : "additions", align: "start",
              offset: anchor.y - host.getBoundingClientRect().top });
            view.render(true);
          }
          if (instance instanceof VirtualizedFileDiff && !instance.getDiffForSearch()?.isPartial) {
            gapAnchors.delete(file);
            cursor = context.shown(file, anchor.follow.side, anchor.follow.line) ? anchor.follow : normalize(context, cursor);
            markCursor();
          }
          anchor.queued = false;
        });
      }
      const opening = pendingComposer;
      if (opening && draft === opening.draft && draftLocation(opening.draft, review.comments).file === file) queueMicrotask(() => {
        if (pendingComposer !== opening || draft !== opening.draft) return;
        const bounds = node.querySelector(".composer")?.getBoundingClientRect();
        if (!bounds || bounds.height === 0) {
          view.scrollTo({ type: "item", id: String(file), align: "start" });
          view.render(true);
          return;
        }
        pendingComposer = undefined;
        const viewport = host.getBoundingClientRect();
        const minimum = host.scrollTop + bounds.bottom - viewport.bottom;
        const maximum = host.scrollTop + bounds.top - viewport.top - metrics.header;
        const target = Math.max(0, Math.min(maximum, Math.max(minimum, opening.scrollTop)));
        if (target !== host.scrollTop) { scrollPosition(target); view.render(true); }
      });
      queueHeaderLayout();
      markRows(node, file);
      const header = node.querySelector<HTMLElement>(".fh");
      if (header) {
        queueHeaderLayout(header);
        if (headerFocus && headerFocus.file === header.dataset.file && !headerFocus.control.isConnected) {
          if (document.activeElement === document.body || !document.activeElement?.isConnected) {
            const replacement = header.querySelector<HTMLElement>(headerFocus.selector);
            headerFocus = undefined;
            replacement?.focus({ preventScroll: true });
          } else headerFocus = undefined;
        }
      }
      if (display === "comments") for (const wrapper of node.shadowRoot?.querySelectorAll<HTMLElement>('[data-separator="metadata"] [data-separator-wrapper]') ?? []) {
        wrapper.dataset.kodiffContext = excerpts.get(file)?.hunks.find(hunk => hunk.hunkSpecs === wrapper.textContent)?.hunkContext ?? "";
      }
      const value = mounted(file)?.instance.getLineCutsForSearch();
      if (value) find.onPostRender(file, value);
      for (const button of node.shadowRoot?.querySelectorAll<HTMLElement>("button,[tabindex]") ?? []) button.tabIndex = -1;
      if (cursorFile(context, cursor) === file && mounted(file)) {
        const next = normalize(context, cursor);
        if (next !== cursor) { cursor = next; synchronizeRange(); }
        markCursor(file);
      }
      node.toggleAttribute("data-kodiff-keyboard", keyboard);
      node.toggleAttribute("data-kodiff-rename", files[file].body.type === "rename_only");
      window.dispatchEvent(new Event("kodiff-render"));
    },
    onItemCollapsedChange(_item, next) {
      if (next.type !== "diff") return;
      items[Number(next.id)] = next;
      onFold(Number(next.id), next.collapsed ?? false);
    },
  };
  const pool = new WorkerPoolManager({
    workerFactory: () => new Worker(new URL("./worker.js", location.href), { type: "module" }),
  }, { preferredHighlighter: "shiki-js", theme: options.theme,
    tokenizeMaxLineLength: options.tokenizeMaxLineLength, maxLineDiffLength: options.maxLineDiffLength });
  const view = new CodeView<Annotation>(options, pool);
  const find = createFind(host, { code: view, context, options, lineNodes, lineText, cursorElements, onFold, setCursor,
    composing: () => draft !== undefined,
    revealRange(line, range) {
      if (wrap) return;
      measureColumns();
      updateOffset();
      const match = range.getBoundingClientRect(), bounds = line.getBoundingClientRect(), style = getComputedStyle(line);
      const left = bounds.left + parseFloat(style.paddingLeft), right = bounds.right - parseFloat(style.paddingRight);
      const delta = match.width > right - left || match.left < left ? match.left - left : Math.max(0, match.right - right);
      horizontal.scrollLeft += delta;
      updateOffset();
    },
  });
  if (Reflect.get(window, "ko")) Object.assign(window, { __koFind: find.__koFind, __koFindCancel: find.__koFindCancel });
  function select(range: SelectedLineRange | null, file: number, open: boolean) {
    if (!range) return;
    const side = range.side === "deletions" ? "old" : "new";
    cursor = { type: "line", file, side, line: range.end, ...(range.start !== range.end ? { anchor: range.start } : {}) };
    markCursor();
    const focusSide = (range.endSide ?? range.side) === "deletions" ? "old" : "new";
    const mounted = view.getRenderedItems().find(item => Number(item.id) === file);
    const instance = mounted?.type === "diff" ? mounted.instance : undefined;
    const place = cutRange(context.regions(file), { side, line: range.start }, { side: focusSide, line: range.end },
      point => !instance?.isLineInCollapsedContext(point.line, point.side === "old" ? "deletions" : "additions"));
    if (!place || place.type !== "lines") return;
    view.setSelectedLines({ id: String(file), range: {
      start: place.first, end: place.last, side: place.side === "old" ? "deletions" : "additions",
    } }, { notify: false });
    if (open) actions.start(file, place);
  }
  function update(index: number, open = false) {
    const location = draft ? draftLocation(draft, review.comments) : undefined;
    if (location?.file === index) comments.prepare(open);
    const item = items[index];
    const annotations = (item.annotations ?? []).filter(annotation => annotation.metadata.content.type === "notice");
    function append(place: Place, content: Annotation["content"]) {
      const side = place.type === "lines" ? place.side === "old" ? "deletions" : "additions"
        : files[index].status === "D" ? "deletions" : "additions";
      annotations.push({ side, lineNumber: place.type === "lines" ? place.last : 0, metadata: { content } });
    }
    const target = draft?.target;
    for (const comment of review.comments) {
      if (comment.file === index && !(target?.type === "edit" && target.id === comment.id)) {
        append(comment.place, { type: "comment", comment });
      }
    }
    if (draft && location?.file === index) {
      const missing = target?.type === "edit" && !review.comments.some(comment => comment.id === target.id);
      append(location.place, { type: "composer", draft, missing });
    }
    items[index] = { ...item, annotations, version: Number(item.version) + 1 };
    if (display === "full" || excerpts.has(index)) view.updateItem(items[index]);
    if (headItem?.id === item.id) synchronizeSelection();
  }
  function markRows(node: HTMLElement, index: number) {
    const root = node.shadowRoot;
    if (!root) return;
    for (const marked of root.querySelectorAll<HTMLElement>("[data-kodiff-comment],[data-kodiff-draft],[data-kodiff-band],[data-kodiff-composer],[data-kodiff-composer-line],[data-kodiff-split-line]")) {
      delete marked.dataset.kodiffComment; delete marked.dataset.kodiffDraft; delete marked.dataset.kodiffBand; delete marked.dataset.kodiffComposer; delete marked.dataset.kodiffComposerLine; delete marked.dataset.kodiffSplitLine;
    }
    const notes = review.comments.filter(comment => comment.file === index);
    const location = draft ? draftLocation(draft, review.comments) : undefined;
    const place = location?.file === index ? location.place : undefined;
    if (!notes.length && !place) return;
    const ranges = notes.flatMap(comment => comment.place.type === "lines" ? [comment.place] : []);
    const additions = root.querySelector("[data-additions]");
    const additionsContent = additions?.querySelector("[data-content]")?.children;
    const additionsGutter = additions?.querySelector("[data-gutter]")?.children;
    const annotationGutters = new Map<string, HTMLElement>();
    for (const [row, content] of [...additionsContent ?? []].entries()) {
      const key = content.getAttribute("data-line-annotation"), gutter = additionsGutter?.[row];
      if (key !== null && gutter instanceof HTMLElement) annotationGutters.set(key, gutter);
    }
    const oldByNew = new Map<number, number>();
    if (options.diffStyle !== "split" && (ranges.some(place => place.side === "old") || place?.type === "lines" && place.side === "old")) {
      for (const region of context.regions(index)) for (const row of region.rows) {
        if (row.old !== undefined && row.new !== undefined) oldByNew.set(row.new, row.old);
      }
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
          if (elements.some(element => element.matches(".comment-band,.composer") || element.querySelector(".comment-band,.composer"))) {
            gutter.dataset.kodiffComment = "";
          }
          if (options.diffStyle === "split" && column.hasAttribute("data-deletions") && elements.some(element => {
            const band = element.matches(".comment-band") ? element : element.querySelector(".comment-band");
            const note = notes.find(note => note.id === (band instanceof HTMLElement ? band.dataset.commentId : undefined));
            return note?.place.type === "lines" || (element.matches(".composer") || element.querySelector(".composer")) && place?.type === "lines";
          })) {
            const otherGutter = annotationGutters.get(content.getAttribute("data-line-annotation") ?? "");
            if (otherGutter) otherGutter.dataset.kodiffSplitLine = "";
          }
          if (elements.some(element => element.matches(".comment-band") || element.querySelector(".comment-band"))) gutter.dataset.kodiffBand = "";
          if (elements.some(element => element.matches(".composer") || element.querySelector(".composer"))) {
            gutter.dataset.kodiffComposer = "";
            const previousGutter = gutters[row - 1], previousContent = contents[row - 1];
            if (previousGutter instanceof HTMLElement) previousGutter.dataset.kodiffComposerLine = "";
            if (previousContent instanceof HTMLElement) previousContent.dataset.kodiffComposerLine = "";
          }
        }
      }
    }
  }
  const marked: { element: HTMLElement; type: "cursor" | "range" }[] = [];
  let keyboard = true;
  function mounted(file: number) { return view.getRenderedItems().find(item => Number(item.id) === file); }
  function lineNodes(selected: Extract<Cursor, { type: "line" }>) {
    const root = mounted(selected.file)?.element.shadowRoot;
    if (!root) return [];
    let line = selected.line;
    let side = selected.side;
    const split = root.querySelector(`[data-code][data-${side === "old" ? "deletions" : "additions"}]`);
    const column = split ?? root.querySelector("[data-code][data-unified]");
    if (!column) return [];
    if (!split && side === "old"
      && !column.querySelector(`[data-line="${line}"][data-line-type="change-deletion"]`)) {
      const pair = context.regions(selected.file).flatMap(region => region.rows).find(row => row.old === selected.line);
      if (pair?.new === undefined) return [];
      line = pair.new;
      side = "new";
    }
    const type = !split ? side === "old" ? '[data-line-type="change-deletion"]' : ':not([data-line-type="change-deletion"])' : "";
    return [column.querySelector(`[data-column-number="${line}"]${type}`), column.querySelector(`[data-line="${line}"]${type}`)]
      .filter((element): element is HTMLElement => element instanceof HTMLElement);
  }
  function cursorElements(selected: Cursor): HTMLElement[] {
    const file = cursorFile(context, selected);
    switch (selected.type) {
      case "line": return lineNodes(selected);
      case "header": {
        const element = headItem?.id === String(file) ? head.querySelector<HTMLElement>(".fh")
          : mounted(file)?.element.querySelector<HTMLElement>(`.fh[data-file="${file}"]`);
        return element ? [element] : [];
      }
      case "gap": return [...mounted(file)?.element.shadowRoot
        ?.querySelectorAll<HTMLElement>(`[data-separator][data-expand-index="${selected.before}"]`) ?? []];
      case "comment": return [...host.querySelectorAll<HTMLElement>(".comment-band")].filter(band => band.dataset.commentId === selected.id);
    }
  }
  function lineText(selected: Extract<Cursor, { type: "line" }>) {
    const value = line(files[selected.file], selected.side, selected.line, loaded.get(selected.file));
    return { text: value?.text ?? "", kind: value?.mark === "+" ? "added" : value?.mark === "-" ? "deleted" : "unchanged" };
  }
  let stable: { anchor: ReturnType<typeof captureAnchor>; width: number; height: number } = { anchor: undefined, width: host.clientWidth, height: host.clientHeight };
  let resizeAnchor: ReturnType<typeof captureAnchor>;
  let restoring = false;
  function markCursor(file = cursorFile(context, cursor)) {
    if (!restoring && host.clientWidth === stable.width && host.clientHeight === stable.height) stable.anchor = captureAnchor(cursor);
    if (file !== cursorFile(context, cursor)) return;
    for (const { element, type } of marked) {
      if (type === "cursor") delete element.dataset.kodiffCursor;
      else delete element.dataset.kodiffRange;
    }
    marked.length = 0;
    const selected = cursor;
    let elements = cursorElements(selected);
    if (selected.type === "comment") {
      let band: HTMLElement | undefined = elements[0];
      while (band && !band.assignedSlot) band = band.parentElement ?? undefined;
      const outer = band?.assignedSlot?.closest("[data-line-annotation]");
      if (outer instanceof HTMLElement) {
        const index = [...outer.parentElement?.children ?? []].indexOf(outer);
        const gutter = outer.closest("[data-code]")?.querySelector("[data-gutter]")?.children[index];
        if (gutter instanceof HTMLElement) {
          outer.style.setProperty("--kodiff-band-gutter", `${gutter.getBoundingClientRect().width}px`);
          elements = [outer];
        }
      }
    }
    for (const element of elements) {
      element.dataset.kodiffCursor = selected.type;
      marked.push({ element, type: "cursor" });
    }
    if (selected.type === "line" && selected.anchor !== undefined) {
      const low = Math.min(selected.anchor, selected.line), high = Math.max(selected.anchor, selected.line);
      for (let line = low; line <= high; line++) for (const element of lineNodes({ ...selected, line })) {
        element.dataset.kodiffRange = "";
        marked.push({ element, type: "range" });
      }
    }
    let speech = "";
    switch (selected.type) {
      case "header": speech = `${files[selected.file].path}, file header`; break;
      case "gap": speech = `${files[selected.file].path}, unchanged lines`; break;
      case "comment": {
        const comment = review.comments.find(comment => comment.id === selected.id);
        if (comment) {
          const place = comment.place.type === "file" ? "comment on file"
            : `comment on lines ${comment.place.first} to ${comment.place.last}`;
          speech = `${place}, ${comment.text}${comment.sent ? ", sent" : ""}`;
        }
        break;
      }
      case "line": {
        const { text, kind } = lineText(selected);
        speech = `${selected.side}, ${selected.line}, ${kind}, ${text.trimEnd()}`;
        break;
      }
      default: { const unreachable: never = selected; return unreachable; }
    }
    const active = document.getElementById("cursor-description");
    if (active) active.textContent = speech;
  }
  function synchronizeRange() {
    const selected = cursor;
    const side: "deletions" | "additions" = selected.type === "line" && selected.side === "old" ? "deletions" : "additions";
    const selection = selected.type === "line" && selected.anchor !== undefined ? {
      id: String(selected.file), range: { start: selected.anchor, end: selected.line, side },
    } : null;
    view.setSelectedLines(selection, { notify: false, activeLineSide: side });
  }
  const headerLayouts = new Set<HTMLElement>();
  let headerLayoutQueued = false;
  function queueHeaderLayout(header?: HTMLElement) {
    if (header) headerLayouts.add(header);
    if (headerLayoutQueued) return;
    headerLayoutQueued = true;
    queueMicrotask(() => {
      synchronizeSelection();
      layoutHeaders([...headerLayouts].filter(header => header.isConnected));
      headerLayouts.clear();
      headerLayoutQueued = false;
    });
  }
  function layoutHeaders(headers: HTMLElement[]) {
    const placements = headers.flatMap(header => {
      const info = header.querySelector<HTMLElement>(".fold-info");
      const button = header.querySelector<HTMLElement>(".comment");
      if (!info || !button) return [];
      const style = getComputedStyle(header);
      const left = button.offsetLeft + button.offsetWidth + parseFloat(style.columnGap);
      const available = header.clientWidth - parseFloat(style.paddingRight) - left;
      return [{ info, left, visible: info.scrollWidth <= available }];
    });
    for (const { info, left, visible } of placements) {
      info.style.left = `${left}px`;
      info.style.visibility = visible ? "visible" : "hidden";
    }
  }
  new ResizeObserver(() => layoutHeaders([...host.querySelectorAll<HTMLElement>(".fh")])).observe(host);
  function scrollCursor(selected: Cursor, behavior: "keyboard" | "target") {
    const file = cursorFile(context, selected);
    const margin = behavior === "keyboard" ? 4 * metrics.line : 0;
    const adjust = () => {
      const viewport = host.getBoundingClientRect();
      const item = selected.type === "header" ? view.getScrollTargetRect({ type: "item", id: String(file) }) : undefined;
      if (selected.type === "header" && (behavior === "target" || headItem?.id === String(file))) return false;
      const bounds = item
        ? [{ top: viewport.top + item.top - host.scrollTop, bottom: viewport.top + item.top - host.scrollTop + metrics.header }]
        : cursorElements(selected).map(element => element.getBoundingClientRect()).filter(rect => rect.height > 0);
      if (!bounds.length) return false;
      const top = Math.min(...bounds.map(rect => rect.top));
      const bottom = Math.max(...bounds.map(rect => rect.bottom));
      const visibleTop = viewport.top + metrics.header;
      const delta = bottom - top > viewport.bottom - visibleTop - 2 * margin ? top - visibleTop
        : top < visibleTop + margin ? top - visibleTop - margin
        : bottom > viewport.bottom - margin ? bottom - viewport.bottom + margin : 0;
      const target = Math.max(0, Math.min(host.scrollHeight - host.clientHeight, host.scrollTop + delta));
      if (target !== host.scrollTop) { scrollPosition(target); view.render(true); }
      return true;
    };
    if (adjust()) return;
    if (selected.type === "line") {
      view.scrollTo({ type: "line", id: String(file), lineNumber: selected.line,
        side: selected.side === "old" ? "deletions" : "additions", align: "nearest", offset: margin || 3 * metrics.line });
    } else if (selected.type === "header") view.scrollTo({ type: "item", id: String(file), align: "start" });
    else {
      const comment = selected.type === "comment" ? review.comments.find(comment => comment.id === selected.id) : undefined;
      const hunks = context.regions(file).filter(region => region.type === "hunk");
      const gap = selected.type === "gap" ? hunks[selected.before]?.rows[0] ?? hunks.at(-1)?.rows.at(-1) : undefined;
      const line = comment?.place.type === "lines" ? comment.place.last : gap?.new ?? gap?.old;
      if (line === undefined) view.scrollTo({ type: "item", id: String(file), align: "start" });
      else view.scrollTo({ type: "line", id: String(file), lineNumber: line,
        side: comment?.place.type === "lines" && comment.place.side === "old" ? "deletions" : "additions", align: "nearest", offset: margin || 3 * metrics.line });
    }
    view.render(true);
    requestAnimationFrame(() => {
      if (cursor !== selected) return;
      adjust();
      markCursor();
    });
  }
  function setCursor(next: Cursor, scroll: false | "keyboard" | "target" = "target") {
    if (scroll) { gapAnchors.clear(); }
    cursor = next;
    synchronizeRange();
    if (scroll) scrollCursor(next, scroll);
    markCursor();
  }
  function setKeyboard(value: boolean) {
    if (keyboard === value) return;
    keyboard = value;
    for (const item of view.getRenderedItems()) item.element.toggleAttribute("data-kodiff-keyboard", value);
  }
  host.addEventListener("pointermove", event => { if (event.isTrusted) setKeyboard(false); });
  host.addEventListener("pointerdown", () => { gapAnchors.clear(); setKeyboard(false); });
  host.addEventListener("wheel", event => {
    gapAnchors.clear();
    if (wrap || !event.composedPath().some(node => node instanceof HTMLElement && node.hasAttribute("data-line"))) return;
    if (!event.shiftKey && Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
    const delta = event.shiftKey ? event.deltaY || event.deltaX : event.deltaX;
    if (!delta) return;
    horizontal.scrollLeft += delta * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? metrics.line : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? host.clientWidth : 1);
    if (!event.shiftKey) host.scrollTop += event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? metrics.line : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? host.clientHeight : 1);
    event.preventDefault();
  }, { passive: false });
  window.addEventListener("keydown", event => {
    if (event.composedPath().some(node => node === host || node === head)) { gapAnchors.clear(); setKeyboard(true); }
  }, { capture: true });
  function moveCursor(motion: Motion) {
    setKeyboard(true);
    if (motion.type !== "page") {
      setCursor(normalize(context, move(context, cursor, motion)), "keyboard");
      return;
    }
    view.render(true);
    const budget = Math.max(metrics.line, Math.round((host.clientHeight - metrics.header - 3 * metrics.line) / 2));
    const destination = Math.max(0, Math.min(host.scrollHeight - host.clientHeight, host.scrollTop + motion.direction * budget));
    const viewportBefore = host.getBoundingClientRect();
    const delta = destination - host.scrollTop;
    const destinationRow = view.getRenderedItems().flatMap(item => [...item.element.shadowRoot?.querySelectorAll<HTMLElement>("[data-line]") ?? []]
      .map(element => ({ element, file: item.id, bounds: element.getBoundingClientRect() })))
      .filter(row => row.bounds.bottom > viewportBefore.top + metrics.header + 4 * metrics.line + delta)
      .sort((a, b) => a.bounds.top - b.bounds.top)[0];
    const anchor = view.getScrollAnchor(destination);
    if (destinationRow) view.scrollTo({ type: "line", id: destinationRow.file, lineNumber: Number(destinationRow.element.dataset.line),
      side: destinationRow.element.closest("[data-deletions]") || destinationRow.element.dataset.lineType === "change-deletion" ? "deletions" : "additions",
      align: "start", offset: destinationRow.bounds.top - viewportBefore.top - delta });
    else if (anchor?.type === "line") view.scrollTo({ type: "line", id: anchor.id, lineNumber: anchor.lineNumber,
      side: anchor.side, align: "start", offset: anchor.viewportOffset });
    else if (anchor?.type === "item") view.scrollTo({ type: "item", id: anchor.id, align: "start", offset: anchor.viewportOffset });
    else scrollPosition(destination);
    view.render(true);
    const viewport = host.getBoundingClientRect();
    const top = viewport.top + metrics.header + 4 * metrics.line, bottom = viewport.bottom - 4 * metrics.line;
    const visible = view.getRenderedItems().flatMap(item => [
      ...item.element.querySelectorAll<HTMLElement>(".fh,.comment-band"),
      ...item.element.shadowRoot?.querySelectorAll<HTMLElement>("[data-line],[data-separator][data-expand-index]") ?? [],
    ].map(element => {
      const file = Number(item.id);
      const selected: Cursor = element.matches(".fh") ? { type: "header", file }
        : element.matches(".comment-band") ? { type: "comment", id: element.dataset.commentId ?? "" }
        : element.hasAttribute("data-expand-index") ? { type: "gap", file, before: Number(element.dataset.expandIndex) }
        : { type: "line", file, line: Number(element.dataset.line),
          side: element.closest("[data-deletions]") || element.dataset.lineType === "change-deletion" ? "old" : "new" };
      return { selected, bounds: element.getBoundingClientRect() };
    })).filter(row => row.bounds.height > 0 && (row.bounds.top >= top && row.bounds.bottom <= bottom
      || row.bounds.height > bottom - top && row.bounds.bottom > top && row.bounds.top < bottom))
      .sort((a, b) => a.bounds.top - b.bounds.top);
    const row = visible[0];
    if (row) setCursor(same(cursor, row.selected) ? cursor : row.selected, false);
    else markCursor();
  }
  host.addEventListener("click", event => {
    const gap = event.composedPath().find(node => node instanceof HTMLElement && node.hasAttribute("data-expand-index"));
    if (gap instanceof HTMLElement) {
      const item = view.getRenderedItems().find(item => item.element.shadowRoot?.contains(gap));
      if (item && source.type === "git" && display === "full") {
        event.preventDefault(); event.stopImmediatePropagation();
        cursor = { type: "gap", file: Number(item.id), before: Number(gap.dataset.expandIndex) };
        onRowClick(cursor);
        expandGap();
      }
      return;
    }
    const row = event.composedPath().find(node => node instanceof HTMLElement && (node.hasAttribute("data-column-number") || node.hasAttribute("data-line")));
    if (!(row instanceof HTMLElement)) return;
    const mounted = view.getRenderedItems().find(item => item.element.shadowRoot?.contains(row));
    const column = row.closest("[data-code]");
    if (mounted && view.getSelectedLines()?.id !== mounted.id) {
      cursor = { type: "line", file: Number(mounted.id),
        side: column?.hasAttribute("data-deletions") || row.dataset.lineType === "change-deletion" ? "old" : "new",
        line: Number(row.dataset.columnNumber ?? row.dataset.line) };
      markCursor();
    }
  }, { capture: true });
  function expandGap() {
      const selected = cursor;
      if (selected.type !== "gap" || source.type !== "git") return;
      const item = mounted(selected.file);
      if (item?.type !== "diff") return;
      const regions = context.regions(selected.file).filter(region => region.type === "hunk");
      const row = selected.before === 0 ? regions[0]?.rows[0] : regions[selected.before - 1]?.rows.at(-1);
      const side = row?.new !== undefined ? "new" : "old";
      const number = row?.new ?? row?.old;
      const anchor: Extract<Cursor, { type: "line" }> | undefined = number === undefined ? undefined : { type: "line", file: selected.file, side, line: number };
      const y = anchor ? cursorElements(anchor)[0]?.getBoundingClientRect().top : undefined;
      if (anchor && y !== undefined) gapAnchors.set(selected.file, { selected: anchor, y, queued: false,
        follow: { ...anchor, line: anchor.line + (selected.before === 0 ? -1 : 1) } });
      item.instance.expandHunk(selected.before,
        selected.before === 0 ? "down" : selected.before === files[selected.file].hunks.length ? "up" : "both");
      view.render(true);
      markCursor();
  }
  function synchronizeSelection() {
    const top = view.getScrollTop();
    head.toggleAttribute("data-scrolled", top > 0);
    let low = 0, high = context.files.length;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      const rect = view.getScrollTargetRect({ type: "item", id: String(context.files[middle].index) });
      if (rect && rect.top <= top) low = middle;
      else high = middle;
    }
    const file = context.files[low];
    const next = file && items[file.index];
    if (headItem === next) return;
    const previous = headItem;
    headItem = next;
    if (!next) { head.replaceChildren(); return; }
    const header = renderHeader(next);
    const focus = headerFocus?.file === next.id && document.activeElement === headerFocus.control ? headerFocus.selector : undefined;
    head.replaceChildren(header);
    if (focus) header.querySelector<HTMLElement>(focus)?.focus({ preventScroll: true });
    if (previous?.id !== next.id) {
      for (const item of [previous, next]) {
        if (!item) continue;
        const index = Number(item.id);
        const row = mounted(index)?.element.querySelector<HTMLElement>(".file-header-row");
        if (!row) continue;
        const replacement = renderHeaderRow(items[index]);
        row.replaceWith(replacement);
        if (replacement.matches(".fh")) queueHeaderLayout(replacement);
      }
      onFileInView(file.index);
    }
    if (cursor.type === "header") markCursor();
  }
  function rebuild() {
    const selected = cursor;
    const anchor = captureAnchor(selected);
    excerpts.clear(); regions.clear();
    context.folded = display === "full" ? fullFolded : new Set();
    for (const file of files) {
      let fileDiff = metadata[file.index];
      if (display === "comments") {
        if (!review.comments.some(comment => comment.file === file.index)) continue;
        fileDiff = parsePatchFiles(excerpt(file, review.comments, loaded.get(file.index)), { throwOnError: true, disableLineMatching: true }).flatMap(patch => patch.files)[0];
        for (const hunk of fileDiff.hunks) {
          const places = review.comments.filter(comment => comment.file === file.index && comment.place.type === "lines")
            .flatMap(comment => comment.place.type === "lines" && comment.place.first >= (comment.place.side === "old" ? hunk.deletionStart : hunk.additionStart)
              && comment.place.first < (comment.place.side === "old" ? hunk.deletionStart + hunk.deletionCount : hunk.additionStart + hunk.additionCount) ? [comment.place] : []);
          const first = Math.min(...places.map(place => place.first)), last = Math.max(...places.map(place => place.last));
          hunk.hunkSpecs = `@@ ${first === last ? `line ${first}` : `lines ${first}–${last}`}`;
          const place = places[0];
          const original = place && file.hunks.find(hunk => place.first >= (place.side === "old" ? hunk.deletionStart : hunk.additionStart)
            && place.first < (place.side === "old" ? hunk.deletionStart + hunk.deletionCount : hunk.additionStart + hunk.additionCount));
          hunk.hunkContext = original?.hunkContext;
        }
        excerpts.set(file.index, { ...makeFiles([fileDiff])[0], index: file.index });
      }
      items[file.index] = { ...items[file.index], fileDiff, collapsed: display === "full" && context.folded.has(file.index), version: Number(items[file.index].version) + 1 };
    }
    context.files = display === "full" ? files : files.filter(file => excerpts.has(file.index));
    options.hunkSeparators = display === "full" ? "line-info" : "metadata";
    view.setOptions(options);
    view.setItems(items.filter(item => display === "full" || excerpts.has(Number(item.id))));
    synchronizeSelection();
    find.invalidate();
    cursor = normalize(context, selected);
    setCursor(cursor, false);
    preserveCursor(anchor);
  }
  function scrollPosition(position: number) {
    view.scrollTo({ type: "position", position });
  }
  function captureAnchor(selected: Cursor) {
    const cursorY = cursorElements(selected)[0]?.getBoundingClientRect().top;
    const viewport = host.getBoundingClientRect();
    if (cursorY === undefined || cursorY < viewport.top || cursorY >= viewport.bottom) return;
    const file = cursorFile(context, selected);
    let code: Extract<Cursor, { type: "line" }> | undefined;
    if (selected.type === "line") code = selected;
    else if (selected.type === "comment") {
      const comment = review.comments.find(comment => comment.id === selected.id);
      if (comment?.place.type === "lines") code = { type: "line", file, side: comment.place.side, line: comment.place.last };
    } else if (selected.type === "gap") {
      const hunks = context.regions(file).filter(region => region.type === "hunk");
      const row = hunks[selected.before]?.rows[0] ?? hunks.at(-1)?.rows.at(-1);
      const number = row?.new ?? row?.old;
      if (number !== undefined) code = { type: "line", file, side: row?.new !== undefined ? "new" : "old", line: number };
    }
    const node = code ? lineNodes(code).find(node => node.hasAttribute("data-line")) : undefined;
    return node ? { type: "line" as const, file, line: Number(node.dataset.line),
      side: node.closest("[data-deletions]") || node.dataset.lineType === "change-deletion" ? "old" as const : "new" as const,
      y: node.getBoundingClientRect().top, cursorY } : { type: "header" as const, file, cursorY };
  }
  function preserveCursor(anchor: ReturnType<typeof captureAnchor>) {
    view.render(true);
    const currentTop = cursorElements(cursor)[0]?.getBoundingClientRect().top;
    if (!anchor || currentTop !== undefined && Math.abs(currentTop - anchor.cursorY) <= 1) { markCursor(); return; }
    if (anchor.type === "header") view.scrollTo({ type: "item", id: String(anchor.file), align: "start", offset: anchor.cursorY - host.getBoundingClientRect().top });
    else view.scrollTo({ type: "line", id: String(anchor.file), lineNumber: anchor.line,
      side: anchor.side === "old" ? "deletions" : "additions", align: "start",
      offset: anchor.y - host.getBoundingClientRect().top });
    view.render(true);
    const top = cursorElements(cursor)[0]?.getBoundingClientRect().top;
    if (top !== undefined && Math.abs(top - anchor.cursorY) >= 1) {
      if (anchor.type === "line") view.scrollTo({ type: "line", id: String(anchor.file), lineNumber: anchor.line,
        side: anchor.side === "old" ? "deletions" : "additions", align: "start",
        offset: anchor.y - host.getBoundingClientRect().top - (top - anchor.cursorY) });
      else scrollPosition(host.scrollTop + top - anchor.cursorY);
      view.render(true);
    }
    markCursor();
  }
  const baseCSS = options.unsafeCSS ?? "";
  view.setup(host);
  view.setItems(items);
  synchronizeSelection();
  view.subscribeToScroll(() => {
    synchronizeSelection();
    if (!restoring && host.clientWidth === stable.width && host.clientHeight === stable.height) stable.anchor = captureAnchor(cursor);
  });
  new ResizeObserver(() => {
    measureColumns(true);
    if (host.clientWidth !== stable.width || host.clientHeight !== stable.height) {
      const anchor = resizeAnchor ?? stable.anchor;
      restoring = true;
      preserveCursor(anchor);
      resizeAnchor = undefined;
      restoring = false;
      stable = { anchor: captureAnchor(cursor), width: host.clientWidth, height: host.clientHeight };
    }
  }).observe(host);
  return {
    files, context, loaded, treeInput,
    getFileInView: () => headItem && Number(headItem.id),
    resize(change: () => void) {
      const anchor = host.clientWidth === stable.width && host.clientHeight === stable.height ? captureAnchor(cursor) : stable.anchor;
      resizeAnchor = anchor;
      restoring = true;
      change();
      preserveCursor(anchor);
      restoring = false;
      if (host.clientWidth === stable.width && host.clientHeight === stable.height) {
        resizeAnchor = undefined;
        stable.anchor = captureAnchor(cursor);
      }
      measureColumns(true);
    },
    async prepareReview(snapshot: Review) {
      const needed = snapshot.comments.filter(comment => comment.place.type === "lines" && !line(files[comment.file], comment.place.side, comment.place.first));
      const missing = needed.some(comment => !loaded.has(comment.file));
      await Promise.all(needed.map(comment => loadContents(comment.file)));
      if (missing && JSON.stringify(snapshot.comments) === JSON.stringify(review.comments) && display === "comments") rebuild();
    },
    setDisplay(next: "full" | "comments") { display = next; rebuild(); },
    getDisplay: () => display,
    getCursor: () => cursor, getDraft: () => draft, setCursor, moveCursor,
    updateComposer() {
      if (!draft) return;
      const target = draft.target;
      comments.updateDraft(draft, target.type === "edit" && !review.comments.some(comment => comment.id === target.id));
    },
    expandGap,
    setReview(next: Review) {
      const selected = cursor;
      if (selected.type === "comment" && !next.comments.some(comment => comment.id === selected.id)) {
        const previous = review.comments.find(comment => comment.id === selected.id);
        if (previous) cursor = previous.place.type === "file" ? { type: "header", file: previous.file }
          : { type: "line", file: previous.file, side: previous.place.side, line: previous.place.last };
      }
      const previous = review;
      review = next;
      context.comments = next.comments;
      if (JSON.stringify(previous.comments) !== JSON.stringify(next.comments)) {
        find.invalidate();
        const places = (value: Review) => JSON.stringify([...new Set(value.comments.map(comment => `${comment.file}:${JSON.stringify(comment.place)}`))].sort());
        if (display === "comments" && places(previous) !== places(next)) {
          if (!next.comments.length) { display = "full"; rebuild(); }
          else if (next.comments.every(comment => comment.place.type === "file"
            || line(files[comment.file], comment.place.side, comment.place.first, loaded.get(comment.file)))) rebuild();
        }
      }
      for (let index = 0; index < items.length; index++) {
        if (previous.viewed.includes(index) !== next.viewed.includes(index)
          || JSON.stringify(previous.comments.filter(comment => comment.file === index))
          !== JSON.stringify(next.comments.filter(comment => comment.file === index))) update(index);
      }
    },
    async restoreDraft(saved: Draft) {
      const { file, place } = draftLocation(saved, review.comments);
      if (place.type === "lines") {
        const { side, first, last } = place;
        const column = side === "old" ? "deletions" : "additions";
        const outside = [first, last].some(number => !line(files[file], side, number));
        if (outside) {
          await loadContents(file);
          view.scrollTo({ type: "item", id: String(file), align: "start" });
          view.render(true);
          const item = mounted(file);
          if (item?.type !== "diff") throw Error("The draft file is not visible.");
          let hunk = 0;
          for (const region of context.regions(file)) {
            if (region.type === "hunk") hunk++;
            else if (region.rows.some(row => { const number = row[side]; return number !== undefined && number >= first && number <= last; })) {
              item.instance.expandHunk(hunk, "both", region.rows.length);
            }
          }
          const deadline = performance.now() + 3000;
          while (!context.shown(file, side, last)) {
            if (performance.now() >= deadline) throw Error("The draft line is not available.");
            await new Promise(requestAnimationFrame);
            view.render(true);
          }
        }
        setCursor({ type: "line", file, side, line: last }, false);
        view.scrollTo({ type: "line", id: String(file), lineNumber: last, side: column, align: "start", offset: metrics.header });
        view.render(true);
      } else setCursor({ type: "header", file });
    },
    setDraft(next: Draft | undefined) {
      const previous = draft;
      draft = next;
      if (previous === next) return;
      for (const header of host.querySelectorAll<HTMLElement>(".fh")) {
        header.querySelector(".comment")?.setAttribute("aria-pressed", String(fileCommentOpen(Number(header.dataset.file))));
      }
      const before = previous ? draftLocation(previous, review.comments).file : undefined;
      const after = next ? draftLocation(next, review.comments).file : undefined;
      if (before !== undefined && before !== after) update(before);
      pendingComposer = next && draftLocation(next, review.comments).place.type === "file" ? { draft: next, scrollTop: host.scrollTop } : undefined;
      if (after !== undefined) {
        update(after, true);
        if (pendingComposer && !mounted(after)) view.scrollTo({ type: "item", id: String(after), align: "start" });
      }
      if (!next) {
        view.clearSelectedLines({ notify: false });
        view.render(true);
      }
    },
    setFolded(folded: ReadonlySet<number>) {
      const current = headItem && Number(headItem.id);
      const align = current !== undefined && display === "full" && folded.has(current) && !items[current].collapsed;
      fullFolded = folded;
      context.folded = display === "full" ? folded : new Set();
      const next = normalize(context, cursor);
      if (next !== cursor) { cursor = next; synchronizeRange(); }
      for (let index = 0; index < items.length; index++) {
        const item = items[index];
        if (item.collapsed === context.folded.has(index)) continue;
        items[index] = { ...item, collapsed: context.folded.has(index), version: Number(item.version) + 1 };
        if (draft && draftLocation(draft, review.comments).file === index) comments.prepare();
        if (display === "full" || excerpts.has(index)) view.updateItem(items[index]);
      }
      if (align) {
        view.render(true);
        view.scrollTo({ type: "item", id: String(current), align: "start" });
        view.render(true);
      }
      synchronizeSelection();
      markCursor();
    },
    setWrap(next: boolean) {
      if (wrap === next) return;
      const anchor = captureAnchor(cursor);
      wrap = next;
      horizontal.hidden = wrap;
      horizontal.scrollLeft = 0;
      host.style.setProperty("--kodiff-offset", "0px");
      gapAnchors.clear();
      const unsafeCSS = baseCSS + (wrap ? "" : `
[data-diff]{--diffs-code-grid:var(--diffs-grid-number-column-width) minmax(0,1fr)}
[data-line]{min-width:0;white-space:pre!important;overflow:clip;text-indent:calc(-1 * var(--kodiff-offset,0px))}
[data-line]::before{display:block!important;content:"";position:absolute;inset:0 auto 0 0!important;width:var(--indent)!important;height:auto!important;box-sizing:border-box;pointer-events:none;z-index:1;background-color:inherit;background-image:inherit;background-size:inherit;background-position:inherit;background-repeat:inherit;text-indent:0;padding-left:var(--s-3)}
[data-line][data-line-type="change-addition"]::before{content:"+"}
[data-line][data-line-type="change-deletion"]::before{content:"−"}
`);
      comments.prepare();
      view.setOptions({ ...options, unsafeCSS });
      options.unsafeCSS = unsafeCSS;
      preserveCursor(anchor);
      measureColumns(true);
    },
    scrollColumns(columns: number) {
      if (wrap) return;
      measure.textContent = "0";
      horizontal.scrollLeft += columns * measure.getBoundingClientRect().width;
    },
    firstColumn() { if (!wrap) horizontal.scrollLeft = 0; },
    setLayout(layout: "split" | "stacked") {
      const diffStyle = layout === "stacked" ? "unified" : "split";
      if (options.diffStyle === diffStyle) return;
      const anchor = restoring ? undefined : captureAnchor(cursor);
      gapAnchors.clear();
      context.layout = layout;
      regions.clear();
      find.invalidate();
      cursor = normalize(context, cursor);
      comments.prepare();
      view.setOptions({ ...options, diffStyle });
      options.diffStyle = diffStyle;
      synchronizeRange();
      if (!restoring) { preserveCursor(anchor); measureColumns(true); }
    },
    setMetrics(next: typeof metrics) {
      if (JSON.stringify(next) === JSON.stringify(metrics)) { measureColumns(true); return; }
      const anchor = captureAnchor(cursor);
      restoring = true;
      metrics = next;
      options.itemMetrics = itemMetrics(next);
      options.layout = { paddingTop: 0, paddingBottom: 0, gap: 0 };
      comments.prepare();
      view.setOptions(options);
      preserveCursor(anchor);
      restoring = false;
      resizeAnchor = undefined;
      stable = { anchor: captureAnchor(cursor), width: host.clientWidth, height: host.clientHeight };
      measureColumns(true);
    },
    setThemeType(themeType: "light" | "dark") {
      if (options.themeType === themeType) return;
      comments.prepare();
      view.setOptions({ ...options, themeType });
      options.themeType = themeType;
    },
    debug: { view, items, options, pool },
  };
}
