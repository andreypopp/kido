import {
  CodeViewSearchScan, LineCuts, MAX_SEARCH_MATCHES, type CodeViewSearchMatch, type SearchPanelState,
  type SearchLineCuts, type CodeView, type CodeViewOptions,
} from "@pierre/diffs";
import { inline } from "./text.ts";
import type { Comment } from "../review.ts";
import type { Context, Cursor } from "./rows.ts";

export function selectionRange(host: HTMLElement): StaticRange | undefined {
  const shadowRoots = [...host.querySelectorAll("diffs-container")].flatMap(node => node.shadowRoot ? [node.shadowRoot] : []);
  return document.getSelection()?.getComposedRanges({ shadowRoots })[0];
}

export function createFind(host: HTMLElement, surface: {
  code: Pick<CodeView<unknown, unknown>, "getItem" | "openSearch" | "closeSearch" | "render" | "navigateSearch">;
  context: Pick<Context, "files" | "layout" | "comments" | "regions">;
  options: Pick<CodeViewOptions<unknown, unknown>, "diffStyle" | "tokenizeMaxLineLength">;
  lineNodes(cursor: Extract<Cursor, { type: "line" }>): HTMLElement[];
  lineText(cursor: Extract<Cursor, { type: "line" }>): { text: string; kind: string };
  cursorElements(cursor: Cursor): HTMLElement[];
  onFold(file: number, collapsed: boolean): void;
  setCursor(cursor: Cursor): void;
  composing(): boolean;
  revealRange(line: Element, range: Range): void;
}) {
  const { code: view, context, options, lineNodes, lineText, cursorElements, onFold, setCursor } = surface;
  let search: SearchPanelState | undefined;
  type Match = { type: "code"; match: CodeViewSearchMatch; index: number }
    | { type: "comment"; comment: Comment; order: number; start: number; end: number };
  type Find = {
    query: string; current?: Match; scan?: CodeViewSearchScan; list?: Match[];
    pending?: { backwards: boolean; index?: number; navigated: boolean };
  };
  let find: Find | undefined;
  let highlight: { node: Node; nodeOffset: number; offset: number; file: number; element(): Element | null | undefined } | undefined;
  document.addEventListener("selectionchange", () => {
    if (!highlight?.node.isConnected) return;
    const range = selectionRange(host);
    if (range?.startContainer !== highlight.node || range.startOffset !== highlight.nodeOffset
      || range.endContainer !== highlight.node || range.endOffset !== highlight.nodeOffset) highlight = undefined;
  });
  window.addEventListener("keydown", () => { highlight = undefined; }, true);
  window.addEventListener("pointerdown", () => { highlight = undefined; }, true);
  function collapse(element: Element, offset: number): Node | undefined {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = node.textContent?.length ?? 0;
      if (offset <= length) { document.getSelection()?.collapse(node, offset); return node; }
      offset -= length;
    }
  }
  const cuts = new Map<number, { value: SearchLineCuts; stamp: string }>();
  const unexpanded = new LineCuts();
  function rendered(test: () => boolean): Promise<void> {
    if (test()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        window.removeEventListener("kodiff-render", check);
        if (error) reject(error); else resolve();
      };
      const check = () => { if (test()) finish(); };
      const timer = setTimeout(() => finish(Error("Cursor render deadline")), 5000);
      window.addEventListener("kodiff-render", check);
      requestAnimationFrame(check);
    });
  }
  function invalidateFind() {
    if (find) find = { query: find.query, current: find.current };
  }
  function sameMatch(a: Match, b: Match): boolean {
    if (a.type === "comment") return b.type === "comment" && a.comment.id === b.comment.id && a.start === b.start;
    return b.type === "code" && a.match.itemId === b.match.itemId && a.match.side === b.match.side
      && a.match.lineNumber === b.match.lineNumber && a.match.startCharacter === b.match.startCharacter;
  }
  async function koFind(query: string, backwards: boolean) {
    if (surface.composing()) return { cancelled: true };
    if (!query) { find = undefined; highlight = undefined; view.closeSearch(); return { index: 0, count: 0, loading: false }; }
    if (find?.query !== query) { find = { query }; highlight = undefined; }
    const mine = find;
    if (!mine.pending) highlight = undefined;
    const pending = mine.pending ??= { backwards, navigated: false };
    if (!mine.scan) {
      mine.scan = new CodeViewSearchScan({ text: query, replaceText: "", caseSensitive: false, wholeWord: false, regex: false },
        context.files.length, position => {
          const id = context.files[position].index;
          const item = view.getItem(String(id));
          if (item?.type !== "diff") throw Error("Missing diff search item");
          return { type: "diff", itemId: String(id), fileDiff: item.fileDiff,
            diffStyle: options.diffStyle === "split" ? "split" : "unified", additionsOnly: false,
            lineCuts: cuts.get(id)?.value ?? {
              cutLength: options.tokenizeMaxLineLength ?? Infinity, expandedLines: unexpanded.expandedLines,
            } };
        }, MAX_SEARCH_MATCHES);
      view.openSearch({ mode: "find", scope: "all", query });
      host.focus({ preventScroll: true });
      view.render(true);
    }
    mine.scan.advance(12);
    if (!mine.scan.finished || search?.text !== query || search.searching) {
      return { index: 0, count: mine.scan.getMatches().length, loading: true };
    }
    const state = search;
    const code = mine.scan.getMatches();
    if (code.length !== state.matchCount) throw Error("Find results differ from the diff search");
    if (!mine.list) {
      const list: Match[] = code.map((match, index) => ({ type: "code", match, index }));
      const needle = query.toLowerCase();
      for (const [order, comment] of context.comments.entries()) {
        const text = inline(comment.text).map(part => part.text).join("").toLowerCase();
        for (let start = text.indexOf(needle); start >= 0; start = text.indexOf(needle, start + needle.length)) {
          list.push({ type: "comment", comment, order, start, end: start + needle.length });
        }
      }
      const positions = new Map<number, Map<string, number>>();
      for (const file of context.files) {
        const lines = new Map<string, number>();
        let index = 0;
        for (const region of context.regions(file.index)) for (const row of region.rows) {
          if (row.old !== undefined) lines.set(`old:${row.old}`, index);
          if (row.new !== undefined) lines.set(`new:${row.new}`, index);
          index++;
        }
        positions.set(file.index, lines);
      }
      function order(match: Match): [number, number, number, number] {
        if (match.type === "code") {
          const file = Number(match.match.itemId), side = match.match.side === "deletions" ? "old" : "new";
          return [file, (positions.get(file)?.get(`${side}:${match.match.lineNumber}`) ?? 0) * 2, match.index, 0];
        }
        const { file, place } = match.comment;
        const row = place.type === "file" ? -1 : (positions.get(file)?.get(`${place.side}:${place.last}`) ?? 0) * 2 + 1;
        return [file, row, match.order, match.start];
      }
      mine.list = list.sort((a, b) => {
        const x = order(a), y = order(b);
        return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || x[3] - y[3];
      });
    }
    const list = mine.list;
    if (!list.length) { mine.pending = undefined; return { index: 0, count: 0, loading: false }; }
    if (pending.index === undefined) {
      const current = mine.current;
      let previous = current ? list.findIndex(match => sameMatch(match, current)) : -1;
      if (previous < 0 && current?.type === "code" && current.match.side === "deletions" && context.layout === "stacked") {
        const file = Number(current.match.itemId);
        const point: Extract<Cursor, { type: "line" }> = { type: "line", file, side: "old", line: current.match.lineNumber };
        if (lineText(point).kind === "unchanged") {
          const pair = context.regions(file).flatMap(region => region.rows).find(row => row.old === point.line);
          const projected: Match = { ...current, match: { ...current.match, side: "additions", lineNumber: pair?.new ?? point.line } };
          previous = list.findIndex(match => sameMatch(match, projected));
        }
      }
      pending.index = previous < 0 ? pending.backwards ? list.length - 1 : 0
        : (previous + (pending.backwards ? list.length - 1 : 1)) % list.length;
    }
    const index = pending.index, target = list[index];
    if (target.type === "code") {
      if (!pending.navigated) {
        if (search?.currentMatchIndex === undefined) view.navigateSearch(pending.backwards ? "previous" : "next");
        const current = search?.currentMatchIndex;
        if (current === undefined) throw Error("Find did not select its first code match");
        const forward = (target.index - current + state.matchCount) % state.matchCount;
        const backward = (current - target.index + state.matchCount) % state.matchCount;
        const direction = backward < forward ? "previous" : "next";
        const steps = Math.min(forward, backward);
        pending.navigated = true;
        for (let step = 0; step < steps; step++) view.navigateSearch(direction);
      }
      if (search?.currentMatchIndex !== target.index) throw Error("Find navigation did not reach its code match");
      onFold(Number(target.match.itemId), false);
      setCursor({ type: "line", file: Number(target.match.itemId),
        side: target.match.side === "deletions" ? "old" : "new", line: target.match.lineNumber });
    } else {
      onFold(target.comment.file, false);
      setCursor({ type: "comment", id: target.comment.id });
    }
    view.render(true);
    function matchElement() {
      if (target.type === "comment") return cursorElements({ type: "comment", id: target.comment.id })[0]?.querySelector(".comment-text");
      return lineNodes({ type: "line", file: Number(target.match.itemId),
        side: target.match.side === "deletions" ? "old" : "new", line: target.match.lineNumber })
        .find(element => element.hasAttribute("data-line"));
    }
    await rendered(() => find !== mine || mine.list !== list || matchElement() !== undefined && matchElement() !== null);
    if (find !== mine || surface.composing()) return { cancelled: true };
    if (mine.list !== list) return { index: 0, count: 0, loading: true };
    const element = matchElement();
    if (!element) return { index: 0, count: list.length, loading: true };
    if (target.type === "code") {
      const range = document.createRange(), walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let position = 0;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const length = node.textContent?.length ?? 0;
        if (target.match.startCharacter >= position && target.match.startCharacter <= position + length) range.setStart(node, target.match.startCharacter - position);
        if (target.match.endCharacter >= position && target.match.endCharacter <= position + length) { range.setEnd(node, target.match.endCharacter - position); break; }
        position += length;
      }
      surface.revealRange(element, range);
    }
    const offset = target.type === "comment" ? pending.backwards ? target.end : target.start
      : pending.backwards ? target.match.endCharacter : target.match.startCharacter;
    host.focus({ preventScroll: true });
    const node = collapse(element, offset);
    if (node) {
      highlight = { node, nodeOffset: selectionRange(host)?.startOffset ?? 0, offset, file: target.type === "comment" ? target.comment.file : Number(target.match.itemId), element: matchElement };
      mine.current = target;
      mine.pending = undefined;
      return { index: index + 1, count: list.length, loading: false };
    }
    throw Error("Find match is outside its rendered text");
  }
  return {
    invalidate: invalidateFind,
    onSearchStateChange(state: SearchPanelState | undefined) { search = state; },
    onPostRender(file: number, value: SearchLineCuts) {
      const selected = highlight;
      if (selected?.file === file) queueMicrotask(() => {
        if (highlight !== selected || selected.node.isConnected || document.activeElement !== host || surface.composing()) return;
        const range = selectionRange(host);
        if (range && (range.startContainer !== range.endContainer || range.startOffset !== range.endOffset
          || range.startContainer.nodeType === Node.TEXT_NODE)) return;
        const element = selected.element();
        const node = element && collapse(element, selected.offset);
        if (node) { selected.node = node; selected.nodeOffset = selectionRange(host)?.startOffset ?? 0; }
      });
      const stamp = `${value.cutLength}:${[...value.expandedLines.additions]}:${[...value.expandedLines.deletions]}`;
      if (cuts.get(file)?.stamp !== stamp && find?.scan) {
        const position = context.files.findIndex(item => item.index === file);
        if (position >= 0) find.scan.rescanItem(position);
        find.list = undefined;
        if (find.pending) { find.pending.index = undefined; find.pending.navigated = false; }
      }
      cuts.set(file, { value, stamp });
    },
    __koFind: koFind,
    __koFindCancel() {
      if (surface.composing()) return;
      find = undefined;
      highlight = undefined;
      view.closeSearch();
      host.focus({ preventScroll: true });
      window.dispatchEvent(new Event("kodiff-render"));
    },
  };
}
