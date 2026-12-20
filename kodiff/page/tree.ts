import { FileTree, type FileTreeOptions, type FileTreePreparedInput } from "@pierre/trees";
import type { File } from "./files.ts";
import { initial, type Review } from "../review.ts";

export function createTree(host: HTMLElement, files: File[], preparedInput: FileTreePreparedInput, rowHeight: number, currentFile: () => number | undefined, onFile: (index: number) => void) {
  let review = initial;
  const indices = new Map<string, number>();
  for (const [index, path] of preparedInput.paths.entries()) indices.set(path, index);
  const statuses = { A: "added", M: "modified", D: "deleted", R: "renamed" } as const;
  const deletedRules = [...indices].filter(([, index]) => files[index].status === "D").map(([path]) =>
    `[data-item-path=${JSON.stringify(path)}] [data-item-section="content"] > :not([data-item-section="decoration"]){text-decoration:line-through}`);
  const options: FileTreeOptions = {
    preparedInput,
    initialExpansion: "open",
    flattenEmptyDirectories: true,
    search: false,
    fileTreeSearchMode: "hide-non-matches",
    itemHeight: rowHeight,
    icons: { set: "none" },
    unsafeCSS: `
[data-item-section="content"]{color:var(--ko-fg)}
[data-item-type="folder"] [data-item-section="content"]{color:var(--secondary)}
[data-item-section="content"] > :first-child{flex:1;text-overflow:ellipsis;white-space:nowrap}
[data-item-section="decoration"]{flex:none;font-size:var(--fs-small);font-weight:400;font-variant-numeric:tabular-nums}
[data-item-section="git"]{font:600 var(--fs-mini)/var(--lh-mini) var(--code)}
[data-file-tree-virtualized-scroll="true"]{overflow-y:scroll;overscroll-behavior:contain}
[data-item-type="file"] [data-item-section="icon"]{display:none}
[data-item-type="folder"] [data-item-section="git"]{visibility:hidden}
[data-item-type="folder"] [data-item-section="icon"]{display:grid;place-items:center;color:var(--faint-text)}
[data-item-type="folder"] [data-item-section="icon"] svg{display:none}
[data-item-type="folder"] [data-item-section="icon"]::before{content:"‹";font:var(--chevron-font);transform-origin:var(--chevron-x) var(--chevron-y);rotate:-90deg}
[data-item-type="folder"][aria-expanded="false"] [data-item-section="icon"]::before{rotate:180deg}
[data-item-type="folder"]:is(:hover,:focus-visible,[data-item-focused="true"]) [data-item-section="icon"]{color:var(--ko-fg)}
[data-type="item"]{font-weight:400;border-radius:0}
[data-type="item"]::after{content:"";position:absolute;inset:0 auto 0 0;width:2px;background:transparent;pointer-events:none}
[data-item-selected="true"]{background:color-mix(in srgb,var(--accent) 12%,var(--ko-bg))}
[data-item-selected="true"]::after{background:var(--accent)}
[data-item-focused="true"]{box-shadow:inset 0 1px var(--accent),inset 0 -1px var(--accent)}
[data-item-focused="true"]:not([data-item-selected="true"]){background:var(--ko-bg)}
[data-type="item"]::before{outline:none!important}
[data-item-section="spacing-item"]{border-color:transparent}
[data-item-section="decoration"] > span > span{white-space:pre}
${deletedRules.join("\n")}
`,
    gitStatus: [...indices].map(([path, index]) => ({ path, status: statuses[files[index].status] })),
    renderRowDecoration({ row }) {
      const index = indices.get(row.path);
      if (index === undefined) return null;
      const file = files[index];
      const count = review.comments.filter(comment => comment.file === index).length;
      const parts = [
        ...(count ? [{ text: `${count} `, color: "var(--accent)" }] : []),
        ...(file.additions ? [{ text: `+${file.additions}`, color: "var(--ko-color-2)" }] : []),
        ...(file.deletions ? [{ text: `${file.additions ? " " : ""}−${file.deletions}`, color: "var(--ko-color-1)" }] : []),
      ];
      return { text: parts.map(part => part.text).join(""), title: file.oldPath ?? file.path, parts };
    },
  };
  let tree = new FileTree(options);
  let observer: MutationObserver | undefined;
  const viewedStyle = document.createElement("style");
  const directories = new Set([...indices.keys()].flatMap(path => {
    const parts = path.split("/");
    return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/") + "/");
  }));
  function mount() {
    observer?.disconnect();
    tree.render({ containerWrapper: host });
    const shadow = tree.getFileTreeContainer()?.shadowRoot;
    shadow?.append(viewedStyle);
    host.removeAttribute("data-scrolled");
    shadow?.addEventListener("scroll", event => {
      const target = event.target;
      if (target instanceof HTMLElement && target.hasAttribute("data-file-tree-virtualized-scroll")) host.toggleAttribute("data-scrolled", target.scrollTop > 0);
    }, { capture: true });
    if (!shadow || !files.some(file => file.status === "R")) return;
    const title = (row: HTMLElement) => {
      const index = indices.get(row.dataset.itemPath ?? "");
      const file = index === undefined ? undefined : files[index];
      if (file?.status === "R" && file.oldPath) row.title = file.oldPath;
    };
    for (const row of shadow.querySelectorAll<HTMLElement>("[data-item-path]")) title(row);
    observer = new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.hasAttribute("data-item-path")) title(node);
        for (const row of node.querySelectorAll<HTMLElement>("[data-item-path]")) title(row);
      }
    });
    observer.observe(shadow, { childList: true, subtree: true });
  }
  function selectFile(index: number, scroll = true) {
    const path = preparedInput.paths[index];
    if (path === undefined) return;
    const selected = tree.getSelectedPaths();
    for (const other of selected) if (other !== path) tree.getItem(other)?.deselect();
    if (!selected.includes(path)) {
      tree.getItem(path)?.select();
      if (scroll) tree.scrollToPath(path, { focus: false });
    }
  }
  const click = (event: Event) => {
    const row = event.composedPath().find(node => node instanceof HTMLElement && node.dataset.itemType === "file");
    if (row instanceof HTMLElement) {
      const index = indices.get(row.dataset.itemPath ?? "");
      if (index !== undefined) onFile(index);
    }
    const index = currentFile();
    if (index !== undefined) selectFile(index, false);
  };
  host.addEventListener("click", click);
  mount();
  return {
    setRowHeight(height: number) {
      if (height === tree.getItemHeight()) return;
      const selected = [...tree.getSelectedPaths()];
      const focused = tree.getFocusedPath();
      const query = tree.getSearchValue();
      const collapsed = [...directories].filter(path => {
        const item = tree.getItem(path);
        return item && "isExpanded" in item && !item.isExpanded();
      });
      const container = tree.getFileTreeContainer();
      tree.cleanUp();
      container?.remove();
      options.itemHeight = height;
      tree = new FileTree(options);
      mount();
      for (const path of collapsed) {
        const item = tree.getItem(path);
        if (item && "collapse" in item) item.collapse();
      }
      tree.setSearch(query || null);
      for (const path of selected) tree.getItem(path)?.select();
      if (focused) tree.focusPath(focused);
    },
    setReview(next: Review) {
      review = next;
      viewedStyle.textContent = [...indices].filter(([, index]) => review.viewed.includes(index)).map(([path]) =>
        `[data-item-path=${JSON.stringify(path)}] :is([data-item-section="content"],[data-item-section="git"]){opacity:.5}
[data-item-path=${JSON.stringify(path)}] [data-item-section="decoration"]::before{content:"✓ ";white-space:pre;color:var(--secondary)}`).join("\n");
      tree.setComposition();
    },
    filter(query: string) {
      tree.setSearch(query || null);
    },
    selectFile,
    focus(index?: number) {
      const path = index === undefined ? tree.getSearchMatchingPaths().find(path => indices.has(path)) : preparedInput.paths[index];
      if (path) { tree.focusPath(path); tree.scrollToPath(path); }
      else tree.focusFirstItem();
      tree.getFileTreeContainer()?.shadowRoot?.querySelector<HTMLElement>('[role="tree"]')?.focus();
    },
    move(direction: number) { if (direction > 0) tree.focusNextItem(); else tree.focusPreviousItem(); },
    expand(value: boolean) { const item = tree.getFocusedItem(); if (item && "expand" in item) { if (value) item.expand(); else item.collapse(); } },
    activate() {
      const item = tree.getFocusedItem();
      if (item && "toggle" in item) item.toggle();
      else {
        const index = indices.get(item?.getPath() ?? "");
        if (index !== undefined) onFile(index);
      }
    },
    focusedFile() { return indices.get(tree.getFocusedItem()?.getPath() ?? ""); },
    debug: { get tree() { return tree; } },
  };
}
