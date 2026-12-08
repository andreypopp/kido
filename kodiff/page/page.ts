import { CodeView, parsePatchFiles, registerCustomCSSVariableTheme, resolveTheme, setLanguageOverride, getFiletypeFromFileName, type CodeViewDiffItem, type CodeViewOptions } from "@pierre/diffs";
import { FileTree } from "@pierre/trees";
import { bundledLanguages } from "./langs.ts";

const violations: string[] = [];
window.addEventListener("securitypolicyviolation", event => { violations.push(event.violatedDirective); });
const dark = matchMedia("(prefers-color-scheme: dark)");
if (!("ko" in window)) document.documentElement.toggleAttribute("data-browser-dark", dark.matches);
registerCustomCSSVariableTheme("kodiff", { foreground: "#424242", background: "#fff9ec", "token-keyword": "#a4002e", "token-string-expression": "#008550", "token-constant": "#014ca6" });
const patch = await fetch("/patch").then(response => response.text());
const files = parsePatchFiles(patch, { throwOnError: true, disableLineMatching: true }).flatMap(patch => patch.files).map(file => getFiletypeFromFileName(file.name) in bundledLanguages ? file : setLanguageOverride(file, "text"));
const items: CodeViewDiffItem<string>[] = files.map((fileDiff, index) => ({
  id: String(index), type: "diff", fileDiff, version: 0,
  annotations: [{ side: fileDiff.type === "deleted" ? "deletions" : "additions", lineNumber: 0, metadata: `File notice: ${fileDiff.name}` },
    ...(fileDiff.name === "src/block.ts" ? [{ side: "additions" as const, lineNumber: 50, metadata: "Line notice" }] : [])],
}));
const loads: string[] = [];
const renders: { id: string; phase: string; rows: number }[] = [];
const search: { state: unknown } = { state: undefined };
const options: CodeViewOptions<string, undefined> = {
  theme: "kodiff", themeType: dark.matches ? "dark" : "light", diffStyle: "split", overflow: "wrap", stickyHeaders: true,
  parseDiffOptions: { disableLineMatching: true },
  searchOptions: { disableShortcuts: true },
  onSearchStateChange(state) { search.state = state; window.dispatchEvent(new Event("kodiff-search")); },
  unsafeCSS: '[data-column-number="50"], [data-gutter-buffer="annotation"] { border-left: 2px solid #014ca6; }',
  async loadDiffFiles(fileDiff) {
    loads.push(fileDiff.name);
    const index = files.indexOf(fileDiff);
    const contents: { old?: string; new?: string } = await fetch(`/file?entry=${index}`).then(response => response.ok ? response.json() : {});
    return { oldFile: { name: fileDiff.prevName ?? fileDiff.name, contents: contents.old ?? "" }, newFile: { name: fileDiff.name, contents: contents.new ?? "" } };
  },
  renderAnnotation(annotation) {
    const element = document.createElement("div");
    element.textContent = annotation.metadata;
    element.className = "notice";
    return element;
  },
  onPostRender(node, _instance, phase, context) {
    const rows = node.shadowRoot?.querySelectorAll("[data-line]") ?? [];
    for (const row of rows) row.setAttribute("data-kodiff-mark", "");
    renders.push({ id: context.item.id, phase, rows: rows.length });
    window.dispatchEvent(new Event("kodiff-render"));
  },
};
const diff = document.getElementById("diff"), treeHost = document.getElementById("tree");
if (!diff || !treeHost) throw Error("Missing page hosts");
diff.tabIndex = 0;
const view = new CodeView<string>(options);
view.setup(diff);
view.setItems(items);
let decoration = "before";
const tree = new FileTree({ paths: files.map(file => file.name), initialExpansion: "open", search: false, fileTreeSearchMode: "hide-non-matches", itemHeight: 22,
  renderRowDecoration: () => ({ text: decoration }),
});
tree.render({ containerWrapper: treeHost });
Object.assign(window, { kodiff: { view, tree, items, options, loads, renders, violations, search, resolveTheme, openSearch(query: string) { view.openSearch({ query, scope: "all" }); diff.focus(); }, setDecoration(value: string) { decoration = value; tree.setComposition({}); } } });
document.documentElement.dataset.ready = "true";
