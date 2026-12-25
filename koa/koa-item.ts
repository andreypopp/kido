import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ItemRow, StoredEntry } from './koa-contract.ts';
import { agentDetails, agentRef, jobRef, noticeDetails, streamDetails } from './koa-delivery.ts';
import { isKoaType } from './extension/entries.ts';
import type { AgentCall, Annotation, Assistant, Attachment, BashResult, Block, CommandResult, ImageRef, Item, NotifyLevel, PostTarget, Text } from './koa-records.ts';
import { assistantRange, rowRange, type RangeFact } from './koa-run-feed.ts';
import { decodePrompt } from './prompt.ts';
import { isAgentFailure, parseTopicId, type AgentOutcome, type AgentRef, type JobRef, type TopicId } from './records.ts';
import { countedMessage, filingRole, firstRunPart, type Role } from './runs.ts';
import { utf8Prefix } from './line.ts';
import { contentText, isRecord, type Content } from './text.ts';

const MAX_ARGS_BYTES = 4 * 1024;
const MAX_RESULT_BYTES = 16 * 1024;
export type ToolBlock = Extract<Block, { type: 'tool' }>;
export type AssistantMessage = Extract<AgentMessage, { role: 'assistant' }>;

function cap(text: string, limit = MAX_RESULT_BYTES): Text {
  const prefix = utf8Prefix(text, limit);
  return { text: prefix, cut: Buffer.byteLength(text) - Buffer.byteLength(prefix) };
}
export const capText = (text: string): Text => cap(text);
export const textResult = (text: string, level: NotifyLevel): CommandResult => ({ type: 'text', level, text: capText(text) });

export function appendBashOutput(output: Text, delta: string): Text {
  const bytes = Buffer.from(output.text + delta);
  let start = Math.max(0, bytes.length - MAX_RESULT_BYTES);
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  return { text: bytes.toString('utf8', start), cut: output.cut + start };
}
export function bashResult(value: { output: string; exitCode?: number; cancelled: boolean; truncated: boolean; fullOutputPath?: string }): BashResult {
  return { output: cap(value.output), cancelled: value.cancelled, truncated: value.truncated, ...(value.exitCode === undefined ? {} : { exit: value.exitCode }), ...(value.fullOutputPath === undefined ? {} : { fullOutputPath: value.fullOutputPath }) };
}

function outcome(value: unknown): AgentOutcome | undefined {
  if (!isRecord(value)) return;
  if (value.ok === true) return { ok: true };
  if (value.ok === false && typeof value.message === 'string' && isAgentFailure(value.failure)) return { ok: false, failure: value.failure, message: cap(value.message).text };
}
function agentCall(name: string, value: unknown): AgentCall | undefined {
  if (!isRecord(value)) return;
  if (name === 'spawn_agent' && typeof value.name === 'string') return { direction: 'out', to: { name: value.name }, text: cap(typeof value.task === 'string' ? value.task : ''), call: { tool: 'spawn', fork: value.fork === true, ...(typeof value.model === 'string' ? { model: value.model } : {}), ...(typeof value.runtime === 'string' ? { runtime: value.runtime } : {}) } };
  if (name !== 'message_agent' || typeof value.to !== 'string' || typeof value.message !== 'string') return;
  const mode = value.mode ?? 'message';
  if (mode !== 'message' && mode !== 'steer' && mode !== 'interrupt-and-steer') return;
  return { direction: 'out', to: { name: value.to.replace(/^@/, '') }, text: cap(value.message), call: { tool: 'message', mode } };
}

const sameText = (a: Text | undefined, b: Text | undefined): boolean => a?.text === b?.text && a?.cut === b?.cut;
export const sameTiming = (a: Block, b: Block): boolean => a.started === b.started && a.ended === b.ended;
function sameJob(a: JobRef | undefined, b: JobRef | undefined): boolean {
  return a === b || !!a && !!b && a.id === b.id && a.name === b.name && a.service === b.service && a.log === b.log && a.command === b.command && a.startedAt === b.startedAt;
}
function sameAgent(a: AgentCall | undefined, b: AgentCall | undefined): boolean {
  return a === b || !!a && !!b && a.to.name === b.to.name && a.to.session === b.to.session && a.to.pane === b.to.pane && sameText(a.text, b.text)
    && (a.call.tool === 'spawn' && b.call.tool === 'spawn' ? a.call.model === b.call.model && a.call.fork === b.call.fork && a.call.runtime === b.call.runtime : a.call.tool === 'message' && b.call.tool === 'message' && a.call.mode === b.call.mode)
    && (a.outcome === b.outcome || !!a.outcome && !!b.outcome && a.outcome.ok === b.outcome.ok && (a.outcome.ok || !b.outcome.ok && a.outcome.failure === b.outcome.failure && a.outcome.message === b.outcome.message));
}
export function sameBlock(a: Block, b: Block): boolean {
  if (a.type !== b.type) return false;
  if (a.type !== 'tool' && b.type !== 'tool') return a.text === b.text && a.redacted === b.redacted && (a.type === 'text' || sameTiming(a, b));
  if (a.type !== 'tool' || b.type !== 'tool') return false;
  const left = 'result' in a.state ? a.state.result?.images : undefined, right = 'result' in b.state ? b.state.result?.images : undefined;
  return sameTiming(a, b) && a.durationMs === b.durationMs && a.exit === b.exit && a.id === b.id && a.name === b.name && JSON.stringify(a.post) === JSON.stringify(b.post) && sameAgent(a.agent, b.agent) && sameJob(a.job, b.job) && sameText(a.args, b.args) && a.state.type === b.state.type
    && sameText('result' in a.state ? a.state.result : undefined, 'result' in b.state ? b.state.result : undefined)
    && left?.length === right?.length && (left?.every((ref, index) => ref === right?.[index]) ?? true)
    && (a.state.type !== 'done' || b.state.type === 'done' && a.state.error === b.state.error);
}

type Target = (call: string, args: Record<string, unknown>) => PostTarget | undefined;
export function messageBlocks(message: AssistantMessage, root: boolean, target: Target, previous: readonly Block[] = [], known: (call: string) => ToolBlock | undefined = () => undefined): Block[] {
  // The arguments of a call that a stop cut are a part, for example half a command. It did not run, so it shows none.
  const cut = message.stopReason === 'aborted' ? message.content.length - 1 : -1;
  return message.content.map((block, index): Block => {
    const old = previous[index];
    if (block.type === 'text') return { type: root ? 'output' : 'text', text: block.text, ...(old?.type === 'output' ? { started: old.started, ended: old.ended } : {}) };
    if (block.type === 'thinking') return { type: 'thinking', text: block.thinking, redacted: !!block.redacted, ...(old?.type === 'thinking' ? { started: old.started, ended: old.ended } : {}) };
    const existing = index === cut ? undefined : known(block.id), args = index === cut ? {} : block.arguments, begun = existing && existing.state.type !== 'pending' ? existing : undefined;
    const next: ToolBlock = { ...existing, type: 'tool', id: block.id, name: block.name, args: begun?.args ?? cap(JSON.stringify(args), MAX_ARGS_BYTES), state: existing?.state ?? { type: 'pending' } };
    const card = begun ? begun.agent : agentCall(block.name, args);
    if (card) next.agent = sameAgent(existing?.agent, card) ? existing?.agent : card;
    const post = root && block.name === 'post_message' ? target(block.id, args) : undefined;
    if (post) next.post = post;
    return next;
  });
}
export function notRun(blocks: readonly Block[]): void {
  for (const block of blocks) if (block.type === 'tool' && block.state.type === 'pending') block.state = { type: 'not_run' };
}
export type ToolResult = { type: 'running'; content: Content } | { type: 'done'; content: Content; error: boolean; at?: number; durationMs?: number; structuredContent?: unknown; details?: unknown };
export function applyResult(block: ToolBlock, held: ToolResult, images: ImageRef[]): void {
  let text = contentText(held.content);
  if (held.type === 'running') { block.state = { type: 'running', result: { ...cap(text), images } }; return; }
  if (block.name === 'bash') {
    const footer = text.match(/\n*Command exited with code (\d+)\s*$/), structured = held.structuredContent;
    const code = structured && typeof structured === 'object' && 'exit_code' in structured ? structured.exit_code : footer ? Number(footer[1]) : undefined;
    if (typeof code === 'number' && Number.isInteger(code) && code >= 0) {
      block.exit = code;
      if (footer && code !== 0 && code === Number(footer[1])) text = text.slice(0, footer.index);
    }
  }
  const details = isRecord(held.details) ? held.details : undefined, done = outcome(details?.outcome), card = block.agent;
  if (card && done) {
    const to = agentRef(details?.agent) ?? (typeof details?.to === 'string' ? { name: details.to } : card.to);
    block.agent = { ...card, to, text: !done.ok && (card.call.tool === 'spawn' || !card.text.text) ? cap(done.message) : card.text, outcome: done };
  } else if (card) delete block.agent;
  if (block.name === 'async_bash' || block.name === 'bash') { const job = jobRef(details?.job); if (job) block.job = job; }
  block.state = { type: 'done', result: { ...cap(text), images }, error: held.error };
  if (held.at !== undefined) block.ended = held.at;
  if (held.durationMs !== undefined) block.durationMs = held.durationMs;
}

export function attachmentsOf(value: unknown): Attachment[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((file): Attachment[] => {
    if (!isRecord(file)) return [];
    const { id, name, size, path, kind, mimeType, width, height } = file;
    if (typeof id !== 'string' || typeof name !== 'string' || typeof size !== 'number' || typeof path !== 'string') return [];
    if (kind === 'file') return [{ id, name, size, path, kind }];
    return kind === 'image' && typeof mimeType === 'string' ? [{ id, name, size, path, kind, mimeType, ...(typeof width === 'number' && { width }), ...(typeof height === 'number' && { height }) }] : [];
  });
}
function annotationsIn(values: readonly unknown[], length: number): Annotation[] {
  const span = (value: unknown, start: number, end: number): value is [number, number] => Array.isArray(value) && value.length === 2 && value.every(Number.isSafeInteger) && value[0] >= start && value[0] < value[1] && value[1] <= end;
  const disjoint = <T>(spans: T[], range: (value: T) => [number, number]): T[] => {
    let end = 0;
    return spans.sort((a, b) => range(a)[0] - range(b)[0]).filter(value => {
      const next = range(value);
      if (next[0] < end) return false;
      end = next[1]; return true;
    });
  };
  return disjoint(values.flatMap((value): Annotation[] => {
    if (!isRecord(value) || value.type !== 'question' || !span(value.range, 0, length)) return [];
    const range = value.range;
    switch (value.kind) {
      case 'choice':
        if (!Array.isArray(value.options)) return [];
        return [{ type: 'question', kind: value.kind, range, options: disjoint(value.options.filter((option): option is [number, number] => span(option, range[0], range[1])), option => option) }];
      case 'yes_no': case 'open': return [{ type: 'question', kind: value.kind, range }];
      default: return [];
    }
  }), value => value.range);
}

// Durable's ids of the entries that hold the body of a row.
export function bodyEntries(row: ItemRow, reply?: ItemRow): number[] {
  if (row.cut) return [];
  if (row.kind === 'post') return [row.text ?? row.entry];
  if (reply) return [row.entry, ...reply.kind === 'post' ? bodyEntries(reply) : [reply.entry]];
  return Array.from({ length: (row.until ?? row.entry) - row.entry + 1 }, (_, index) => row.entry + index);
}
type Entries = ReadonlyMap<number, StoredEntry>;
function postText(row: ItemRow, entries: Entries): string | undefined {
  const entry = entries.get(row.text ?? row.entry);
  if (row.text !== undefined) return entry?.type === 'custom' && isRecord(entry.data) && typeof entry.data.message === 'string' ? entry.data.message : undefined;
  if (entry?.type !== 'message' || entry.message.role !== 'assistant') return;
  const text = entry.message.content.find(block => block.type === 'toolCall' && block.id === row.call);
  return text?.type === 'toolCall' && typeof text.arguments.message === 'string' ? text.arguments.message : undefined;
}
export const newAssistant = (item: Omit<Assistant, 'final' | 'kind'>, final: (item: Assistant) => boolean): Assistant => ({ ...item, kind: 'assistant', get final() { return final(this); } });
// An item that shows nothing and keeps its seq, so the rows below it stay as they are.
export const emptyItem = (item: Pick<Assistant, 'seq' | 'revision' | 'at'>, final: (item: Assistant) => boolean): Assistant => newAssistant({ ...item, blocks: [], stop: 'toolUse', error: '', lifecycle: 'ended' }, final);
type Build = {
  seq: number; revision: number; root: boolean; entries: Entries; reply?: { seq: number; row: ItemRow }; continues: boolean;
  images(prefix: string, content: Content): ImageRef[]; target: Target; final(item: Assistant): boolean;
};
export function itemOf(row: ItemRow, { seq, revision, root, entries, reply, continues, images, target, final }: Build): Item {
  if (row.cut) return emptyItem({ seq, revision, at: row.at }, final);
  const entry = entries.get(row.entry), topic = root && !row.movable ? parseTopicId(row.topic) : undefined;
  const base = { seq, revision, at: row.at, final: true, ...(row.sendId !== undefined && { sendId: row.sendId }) };
  const place = { ...(topic && { topic }), ...(root && row.starts && { starts: true as const }) };
  const lost = (): Item => ({ ...base, kind: 'notice', customType: 'koa.lost', from: '', text: `koa cannot read entry ${row.entry} of this session.` });
  switch (row.kind) {
    case 'post': {
      const text = postText(row, entries);
      return text === undefined ? lost() : newAssistant({ ...base, post: { call: row.call ?? '' }, blocks: [{ type: 'text', text: row.shown ? text : '' }], stop: '', error: '', lifecycle: 'ended' }, final);
    }
    case 'annotations': {
      const data = entry?.type === 'custom' && isRecord(entry.data) ? entry.data : {}, block = isRecord(data.reply) && typeof data.reply.block === 'number' ? data.reply.block : 0;
      const said = reply && entries.get(reply.row.entry), content = said?.type === 'message' && said.message.role === 'assistant' ? said.message.content[block] : undefined;
      const text = reply?.row.kind === 'post' ? postText(reply.row, entries) : !root && content?.type === 'text' ? content.text : undefined;
      return { ...base, kind: 'annotations', reply: { seq: reply?.seq ?? seq, block }, annotations: text !== undefined && Array.isArray(data.annotations) ? annotationsIn(data.annotations, Array.from(text).length) : [] };
    }
    case 'summary': {
      if (entry?.type !== 'compaction' && entry?.type !== 'branch_summary') return lost();
      const [source, lead] = entry.type === 'compaction' ? ['compaction', 'compacted'] : ['koa', 'branch'];
      return { ...base, kind: 'unshown', stored: { source, text: `${lead} · ${entry.summary}` } };
    }
    case 'agent': case 'job': case 'notice': {
      if (entry?.type !== 'custom_message') return lost();
      const details = isRecord(entry.details) ? entry.details : undefined, agent = agentDetails(details), notice = noticeDetails(details), stream = streamDetails(details);
      if (agent) return { ...base, kind: 'agent', index: row.index ?? 0, ...place, direction: 'in', from: agent.agent, text: cap(agent.body), inbound: agent.inbound };
      if (notice) { const { end, ...job } = notice.job; return { ...base, kind: 'job', ...place, job, event: { type: 'ended', end: end.type === 'failed' ? { ...end, message: cap(end.message).text } : end, tail: cap(notice.tail) } }; }
      if (stream) return { ...base, kind: 'job', ...place, job: stream.job, event: { type: 'stream', batch: cap(stream.batch), omitted: stream.omitted, cut: stream.cut } };
      // A root has no chat for it: the list of notices has it.
      if (root && !topic) return { ...base, kind: 'unshown', stored: { source: isKoaType(entry.customType) ? 'koa' : entry.customType, text: contentText(entry.content) } };
      return { ...base, kind: 'notice', ...place, customType: entry.customType, from: typeof details?.from === 'string' ? details.from : '', text: contentText(entry.content) };
    }
    case 'user': case 'bash': case 'assistant': {
      if (entry?.type !== 'message') return lost();
      const { message, input } = entry;
      switch (message.role) {
        case 'user': {
          const attachments = attachmentsOf(input?.attachments);
          return { ...base, kind: 'user', index: row.index ?? 0, ...decodePrompt(input?.text ?? contentText(message.content), attachments), images: images(String(seq), message.content), attachments, ...(input?.spoken && { spoken: true as const }) };
        }
        case 'bashExecution': return { ...base, kind: 'bash', ...(topic && { topic }), command: message.command, excludeFromContext: message.excludeFromContext ?? false, result: bashResult(message) };
        case 'assistant': {
          const blocks = messageBlocks(message, root, target), calls = new Map(blocks.flatMap((block, index) => block.type === 'tool' ? [[block.id, { block, index }] as const] : []));
          for (const { block } of calls.values()) block.started = row.at;
          for (const saved of entries.values()) {
            const result = saved.type === 'message' && saved.message.role === 'toolResult' ? saved.message : undefined, call = result && calls.get(result.toolCallId);
            if (call) applyResult(call.block, { type: 'done', content: result.content, error: result.isError, details: result.details, at: result.timestamp }, images(seq + '.' + call.index, result.content));
          }
          if (!continues || message.stopReason === 'error' || message.stopReason === 'aborted') notRun(blocks);
          return newAssistant({ ...base, blocks, stop: message.stopReason, error: message.stopReason === 'aborted' ? '' : message.errorMessage ?? '', lifecycle: 'ended' }, final);
        }
        default: return lost();
      }
    }
  }
}

// What the transcript knows of an item without its body. `topic` is its own topic, before a merge.
export type Fact = {
  kind: Item['kind']; at: number; topic?: TopicId; role: Role; counted: boolean; final: boolean; error: boolean;
  first: 'boundary' | 'part' | 'none' | 'unread';
  stored: boolean; call?: string; reply?: number; peer?: AgentRef; sent?: ItemRow['sent']; range?: RangeFact;
};
export function factOfRow(row: ItemRow, root: boolean, reply?: number, posts: readonly ItemRow[] = []): Fact {
  const topic = root ? parseTopicId(row.topic) : undefined, range = rowRange(row, root, posts), role = row.cut ? 'work' : root || row.role !== 'input' || row.kind === 'user' || row.input ? row.role : 'work';
  const fact = { at: row.at, topic, counted: false, final: true, error: false, stored: true, ...(range && { range }),
    role: role === 'work' || role === 'terminal' ? { type: 'work' as const, terminal: role === 'terminal' } : { type: role } };
  switch (row.kind) {
    case 'user': return { ...fact, kind: row.kind, counted: row.shown, first: 'boundary' };
    case 'post': return { ...fact, kind: 'assistant', call: row.call, counted: row.shown, first: row.shown ? 'boundary' : 'none' };
    case 'assistant': return row.cut ? { ...fact, kind: row.kind, first: 'none' } : { ...fact, kind: row.kind, counted: !root && row.shown, error: row.error !== undefined, sent: row.sent,
      first: !root && row.shown ? 'unread' : row.start !== undefined || row.error !== undefined || posts.length ? 'part' : 'none' };
    case 'agent': return { ...fact, kind: row.kind, peer: row.peer, first: 'part' };
    case 'bash': return { ...fact, kind: row.kind, first: 'boundary' };
    case 'annotations': return { ...fact, kind: row.kind, reply, first: 'none' };
    case 'summary': return { ...fact, kind: 'unshown', first: 'none' };
    case 'notice': return root && !topic ? { ...fact, kind: 'unshown', first: 'none' } : { ...fact, kind: row.kind, first: 'part' };
    case 'job': return { ...fact, kind: row.kind, first: 'part' };
  }
}
export function factOfItem(item: Item, topic: TopicId | undefined, row?: ItemRow): Fact {
  const first = firstRunPart(item), assistant = item.kind === 'assistant' ? item : undefined, range = assistant && !assistant.post ? assistantRange(assistant) : undefined;
  return { kind: item.kind, at: row?.at ?? item.at, topic, counted: !!countedMessage(item), final: item.final, error: !!assistant?.error, stored: row !== undefined && (!assistant?.post || row.topic !== undefined),
    role: filingRole({ kind: item.kind, topic, ...(assistant && { stop: assistant.stop, final: item.final, blocks: assistant.blocks }) }),
    first: !first ? 'none' : first.kind === 'boundary' ? 'boundary' : 'part',
    ...(assistant?.post && { call: assistant.post.call }), ...(row?.sent && { sent: row.sent }), ...(range && { range }) };
}
