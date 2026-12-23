import { Marked, type Token, type Tokens } from 'marked';
import { plain } from './markdown-line.ts';

const parser = new Marked();

const inline = (tokens: readonly Token[]) => plain(tokens, token => {
  switch (token.type) {
    case 'html': return /^<br\b/i.test(token.raw) ? ' ' : '';
    case 'checkbox': return '';
    case 'image': return token.text || '(image)';
    case 'link': return token.raw.startsWith('[') && token.text !== token.href ? undefined : '(link)';
  }
}).replace(/\s+/g, ' ').trim();

const isList = (token: Token): token is Tokens.List => token.type === 'list';
const isTable = (token: Token): token is Tokens.Table => token.type === 'table';

function listLines(list: Tokens.List): string[] {
  return list.items.flatMap((item, index) => {
    const text = paragraphs(item.tokens.filter(token => !isList(token))).join(' ');
    return [(list.ordered ? `${Number(list.start) + index}. ` : '') + text, ...item.tokens.filter(isList).flatMap(listLines)];
  });
}

function paragraphs(tokens: readonly Token[]): string[] {
  return tokens.flatMap(token => {
    if (isList(token)) return [listLines(token).join('\n')];
    if (isTable(token)) return [`(table: ${token.header.map(cell => inline(cell.tokens)).join(', ')})`];
    switch (token.type) {
      case 'code': return ['(code)'];
      case 'blockquote': return paragraphs(token.tokens ?? []);
      case 'space': case 'hr': case 'html': case 'def': case 'checkbox': return [];
      default: return [inline('tokens' in token && token.tokens ? token.tokens : [token])];
    }
  }).filter(Boolean);
}

export const speech = (markdown: string): string => paragraphs(parser.lexer(markdown)).join('\n\n');

export function cut(text: string, limit: number, ending: string): string {
  if (text.length <= limit) return text;
  const paragraph = text.lastIndexOf('\n\n', limit);
  if (paragraph >= limit / 2) return text.slice(0, paragraph) + ending;
  const sentence = [...text.slice(0, limit + 1).matchAll(/(?<!\d)[.!?…]["'”’)\]]*(?=\s)|\S(?=\n)/gu)].at(-1);
  const end = sentence ? sentence.index + sentence[0].length : 0;
  if (end >= limit / 2) return text.slice(0, end) + ending;
  const word = text.slice(0, limit + 1).search(/\s\S*$/);
  if (word > 0) return text.slice(0, word) + ending;
  return text.slice(0, /[\ud800-\udbff]/.test(text[limit - 1]) ? limit - 1 : limit) + ending;
}
