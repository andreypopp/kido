import { leaves } from './find.ts';
import type { Transcript } from './engine.ts';

const selectionExcluded = ['button', 'time', '.ko-option-set', '.message-time', '.ko-time', '.ko-run-mark', '.waiting-mode', '.outcome',
  '.post-name', '.new-messages', '.transcript-run>.ko-run-line'];
export function selectionMarkdown(root: Node): string {
  const render = (part: Node): string => {
    if (part.nodeType === 3 || !(part instanceof Element) || part.tagName === '#text') return part.textContent ?? '';
    const tag = part.tagName.toLowerCase();
    const children = Array.from(part.childNodes);
    const text = children.length ? children.map(render).reduce((text, next) => text.endsWith('\n') && next.startsWith('\n') ? text.replace(/\n+$/,
      '\n\n') + next.replace(/^\n+/, '') : text + next, '') : part.textContent ?? '';
    switch (tag) {
      case 'br': return '\n';
      case 'strong': case 'b': return text ? '**' + text + '**' : '';
      case 'em': case 'i': return text ? '*' + text + '*' : '';
      case 'del': return text ? '~~' + text + '~~' : '';
      case 'code': {
        const fence = '`'.repeat(Math.max(1, ...Array.from(text.matchAll(/`+/g), match => match[0].length + 1)));
        const pad = text.startsWith('`') || text.endsWith('`') || text.startsWith(' ') && text.endsWith(' ') ? ' ' : '';
        return fence + pad + text + pad + fence;
      }
      case 'pre': {
        const code = Array.from(part.children).find(child => child.tagName === 'CODE'), source = code?.textContent ?? part.textContent ?? '';
        if (part.classList.contains('ko-run-output')) return '\n\n' + source + '\n\n';
        const fence = '`'.repeat(Math.max(3, ...Array.from(source.matchAll(/`+/g), match => match[0].length + 1)));
        const language = code?.className.match(/(?:^|\s)language-([^\s]+)/)?.[1] ?? '';
        return '\n\n' + fence + language + '\n' + source.replace(/\n$/, '') + '\n' + fence + '\n\n';
      }
      case 'a': return '[' + text + '](' + (part.getAttribute('href') ?? '') + ')';
      case 'img': return part.getAttribute('alt') ?? '';
      case 'ul': case 'ol': return '\n\n' + Array.from(part.children).map((child, index) => {
        const prefix = tag === 'ol' ? String(Number(part.getAttribute('start') ?? 1) + index) + '. ' : '- ';
        return prefix + render(child).trim().replace(/\n/g, '\n' + ' '.repeat(prefix.length));
      }).join('\n') + '\n\n';
      case 'blockquote': return '\n\n' + text.trim().split('\n').map(line => '> ' + line).join('\n') + '\n\n';
      case 'hr': return '\n\n---\n\n';
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': return '\n\n' + '#'.repeat(Number(tag[1])) + ' ' + text.trim() + '\n\n';
      case 'table': {
        const rows = Array.from(part.querySelectorAll('tr')).map(row => '| ' + Array.from(row.children).map(cell => render(cell).trim().replaceAll('|',
          '\\|')).join(' | ') + ' |');
        if (rows.length) rows.splice(1, 0, '| ' + Array.from(part.querySelectorAll('tr')[0].children).map(() => '---').join(' | ') + ' |');
        return '\n\n' + rows.join('\n') + '\n\n';
      }
      case 'p': case 'div': return text ? '\n\n' + text.trim() + '\n\n' : '';
      default: return text;
    }
  };
  return render(root).trim();
}

export function createCopy(transcript: Transcript, deps: { items(): HTMLElement; prompt(): HTMLElement; text(): string | Promise<string> }) {
  function whole() {
    const selection = getSelection();
    if (!selection || !transcript.view.rows.length || !selection.rangeCount || selection.isCollapsed) return false;
    const content = leaves(deps.items()), first = content[0], last = content.at(-1);
    if (!first || !last) return false;
    const range = selection.getRangeAt(0), length = last.textContent?.length ?? 0;
    const top = range.startContainer === first && range.startOffset === 0 || selection.containsNode(first, false);
    const bottom = range.endContainer === last && range.endOffset === length || selection.containsNode(last, false);
    return first !== last && top && bottom;
  }
  function pinned(): [string, string] | undefined {
    const selection = getSelection();
    if (!selection || !selection.rangeCount || selection.isCollapsed || whole()) return undefined;
    const range = selection.getRangeAt(0), list = deps.items(), keys = [...list.children].flatMap(child => child instanceof HTMLElement
      && child.dataset.key !== undefined ? [child.dataset.key] : []);
    const first = transcript.rowKey(range.startContainer), last = transcript.rowKey(range.endContainer);
    const from = first ?? (last !== undefined && list.compareDocumentPosition(range.startContainer) & 2 ? keys[0] : undefined);
    const to = last ?? (first !== undefined && list.compareDocumentPosition(range.endContainer) & 4 ? keys[keys.length - 1] : undefined);
    return from === undefined || to === undefined ? undefined : [from, to];
  }
  function selected(selection: Selection | null) {
    const prompt = deps.prompt(), items = deps.items();
    return !!selection && !selection.isCollapsed && !prompt.contains(selection.anchorNode) && !prompt.contains(selection.focusNode) && (whole()
      || items.contains(selection.anchorNode) && items.contains(selection.focusNode));
  }
  function clean(host: HTMLElement) {
    for (const selector of selectionExcluded) for (const child of host.querySelectorAll(selector)) child.remove();
    for (const option of host.querySelectorAll('.ko-option')) option.replaceWith(...Array.from(option.childNodes));
  }
  function content(selection: Selection) {
    const host = document.createElement('div'); host.append(selection.getRangeAt(0).cloneContents());
    clean(host);
    return { text: whole() ? deps.text() : selectionMarkdown(host), html: host.innerHTML };
  }
  function marked() {
    const row = transcript.copyMarkedRow();
    if (!row) return;
    const host = document.createElement('div'); host.append(...row.childNodes);
    clean(host);
    return { text: selectionMarkdown(host), html: host.innerHTML };
  }
  return { whole, pinned, selected, content, marked };
}
