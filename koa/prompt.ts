import type { Attachment } from './koa-records.ts';

export function decodePrompt(source: string, attachments: readonly Attachment[]): { text: string } {
  const paths = attachments.filter(file => file.kind === 'file').map(file => file.path).join('\n');
  const text = paths && source === paths ? '' : paths && source.endsWith('\n' + paths) ? source.slice(0, -paths.length - 1) : source;
  return { text };
}

export const slashCommand = (text: string) => /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());

// The user can type a key after /login, which belongs in no store.
export function storedText(text: string): string {
  const [, name, args] = slashCommand(text) ?? [];
  return args && (name === 'login' || name === 'logout') ? `/${name} ` : text;
}
// After other text a /login is no command, so its key would stay; before other text it would take that text along.
// A spoken text is no command.
export function joinTexts(texts: readonly (string | undefined)[], spoken: ReadonlySet<string | undefined> = new Set()): string {
  const filled = texts.filter(text => !!text), prompts = filled.filter(text => spoken.has(text) || !/^log(in|out)$/.test(slashCommand(text ?? '')?.[1] ?? ''));
  return (prompts.length ? prompts : filled.slice(-1)).join('\n\n');
}

export function bashCommand(text: string): { command: string; excludeFromContext: boolean; prefixLength: 1 | 2 } | undefined {
  if (!text.startsWith('!')) return;
  const prefixLength = text.startsWith('!!') ? 2 : 1;
  return { command: text.slice(prefixLength).trimStart(), excludeFromContext: prefixLength === 2, prefixLength };
}

