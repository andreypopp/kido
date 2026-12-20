import { StateEffect, StateField, type EditorState } from '@codemirror/state';
import { bashCommand } from '../prompt.ts';
import { autocompletion, acceptCompletion, closeCompletion, completionStatus, currentCompletions, moveCompletionSelection, pickedCompletion, selectedCompletion, startCompletion, type Completion, type CompletionContext } from '@codemirror/autocomplete';
import { Decoration, showTooltip, tooltips, ViewPlugin, EditorView, WidgetType, type Command } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { fileToken, slashToken } from '../token.ts';

import { callSignal } from './call.ts';
import { calls } from '../koa-calls.ts';
import { dots } from './working.ts';
import type { CompletionOption, CompletionResult, ShellCompletion } from '../koa-records.ts';

type Feedback = 'idle' | 'pending' | 'none';
class Pending extends WidgetType {
  eq() { return true; }
  toDOM() { return dots(); }
}

export function completion(send: () => void, mode: StateField<ReturnType<typeof bashCommand>>, enabled: () => boolean) {
  const layer = document.createElement('div');
  layer.className = 'completion-layer';
  const options = new WeakMap<Completion, CompletionOption>();
  const setFeedback = StateEffect.define<Feedback>();
  const feedback = StateField.define<Feedback>({
    create: () => 'idle',
    update(value, transaction) {
      if (transaction.docChanged || transaction.selection) value = 'idle';
      for (const effect of transaction.effects) if (effect.is(setFeedback)) value = effect.value;
      return value;
    },
    provide: field => [
      showTooltip.compute([field], state => state.field(field) === 'none' ? { pos: state.selection.main.head, above: true, create: () => {
        const dom = document.createElement('div');
        dom.className = 'cm-tooltip-autocomplete koa-complete ko-row-group empty'; dom.textContent = 'no completions';
        return { dom };
      } } : null),
      EditorView.decorations.of(view => view.state.field(field) === 'pending' && !currentCompletions(view.state).length ? Decoration.set([Decoration.widget({ widget: new Pending(), side: 1 }).range(view.state.selection.main.head)]) : Decoration.none),
    ],
  });
  const active = (command: Command): Command => view => completionStatus(view.state) === 'active' && command(view);
  let editor: EditorView | undefined;
  const query = async (text: string, pos: number, signal: AbortSignal): Promise<CompletionResult | undefined> => {
    return calls.complete({ sessionId: document.body.dataset.sessionId || undefined, view: document.body.dataset.boundView || undefined, text, pos }, callSignal(signal));

  };
  let shell: { type: 'idle' } | { type: 'pending'; controller: AbortController } | { type: 'none' } | { type: 'list'; result: ShellCompletion; to: number } = { type: 'idle' };
  let pendingTimer: ReturnType<typeof setTimeout> | undefined, noneTimer: ReturnType<typeof setTimeout> | undefined, promptRequest: AbortController | undefined;
  let applying = false;
  const show = (value: Feedback) => { if (editor && editor.state.field(feedback) !== value) editor.dispatch({ effects: setFeedback.of(value) }); };
  const reset = () => { if (shell.type === 'pending') shell.controller.abort(); clearTimeout(pendingTimer); clearTimeout(noneTimer); promptRequest?.abort(); promptRequest = undefined; shell = { type: 'idle' }; if (editor) { show('idle'); closeCompletion(editor); } };
  const shellTab: Command = view => {
    if (!enabled() || !view.state.field(mode)) return false;
    if (shell.type === 'pending') return true;
    if (shell.type === 'list' && completionStatus(view.state) === 'active') return moveCompletionSelection(true)(view);
    reset();
    const controller = new AbortController(), doc = view.state.doc, pos = view.state.selection.main.head;
    shell = { type: 'pending', controller };
    pendingTimer = setTimeout(() => show('pending'), 150);
    void (async () => {
      try {
        const result = await query(doc.toString(), pos, controller.signal);
        if (controller.signal.aborted || view.state.doc !== doc || view.state.selection.main.head !== pos) return;
        if (result?.type !== 'shell') { reset(); return; }
        clearTimeout(pendingTimer);
        if (!result.options.length) { shell = { type: 'none' }; show('none'); noneTimer = setTimeout(reset, 1500); return; }
        show('idle');
        applying = true;
        try {
          if (result.options.length === 1 && !result.more) {
            const item = result.options[0];
            view.dispatch({ changes: { from: result.from, to: result.to, insert: item.insert }, selection: { anchor: result.from + item.insert.length }, userEvent: 'input.complete' });
            reset(); return;
          }
          const current = view.state.doc.sliceString(result.from, pos);
          let to = result.to;
          if (result.common.length > current.length) {
            view.dispatch({ changes: { from: result.from, to: result.to, insert: result.common }, selection: { anchor: result.from + result.common.length }, userEvent: 'input.complete' });
            to = result.from + result.common.length;
          }
          shell = { type: 'list', result, to }; startCompletion(view);
        } finally { applying = false; }
      } catch (error) { if (!controller.signal.aborted) { reset(); console.error(error); } }
    })();
    return true;
  };
  const possible = (state: EditorState, pos: number) => {
    if (!enabled()) return false;
    for (let node: ReturnType<typeof syntaxTree>['topNode'] | null = syntaxTree(state).resolveInner(pos, -1); node; node = node.parent) {
      if (node.name === 'InlineCode' || node.name === 'FencedCode' || node.name === 'CodeBlock') return false;
    }
    const line = state.doc.lineAt(pos);
    return fileToken(line.text.slice(0, pos - line.from)) !== undefined || slashToken(state.doc.toString(), pos) !== undefined;
  };
  const source = async (context: CompletionContext) => {
    if (!enabled()) return null;
    const bang = context.state.field(mode), text = context.state.doc.toString();
    if (bang) {
      if (shell.type !== 'list' || !context.explicit) return null;
      const result = shell.result;
      return { from: result.from, to: shell.to, filter: false, options: result.options.map(item => ({ label: item.label, apply(view, completion, from, to) {
        applying = true;
        try { view.dispatch({ changes: { from, to, insert: item.insert }, selection: { anchor: from + item.insert.length }, annotations: pickedCompletion.of(completion), userEvent: 'input.complete' }); reset(); }
        finally { applying = false; }
      } } satisfies Completion)) };
    }
    if (!possible(context.state, context.pos)) return null;
    const controller = new AbortController();
    context.addEventListener('abort', () => controller.abort(), { onDocChange: true });
    promptRequest = controller;
    const timer = setTimeout(() => { if (promptRequest === controller) show('pending'); }, 150);
    controller.signal.addEventListener('abort', () => clearTimeout(timer));
    try {
      const result = await query(text, context.pos, controller.signal);
      if (result?.type !== 'prompt' || !result.options.length || context.aborted) return null;
      return {
        from: result.from, to: result.to, filter: false,
        options: result.options.map(item => {
          const completion: Completion = { label: item.label, detail: item.detail, displayLabel: item.kind === 'directory' ? item.label.slice(0, -1) : item.label, apply(view, completion, from, to) {
            view.dispatch({ changes: { from, to, insert: item.insert }, selection: { anchor: from + (item.cursor ?? item.insert.length) }, annotations: pickedCompletion.of(completion), userEvent: 'input.complete', scrollIntoView: true });
          } };
          options.set(completion, item);
          return completion;
        }),
        getMatch(completion: Completion) {
          const item = options.get(completion);
          if (!item || (item.kind !== 'command' && item.kind !== 'agent')) return [];
          const ranges: number[] = [];
          for (const index of item.matched) { if (ranges.at(-1) === index) ranges[ranges.length - 1] = index + 1; else ranges.push(index, index + 1); }
          return ranges;
        },
      };
    } catch (error) { if (!controller.signal.aborted) console.error(error); return null; }
    finally { clearTimeout(timer); if (promptRequest === controller) { promptRequest = undefined; show('idle'); } }
  };
  const move = (forward: boolean): Command => active(view => !view.compositionStarted && (moveCompletionSelection(forward)(view), true));
  const tab: Command = view => {
    if (view.state.field(mode)) { shellTab(view); return true; }
    if (completionStatus(view.state) === 'active') { acceptCompletion(view); return true; }
    return promptRequest !== undefined || possible(view.state, view.state.selection.main.head);
  };
  return {
    reset,
    extension: [
      ViewPlugin.define(view => {
        editor = view; document.body.append(layer);
        return { destroy() { editor = undefined; reset(); layer.remove(); } };
      }),
      EditorView.updateListener.of(update => {
        if (!applying && shell.type !== 'idle' && (update.docChanged || update.selectionSet)) reset();
        const list = layer.querySelector('.koa-complete > ul');
        if (!list) return;
        if (shell.type === 'list' && shell.result.more && !list.querySelector('.row.more')) {
          const more = document.createElement('div');
          more.className = 'row more ko-row-group'; more.textContent = `… ${shell.result.more} more, type to narrow`;
          more.setAttribute('role', 'presentation'); more.onmousedown = event => event.preventDefault();
          list.append(more);
        }
        const row = list.querySelector('.row.pending');
        if (update.state.field(feedback) !== 'pending') row?.remove();
        else if (!row) {
          const pending = document.createElement('div');
          pending.className = 'row pending ko-row-group'; pending.setAttribute('role', 'presentation'); pending.onmousedown = event => event.preventDefault();
          pending.append(dots()); list.append(pending);
        } else if (list.lastElementChild !== row) list.append(row);
      }),
      feedback,
      tooltips({ position: 'absolute', parent: layer, tooltipSpace() {
        const style = getComputedStyle(layer), shift = parseFloat(style.paddingRight), gap = parseFloat(style.paddingTop);
        return { left: parseFloat(style.paddingLeft) + shift, right: innerWidth - parseFloat(style.scrollPaddingRight) + shift, top: gap, bottom: innerHeight - gap };
      } }),
      autocompletion({ override: [source], defaultKeymap: false, icons: false, aboveCursor: true, activateOnTypingDelay: 20, interactionDelay: 0, maxRenderedOptions: 200, tooltipClass: () => 'koa-complete' + (shell.type === 'list' ? ' sh' : ''), optionClass: completion => { const item = options.get(completion); return 'ko-row ko-row-fill' + (item ? ' cm-completion-' + item.kind : ''); }, addToOptions: [{ position: 90, render(completion) {
        const item = options.get(completion);
        if (!item || (item.kind !== 'command' && item.kind !== 'agent')) return null;
        const tag = document.createElement('span');
        tag.className = 'cm-completionKind ko-row-tag';
        tag.textContent = item.kind === 'command' ? item.source === 'prompt' ? 'template' : item.source === 'builtin' ? 'built-in' : item.source : item.kind === 'agent' ? 'agent' : '';
        return tag;
      } }] }),
    ],
    keys: [
      { key: 'ArrowDown', run: move(true) },
      { key: 'ArrowUp', run: move(false) },
      { key: 'Ctrl-n', run: move(true) },
      { key: 'Ctrl-p', run: move(false) },
      { key: 'Tab', run: tab },
      { key: 'Shift-Tab', run: tab },
      { key: 'Enter', run: active(view => { const selected = selectedCompletion(view.state); if (!selected || !acceptCompletion(view)) return false; if (options.get(selected)?.kind === 'command') send(); return true; }) },
      { key: 'Escape', run: (view: EditorView) => { const open = shell.type !== 'idle' || completionStatus(view.state) !== null; reset(); return open; } },
    ],
  };
}
