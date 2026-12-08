import { FileTree } from "@pierre/trees";
import type { File } from "./files.ts";
import { initial, type Review } from "../review.ts";

export function createTree(host: HTMLElement, files: File[], onFile: (index: number) => void) {
  let review = initial;
  const indices = new Map<string, number>();
  for (const file of files) {
    let path = file.path;
    let occurrence = 1;
    while (indices.has(path)) {
      occurrence += 1;
      path = `${file.path} (${occurrence})`;
    }
    indices.set(path, file.index);
  }
  const statuses = { A: "added", M: "modified", D: "deleted", R: "renamed" } as const;
  const deletedRules = [...indices].filter(([, index]) => files[index].status === "D").map(([path]) =>
    `[data-item-path=${JSON.stringify(path)}] [data-item-section="content"] > :not([data-item-section="decoration"]){text-decoration:line-through}`);
  const tree = new FileTree({
    paths: [...indices.keys()],
    initialExpansion: "open",
    flattenEmptyDirectories: true,
    search: false,
    fileTreeSearchMode: "hide-non-matches",
    itemHeight: 22,
    icons: { set: "none" },
    unsafeCSS: `
[data-item-section="content"]{color:var(--ko-fg)}
[data-item-type="folder"] [data-item-section="content"]{color:var(--muted)}
[data-item-section="decoration"]{font-size:11px}
[data-item-type="file"] [data-item-section="icon"]{display:none}
[data-item-type="folder"] [data-item-section="git"]{visibility:hidden}
[data-item-selected="true"]{font-weight:600;background:var(--well2)}
[data-item-focused="true"]{background:color-mix(in srgb,var(--ko-color-4) 8%,var(--ko-bg));outline:1px solid var(--ko-color-4);outline-offset:-1px}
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
        ...(count ? [{ text: `${count} `, color: "var(--ko-color-4)" }] : []),
        ...(file.additions ? [{ text: `+${file.additions}`, color: "var(--ko-color-2)" }] : []),
        ...(file.deletions ? [{ text: `${file.additions ? " " : ""}−${file.deletions}`, color: "var(--ko-color-1)" }] : []),
      ];
      return { text: parts.map(part => part.text).join(""), title: file.oldPath ?? file.path, parts };
    },
  });
  tree.render({ containerWrapper: host });
  host.addEventListener("click", event => {
    const row = event.composedPath().find(node => node instanceof HTMLElement && node.dataset.itemType === "file");
    if (!(row instanceof HTMLElement)) return;
    const index = indices.get(row.dataset.itemPath ?? "");
    if (index !== undefined) onFile(index);
  }, { capture: true });
  const size = () => { host.style.setProperty("--kodiff-tree-height", `${tree.getVisibleCount() * tree.getItemHeight()}px`); };
  tree.subscribe(size); size();
  const shadow = tree.getFileTreeContainer()?.shadowRoot;
  if (shadow && files.some(file => file.status === "R")) {
    const title = (row: HTMLElement) => {
      const index = indices.get(row.dataset.itemPath ?? "");
      const file = index === undefined ? undefined : files[index];
      if (file?.status === "R" && file.oldPath) row.title = file.oldPath;
    };
    for (const row of shadow.querySelectorAll<HTMLElement>("[data-item-path]")) title(row);
    new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.hasAttribute("data-item-path")) title(node);
        for (const row of node.querySelectorAll<HTMLElement>("[data-item-path]")) title(row);
      }
    }).observe(shadow, { childList: true, subtree: true });
  }
  const viewedStyle = document.createElement("style");
  shadow?.append(viewedStyle);
  return {
    setReview(next: Review) {
      review = next;
      viewedStyle.textContent = [...indices].filter(([, index]) => review.viewed.includes(index)).map(([path]) =>
        `[data-item-path=${JSON.stringify(path)}] :is([data-item-section="content"],[data-item-section="git"]){opacity:.5}
[data-item-path=${JSON.stringify(path)}] [data-item-section="decoration"]::before{content:"✓ ";white-space:pre;color:var(--muted)}`).join("\n");
      tree.setComposition();
    },
    filter(query: string) {
      tree.setSearch(query || null);
    },
    selectFile(index: number) {
      if (tree.getSelectedPaths().some(path => indices.get(path) === index)) return;
      for (const [path, file] of indices) {
        if (file !== index) continue;
        for (const selected of tree.getSelectedPaths()) tree.getItem(selected)?.deselect();
        tree.getItem(path)?.select();
        break;
      }
    },
    focus(index?: number) {
      const path = index === undefined ? tree.getSearchMatchingPaths().find(path => indices.has(path)) : [...indices].find(([, file]) => file === index)?.[0];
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
    debug: { tree },
  };
}
