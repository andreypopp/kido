import { Compartment, EditorState, EditorSelection, Prec, Transaction, StateField, StateEffect } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, Direction, RectangleMarker, drawSelection, keymap, layer, placeholder, type Command } from '@codemirror/view';
import { history, historyKeymap, standardKeymap, cursorLineUp, cursorLineDown, insertNewline, insertNewlineAndIndent, isolateHistory } from '@codemirror/commands';
import { markdownLanguage, insertNewlineContinueMarkup, deleteMarkupBackward } from '@codemirror/lang-markdown';
import { Language, languageDataProp, syntaxTree, syntaxHighlighting, HighlightStyle } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import type { SyntaxNode } from '@lezer/common';
import { parser, GFM, Subscript, Superscript, Emoji } from '@lezer/markdown';

import { bashCommand } from '../prompt.ts';
import { completion } from './complete.ts';
import { promptHistory } from './history.ts';
import { callSignal } from './call.ts';
import { calls } from '../koa-calls.ts';

import type { PromptMode } from '../koa-records.ts';

export const composerLanguage = new Language(markdownLanguage.data, parser.configure([GFM, Subscript, Superscript, Emoji, {
  props: [languageDataProp.add({ Document: markdownLanguage.data })],
  parseBlock: [{
    name: 'QuoteAnswer',
    endLeaf: (context, line) => context.parentType().name === 'Blockquote' && !/^ {0,3}>/.test(line.text),
  }],
}]), [], 'markdown');

const outsideComposition = (command: Command): Command => view => !view.compositionStarted && command(view);

export function composer(host: HTMLElement, handlers: { input(user: boolean): void; send(mode: PromptMode): void; leave?(direction: -1 | 1): boolean; tab?(): boolean; drop(event: DragEvent): boolean; dragover(event: DragEvent): boolean; paste(event: ClipboardEvent): boolean; focus?(): void; blur?(): void }, presentation: 'full' | 'inline' = 'full') {
  const hint = new Compartment(), language = new Compartment(), locked = new Compartment();
  let label = 'Message koa…', running = false, plain = false;
  const setPlain = StateEffect.define<boolean>();
  const mode = StateField.define<ReturnType<typeof bashCommand>>({
    create: () => undefined,
    update(value, transaction) { return plain ? undefined : !transaction.docChanged && !transaction.effects.some(effect => effect.is(setPlain)) ? value : transaction.newDoc.sliceString(0, 1) === '!' ? bashCommand(transaction.newDoc.toString()) : undefined; },
  });
  const completions = completion(() => handlers.send('prompt'), mode, () => !plain);
  const refreshMode = () => host.parentElement?.classList.toggle('ko-draft-code', !!view.state.field(mode) || running && empty());
  const empty = () => view.state.doc.length === 0;
  const prompts = promptHistory(async () => (await calls.history({ sessionId: document.body.dataset.sessionId || undefined, view: document.body.dataset.boundView || undefined }, callSignal())).entries);
  const visualEdge = (direction: -1 | 1) => view.moveToLineBoundary(EditorSelection.cursor(direction === -1 ? 0 : view.state.doc.length), direction === 1, true).head;
  let recalling = false;
  const navigate = (direction: -1 | 1): boolean => {
    if (plain) return false;
    const selection = view.state.selection.main;
    if (!selection.empty) return false;
    const visual = view.moveToLineBoundary(selection, direction === 1, true);
    if (direction === -1 && visual.head !== visualEdge(-1)) return cursorLineUp(view);
    if (direction === 1 && !prompts.active) return cursorLineDown(view);
    if (direction === -1 && !prompts.active && !empty() && selection.head !== visual.head) {
      view.dispatch({ selection: { anchor: visual.head } });
      return true;
    }
    void prompts.move(direction, { text: view.state.doc.toString(), anchor: selection.anchor, head: selection.head }).then(value => {
      if (!value) return;
      recalling = true;
      try { view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value.text }, selection: { anchor: value.anchor, head: value.head }, scrollIntoView: true }); }
      finally { recalling = false; }
    }).catch(error => { console.error(error); });
    return true;
  };
  const leave = (direction: -1 | 1): Command => outsideComposition(view => {
    const selection = view.state.selection.main;
    return selection.empty && view.moveToLineBoundary(selection, direction === 1, true).head === visualEdge(direction)
      && handlers.leave?.(direction) === true;
  });
  const quotesView = ViewPlugin.fromClass(class {
    decorations = Decoration.none;
    quotes = new Map<number, { depth: number; markers: { from: number; to: number }[] }>();
    constructor(view: EditorView) { this.update({ view }); }
    update({ view }: { view: EditorView }) {
      const state = view.state;
      const { quotes } = this;
      quotes.clear();
      if (state.field(mode)) { this.decorations = Decoration.none; return; }
      const code = new Set<number>();
      syntaxTree(state).iterate({ enter(node) {
        if (node.name === 'FencedCode' || node.name === 'CodeBlock') {
          for (let number = state.doc.lineAt(node.from).number; number <= state.doc.lineAt(node.to).number; number++) code.add(number);
        } else if (node.name === 'Blockquote') {
          let depth = 1;
          for (let parent = node.node.parent; parent; parent = parent.parent) if (parent.name === 'Blockquote') depth++;
          for (let number = state.doc.lineAt(node.from).number; number <= state.doc.lineAt(node.to).number; number++) {
            const previous = quotes.get(number);
            quotes.set(number, { markers: previous?.markers ?? [], depth: Math.max(depth, previous?.depth ?? 0) });
          }
        } else if (node.name === 'QuoteMark') {
          const { number } = state.doc.lineAt(node.from), previous = quotes.get(number);
          let to = node.to;
          if (state.doc.sliceString(to, to + 1) === ' ') to++;
          quotes.set(number, { depth: previous?.depth ?? 1, markers: [...previous?.markers ?? [], { from: node.from, to }] });
        }
      } });
      const ranges = [];
      for (let number = 1; number <= state.doc.lines; number++) {
        const line = state.doc.line(number), quote = quotes.get(number);
        const empty = number < state.doc.lines && !code.has(number) && (quote ? /^[\s>]*$/.test(line.text) : !line.text.trim());
        if (empty || quote) ranges.push(Decoration.line({ attributes: {
          class: [empty ? 'cm-empty' : '', quote ? 'cm-quote-line' : ''].filter(Boolean).join(' '),
          ...(quote ? { style: `--q:${quote.depth}` } : {}),
        } }).range(line.from));
        for (const marker of quote?.markers ?? []) ranges.push(Decoration.replace({}).range(marker.from, marker.to));
      }
      this.decorations = Decoration.set(ranges, true);
    }
  }, { decorations: plugin => plugin.decorations, provide: plugin => EditorView.atomicRanges.of(view => view.plugin(plugin)?.decorations ?? Decoration.none) });
  const view = new EditorView({
    parent: host,
    extensions: [
      history(),
      EditorView.domEventHandlers({ drop: event => handlers.drop(event), dragover: event => handlers.dragover(event), paste: event => handlers.paste(event), focus: () => { handlers.focus?.(); }, blur: () => { handlers.blur?.(); } }),
      language.of(composerLanguage),
      quotesView,
      EditorState.transactionExtender.of(transaction => {
        if (!transaction.docChanged) return null;
        const before = !!transaction.startState.field(mode), after = !!transaction.state.field(mode);
        return before === after ? null : { effects: language.reconfigure(after ? [] : composerLanguage) };
      }),
      mode,
      EditorView.decorations.compute([mode], state => {
        const bang = state.field(mode);
        return bang ? Decoration.set([Decoration.mark({ class: 'cm-bang' + (bang.excludeFromContext ? ' quiet' : '') }).range(0, bang.prefixLength)]) : Decoration.none;
      }),
      syntaxHighlighting(HighlightStyle.define([
        { tag: [tags.processingInstruction, tags.meta, tags.url, tags.atom], class: 'cm-markup' },
        { tag: [tags.strong, tags.heading], class: 'cm-strong' },
        { tag: tags.emphasis, class: 'cm-emphasis' },
        { tag: tags.quote, class: 'cm-quote' },
        { tag: tags.strikethrough, class: 'cm-strikethrough' },
        { tag: tags.monospace, class: 'cm-monospace' },
        { tag: tags.labelName, class: 'cm-markup cm-monospace' },
      ])),
      completions.extension,
      keymap.of([...historyKeymap, ...standardKeymap.filter(binding => binding.key !== 'Enter')]),
      Prec.highest(keymap.of([
        ...completions.keys.map(binding => ({ ...binding, run: outsideComposition(binding.run) })),
        { key: 'Tab', run: outsideComposition(() => handlers.tab?.() ?? false) },
        { key: 'Shift-Tab', run: outsideComposition(() => handlers.tab?.() ?? false) },
        { key: 'Ctrl-p', run: outsideComposition(() => navigate(-1)) },
        { key: 'Ctrl-n', run: outsideComposition(() => navigate(1)) },
        { key: 'ArrowUp', run: leave(-1) },
        { key: 'ArrowDown', run: leave(1) },
        { key: 'Shift-Enter', run: outsideComposition(view => {
          if (view.state.field(mode)) return false;
          const selection = view.state.selection.main;
          for (let node: SyntaxNode | null = syntaxTree(view.state).resolveInner(selection.head, -1); node; node = node.parent) {
            if (node.name === 'FencedCode' || node.name === 'CodeBlock') return insertNewlineAndIndent(view);
            if (node.name === 'InlineCode') return insertNewline(view);
            if (node.name === 'ListItem' || node.name === 'Blockquote') return insertNewlineContinueMarkup(view);
          }
          view.dispatch(view.state.replaceSelection('\n\n'), { scrollIntoView: true, userEvent: 'input', annotations: isolateHistory.of('full') });
          return true;
        }) },
        { key: 'Shift-Enter', run: outsideComposition(insertNewline) },
        { key: 'Backspace', run: outsideComposition(view => {
          const { state } = view, selection = state.selection.main;
          if (state.field(mode)) return false;
          if (selection.empty) {
            const line = state.doc.lineAt(selection.head);
            if (selection.head === line.from && line.number > 2 && !state.doc.line(line.number - 1).text.trim() && state.doc.line(line.number - 2).text.trim()) {
              let code = false;
              for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(selection.head, 1); node; node = node.parent) {
                if (node.name === 'FencedCode' || node.name === 'CodeBlock') code = true;
              }
              if (!code) {
                const from = state.doc.line(line.number - 2).to;
                view.dispatch({ changes: { from, to: line.from }, selection: { anchor: from }, scrollIntoView: true, userEvent: 'delete', annotations: isolateHistory.of('full') });
                return true;
              }
            }
            let marker: { from: number; to: number } | undefined;
            syntaxTree(state).iterate({ from: line.from, to: line.to, enter(node) {
              if (node.name === 'QuoteMark') {
                const to = node.to + (state.doc.sliceString(node.to, node.to + 1) === ' ' ? 1 : 0);
                if (selection.head === node.from || selection.head === to) marker = { from: node.from, to };
              }
            } });
            if (marker) {
              if (selection.head === marker.to && deleteMarkupBackward(view)) return true;
              view.dispatch({ changes: { from: marker.from, to: marker.to }, selection: { anchor: marker.from }, scrollIntoView: true, userEvent: 'delete' });
              return true;
            }
          }
          return deleteMarkupBackward(view);
        }) },
      ])),
      EditorView.lineWrapping,
      drawSelection(),
      layer({
        above: false,
        class: 'ko-draft-selection',
        update: update => update.docChanged || update.selectionSet || update.viewportChanged,
        markers(view) {
          const { doc, selection } = view.state, quotes = view.plugin(quotesView)?.quotes;
          const markers: RectangleMarker[] = [], name = 'cm-selectionBackground';
          const scroll = view.scrollDOM, bounds = scroll.getBoundingClientRect();
          const baseLeft = (view.textDirection === Direction.LTR ? bounds.left : bounds.right - scroll.clientWidth * view.scaleX) - scroll.scrollLeft * view.scaleX;
          const baseTop = bounds.top - scroll.scrollTop * view.scaleY;
          const add = (from: number, to: number, box?: DOMRect) => {
            if (from >= to) return;
            for (const mark of RectangleMarker.forRange(view, name, EditorSelection.range(from, to))) {
              if (!box || mark.width === null) { markers.push(mark); continue; }
              const left = Math.max(mark.left, box.left - baseLeft), right = Math.min(mark.left + mark.width, box.right - baseLeft);
              if (right > left) markers.push(new RectangleMarker(name, left, mark.top, right - left, mark.height));
            }
          };
          for (const range of selection.ranges) {
            if (range.empty) continue;
            let from = range.from;
            const first = doc.lineAt(Math.max(from, view.viewport.from)).number;
            const last = doc.lineAt(Math.min(range.to, view.viewport.to)).number;
            for (let number = first; number <= last; number++) {
              const quote = quotes?.get(number);
              if (!quote) continue;
              const line = doc.line(number);
              add(from, line.from - 1);
              const { node } = view.domAtPos(line.to), element = node instanceof HTMLElement ? node : node.parentElement;
              const box = element?.closest('.cm-line')?.getBoundingClientRect();
              const end = Math.min(range.to, line.to);
              let start = line.from, empty = true;
              for (const hidden of quote.markers) {
                add(Math.max(from, start), Math.min(end, hidden.from), box);
                if (hidden.from > start) empty = false;
                start = hidden.to;
              }
              add(Math.max(from, start), end, box);
              if (box && empty && start === line.to && range.to > line.from && from <= line.to) {
                markers.push(new RectangleMarker(name, box.left - baseLeft, box.top - baseTop, 2, box.height));
              }
              from = line.to + 1;
            }
            add(from, range.to);
          }
          return markers;
        },
      }),
      EditorView.contentAttributes.of({ 'aria-label': presentation === 'full' ? 'Message koa' : 'Reply', ...(presentation === 'inline' ? { tabindex: '-1' } : {}) }),
      hint.of(placeholder(label)),
      locked.of(EditorState.readOnly.of(false)),
      EditorView.updateListener.of(update => {
        if (update.docChanged) { refreshMode(); if (!recalling) prompts.reset(); }
        if (update.docChanged || update.selectionSet) handlers.input(update.docChanged && update.transactions.some(transaction => transaction.annotation(Transaction.userEvent) !== undefined));
      }),
    ],
  });
  return {
    empty,
    selection: () => ({ anchor: view.state.selection.main.anchor, head: view.state.selection.main.head }),
    destroy: () => view.destroy(),
    resetCompletion: completions.reset,
    plain(value: boolean) { plain = value; completions.reset(); view.dispatch({ effects: setPlain.of(value) }); refreshMode(); },
    bash: () => view.state.field(mode),
    running(value: boolean) { running = value; refreshMode(); },
    text: () => view.state.doc.toString(),
    setText(text: string, selection = { anchor: text.length, head: text.length }) { prompts.reset(); view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection }); },
    insert(text: string) { view.dispatch(view.state.replaceSelection(text), { scrollIntoView: true, userEvent: 'input.type' }); },
    readonly(value: boolean) { if (value !== view.state.readOnly) view.dispatch({ effects: locked.reconfigure(EditorState.readOnly.of(value)) }); },
    focus: () => view.focus(),
    hasFocus: () => view.hasFocus,
    composing: () => view.compositionStarted,
    placeholder(text: string) { if (text !== label) { label = text; view.dispatch({ effects: hint.reconfigure(placeholder(text)) }); } },
  };
}
