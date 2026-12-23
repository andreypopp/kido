import { open, stat } from 'node:fs/promises';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Message, ModelThinkingLevel, Usage } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import type { CompactionEntry, CustomEntry, CustomMessageEntry, SessionEntry, SessionHeader } from '@earendil-works/pi-coding-agent';
import { createRegistry, Harness, recordUsage, type ContextEdit, type EntryDraft, type EntryId, type ModelRef, type Tx } from '@earendil-works/pi-durable';
import { agentDetails } from './koa-delivery.ts';
import type { ImportSession } from './koa-contract.ts';
import { SEEN } from './koa-seen.ts';
import { bashDraft, BRANCH_WRAPPER, buildSession, COMPACTION_WRAPPER, customDraft, openStore } from './koa-store.ts';
import { AGENT, BASH, JOB, MESSAGE, TOPIC } from './koa-topics.ts';
import { bashOwners, messageKey, messageTopicEntry, noPiTopics, stepPiTopics, type MessageKey } from './koa-import-topics.ts';
import { parseTopicId, type TopicId } from './records.ts';
import { isRecord } from './text.ts';

type PiEntry = Exclude<SessionEntry, { type: 'custom' | 'custom_message' | 'compaction' }> | CustomEntry<JsonValue> | CustomMessageEntry<JsonValue> | CompactionEntry<JsonValue>;
type Line = SessionHeader | PiEntry | { type: typeof BROKEN_LINE };
const READ_BYTES = 2 * 1024 * 1024;
const BROKEN_LINE = 'broken line', MISSING_PARENT = 'missing parent';

const isLine = (value: unknown): value is Line => isRecord(value) && typeof value.type === 'string' && typeof value.id === 'string'
  && (value.type === 'session' ? typeof value.cwd === 'string' : typeof value.timestamp === 'string')
  && (value.type !== 'message' || isRecord(value.message) && typeof value.message.role === 'string');

async function* read(source: string, size: number): AsyncGenerator<Line[]> {
  let number = 0;
  const parse = (text: string): Line[] => {
    number++;
    if (!text.trim()) return [];
    let value: unknown;
    try { value = JSON.parse(text); } catch { return [{ type: BROKEN_LINE }]; }
    if (!isLine(value)) throw Error(`${source}:${number}: The line is not a session record`);
    return [value];
  };
  await using file = await open(source);
  let buffer = Buffer.allocUnsafe(READ_BYTES), used = 0, rest = size;
  for (;;) {
    if (used === buffer.length) buffer = Buffer.concat([buffer], used * 2);
    const { bytesRead } = await file.read(buffer, used, Math.min(rest, buffer.length - used), null);
    if (!bytesRead) break;
    used += bytesRead; rest -= bytesRead;
    const end = buffer.lastIndexOf('\n', used - 1);
    if (end < 0) continue;
    yield buffer.toString('utf8', 0, end).split('\n').flatMap(parse);
    buffer.copyWithin(0, end + 1, used);
    used -= end + 1;
  }
  yield parse(buffer.toString('utf8', 0, used));
}

// Durable gives the model this result for a call without one.
const MISSING_RESULT = 'Tool result unavailable: history ends before this call completed.';
const thinkingLevels = new Set<string>(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] satisfies ModelThinkingLevel[]);
const isThinkingLevel = (value: string): value is ModelThinkingLevel => thinkingLevels.has(value);

type Start = { key: { job: string } | { session: string }; topic?: TopicId; at?: number };
async function survey(source: string, size: number, branch?: ReadonlySet<string>) {
  const topics = noPiTopics(), parents = new Map<string, string | null>();
  const agents = new Map<string, string>(), edited = new Set<string>();
  const calls = new Set<string>(), results = new Map<string, boolean>();
  const spawns: Start[] = [], jobs = new Map<string, Start>();
  let header: SessionHeader | undefined, last: string | undefined;
  let model: ModelRef | undefined, thinkingLevel: ModelThinkingLevel | undefined;
  const job = (id: string, change: Pick<Start, 'topic' | 'at'>) => jobs.set(id, { key: { job: id }, ...jobs.get(id), ...change });
  const step = (entry: PiEntry) => {
    stepPiTopics(topics, entry);
    switch (entry.type) {
      case 'model_change': model = { provider: entry.provider, modelId: entry.modelId }; break;
      case 'thinking_level_change': if (isThinkingLevel(entry.thinkingLevel)) thinkingLevel = entry.thinkingLevel; break;
      case 'context_edit': if (entry.replacement) edited.add(entry.targetId); break;
      case 'message': {
        const { message } = entry;
        if (message.role === 'assistant') {
          model = { provider: message.provider, modelId: message.model };
          for (const block of message.content ?? []) if (block.type === 'toolCall' && block.name === 'post_message') calls.add(block.id);
        }
        if (message.role === 'toolResult') results.set(message.toolCallId, results.get(message.toolCallId) || !message.isError);
        if (message.role === 'toolResult' && isRecord(message.details) && isRecord(message.details.job)) {
          const { id, startedAt } = message.details.job;
          if (typeof id === 'string' && typeof startedAt === 'number' && Number.isFinite(startedAt)) job(id, { at: startedAt });
        }
        break;
      }
      case 'custom': {
        const { data } = entry;
        if (!isRecord(data)) break;
        const topic = parseTopicId(data.topic), at = Date.parse(entry.timestamp);
        if ((entry.customType === AGENT || entry.customType === 'ko-pi.agent') && data.role === 'subagent') {
          if (typeof data.session !== 'string') break;
          if (typeof data.name === 'string') agents.set(data.session, data.name);
          if (entry.customType === AGENT && topic) spawns.push({ key: { session: data.session }, topic, at });
        }
        if (entry.customType === JOB && topic && typeof data.job === 'string') job(data.job, { topic });
      }
    }
  };
  for await (const lines of read(source, size)) for (const line of lines) {
    if (line.type === 'session') { header ??= line; continue; }
    if (line.type === BROKEN_LINE) continue;
    if (!header) break;
    parents.set(line.id, line.parentId); last = line.id;
    if (!branch || branch.has(line.id)) step(line);
  }
  if (header?.version !== 3) throw Error(`${source} is not a pi session of version 3`);
  const chain = new Set<string>();
  let next: string | null | undefined = last;
  for (; next && !chain.has(next) && parents.has(next); next = parents.get(next)) chain.add(next);
  const started = new Map<TopicId, { key: Start['key']; at: number }>();
  for (const { key, topic, at } of [...spawns, ...jobs.values()]) if (topic && at !== undefined && at > (started.get(topic)?.at ?? -1)) started.set(topic, { key, at });
  return {
    header, linear: branch !== undefined || chain.size === parents.size, chain, claim: topics.claim, started, edited, missingParent: !!next && !parents.has(next),
    unsent: new Set([...calls].filter(call => !results.get(call))), unanswered: new Set([...calls].filter(call => !results.has(call))),
    agents: [...agents].map(([session, name]) => ({ name, session })), agent: { model, thinkingLevel, cwd: header.cwd },
    bash: bashOwners(topics),
  };
}

const userText = (text: string, timestamp: number): Message => ({ role: 'user', content: [{ type: 'text', text }], timestamp });
const codePoints = (text: string) => text.length - (text.match(/[\u{10000}-\u{10ffff}]/gu)?.length ?? 0);
function spent(entry: PiEntry): { bucket: 'models' | 'tools'; key?: string; usage?: Usage } | undefined {
  switch (entry.type) {
    case 'usage': return { bucket: 'models', key: `${entry.provider}/${entry.model}`, usage: entry.usage };
    case 'compaction': case 'branch_summary': return { bucket: 'models', usage: entry.usage };
    case 'message': {
      const { message } = entry;
      if (message.role === 'assistant') return { bucket: 'models', key: `${message.provider}/${message.model}`, usage: message.usage };
      if (message.role === 'toolResult') return { bucket: 'tools', key: message.toolName, usage: message.usage };
    }
  }
}
const editable = (entry: PiEntry) => entry.type === 'custom_message' || entry.type === 'message' && entry.message.role !== 'bashExecution';
function folded(entry: PiEntry): boolean {
  switch (entry.type) {
    case 'model_change': case 'thinking_level_change': case 'label': case 'usage': return true;
    case 'message': return entry.message.role === 'system';
    case 'custom': return entry.customType === BASH || entry.customType === JOB || entry.customType === MESSAGE && ['user', 'delivery'].includes(messageTopicEntry(entry)?.type ?? '')
      || entry.customType === AGENT && isRecord(entry.data) && entry.data.role === 'subagent' && !!parseTopicId(entry.data.topic);
    default: return false;
  }
}
const isMessage = (value: { role: string; content: unknown }): value is Message => value.role === 'user' || value.role === 'assistant' || value.role === 'toolResult';

type Place = { imported: boolean; before?: EntryId; after?: EntryId };
type MovedKey = Exclude<MessageKey, { type: 'post' }>;

export const importSession: ImportSession = async ({ source, target, id }) => {
  const { size } = await stat(source);
  let plan = await survey(source, size);
  if (!plan.linear) plan = await survey(source, size, plan.chain);
  const { header, chain, claim } = plan;
  const context = BACKGROUND_CONTEXT, left = new Map<string, number>(plan.missingParent ? [[MISSING_PARENT, 1]] : []);
  let entries = 0;
  await buildSession(target, async part => {
    const store = await openStore(part, { id, cwd: header.cwd });
    if ('type' in store) throw Error(`The session file ${part} is in use`);
    try {
      const harness = await Harness.open(store.storage, { models: createModels(), registry: createRegistry() }, context);
      const conversation = await harness.root(context, { agent: plan.agent });
      const places = new Map<string, Place>(), waiting: Place[] = [];
      const counts = new Map<string, number>(), messages = new Map<string, EntryId>(), moves = new Map<string, { topic: TopicId; at: number }[]>();
      const replies = new Map<number, { entry: EntryId; lengths: (number | undefined)[] }>(), originals = new Map<string, readonly Message[]>();
      let newest: EntryId | undefined, editing: string | undefined;
      const write = async (tx: Tx, draft: EntryDraft) => {
        const entry = await tx.appendEntry(conversation.id, draft);
        for (const place of waiting.splice(0)) place.after = entry.id;
        entries++;
        if (editing && draft.model) { originals.set(editing, draft.model); editing = undefined; }
        return newest = entry.id;
      };
      const convert = async (tx: Tx, entry: PiEntry): Promise<EntryId | undefined> => {
        const add = (draft: EntryDraft) => write(tx, draft), at = Date.parse(entry.timestamp);
        const covered = (id: string) => String(places.get(id)?.before ?? id);
        const owned = async (type: MovedKey['type'], time: number, draft: EntryDraft) => {
          const count = `${type}:${time}`, index = counts.get(count) ?? 0, key = messageKey({ type, at: time, index });
          counts.set(count, index + 1);
          const written = await add(draft);
          messages.set(key, written);
          for (const { topic, at } of moves.get(key) ?? []) await add(customDraft(MESSAGE, { type: 'entry', entry: written, topic }, at));
          moves.delete(key);
          return written;
        };
        switch (entry.type) {
          case 'message': {
            const { message } = entry;
            switch (message.role) {
              case 'user': return owned('user', message.timestamp, { kind: 'pi.user', model: [{ ...message, content: message.content ?? [] }] });
              case 'assistant': {
                const content = message.content ?? [], written = await add({ kind: 'pi.assistant', model: [{ ...message, content }] });
                replies.set(message.timestamp, { entry: written, lengths: content.map(block => block.type === 'text' ? codePoints(block.text) : undefined) });
                if (message.stopReason !== 'aborted' && message.stopReason !== 'error') for (const block of content) if (block.type === 'toolCall' && plan.unanswered.has(block.id))
                  await add({ kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: block.id, toolName: block.name, content: [{ type: 'text', text: MISSING_RESULT }], isError: true, details: { reason: 'missing_result' }, timestamp: message.timestamp }], data: { diagnostics: [] } });
                return written;
              }
              case 'toolResult': return add({ kind: 'pi.tool-result', model: [{ ...message, content: message.content ?? [] }], data: { diagnostics: [] } });
              case 'bashExecution': return add(bashDraft(message, plan.bash.get(entry.id) ?? {}));
              default: return;
            }
          }
          case 'custom_message': {
            const { customType, display, details } = entry, content = entry.content ?? [];
            const draft: EntryDraft = { kind: 'koa.custom', data: { at, customType, display, ...(details !== undefined && { details }) },
              model: [typeof content === 'string' ? userText(content, at) : { role: 'user', content, timestamp: at }] };
            return display && agentDetails(details) ? owned('delivery', at, draft) : add(draft);
          }
          case 'session_info': return add(customDraft('koa.session', { name: entry.name ?? null }, at));
          case 'branch_summary': return entry.summary ? add({ kind: 'koa.custom', data: { at, customType: 'branch_summary', display: true }, model: [userText(BRANCH_WRAPPER.join(entry.summary), at)] }) : undefined;
          case 'compaction': {
            const kept = places.get(entry.firstKeptEntryId), head = kept?.imported ? kept.before : kept?.after, { details } = entry;
            if (isRecord(details) && details.type === 'om.folded') {
              const ids = (records: JsonValue | undefined) => Array.isArray(records) ? records.flatMap(record => isRecord(record) && typeof record.id === 'string' ? [record.id] : []) : [];
              await add(customDraft('om.folded', {
                firstKeptEntryId: String(head ?? newest), fullFold: details.fullFold === true, observationIds: ids(details.observations), reflectionIds: ids(details.reflections),
                ...(typeof details.foldThroughEntryId === 'string' && { foldThroughEntryId: covered(details.foldThroughEntryId) }),
              }, at));
            }
            return add({ kind: 'pi.compaction', head: head ?? 'self', data: { reason: 'threshold' }, model: [userText(COMPACTION_WRAPPER.join(entry.summary), at)] });
          }
          case 'context_edit': {
            const target = places.get(entry.targetId), { replacement } = entry, original = originals.get(entry.targetId);
            if (!target?.imported || target.before === undefined) return;
            let edit: ContextEdit = { target: target.before, action: 'omit' };
            if (replacement) {
              if (!original) return;
              edit = { target: target.before, action: 'replace', messages: original.map(message => ({ ...message, content: message.role !== 'user' && typeof replacement.content === 'string' ? [{ type: 'text', text: replacement.content }] : replacement.content })).filter(isMessage) };
            }
            return add({ ...customDraft('koa.context-edit', {}, at), edits: [edit] });
          }
          case 'custom': {
            const { customType, data = null } = entry, fact = (value: JsonValue) => add(customDraft(customType, value, at));
            if (customType === MESSAGE) {
              const message = messageTopicEntry(entry);
              if (!message) return;
              const { topic } = message;
              if (message.type === 'post') return plan.unsent.has(message.call) ? undefined : fact({ type: 'post', call: message.call, topic, at: message.at, ...(message.message !== undefined && { message: message.message }) });
              const key = messageKey(message), written = messages.get(key);
              if (written !== undefined) return fact({ type: 'entry', entry: written, topic });
              moves.set(key, [...moves.get(key) ?? [], { topic, at }]);
              return;
            }
            const value = isRecord(data) && !Array.isArray(data) ? data : {};
            if (customType.startsWith('om.')) {
              const { observations, coversUpToId } = value;
              const source = (id: JsonValue) => { const place = typeof id === 'string' ? places.get(id) : undefined; return place?.imported ? String(place.before) : id; };
              return fact({ ...value, ...(typeof coversUpToId === 'string' && { coversUpToId: covered(coversUpToId) }),
                ...(Array.isArray(observations) && { observations: observations.map(row => isRecord(row) && !Array.isArray(row) && Array.isArray(row.sourceEntryIds) ? { ...row, sourceEntryIds: row.sourceEntryIds.map(source) } : row) }) });
            }
            if (customType === 'reply-annotations') {
              const { annotations, reply } = value;
              if (!Array.isArray(annotations) || !annotations.length || !isRecord(reply) || typeof reply.at !== 'number' || typeof reply.block !== 'number') return;
              const found = replies.get(reply.at);
              return found && found.lengths[reply.block] === reply.length ? add(customDraft('koa.annotations', { entry: found.entry, block: reply.block, annotations }, at)) : undefined;
            }
            if (customType === TOPIC ? value.change !== undefined : customType === SEEN || customType === 'koa.annotations' || !/^(koa|ko-pi)\./.test(customType)) return fact(data);
          }
        }
      };
      const skip = (kind: string, count = 1) => left.set(kind, (left.get(kind) ?? 0) + count);
      const step = async (tx: Tx, entry: PiEntry) => {
        const at = Date.parse(entry.timestamp), before = newest;
        if (claim?.entry === entry.id) await write(tx, customDraft(TOPIC, { topic: claim.topic, change: { type: 'made', claimed: claim.at } }, at));
        editing = plan.edited.has(entry.id) && editable(entry) ? entry.id : undefined;
        const written = await convert(tx, entry);
        if (written === undefined) {
          const place: Place = { imported: false, before };
          places.set(entry.id, place); waiting.push(place);
          if (!folded(entry)) skip(entry.type === 'custom' ? entry.customType : entry.type);
          return;
        }
        places.set(entry.id, { imported: true, before: written });
      };
      for await (const lines of read(source, size)) await conversation.commit(async tx => {
        for (const line of lines) {
          if (line.type === 'session') continue;
          if (line.type === BROKEN_LINE) { skip(BROKEN_LINE); continue; }
          if (chain.has(line.id)) await step(tx, line);
          const spend = spent(line), { model } = plan.agent;
          if (spend?.usage) await recordUsage(tx, conversation.id, spend.bucket, spend.key ?? (model ? `${model.provider}/${model.modelId}` : 'pi/summary'), spend.usage);
        }
      }, context);
      const now = Date.now();
      await conversation.commit(async tx => {
        for (const [topic, { key, at }] of plan.started) await write(tx, customDraft('job' in key ? JOB : AGENT, { ...key, topic }, at));
        for (const lost of moves.values()) skip(MESSAGE, lost.length);
        await write(tx, customDraft('koa.import', { source, session: header.id, agents: plan.agents, left: Object.fromEntries(left) }, now));
      }, context);
      await harness.close(context);
    } finally { await store.storage.close(context); }
  });
  return { entries, left: [...left].map(([kind, count]) => `${kind}: ${count}`) };
};
