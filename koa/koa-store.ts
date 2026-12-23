import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { scheduler } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { copyJson, type JsonValue } from '@earendil-works/chord/json';
import type { SqliteDatabase } from '@earendil-works/chord/sqlite';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { defineDoc, type Conversation, type ConversationId, type EntryDraft, type InputEntry } from '@earendil-works/pi-durable';
import { CURRENT_SQLITE_SCHEMA_VERSION, SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite';
import { openNodeSqliteDatabase } from '@earendil-works/pi-durable/storage/sqlite/node';
import type { Input, ListSessions, OpenStore, Problem, Session, SessionRow, StoredEntry, ToSessionEntry } from './koa-contract.ts';
import { decodeBash, decodeFact, diskError, envelope, hasSession, indexDatabase, messageTime, object, readSession } from './koa-index.ts';
import type { BashExecution } from './koa-topics.ts';
import { contentText, errorText, isRecord } from './text.ts';

export const customDraft = (customType: string, data: JsonValue, at: number): EntryDraft => ({ kind: customType, data: { at, value: data } });

// pi's bashExecutionToText, which pi does not export.
function bashText(message: BashExecution): string {
  const parts = [`Ran \`${message.command}\`\n${message.output ? `\`\`\`\n${message.output}\n\`\`\`` : '(no output)'}`];
  if (message.cancelled) parts.push('(command cancelled)');
  else if (message.exitCode) parts.push(`Command exited with code ${message.exitCode}`);
  if (message.truncated) parts.push(message.fullOutputPath ? `[Output truncated. Full output: ${message.fullOutputPath}]`
    : message.fullOutputError ? `[Output truncated. Could not save the full output: ${message.fullOutputError}]` : '[Output truncated]');
  return parts.join('\n\n');
}
export const bashDraft = (message: BashExecution, owner: { topic?: string; sendId?: string } = {}): EntryDraft => ({
  kind: 'koa.bash', data: copyJson({ ...message, ...owner }, { omitUndefinedProperties: true }),
  ...(!message.excludeFromContext && { model: [{ role: 'user', content: [{ type: 'text', text: bashText(message) }], timestamp: message.timestamp }] }),
});
export const messageDraft = ({ content, ...data }: { customType: string; content: string | (TextContent | ImageContent)[]; display: boolean; details?: JsonValue }, at: number): EntryDraft => ({
  kind: 'koa.custom', data: copyJson({ at, ...data }, { omitUndefinedProperties: true }), model: [{ role: 'user', content: typeof content === 'string' ? [{ type: 'text', text: content }] : content, timestamp: at }],
});
export function inputEntry(input: Input, modelText: string, at: number): InputEntry {
  const common = { at, id: input.id, topic: input.topic, line: input.line, sendId: input.sendId };
  return input.type === 'user'
    ? { kind: 'koa.user', data: copyJson({ ...common, text: input.text === modelText ? undefined : input.text, attachments: input.attachments }, { omitUndefinedProperties: true }) }
    : { kind: 'koa.custom', data: copyJson({ ...common, customType: input.customType, display: input.display, details: input.details }, { omitUndefinedProperties: true }) };
}

export const COMPACTION_WRAPPER = ['The conversation history before this point was compacted into the following summary:\n\n<summary>\n', '\n</summary>'] as const;
export const BRANCH_WRAPPER = ['The following is a summary of a branch that this conversation came back from:\n\n<summary>\n', '</summary>'] as const;
const unwrapped = (text: string, [start, end]: typeof COMPACTION_WRAPPER | typeof BRANCH_WRAPPER) => text.startsWith(start) && text.endsWith(end) ? text.slice(start.length, -end.length) : text;
const inputOf = (facts: { [key: string]: JsonValue } | undefined): Pick<StoredEntry, 'input'> => facts ? { input: {
  ...(typeof facts.topic === 'string' && { topic: facts.topic }), ...(typeof facts.sendId === 'string' && { sendId: facts.sendId }),
  ...(typeof facts.text === 'string' && { text: facts.text }), ...(facts.attachments !== undefined && { attachments: facts.attachments }) } } : {};
export const sessionEntry: ToSessionEntry = entry => {
  const { kind, data } = entry, message = entry.model?.[0], custom = envelope(data);
  const base = (at: number) => ({ id: String(entry.id), parentId: null, timestamp: new Date(Math.abs(at) <= 8.64e15 ? at : 0).toISOString() });
  switch (kind) {
    case 'koa.user': {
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
    case 'koa.aborted': {
      const at = object(data)?.at;
      if (typeof at === 'number') return { ...base(at), type: 'message', message: { role: 'assistant', content: [], api: '', provider: '', model: '', stopReason: 'aborted', timestamp: at,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } };
      break;
    }
    case 'koa.bash': {
      const bash = decodeBash(data);
      if (bash) return { ...base(bash.timestamp), type: 'message', message: bash };
      break;
    }
    case 'koa.custom': {
      const facts = object(data);
      if (message?.role === 'user' && facts?.customType === 'branch_summary') return { ...base(messageTime(entry, message)), type: 'branch_summary', fromId: 'root', summary: unwrapped(contentText(message.content), BRANCH_WRAPPER) };
      if (message?.role === 'user' && typeof facts?.customType === 'string') return { ...base(messageTime(entry, message)), type: 'custom_message', customType: facts.customType,
        content: typeof message.content === 'string' ? message.content : [...message.content], display: facts.display === true, ...(facts.details !== undefined && { details: facts.details }), ...inputOf(facts) };
      break;
    }
    case 'pi.compaction': {
      if (message?.role !== 'user') break;
      return { ...base(message.timestamp), type: 'compaction', summary: unwrapped(contentText(message.content), COMPACTION_WRAPPER), firstKeptEntryId: String(entry.head ?? entry.id), tokensBefore: 0 };
    }
    case 'koa.session': {
      const fact = custom && decodeFact(kind, custom.value);
      if (custom && fact?.kind === 'koa.session') return { ...base(custom.at), type: 'session_info', ...(fact.value.name !== null && { name: fact.value.name }) };
    }
  }
  return { ...base(custom?.at ?? 0), type: 'custom', customType: kind, data: custom ? custom.value : data };
};

export const Self = defineDoc<{ conversation: number }>({ kind: 'koa.self', version: 1, scope: 'session', initial: () => ({ conversation: 0 }), checkpointWhen: () => true });

const SQLITE_BUSY = 5, SQLITE_NOTADB = 26;

// SQLite opens the file behind a link, so the lock, the -wal file and the copies go by that file.
function realFile(file: string): string {
  file = resolve(file);
  if (existsSync(file)) return realpathSync(file);
  return existsSync(dirname(file)) ? join(realpathSync(dirname(file)), basename(file)) : file;
}

// A read of this file by its owner's process releases the lock, so nothing opens it but this function.
function lockFile(file: string): DatabaseSync | undefined {
  const lock = new DatabaseSync(file + '.lock', { timeout: 0 });
  try { lock.exec('BEGIN EXCLUSIVE'); return lock; }
  catch (error) {
    lock.close();
    if (isRecord(error) && error.errcode === SQLITE_BUSY) return;
    throw error;
  }
}

const SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
export function sessionFile(agentDir: string, role: 'root' | 'subagent', cwd: string, id: string): string {
  if (!SESSION_ID.test(id)) throw Error(`The session id ${JSON.stringify(id)} is not a file name`);
  return join(resolve(agentDir), 'koa-durable', role === 'root' ? 'sessions' : 'agents', `--${resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`, `${id}.sqlite`);
}

// Durable's own read-only mode can migrate a file below another host.
export function openRead(file: string): DatabaseSync {
  file = realFile(file);
  const url = pathToFileURL(file);
  // A read-only connection leaves a -wal and a -shm file beside a closed session; an immutable one makes none.
  if (!existsSync(file + '-wal')) url.searchParams.set('immutable', '1');
  return new DatabaseSync(url, { readOnly: true, timeout: 200 });
}

// A read and close of a database would release SQLite's locks of this process, so this reads only a file that SQLite refused.
async function piError(error: unknown, file: string): Promise<Error | undefined> {
  if (!isRecord(error) || error.errcode !== SQLITE_NOTADB) return;
  try {
    await using source = await open(file);
    const { buffer, bytesRead } = await source.read(Buffer.alloc(64 << 10)), [line = ''] = buffer.toString('utf8', 0, bytesRead).split('\n', 1);
    if (object(JSON.parse(line))?.type === 'session') return Error('This is a session of pi. Use --import FILE.');
  } catch {}
}

export async function checkFile(file: string): Promise<Problem[]> {
  file = resolve(file);
  const problem = (message: string) => [{ path: file, message }];
  if (!existsSync(file)) return problem(`There is no session file ${file}`);
  let database: DatabaseSync | undefined;
  try {
    const opened = database = openRead(file);
    if (!await hasSession(sql => opened.prepare(sql).get())) return problem(`The file ${file} is not a koa session`);
    const version = database.prepare('SELECT version FROM durable_schema').get()?.version;
    return typeof version === 'number' && version <= CURRENT_SQLITE_SCHEMA_VERSION ? [] : problem(`The session file ${file} has the format ${version}. This koa reads up to ${CURRENT_SQLITE_SCHEMA_VERSION}.`);
  } catch (error) {
    const pi = await piError(error, file), shown = diskError(error, file);
    return problem(pi ? pi.message : shown === error ? `The session file ${file} cannot be read: ${errorText(error)}` : errorText(shown));
  }
  finally { database?.close(); }
}

export type StoredPlace = { id: string; cwd: string; imported: string | undefined };
// The koa that closes can still hold the lock and be busy, so this reads without the lock and tries again.
export async function storedPlace(file: string): Promise<StoredPlace> {
  for (let left = 5; ; left--) {
    let database: DatabaseSync | undefined;
    try {
      const { id, cwd, imported } = (database = openRead(file)).prepare("SELECT id, cwd, (SELECT record ->> '$.data.value.session' FROM entries WHERE id = imported) AS imported FROM koa_session").get() ?? {};
      if (typeof id !== 'string' || typeof cwd !== 'string') throw Error(`The file ${file} is not a koa session`);
      return { id, cwd, imported: typeof imported === 'string' ? imported : undefined };
    } catch (error) { if (!left) throw error; } finally { database?.close(); }
    await scheduler.wait(100);
  }
}

// undefined: not a koa session, or a file that cannot be read now.
export function listedSession(file: string): SessionRow | undefined {
  let database: DatabaseSync | undefined;
  try { return readSession(database = openRead(file), file); } catch { return undefined; } finally { database?.close(); }
}
export const listSessions: ListSessions = async (dir, signal) => {
  const rows: SessionRow[] = [];
  for (const file of await readdir(dir, { recursive: true }).catch((): string[] => [])) {
    if (!file.endsWith('.sqlite')) continue;
    await scheduler.yield();
    signal.throwIfAborted();
    const row = listedSession(join(dir, file));
    if (row) rows.push(row);
  }
  return rows.sort((a, b) => b.at - a.at);
};

const isConversationId = (id: number): id is ConversationId => Number.isSafeInteger(id) && id > 0;
export async function conversationOf({ harness, store }: Pick<Session, 'harness' | 'store'>): Promise<Conversation> {
  const self = await store.conversation();
  if (self === undefined) return harness.root(BACKGROUND_CONTEXT);
  const found = isConversationId(self) ? await harness.conversation(self, BACKGROUND_CONTEXT) : undefined;
  if (!found) throw Error(`The session has no conversation ${self}`);
  return found;
}

const copies = new Map<string, Set<Promise<void>>>();

export const openStore: OpenStore = (file, create) => openFile(resolve(file), create).catch(error => { throw diskError(error, resolve(file)); });
const openFile: OpenStore = async (file, create) => {
  if (create) await mkdir(dirname(file), { recursive: true });
  else if (!existsSync(file)) throw Error(`There is no session file ${file}`);
  const real = realFile(file), lock = lockFile(real);
  if (!lock) return { type: 'busy' };
  const unlock = () => { if (lock.isOpen) lock.close(); };
  const made = create ? ['', '-wal', '-shm'].map(suffix => real + suffix).filter(path => !lstatSync(path, { throwIfNoEntry: false })) : [];
  let inner: SqliteDatabase | undefined;
  try {
    const opened = inner = await openNodeSqliteDatabase(real, { busyTimeoutMs: 200 });
    if (await hasSession(sql => opened.get(sql)) !== !create) throw Error(create ? `The session file ${file} exists` : `The file ${file} is not a koa session`);
    const index = indexDatabase(inner, file, async () => { await Promise.allSettled(copies.get(real) ?? []); });
    const storage = await SqliteStorage.open({ ...index.database, async close() { try { await index.database.close(); } finally { unlock(); } } }, {});
    await index.start(create);
    const { facts, epoch, items, topics, follow, importedAgents, repair } = index;
    return {
      storage, facts, epoch, items, topics, follow, importedAgents, repair,
      async conversation() {
        const record = await storage.findDocument({ kind: Self.definition.kind, scope: { kind: 'session' } }, 'current', BACKGROUND_CONTEXT);
        const value = record && (await storage.document(record.id, 'current', BACKGROUND_CONTEXT))?.value.conversation;
        return typeof value === 'number' ? value : undefined;
      },
      entries: async ids => (await index.entries(ids)).map(sessionEntry),
      since: async entry => (await index.since(entry)).map(sessionEntry),
      custom: async () => (await index.custom('extensions')).map(sessionEntry),
      ledger: async () => (await index.custom('ledger')).map(sessionEntry),
    };
  } catch (error) {
    const pi = await piError(error, real), shown = pi ?? diskError(error, file);
    await inner?.close().catch(() => {});
    await Promise.allSettled(made.map(path => rm(path, { force: true })));
    unlock();
    if (pi) await rm(`${real}.lock`, { force: true });
    throw shown;
  }
};

const PART = /^(.+)\.new(?:-wal|-shm|-journal|\.lock)?$/;
const removePart = (target: string) => Promise.all(['', '-wal', '-shm', '-journal', '.lock'].map(suffix => rm(`${target}.new${suffix}`, { force: true })));
// The builder of a session holds the lock of the target, not of the temporary file, which a copy cannot lock.
export const buildSession = (target: string, build: (part: string) => Promise<void>): Promise<void> => buildFile(resolve(target), build).catch(error => { throw diskError(error, resolve(target)); });
async function buildFile(target: string, build: (part: string) => Promise<void>): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  target = realFile(target);
  const dir = dirname(target);
  const lock = lockFile(target);
  if (!lock) throw Error(`The session file ${target} is in use`);
  try {
    if (existsSync(target)) throw Error(`The session file ${target} exists`);
    await removePart(target);
    for (const other of new Set((await readdir(dir)).flatMap(file => PART.exec(file)?.[1] ?? []))) {
      const stale = lockFile(join(dir, other));
      if (stale) try { await removePart(join(dir, other)); } finally { stale.close(); }
    }
    await build(`${target}.new`);
    await rename(`${target}.new`, target);
  } catch (error) { throw diskError(error, target); } finally {
    try { await removePart(target); } finally { lock.close(); }
  }
}

// A close of the source truncates its -wal file and waits for each reader, so it first waits for these copies.
export function copyFile(source: string, target: string): Promise<void> {
  source = realFile(source);
  const running = copies.get(source) ?? new Set();
  copies.set(source, running);
  const copy = new Promise<void>((done, fail) => {
    const worker = new Worker(`const { workerData } = require('node:worker_threads'), { DatabaseSync } = require('node:sqlite');
const database = new DatabaseSync(workerData.source, { readOnly: true });
try { database.prepare('VACUUM INTO ?').run(workerData.target); } finally { database.close(); }`, { eval: true, workerData: { source, target } });
    worker.once('error', fail);
    worker.once('exit', code => code ? fail(Error(`The copy of ${source} ended with code ${code}`)) : done());
  }).finally(() => { running.delete(copy); if (!running.size) copies.delete(source); });
  running.add(copy);
  return copy;
}
