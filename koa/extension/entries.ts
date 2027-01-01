// How koa stores an entry of a session. Node loads this file outside the bundle too, so it imports nothing of koa and holds no state.
import { copyJson, type JsonValue } from '@earendil-works/chord/json';
import type { ImageContent, Message, TextContent } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { EntryDraft, EntryRecord } from '@earendil-works/pi-durable';

export const BASH = 'koa.bash', USER = 'koa.user', CUSTOM = 'koa.custom', ABORTED = 'koa.aborted', SESSION = 'koa.session';
export type BashExecution = Extract<Extract<SessionEntry, { type: 'message' }>['message'], { role: 'bashExecution' }>;
export type StoredPerson = { login: string; name?: string; owner: boolean };
export type InputData = { topic?: string; sendId?: string; text?: string; attachments?: JsonValue; spoken?: true; person?: StoredPerson };   // what koa stores in the entry of an input
export type StoredEntry = SessionEntry & { input?: InputData };

export const isKoaType = (customType: string): boolean => /^(?:ko-|kido-|koa\.|branch_summary$)/.test(customType);
export const textOf = (content: string | readonly { type: string; text?: string }[]): string => typeof content === 'string' ? content : content.flatMap(({ type, text = '' }) => type === 'text' ? [text] : []).join('\n');
export const object = (value: JsonValue | undefined): { [key: string]: JsonValue } | undefined => typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
export const isTime = (value: JsonValue | undefined): value is number => typeof value === 'number' && Number.isFinite(value);
// Durable stamps the message of an input when it places it; `data.at` is the time when it was sent.
export function messageTime({ kind, data }: EntryRecord, message: Message): number {
  const at = kind === USER || kind === CUSTOM ? object(data)?.at : undefined;
  return isTime(at) ? at : message.timestamp;
}
export function envelope(data: JsonValue | undefined): { at: number; value: JsonValue } | undefined {
  const facts = object(data);
  return facts && isTime(facts.at) && facts.value !== undefined ? { at: facts.at, value: facts.value } : undefined;
}
export function decodeBash(data: JsonValue | undefined): BashExecution | undefined {
  const value = object(data);
  if (!value || typeof value.command !== 'string' || typeof value.output !== 'string' || !isTime(value.timestamp)) return;
  return { role: 'bashExecution', command: value.command, output: value.output, exitCode: typeof value.exitCode === 'number' ? value.exitCode : undefined,
    cancelled: value.cancelled === true, truncated: value.truncated === true, timestamp: value.timestamp,
    ...(typeof value.fullOutputPath === 'string' && { fullOutputPath: value.fullOutputPath }), ...(typeof value.fullOutputError === 'string' && { fullOutputError: value.fullOutputError }),
    ...(value.excludeFromContext === true && { excludeFromContext: true }) };
}

export const customDraft = (customType: string, data: JsonValue, at: number): EntryDraft => ({ kind: customType, data: { at, value: data } });
export const messageDraft = ({ content, ...data }: { customType: string; content: string | (TextContent | ImageContent)[]; display: boolean; details?: JsonValue }, at: number): EntryDraft => ({
  kind: CUSTOM, data: copyJson({ at, ...data }, { omitUndefinedProperties: true }), model: [{ role: 'user', content: typeof content === 'string' ? [{ type: 'text', text: content }] : content, timestamp: at }],
});

export function personOf(value: unknown): StoredPerson | undefined {
  if (typeof value !== 'object' || value === null || !('login' in value) || !('owner' in value)) return;
  const { login, owner } = value, name = 'name' in value ? value.name : undefined;
  if (typeof login !== 'string' || !login || typeof owner !== 'boolean' || name !== undefined && (typeof name !== 'string' || !name)) return;
  return { login, owner, ...(name !== undefined && { name }) };
}
export const writtenBy = (value: unknown): { person?: StoredPerson } => {
  const person = personOf(value);
  return person ? { person } : {};
};

export const COMPACTION_WRAPPER = ['The conversation history before this point was compacted into the following summary:\n\n<summary>\n', '\n</summary>'] as const;
export const BRANCH_WRAPPER = ['The following is a summary of a branch that this conversation came back from:\n\n<summary>\n', '</summary>'] as const;
const unwrapped = (text: string, [start, end]: typeof COMPACTION_WRAPPER | typeof BRANCH_WRAPPER) => text.startsWith(start) && text.endsWith(end) ? text.slice(start.length, -end.length) : text;
const inputOf = (facts: { [key: string]: JsonValue } | undefined): Pick<StoredEntry, 'input'> => facts ? { input: {
  ...(typeof facts.topic === 'string' && { topic: facts.topic }), ...(typeof facts.sendId === 'string' && { sendId: facts.sendId }),
  ...(typeof facts.text === 'string' && { text: facts.text }), ...(facts.attachments !== undefined && { attachments: facts.attachments }), ...(facts.spoken === true && { spoken: true as const }), ...writtenBy(facts.person) } } : {};
type InputContent = string | (TextContent | ImageContent)[];
// Durable can stamp several inputs with the same time. Keep their request ids through context edits.
export function markInput(content: InputContent, request: string): InputContent {
  const blocks = typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content;
  return blocks.map((block, index) => index ? block : { ...block, koaInput: request });
}
export function readInput(content: InputContent): { content: InputContent; request?: string } {
  if (typeof content === 'string' || !content[0] || !('koaInput' in content[0])) return { content };
  const { koaInput, ...first } = content[0];
  return { content: [first, ...content.slice(1)], request: typeof koaInput === 'string' ? koaInput : undefined };
}
export const sessionEntry = (entry: EntryRecord): StoredEntry => {
  const { kind, data } = entry, raw = entry.model?.[0], custom = envelope(data);
  const message = raw?.role === 'user' ? { ...raw, content: readInput(raw.content).content } : raw;
  const base = (at: number) => ({ id: String(entry.id), parentId: null, timestamp: new Date(Math.abs(at) <= 8.64e15 ? at : 0).toISOString() });
  switch (kind) {
    case USER: {
      if (!message) break;
      const timestamp = messageTime(entry, message);
      return { ...base(timestamp), type: 'message', message: { ...message, timestamp }, ...inputOf(object(data)) };
    }
    case 'pi.user': case 'pi.assistant': case 'pi.system':
      if (message) return { ...base(message.timestamp), type: 'message', message };
      break;
    case 'pi.tool-result': {
      if (message?.role !== 'toolResult') break;
      const diagnostics = object(data)?.diagnostics, last = message.content.at(-1);
      if (!Array.isArray(diagnostics) || !diagnostics.length || last?.type !== 'text' || !last.text.startsWith('<harness>\n') || !last.text.endsWith('\n</harness>')) return { ...base(message.timestamp), type: 'message', message };
      return { ...base(message.timestamp), type: 'message', message: { ...message, content: [...message.content.slice(0, -1), ...diagnostics.flatMap(diagnostic => {
        const text = object(diagnostic)?.message;
        return typeof text === 'string' ? [{ type: 'text' as const, text }] : [];
      })] } };
    }
    case ABORTED: {
      const at = object(data)?.at;
      if (typeof at === 'number') return { ...base(at), type: 'message', message: { role: 'assistant', content: [], api: '', provider: '', model: '', stopReason: 'aborted', timestamp: at,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } };
      break;
    }
    case BASH: {
      const bash = decodeBash(data);
      if (bash) return { ...base(bash.timestamp), type: 'message', message: bash };
      break;
    }
    case CUSTOM: {
      const facts = object(data);
      if (message?.role === 'user' && facts?.customType === 'branch_summary') return { ...base(messageTime(entry, message)), type: 'branch_summary', fromId: 'root', summary: unwrapped(textOf(message.content), BRANCH_WRAPPER) };
      if (message?.role === 'user' && typeof facts?.customType === 'string') return { ...base(messageTime(entry, message)), type: 'custom_message', customType: facts.customType,
        content: typeof message.content === 'string' ? message.content : [...message.content], display: facts.display === true, ...(facts.details !== undefined && { details: facts.details }), ...inputOf(facts) };
      break;
    }
    case 'pi.compaction': {
      if (message?.role !== 'user') break;
      return { ...base(message.timestamp), type: 'compaction', summary: unwrapped(textOf(message.content), COMPACTION_WRAPPER), firstKeptEntryId: String(entry.head ?? entry.id), tokensBefore: 0 };
    }
    case SESSION: {
      const name = object(custom?.value)?.name;
      if (custom && (typeof name === 'string' || name === null)) return { ...base(custom.at), type: 'session_info', ...(name !== null && { name }) };
    }
  }
  return { ...base(custom?.at ?? 0), type: 'custom', customType: kind, data: custom ? custom.value : data };
};
