import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { scheduler } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { copyJson } from '@earendil-works/chord/json';
import type { SqliteDatabase } from '@earendil-works/chord/sqlite';
import { defineDoc, type Conversation, type ConversationId, type EntryDraft, type InputEntry } from '@earendil-works/pi-durable';
import { CURRENT_SQLITE_SCHEMA_VERSION, SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite';
import { openNodeSqliteDatabase } from '@earendil-works/pi-durable/storage/sqlite/node';
import { BASH, CUSTOM, object, sessionEntry, USER, type BashExecution } from './extension/entries.ts';
import type { Dirs, Input, ListSessions, OpenStore, Problem, Session, SessionRow } from './koa-contract.ts';
import { diskError, hasSession, indexDatabase, readSession } from './koa-index.ts';
import { programName, shellCommand } from './koa-sdk.ts';
import { errorText, isRecord } from './text.ts';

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
  kind: BASH, data: copyJson({ ...message, ...owner }, { omitUndefinedProperties: true }),
  ...(!message.excludeFromContext && { model: [{ role: 'user', content: [{ type: 'text', text: bashText(message) }], timestamp: message.timestamp }] }),
});
export function inputEntry(input: Input, modelText: string, at: number): InputEntry {
  const common = { at, id: input.id, unfiled: input.unfiled, topic: input.topic, line: input.line, sendId: input.sendId };
  return input.type === 'user'
    ? { kind: USER, data: copyJson({ ...common, text: input.text === modelText ? undefined : input.text, attachments: input.attachments, spoken: input.spoken, person: input.person }, { omitUndefinedProperties: true }) }
    : { kind: CUSTOM, data: copyJson({ ...common, customType: input.customType, display: input.display, details: input.details }, { omitUndefinedProperties: true }) };
}

export const Self = defineDoc<{ conversation: number }>({ kind: 'koa.self', version: 1, scope: 'session', initial: () => ({ conversation: 0 }), checkpointWhen: () => true });

const SQLITE_BUSY = 5, SQLITE_NOTADB = 26;

// SQLite opens the file behind a link, so the lock, the -wal file and the copies go by that file.
function realFile(file: string): string {
  file = resolve(file);
  if (existsSync(file)) return realpathSync(file);
  return existsSync(dirname(file)) ? join(realpathSync(dirname(file)), basename(file)) : file;
}

// A read of this file by its owner's process releases the lock, so nothing opens it but this function.
export function lockFile(file: string): DatabaseSync | undefined {
  const lock = new DatabaseSync(file + '.lock', { timeout: 0 });
  try { lock.exec('BEGIN EXCLUSIVE'); return lock; }
  catch (error) {
    lock.close();
    if (isRecord(error) && error.errcode === SQLITE_BUSY) return;
    throw error;
  }
}

const SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
export function sessionFile(state: string, role: 'root' | 'subagent', cwd: string, id: string): string {
  if (!SESSION_ID.test(id)) throw Error(`The session id ${JSON.stringify(id)} is not a file name`);
  return join(resolve(state), role === 'root' ? 'sessions' : 'agents', `--${resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`, `${id}.sqlite`);
}

export type SessionDirectories = { dirs: Dirs; cwd: string; sessionDirectory: string | undefined };
export const allSessions = ({ dirs, sessionDirectory }: Omit<SessionDirectories, 'cwd'>): string => sessionDirectory ? resolve(sessionDirectory) : resolve(dirs.state, 'sessions');
export const rootSessionFile = (place: SessionDirectories, id: string): string => place.sessionDirectory ? join(allSessions(place), `${id}.sqlite`) : sessionFile(place.dirs.state, 'root', place.cwd, id);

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
    if (object(JSON.parse(line))?.type === 'session') return Error(`${file} is a session of an older koa or of pi. To bring it over: ${shellCommand(programName, '--import', file)}`);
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
    } catch (error) {
      const pi = await piError(error, file);
      if (pi || !left) throw pi ?? error;
    } finally { database?.close(); }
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
    const { facts, items, topics, follow, importedAgents, repair } = index;
    return {
      storage, facts, items, topics, follow, importedAgents, repair,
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
    const pi = await piError(error, file), shown = pi ?? diskError(error, file);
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
