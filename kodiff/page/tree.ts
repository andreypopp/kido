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
[data-item-type="file"] [data-item-section="icon"]{display:none}
[data-item-type="folder"] [data-item-section="git"]{visibility:hidden}
[data-item-selected="true"]{font-weight:600;background:var(--well2)}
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
        ...(review.viewed.includes(index) ? [{ text: "✓ ", color: "var(--muted)" }] : []),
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
      viewedStyle.textContent = [...indices].filter(([, index]) => review.viewed.includes(index)).map(([path]) => `[data-item-path=${JSON.stringify(path)}] [data-item-section="content"],[data-item-path=${JSON.stringify(path)}] [data-item-section="git"]{opacity:.5}`).join("\n");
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
    debug: { tree },
  };
}
