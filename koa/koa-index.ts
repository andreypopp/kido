import { existsSync, statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { scheduler } from 'node:timers/promises';
import type { JsonValue } from '@earendil-works/chord/json';
import type { SqliteDatabase, SqliteExecutor } from '@earendil-works/chord/sqlite';
import type { Message } from '@earendil-works/pi-ai';
import type { EntryId, EntryRecord } from '@earendil-works/pi-durable';
import type { IndexChange, ItemRow, SessionFacts, SessionRow, TopicRow } from './koa-contract.ts';
import { agentDetails, agentRef, noticeDetails, streamDetails } from './koa-delivery.ts';
import { decodeSeenTimes, SEEN, type SeenEdit } from './koa-seen.ts';
import { ABORTED, AGENT, BASH, CUSTOM, JOB, MESSAGE, POST_ANNOTATIONS, SESSION, TOPIC, USER, type BashExecution, type TopicEdit } from './koa-topics.ts';
import { normalizeTopicName, parseTopicId, parseTopicName, type AgentRef, type TopicId } from './records.ts';
import { filingRole, isInputForm, jobFailed, terminalStop } from './runs.ts';
import { contentText, errorText, isRecord, mintId } from './text.ts';

export type Fact =
  | { kind: typeof SESSION; value: { name: string | null } }
  | { kind: typeof TOPIC; value: { topic: TopicId; change: Exclude<TopicEdit['change'], { type: 'made' }> | { type: 'made'; claimed?: number } } }
  | { kind: typeof MESSAGE; value: { type: 'entry'; entry: number; topic: TopicId } | { type: 'post'; call: string; message?: string; topic: TopicId; at: number } }
  | { kind: typeof SEEN; value: SeenEdit }
  | { kind: typeof JOB; value: { job: string; topic: TopicId } }
  | { kind: typeof AGENT; value: { session: string; topic: TopicId } }
  | { kind: typeof POST_ANNOTATIONS; value: { call: string; annotations: JsonValue[] } }
  | { kind: 'reply-annotations'; value: { at: number; block: number; length: number; annotations: JsonValue[] } }
  | { kind: 'koa.import'; value: { source: string; session: string; agents: { name: string; session: string }[]; left: Record<string, number> } };

export const object = (value: JsonValue | undefined): { [key: string]: JsonValue } | undefined => typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
const isCount = (value: JsonValue | undefined): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isTime = (value: JsonValue | undefined): value is number => typeof value === 'number' && Number.isFinite(value);
// Durable stamps the message of an input when it places it; `data.at` is the time when it was sent.
export function messageTime({ kind, data }: EntryRecord, message: Message): number {
  const at = kind === USER || kind === CUSTOM ? object(data)?.at : undefined;
  return isTime(at) ? at : message.timestamp;
}
export function envelope(data: JsonValue | undefined): { at: number; value: JsonValue } | undefined {
  const facts = object(data);
  return facts && isTime(facts.at) && facts.value !== undefined ? { at: facts.at, value: facts.value } : undefined;
}
export function decodeFact(kind: string, data: JsonValue): Fact | undefined {
  const value = object(data);
  if (!value) return;
  const topic = parseTopicId(value.topic);
  switch (kind) {
    case SESSION: return typeof value.name === 'string' || value.name === null ? { kind, value: { name: value.name } } : undefined;
    case TOPIC: {
      const change = object(value.change);
      if (!topic || !change) return;
      switch (change.type) {
        case 'made': return { kind, value: { topic, change: { type: 'made', ...(isTime(change.claimed) && { claimed: change.claimed }) } } };
        case 'dropped': return { kind, value: { topic, change: { type: 'dropped' } } };
        case 'archive': return typeof change.archived === 'boolean' ? { kind, value: { topic, change: { type: 'archive', archived: change.archived } } } : undefined;
        case 'merge': { const into = parseTopicId(change.into); return into && { kind, value: { topic, change: { type: 'merge', into } } }; }
        case 'name': {
          const name = parseTopicName(change.name), by = change.by;
          return name && (by === 'user' || by === 'model' || by === 'command') ? { kind, value: { topic, change: { type: 'name', name, by } } } : undefined;
        }
        default: return;
      }
    }
    case MESSAGE: {
      const { at, entry, call, message } = value;
      if (!topic) return;
      if (value.type === 'entry') return isCount(entry) ? { kind, value: { type: 'entry', entry, topic } } : undefined;
      return value.type === 'post' && isTime(at) && typeof call === 'string' && call ? { kind, value: { type: 'post', call, topic, at, ...(typeof message === 'string' && { message }) } } : undefined;
    }
    case SEEN: {
      if (value.type === 'floor') return isCount(value.at) ? { kind, value: { type: 'floor', at: value.at } } : undefined;
      const times = value.type === 'topics' ? decodeSeenTimes(value.times) : undefined;
      return times && { kind, value: { type: 'topics', times } };
    }
    case JOB: return topic && typeof value.job === 'string' ? { kind, value: { job: value.job, topic } } : undefined;
    case AGENT: return topic && typeof value.session === 'string' ? { kind, value: { session: value.session, topic } } : undefined;
    case POST_ANNOTATIONS: {
      const { call, annotations } = value;
      return typeof call === 'string' && Array.isArray(annotations) ? { kind, value: { call, annotations } } : undefined;
    }
    case 'reply-annotations': {
      const reply = object(value.reply), { annotations } = value;
      return isTime(reply?.at) && isCount(reply.block) && isCount(reply.length) && Array.isArray(annotations)
        ? { kind, value: { at: reply.at, block: reply.block, length: reply.length, annotations } } : undefined;
    }
    case 'koa.import': {
      const { source, session, agents } = value, left = object(value.left);
      if (typeof source !== 'string' || typeof session !== 'string' || !Array.isArray(agents) || !left) return;
      return { kind, value: { source, session, agents: agents.flatMap(agent => {
        const facts = object(agent);
        return typeof facts?.name === 'string' && typeof facts.session === 'string' ? [{ name: facts.name, session: facts.session }] : [];
      }), left: Object.fromEntries(Object.entries(left).flatMap(([type, count]) => isCount(count) ? [[type, count]] : [])) } };
    }
  }
}
export const isKoaType = (customType: string): boolean => /^(?:ko-|kido-|koa\.|branch_summary$)/.test(customType);
export function decodeBash(data: JsonValue | undefined): BashExecution | undefined {
  const value = object(data);
  if (!value || typeof value.command !== 'string' || typeof value.output !== 'string' || !isTime(value.timestamp)) return;
  return { role: 'bashExecution', command: value.command, output: value.output, exitCode: typeof value.exitCode === 'number' ? value.exitCode : undefined,
    cancelled: value.cancelled === true, truncated: value.truncated === true, timestamp: value.timestamp,
    ...(typeof value.fullOutputPath === 'string' && { fullOutputPath: value.fullOutputPath }), ...(typeof value.fullOutputError === 'string' && { fullOutputError: value.fullOutputError }),
    ...(value.excludeFromContext === true && { excludeFromContext: true }) };
}

function peerCall(name: string, args: Record<string, unknown>): { tool: 'spawn' | 'message'; to: AgentRef } | undefined {
  if (name === 'spawn_agent' && typeof args.name === 'string') return { tool: 'spawn', to: { name: args.name } };
  const mode = args.mode ?? 'message';
  if (name === 'message_agent' && typeof args.to === 'string' && typeof args.message === 'string' && (mode === 'message' || mode === 'steer' || mode === 'interrupt-and-steer')) return { tool: 'message', to: { name: args.to.replace(/^@/, '') } };
}

const VERSION = 8, PAGE = 200;
const TABLES = `
CREATE TABLE koa_index(one INTEGER PRIMARY KEY CHECK(one = 1), version INTEGER NOT NULL, epoch TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('complete', 'building', 'broken')), reason TEXT, through INTEGER NOT NULL) STRICT;
CREATE TABLE koa_session(one INTEGER PRIMARY KEY CHECK(one = 1), id TEXT NOT NULL, cwd TEXT NOT NULL, parent TEXT, given TEXT, made REAL NOT NULL, name TEXT, first TEXT, at REAL NOT NULL, messages INTEGER NOT NULL DEFAULT 0, imported INTEGER, hidden TEXT NOT NULL) STRICT;
CREATE TABLE koa_item(entry INTEGER NOT NULL, part INTEGER NOT NULL, record TEXT NOT NULL, draft TEXT,
  kind ANY GENERATED ALWAYS AS (record ->> 'kind'), topic ANY GENERATED ALWAYS AS (record ->> 'topic'), at ANY GENERATED ALWAYS AS (record ->> 'at'), call ANY GENERATED ALWAYS AS (record ->> 'call'),
  PRIMARY KEY(entry, part)) STRICT, WITHOUT ROWID;
CREATE INDEX koa_item_topic ON koa_item(topic) WHERE topic IS NOT NULL;
CREATE INDEX koa_item_time ON koa_item(kind, at);
CREATE INDEX koa_item_call ON koa_item(call) WHERE call IS NOT NULL;
CREATE TABLE koa_topic(id TEXT PRIMARY KEY, record TEXT NOT NULL, target ANY GENERATED ALWAYS AS (record ->> 'into')) STRICT, WITHOUT ROWID;
CREATE INDEX koa_topic_target ON koa_topic(target) WHERE target IS NOT NULL;
CREATE TABLE koa_seen(one INTEGER PRIMARY KEY CHECK(one = 1), floor INTEGER NOT NULL) STRICT;
CREATE TABLE koa_started(key TEXT PRIMARY KEY, topic TEXT NOT NULL, at REAL NOT NULL) STRICT, WITHOUT ROWID;
CREATE INDEX koa_started_topic ON koa_started(topic);
CREATE TABLE koa_custom(entry INTEGER PRIMARY KEY, list TEXT NOT NULL CHECK(list IN ('ledger', 'extensions'))) STRICT;`;

type IndexState = { version: number; epoch: string; state: 'complete' | 'building' | 'broken'; reason: string | null; through: number };
type SessionColumns = { id: string; cwd: string; parent: string | null; given: string | null; made: number; name: string | null; first: string | null; at: number; messages: number; imported: number | null; hidden?: string };
type Stored = { id: number; record: string };
type AssistantDraft = { task?: number; ended: boolean; steps: boolean; end: number; failed: boolean; peers: { call: string; tool: 'spawn' | 'message'; to: AgentRef; sent: boolean }[] };
type PostDraft = { visible: boolean; named: boolean; state: 'pending' | 'done' | 'failed' | 'skipped' };
type Saved<D> = { row: ItemRow; draft: D };
type Changes = { items: Map<string, string>; topics: Map<string, string>; floor?: number; session: boolean };

// koa names each session that has no name `koa`.
const sessionName = (name: string | null) => name && name !== 'koa' ? name : null;
const visible = (text: unknown) => typeof text === 'string' && text.trim() !== '';
const plain = (row: Pick<ItemRow, 'entry' | 'kind' | 'role' | 'at'>): ItemRow => ({ part: 0, shown: true, starts: false, movable: false, failed: false, aborted: false, ...row });

function indexer(tx: SqliteExecutor, changes: Changes) {
  const write = (row: ItemRow, record: string) => { changes.items.set(`${row.entry}:${row.part}`, record); };
  const insert = async (row: ItemRow, draft?: AssistantDraft | PostDraft) => {
    const record = JSON.stringify(row);
    await tx.run('INSERT INTO koa_item(entry, part, record, draft) VALUES(?, ?, ?, ?)', row.entry, row.part, record, draft ? JSON.stringify(draft) : null);
    write(row, record);
  };
  const update = async (row: ItemRow, draft?: AssistantDraft | PostDraft) => {
    const record = JSON.stringify(row);
    await tx.run('UPDATE koa_item SET record = ?, draft = ? WHERE entry = ? AND part = ?', record, draft ? JSON.stringify(draft) : null, row.entry, row.part);
    write(row, record);
  };
  const saved = <D>(found: { record: string; draft: string } | undefined): Saved<D> | undefined => found && { row: JSON.parse(found.record), draft: JSON.parse(found.draft) };
  const item = async (entry: number): Promise<ItemRow | undefined> => {
    const found = await tx.get<{ record: string }>('SELECT record FROM koa_item WHERE entry = ? AND part = 0', entry);
    return found && JSON.parse(found.record);
  };
  const post = async (call: string) => saved<PostDraft>(await tx.get("SELECT record, draft FROM koa_item WHERE call = ? ORDER BY entry DESC LIMIT 1", call));

  const topic = async (id: string): Promise<TopicRow | undefined> => {
    const found = await tx.get<{ record: string }>('SELECT record FROM koa_topic WHERE id = ?', id);
    return found && JSON.parse(found.record);
  };
  const putTopic = async (row: TopicRow) => {
    const record = JSON.stringify(row);
    await tx.run('INSERT INTO koa_topic(id, record) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET record = excluded.record', row.id, record);
    changes.topics.set(row.id, record);
  };
  const resolve = async (id: string) => (await topic(id))?.into ?? id;
  const activity = async (id: string) => (await tx.get<{ at: number | null }>('SELECT max(at) AS at FROM koa_started WHERE topic = ?', id))?.at ?? undefined;
  const session = () => tx.get<SessionColumns>('SELECT * FROM koa_session');
  const touchSession = async (at: number, messages: 0 | 1, first: string | null = null) => {
    await tx.run('UPDATE koa_session SET at = max(at, ?), messages = messages + ?, first = coalesce(first, ?)', at, messages, first);
    changes.session = true;
  };
  const firstLine = (text: string) => normalizeTopicName(text.split('\n')[0] ?? '').slice(0, 200);
  const aliased = async (row: TopicRow, entry: number, next?: string) => {
    const facts = row.claimed !== undefined && !row.name ? await session() : undefined, key = (name: string) => normalizeTopicName(name).toLowerCase();
    const name = key(row.name ?? (facts?.name ?? facts?.first ?? ''));
    if (name && name !== (next && key(next))) row.aliases = [...(row.aliases ?? []).filter(alias => alias.name !== name), { name, entry }];
  };

  const counted = async (kind: 'user' | 'agent', at: number) => (await tx.get<{ count: number }>(`SELECT count(*) AS count FROM koa_item WHERE kind = '${kind}' AND at = ?`, at))?.count ?? 0;
  // The unary plus keeps the walk back on the primary key.
  const isIdle = async () => {
    const found = await tx.get<{ record: string }>("SELECT record FROM koa_item WHERE +kind IN ('user', 'assistant', 'agent', 'job') OR +kind = 'notice' AND +topic IS NOT NULL ORDER BY entry DESC, part DESC LIMIT 1");
    const row: ItemRow | undefined = found && JSON.parse(found.record);
    return !row || row.kind === 'assistant' && row.role === 'terminal';
  };
  const settle = ({ row, draft }: Saved<PostDraft>) => {
    row.failed = draft.state === 'failed' || draft.state === 'skipped' && draft.named;
    row.shown = draft.visible && row.topic !== undefined && draft.state !== 'failed' && draft.state !== 'skipped';
    const lost = !row.part && row.text === undefined;
    row.role = row.shown || lost ? 'post' : 'inert';
  };
  const summarize = async ({ row, draft }: Saved<AssistantDraft>) => {
    let { steps, end, failed } = draft;
    for (const found of await tx.all<{ record: string; draft: string }>('SELECT record, draft FROM koa_item WHERE entry = ? AND part > 0', row.entry)) {
      const post = saved<PostDraft>(found);
      if (!post || post.draft.state === 'pending' || post.draft.state === 'done' && post.row.topic !== undefined) continue;
      steps = true; failed ||= post.row.failed; end = Math.max(end, post.row.end ?? end);
    }
    row.failed = failed || !!row.error;
    if (steps) { row.start = row.at; row.end = end; } else { delete row.start; delete row.end; }
    const sent = draft.peers.flatMap(({ tool, to, sent }) => sent ? [{ ...to, tool }] : []);
    if (sent.length) row.sent = sent;
  };

  const assistantBefore = async (entry: number) => saved<AssistantDraft>(await tx.get("SELECT record, draft FROM koa_item WHERE +kind = 'assistant' AND entry < ? ORDER BY entry DESC LIMIT 1", entry));
  const message = async (entry: EntryRecord) => {
    const message = entry.model?.[0], data = object(entry.data);
    if (!message) return;
    const at = messageTime(entry, message);
    switch (message.role) {
      case 'system': await touchSession(at, 1); return;
      case 'user': {
        if (entry.kind === CUSTOM) {
          if (data?.display !== true) return;
          if (data.customType === 'branch_summary') { await insert(plain({ entry: entry.id, kind: 'summary', at, role: 'inert' })); return; }
          const details = object(data.details), agent = agentDetails(details), ended = agent ? undefined : noticeDetails(details), job = ended ?? (agent ? undefined : streamDetails(details));
          const topic = (agent ? agent.topic : parseTopicId(details?.topic)) ?? parseTopicId(data.topic), delivery = !!agent || !!job || !!topic;
          const movable = !!agent && !topic && isInputForm(agent.inbound.form), starts = movable || delivery && await isIdle();
          const kind = agent ? 'agent' : job ? 'job' : 'notice';
          await insert({ ...plain({ entry: entry.id, kind, at, role: filingRole({ kind, topic, starts, inbound: agent?.inbound }).type }),
            ...(topic && { topic }), starts, movable, failed: !!ended && jobFailed(ended.job.end), ...(agent && { peer: agent.agent, index: await counted('agent', at), ...(isInputForm(agent.inbound.form) && { input: true as const }) }), ...(typeof data.sendId === 'string' && { sendId: data.sendId }) });
          await touchSession(at, 0, movable ? firstLine(agent.body) : null);
          return;
        }
        const topic = parseTopicId(data?.topic), text = contentText(message.content);
        await insert({ ...plain({ entry: entry.id, kind: 'user', at, role: 'input' }), shown: visible(text) || typeof message.content !== 'string' && message.content.some(block => block.type === 'image'),
          index: await counted('user', at), ...(topic && { topic }), ...(typeof data?.sendId === 'string' && { sendId: data.sendId }) });
        await touchSession(at, 1, firstLine(text));
        return;
      }
      case 'assistant': {
        const aborted = message.stopReason === 'aborted', skipped = aborted || message.stopReason === 'error', error = aborted ? undefined : message.errorMessage;
        // A generation that a stop of the host cut stores its part as aborted and asks again in the same task.
        if (entry.byTaskId !== undefined && !skipped) for (let part = await assistantBefore(entry.id); part?.draft.ended && part.draft.task === entry.byTaskId; part = await assistantBefore(part.row.entry)) {
          if (!part.row.aborted) continue;
          const { error: _error, start: _start, end: _end, ...row } = part.row;
          await update({ ...row, cut: true, role: 'inert', shown: false, aborted: false, failed: false }, part.draft);
        }
        const row: ItemRow = { ...plain({ entry: entry.id, kind: 'assistant', at, role: terminalStop(message.stopReason) ? 'terminal' : 'work' }),
          shown: message.content.some(block => block.type === 'text' && visible(block.text)), aborted, until: entry.id, ...(error && { error }) };
        const draft: AssistantDraft = { ...(entry.byTaskId !== undefined && { task: entry.byTaskId }), ended: skipped, steps: false, end: at, failed: false, peers: [] };
        for (const [index, block] of message.content.entries()) {
          // A stop in a streamed call leaves a part of its arguments.
          const args = block.type !== 'toolCall' || aborted && index === message.content.length - 1 ? {} : block.arguments;
          if (block.type === 'toolCall' && block.name === 'post_message') {
            const post: Saved<PostDraft> = { row: { ...plain({ entry: entry.id, kind: 'post', at, role: 'inert' }), part: index + 1, call: block.id, shown: false },
              draft: { visible: visible(args.message), named: typeof args.topic === 'string', state: skipped ? 'skipped' : 'pending' } };
            settle(post);
            await insert(post.row, post.draft);
          } else if (block.type === 'toolCall') {
            const peer = peerCall(block.name, args);
            if (peer) draft.peers.push({ call: block.id, ...peer, sent: false });
            draft.steps = true;
          } else draft.steps ||= block.type === 'text' ? visible(block.text) : !!block.redacted || visible(block.thinking);
        }
        await summarize({ row, draft });
        await insert(row, draft);
        await touchSession(at, 1);
        return;
      }
      case 'toolResult': {
        const found = await assistantBefore(entry.id);
        await touchSession(at, 1);
        if (!found) return;
        const { row, draft } = found, details = isRecord(message.details) ? message.details : {}, peer = draft.peers.find(peer => peer.call === message.toolCallId);
        const outcome = peer && isRecord(details.outcome) ? details.outcome.ok : undefined, failed = message.isError || outcome === false, called = await post(message.toolCallId);
        row.until = entry.id;
        if (called?.row.entry === row.entry) {
          called.draft.state = failed ? 'failed' : 'done';
          called.row.start = row.at; called.row.end = Math.max(row.at, at);
          settle(called);
          await update(called.row, called.draft);
        } else {
          draft.end = Math.max(draft.end, at); draft.failed ||= failed;
          if (peer && !failed && outcome === true) { peer.sent = true; peer.to = agentRef(details.agent) ?? (typeof details.to === 'string' ? { name: details.to } : peer.to); }
        }
        await summarize(found);
        await update(row, draft);
      }
    }
  };

  const moved = async (from: string | undefined, to: string) => {
    if (from === undefined) return;
    const source = await topic(await resolve(from)), target = await resolve(to);
    if (source && source.id !== target) await putTopic({ ...source, receiver: target });
  };
  const annotated = (entry: number, at: number, { entry: target, part }: Pick<ItemRow, 'entry' | 'part'>) =>
    insert({ ...plain({ entry, kind: 'annotations', at, role: 'inert' }), shown: false, reply: { entry: target, part } });
  const fact = async (entry: number, at: number, fact: Fact) => {
    switch (fact.kind) {
      case SESSION: await tx.run('UPDATE koa_session SET name = ?', sessionName(fact.value.name)); changes.session = true; return;
      case 'koa.import': await tx.run('UPDATE koa_session SET imported = ?', entry); return;
      case JOB: case AGENT: {
        const key = fact.kind === JOB ? `job:${fact.value.job}` : `agent:${fact.value.session}`, { topic: id } = fact.value;
        const old = await tx.get<{ topic: string }>('SELECT topic FROM koa_started WHERE key = ?', key);
        await tx.run('INSERT INTO koa_started VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET topic = excluded.topic', key, id, at);
        for (const changed of new Set([id, ...(old ? [old.topic] : [])])) {
          const row = await topic(changed), active = await activity(changed);
          if (!row || row.active === active) continue;
          if (active === undefined) delete row.active; else row.active = active;
          await putTopic(row);
        }
        return;
      }
      case SEEN:
        if (fact.value.type === 'floor') {
          await tx.run('INSERT INTO koa_seen VALUES(1, ?) ON CONFLICT(one) DO UPDATE SET floor = excluded.floor', fact.value.at);
          changes.floor = fact.value.at;
        } else for (const time of fact.value.times) {
          const row = await topic(time.topic);
          if (row) await putTopic({ ...row, seen: time.at });
        }
        return;
      case TOPIC: {
        const { topic: id, change } = fact.value;
        if (change.type === 'made') {
          const row: TopicRow = await topic(id) ?? { id, entry, archived: false, dropped: false }, active = await activity(id);
          await putTopic({ ...row, dropped: false, ...(change.claimed !== undefined && { claimed: change.claimed }), ...(active !== undefined && { active }) });
          return;
        }
        const row = await topic(await resolve(id));
        if (!row || row.dropped) return;
        switch (change.type) {
          case 'name': await aliased(row, entry, change.name); row.name = change.name; row.by = change.by; break;
          case 'archive': row.archived = change.archived; break;
          case 'merge': {
            const into = await topic(await resolve(change.into));
            if (row.id !== id || !into || into.dropped || into.id === id) return;
            await aliased(row, entry);
            row.into = into.id;
            for (const { record } of await tx.all<{ record: string }>('SELECT record FROM koa_topic WHERE target = ?', id)) {
              const member: TopicRow = JSON.parse(record);
              await putTopic({ ...member, into: into.id });
            }
            break;
          }
          case 'dropped':
            if (row.claimed !== undefined || await tx.get("SELECT 1 FROM koa_item WHERE topic IN (SELECT ? UNION SELECT id FROM koa_topic WHERE target = ?) AND (kind IN ('user', 'post', 'bash') OR record ->> 'movable') LIMIT 1", row.id, row.id)) return;
            row.dropped = true;
        }
        await putTopic(row);
        return;
      }
      case MESSAGE: {
        const { value } = fact;
        if (value.type === 'entry') {
          const row = await item(value.entry);
          if (!row || row.kind !== 'user' && !row.movable) return;
          await moved(row.topic, value.topic);
          await update({ ...row, topic: value.topic });
          return;
        }
        const found = await post(value.call), text = value.message === undefined ? {} : { text: entry };
        if (!found) {
          const made: Saved<PostDraft> = { row: { ...plain({ entry, kind: 'post', at: value.at, role: 'post' }), call: value.call, topic: value.topic, ...text }, draft: { visible: visible(value.message), named: true, state: 'done' } };
          settle(made);
          await insert(made.row, made.draft);
          return;
        }
        await moved(found.row.topic, value.topic);
        Object.assign(found.row, { topic: value.topic, at: value.at, ...text });
        if (value.message !== undefined) found.draft.visible = visible(value.message);
        settle(found);
        await update(found.row, found.draft);
        if (!found.row.part || found.draft.state !== 'done') return;
        const owner = saved<AssistantDraft>(await tx.get('SELECT record, draft FROM koa_item WHERE entry = ? AND part = 0', found.row.entry));
        if (owner) { await summarize(owner); await update(owner.row, owner.draft); }
        return;
      }
      case POST_ANNOTATIONS: {
        const target = (await post(fact.value.call))?.row;
        if (target?.shown && fact.value.annotations.length) await annotated(entry, at, target);
        return;
      }
      case 'reply-annotations': {
        const { value } = fact;
        const found = await tx.get<Stored>("SELECT id, record FROM entries WHERE id = (SELECT entry FROM koa_item WHERE kind = 'assistant' AND at = ? ORDER BY entry DESC LIMIT 1)", value.at);
        const target: EntryRecord | undefined = found && JSON.parse(found.record), message = target?.model?.[0], block = message?.role === 'assistant' ? message.content[value.block] : undefined;
        if (target && block?.type === 'text' && [...block.text].length === value.length && value.annotations.length) await annotated(entry, at, { entry: target.id, part: 0 });
      }
    }
  };

  return async (entry: EntryRecord): Promise<void> => {
    const { id, kind, data } = entry;
    const customType = kind === CUSTOM ? object(data)?.customType : undefined;
    const list = kind.startsWith('om.') || kind === 'pi.compaction' ? 'ledger'
      : !kind.startsWith('pi.') && !kind.startsWith('koa.') || typeof customType === 'string' && !isKoaType(customType) ? 'extensions' : undefined;
    if (list) await tx.run('INSERT INTO koa_custom VALUES(?, ?)', id, list);
    switch (kind) {
      case 'pi.user': case USER: case CUSTOM: case 'pi.assistant': case 'pi.tool-result': case 'pi.system': await message(entry); return;
      case 'pi.compaction': await insert(plain({ entry: id, kind: 'summary', at: entry.model?.[0]?.timestamp ?? 0, role: 'inert' })); return;
      case ABORTED: {
        const at = object(data)?.at;
        if (!isTime(at)) return;
        await insert({ ...plain({ entry: id, kind: 'assistant', at, role: 'terminal' }), shown: false, aborted: true, until: id }, { ended: true, steps: false, end: at, failed: false, peers: [] });
        await touchSession(at, 1);
        return;
      }
      case BASH: {
        const bash = decodeBash(data), owner = object(data), topic = parseTopicId(owner?.topic);
        if (!bash) return;
        await insert({ ...plain({ entry: id, kind: 'bash', at: bash.timestamp, role: 'inert' }), ...(topic && { topic }), ...(typeof owner?.sendId === 'string' && { sendId: owner.sendId }) });
        await touchSession(bash.timestamp, 1);
        return;
      }
    }
    const custom = envelope(data), known = custom && decodeFact(kind, custom.value);
    if (custom && known) await fact(id, custom.at, known);
  };
}

const readState = (tx: SqliteExecutor) => tx.get<IndexState>('SELECT version, epoch, state, reason, through FROM koa_index');
// `hidden` lists the ranges [first, last] of the entries that a fork at an earlier entry left out.
const SHOWN = 'NOT EXISTS (SELECT 1 FROM json_each((SELECT hidden FROM koa_session)) AS range WHERE entries.id BETWEEN range.value ->> 0 AND range.value ->> 1)';
const entriesAfter = (tx: SqliteExecutor, entry: number, limit: number) => tx.all<Stored>(`SELECT id, record FROM entries WHERE id > ? AND ${SHOWN} ORDER BY id LIMIT +?`, entry, limit);

// SQLite answers a full disk with a rollback of the whole transaction. Then the savepoint is gone and the error is durable's.
async function undo(tx: SqliteExecutor, error: unknown): Promise<void> {
  try { await tx.exec('ROLLBACK TO koa_step; RELEASE koa_step'); }
  catch { throw error; }
}
const noChanges = (): Changes => ({ items: new Map(), topics: new Map(), session: false });

export async function hasSession(get: (sql: string) => unknown): Promise<boolean> {
  return !!await get("SELECT 1 FROM sqlite_master WHERE name = 'koa_session'") && !!await get('SELECT 1 FROM koa_session');
}

const sessionRow = (row: SessionColumns | undefined, file: string): SessionRow | undefined => row && { id: row.id, cwd: row.cwd, ...(row.name !== null && { name: row.name }), ...(row.parent !== null && { parent: row.parent }), file, first: row.first ?? '', at: row.at, messages: row.messages };
// A fork has all entries of its source, also koa.import, and the documents of the old conversation. Only a fork has koa.self.
const LISTED = `SELECT json_object('id', id, 'cwd', cwd, 'parent', parent, 'name', name, 'first', first, 'at', at, 'messages', messages) AS row,
  messages = 0 AND name IS NULL AND imported IS NULL AND NOT EXISTS (SELECT 1 FROM koa_topic WHERE NOT record ->> 'dropped') AND NOT EXISTS (SELECT 1 FROM koa_item WHERE kind IN ('agent', 'job'))
    AND NOT EXISTS (SELECT 1 FROM submissions WHERE status = 'queued') AND NOT EXISTS (SELECT 1 FROM documents WHERE kind = 'koa.jobs' AND owner_id = (SELECT max(id) FROM conversations))
    AND coalesce((SELECT content FROM document_revisions WHERE document_id = (SELECT max(id) FROM documents WHERE kind = 'koa.drafts' AND owner_id = (SELECT max(id) FROM conversations)) ORDER BY seq DESC LIMIT 1), '{}') = '{}' AS empty,
  (SELECT json_object('session', record ->> '$.data.value.session', 'at', record ->> '$.data.at') FROM entries WHERE id = imported AND NOT EXISTS (SELECT 1 FROM documents WHERE kind = 'koa.self')) AS import
  FROM koa_session`;
export function readSession(database: DatabaseSync, file: string): SessionRow | undefined {
  const found = database.prepare(LISTED).get(), row = typeof found?.row === 'string' ? sessionRow(JSON.parse(found.row), file) : undefined;
  return row && { ...row, ...(found?.empty === 1 && { empty: true }), ...(typeof found?.import === 'string' && { imported: JSON.parse(found.import) }) };
}
// A copy of a session becomes another session. Its name stays until a `koa.session` entry changes it.
export function adoptSession(database: DatabaseSync, { id, cwd, parent }: SessionFacts): void {
  const made = Date.now();
  database.prepare('UPDATE koa_session SET id = ?, cwd = ?, parent = ?, made = ?, at = max(at, ?)').run(id, cwd, parent ?? null, made, made);
  database.prepare('UPDATE koa_index SET epoch = ?').run(mintId());
}
export type ForkPoint = { entry: number; position: 'before' | 'at' };
const isEntryId = (id: unknown): id is EntryId => typeof id === 'number';
export function lastKept(database: DatabaseSync, { entry, position }: ForkPoint): EntryId | undefined {
  const hidden = database.prepare('SELECT * FROM koa_session').get()?.hidden, ranges: [number, number][] = typeof hidden === 'string' ? JSON.parse(hidden) : [];
  let found = false;
  for (const { id } of database.prepare('SELECT id FROM entries WHERE id <= ? ORDER BY id DESC').iterate(entry)) {
    if (!isEntryId(id) || ranges.some(([first, last]) => id >= first && id <= last)) continue;
    if (found) return id;
    if (id !== entry) break;
    if (position === 'at') return id;
    found = true;
  }
  if (!found) throw Error(`The session has no entry ${entry}`);
}
// The next open builds the index again without these entries.
export function hideAfter(database: DatabaseSync, entry: number): void {
  database.prepare("UPDATE koa_session SET hidden = json_insert(hidden, '$[#]', json_array(?, (SELECT max(id) FROM entries)))").run(entry + 1);
  database.exec("UPDATE koa_index SET state = 'broken', reason = 'The session starts at an earlier entry of its source'");
}
const SQLITE_IOERR = 10, SQLITE_FULL = 13, SQLITE_CANTOPEN = 14;
// APFS refuses each write while it still reports more than 1 MB as free, and the undo of a failed write frees some space again.
const FULL_BELOW = 16 << 20;

function hasSpace(file: string): boolean {
  let dir = dirname(file);
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  try { const { bavail, bsize } = statfsSync(dir); return bavail * bsize >= FULL_BELOW; } catch { return true; }
}
// SQLite and the file calls name a full disk in different ways, and an error around the first one can hide it.
export function diskError(error: unknown, file: string): unknown {
  for (let one = error; isRecord(one); one = one instanceof AggregateError ? one.errors[0] : one.cause) {
    const code = typeof one.errcode === 'number' ? one.errcode & 0xff : undefined;
    if (code === SQLITE_FULL || (code === SQLITE_IOERR || code === SQLITE_CANTOPEN || one.code === 'ENOSPC') && !hasSpace(file)) return Error(`The disk is full: ${file}`, { cause: one });
  }
  return error;
}

export function indexDatabase(inner: SqliteDatabase, file: string, release: () => Promise<void>) {
  const listeners = new Set<(change: IndexChange) => void>();
  let live = false, closed: Promise<void> | undefined, repairing: Promise<void> | undefined, failure: Error | undefined;
  let epoch = '', facts: SessionRow = { id: '', cwd: '', file, first: '', at: 0, messages: 0 }, last: { reason: string; left: number[] } | undefined;

  // A full disk ends the transaction, so the rollback of the database fails too and hides the reason.
  const transaction = <T>(body: (tx: SqliteExecutor) => Promise<T>): Promise<T> => inner.transaction(body).catch(error => {
    const shown = diskError(error, file);
    throw shown instanceof AggregateError ? Error(errorText(shown.errors[0]), { cause: shown }) : shown;
  });
  const check = () => { if (failure) throw failure; };
  const readFacts = async (tx: SqliteExecutor): Promise<SessionRow> => {
    const row = sessionRow(await tx.get('SELECT * FROM koa_session'), file);
    if (!row) throw Error(`The file ${file} is not a koa session`);
    return row;
  };
  const emit = (change: IndexChange) => {
    for (const listener of listeners) {
      try { listener(change); }
      catch (error) { process.stderr.write(`koa: session index: ${errorText(error)}\n`); }
    }
  };

  const advance = async (tx: SqliteExecutor): Promise<(() => void) | undefined> => {
    const index = await readState(tx);
    if (index?.state !== 'complete') return;
    const rows = await entriesAfter(tx, index.through, -1), entry = rows.at(-1)?.id;
    if (entry === undefined) return;
    await tx.exec('SAVEPOINT koa_step');
    try {
      const changes = noChanges(), step = indexer(tx, changes);
      for (const row of rows) await step(JSON.parse(row.record));
      await tx.run('UPDATE koa_index SET through = ?', entry);
      const next = changes.session ? await readFacts(tx) : facts;
      await tx.exec('RELEASE koa_step');
      return () => {
        facts = next;
        if (listeners.size) emit({ type: 'rows', entry, items: [...changes.items.values()].map((record): ItemRow => JSON.parse(record)), topics: [...changes.topics.values()].map((record): TopicRow => JSON.parse(record)), ...(changes.floor !== undefined && { floor: changes.floor }) });
      };
    } catch (error) {
      await undo(tx, error);
      const reason = errorText(error);
      await tx.run("UPDATE koa_index SET state = 'broken', reason = ?", reason);
      return () => {
        const run = (repairing ?? Promise.resolve()).then(() => rebuild(reason)).catch(error => { failure = Error(`The repair of the session index failed: ${errorText(error)}`); })
          .finally(() => { if (repairing === run) repairing = undefined; });
        repairing = run;
      };
    }
  };

  const rebuild = async (reason: string | undefined, create?: SessionFacts): Promise<void> => {
    const next = mintId(), left: number[] = [];
    await transaction(async tx => {
      const kept = create ? { id: create.id, cwd: create.cwd, parent: create.parent ?? null, given: create.name ?? null, made: Date.now(), hidden: '[]' } : await tx.get<SessionColumns>('SELECT * FROM koa_session');
      if (!kept) throw Error(`The file ${file} is not a koa session`);
      for (const { name } of await tx.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'koa_*'")) await tx.exec(`DROP TABLE "${name}"`);
      await tx.exec(TABLES);
      await tx.run('INSERT INTO koa_session(one, id, cwd, parent, given, made, name, at, hidden) VALUES(1, ?, ?, ?, ?, ?, ?, ?, ?)', kept.id, kept.cwd, kept.parent, kept.given, kept.made, sessionName(kept.given), kept.made, kept.hidden ?? '[]');
      await tx.run("INSERT INTO koa_index VALUES(1, ?, ?, 'building', ?, 0)", VERSION, next, reason ?? null);
    });
    for (let through = 0, more = true; more && !closed;) {
      await transaction(async tx => {
        const rows = await entriesAfter(tx, through, PAGE);
        for (const row of rows) {
          await tx.exec('SAVEPOINT koa_step');
          try { await indexer(tx, noChanges())(JSON.parse(row.record)); await tx.exec('RELEASE koa_step'); }
          catch (error) { await undo(tx, error); left.push(row.id); }
        }
        through = rows.at(-1)?.id ?? through;
        more = rows.length === PAGE;
        await tx.run('UPDATE koa_index SET through = ?, state = ?', through, more ? 'building' : 'complete');
        if (!more) facts = await readFacts(tx);
      });
      if (more) await scheduler.yield();
      else {
        epoch = next;
        if (reason !== undefined) last = { reason, left };
        emit({ type: 'rebuilt', epoch });
      }
    }
  };
  const settled = async () => {
    while (repairing) await repairing;
    check();
  };

  const database: SqliteDatabase = {
    exec: async sql => { check(); await inner.exec(sql); }, run: async (sql, ...values) => { check(); await inner.run(sql, ...values); },
    runCounted: async (sql, ...values) => { check(); return inner.runCounted(sql, ...values); },
    get: async (sql, ...values) => { check(); return inner.get(sql, ...values); }, all: async (sql, ...values) => { check(); return inner.all(sql, ...values); },
    async transaction(body) {
      check();
      let after: (() => void) | undefined;
      const result = await transaction(async tx => {
        const value = await body(tx);
        if (live) after = await advance(tx);
        return value;
      });
      after?.();
      return result;
    },
    close: () => closed ??= (async () => {
      try { await release(); await repairing; }
      finally { await inner.close(); }
    })(),
  };
  return {
    database,
    async start(create?: SessionFacts) {
      if (create) await rebuild(undefined, create);
      else {
        const known = await inner.get("SELECT 1 FROM sqlite_master WHERE name = 'koa_index'"), index = known && await readState(inner);
        if (index?.version !== VERSION) await rebuild('The index has another version');
        else if (index.state !== 'complete') await rebuild(index.reason ?? 'The build of the index did not end');
        else { epoch = index.epoch; facts = await readFacts(inner); }
      }
      live = true;
    },
    epoch: () => epoch, facts: () => facts, repair: () => last,
    follow(listener: (change: IndexChange) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async items(): Promise<ItemRow[]> {
      await settled();
      return (await inner.all<{ record: string }>('SELECT record FROM koa_item ORDER BY entry, part')).map(({ record }) => JSON.parse(record));
    },
    async topics(): Promise<{ rows: TopicRow[]; floor?: number }> {
      await settled();
      const [rows, seen] = await Promise.all([inner.all<{ record: string }>("SELECT record FROM koa_topic ORDER BY record ->> 'entry', id"), inner.get<{ floor: number }>('SELECT floor FROM koa_seen')]);
      return { rows: rows.map(({ record }) => JSON.parse(record)), ...(seen && { floor: seen.floor }) };
    },
    async entries(ids: readonly number[]): Promise<EntryRecord[]> {
      check();
      return (await inner.all<Stored>(`SELECT id, record FROM entries WHERE id IN (SELECT value FROM json_each(?)) AND ${SHOWN} ORDER BY id`, JSON.stringify(ids))).map(({ record }) => JSON.parse(record));
    },
    async since(entry: number): Promise<EntryRecord[]> {
      const found: EntryRecord[] = [];
      for (let more = true; more;) {
        check();
        const rows = await entriesAfter(inner, entry, PAGE);
        for (const { record } of rows) found.push(JSON.parse(record));
        entry = rows.at(-1)?.id ?? entry;
        more = rows.length === PAGE;
        if (more) await scheduler.yield();
      }
      return found;
    },
    async custom(list: 'ledger' | 'extensions'): Promise<EntryRecord[]> {
      await settled();
      return (await inner.all<{ record: string }>('SELECT e.record FROM koa_custom AS c JOIN entries AS e ON e.id = c.entry WHERE c.list = ? ORDER BY c.entry', list)).map(({ record }) => JSON.parse(record));
    },
    async importedAgents(): Promise<{ name: string; session: string }[]> {
      await settled();
      const found = await inner.get<{ record: string }>('SELECT e.record FROM koa_session AS s JOIN entries AS e ON e.id = s.imported');
      const entry: EntryRecord | undefined = found && JSON.parse(found.record), custom = envelope(entry?.data), known = custom && decodeFact('koa.import', custom.value);
      return known?.kind === 'koa.import' ? known.value.agents : [];
    },
  };
}
