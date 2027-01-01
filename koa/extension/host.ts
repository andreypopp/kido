import { once } from 'node:events';
import timers from 'node:timers/promises';
import { CompactionTask, createRegistry, GenerationTask, ToolTask, type CompactionHooks, type Extension, type GenerationHooks, type RegistrySnapshot, type ToolHooks } from '@earendil-works/pi-durable';
import { CODEMODE_TOOL_NAME } from '@earendil-works/pi-durable/codemode';
import { TOOL_SEARCH_TOOL_NAME } from '@earendil-works/pi-durable/tool-search';
import { isKoaType } from './entries.ts';
import type { Command, Data, JsonValue, Koa, KoaExtension, ModelText, Parts, SqlRow, SqlValue, SqlWatch } from './index.ts';

export const CLOSE_MS = 3000;
const CREATE_MS = 10_000;
export const NO_DASHBOARD = 'No dashboard runs in this ko session. Start "koapp dashboard" in this session.';

// What an agent gives for koa.data. watch() ends or throws when the signal aborts.
export type DataSource = Pick<Data, 'execute' | 'call'> & {
  watch(sql: string, params: readonly SqlValue[] | undefined, signal: AbortSignal): AsyncIterable<readonly SqlRow[]>;
};

type Opened = Pick<Koa, 'commit' | 'compact' | 'usage'> & {
  append(type: string, data: JsonValue): Promise<number>;
  queue(type: string, data: JsonValue, text: ModelText): Promise<void>;   // ends when the text is in the queue
};
// What an agent gives to all its extensions.
export type Agent = Pick<Koa, 'id' | 'parent' | 'cwd' | 'ui' | 'models' | 'settings' | 'entries'> & {
  data: DataSource;
  model(): Koa['model'];
  working(): boolean;
  session(): Opened | undefined;                        // undefined until the session is open
};
export type Loaded = {
  readonly extension: Extension;
  readonly commands: readonly Command[];
  readonly annotate: Parts['annotate'];
  close(): Promise<void>;                               // aborts koa.signal; each call gives the same promise
};

const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null && !Array.isArray(value);
export const isExtension = (value: unknown): value is KoaExtension => isObject(value) && 'create' in value && typeof value.create === 'function' && 'providers' in value && isObject(value.providers);

async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  const done = new AbortController();
  try { return await Promise.race([work, timers.setTimeout(ms, undefined, { signal: done.signal }).then(() => { throw Error(`${what} did not end in ${ms / 1000} s.`); })]); }
  finally { done.abort(); }
}

// The caller of koa.data names the type of the rows; nothing checks it.
export function rowsOf<R>(rows: readonly SqlRow[]): readonly R[];
export function rowsOf(rows: readonly SqlRow[]): readonly unknown[] { return rows; }

function createData(source: DataSource, life: AbortSignal): Data {
  const joined = (given: AbortSignal | undefined): AbortSignal => given ? AbortSignal.any([life, given]) : life;
  return {
    execute: (sql, params, options) => source.execute(sql, params, { signal: joined(options?.signal) }),
    call: (name, args, options) => source.call(name, args, { signal: joined(options?.signal) }),
    watch<R>(sql: string, params?: readonly SqlValue[], options?: { signal?: AbortSignal }): SqlWatch<R> {
      const closer = new AbortController(), ends = joined(closer.signal), given = options?.signal;
      const signal = given ? AbortSignal.any([ends, given]) : ends;
      const rows = (async function* () {
        if (ends.aborted) return;
        given?.throwIfAborted();
        try {
          for await (const found of source.watch(sql, params, signal)) {
            if (signal.aborted) break;
            yield rowsOf<R>(found);
          }
          // A source can end before the signal aborts, and a loop around the watch must not spin.
          if (!signal.aborted) await once(signal, 'abort');
        } catch (error) {
          if (!signal.aborted) throw error;
        }
        if (!ends.aborted) given?.throwIfAborted();
      })();
      // A generator queues return() behind a next() that waits, so the abort comes first.
      const stop = () => { closer.abort(); return rows.return(); };
      return { [Symbol.asyncIterator]: () => ({ next: () => rows.next(), return: stop }), close: async () => { await stop(); } };
    },
  };
}

function createKoa({ session, model, working, data, ...agent }: Agent, signal: AbortSignal): Koa {
  const opened = (name: string): Opened => {
    const found = session();
    if (!found) throw Error(`koa.${name}() works only after the session is open: in a tool, a hook or a command, and not while koa creates the extension.`);
    return found;
  };
  function append(type: string, data: JsonValue): Promise<number>;
  function append(type: string, data: JsonValue, text: ModelText): Promise<void>;
  async function append(type: string, data: JsonValue, text?: ModelText): Promise<number | void> {
    if (type.startsWith('pi.') || isKoaType(type)) throw Error(`The entry type ${type} belongs to koa. Use another name.`);
    if (text === undefined) return opened('append').append(type, data);
    if (signal.aborted) throw Error('koa.append() stores no text for the model after koa.signal aborted. Data without a text works.');
    return opened('append').queue(type, data, text);
  }
  return {
    ...agent, signal, append, data: createData(data, signal),
    get model() { return model(); },
    get working() { return working(); },
    async secret(provider) { return (await agent.models.getAuth(provider))?.auth.apiKey; },
    commit: async change => opened('commit').commit(change),
    async compact(instructions) {
      const { compact } = opened('compact');
      if (working()) throw Error('koa.compact() does not work while the agent works.');
      return compact(instructions);
    },
    usage: async () => opened('usage').usage(),
  };
}

// tsc fails here when durable or koa gets another one.
const PARTS: Record<keyof Parts, true> = { namespace: true, namespaces: true, tools: true, sections: true, hooks: true, wraps: true, tasks: true, commands: true, annotate: true, close: true };
const TOOL: Record<keyof ToolHooks, true> = { beforeTool: true, afterTool: true };
const GENERATION: Record<keyof GenerationHooks, true> = { beforeRequest: true, beforeProviderRequest: true, afterResponse: true, onYield: true, afterTools: true, afterRun: true, onRunEnd: true };
const COMPACTION: Record<keyof CompactionHooks, true> = { beforeCompact: true };
const HOOKS = new Map<string, object>([[ToolTask.definition.name, TOOL], [GenerationTask.definition.name, GENERATION], [CompactionTask.definition.name, COMPACTION]]);
const isParts = (value: unknown): value is Parts => isObject(value);
function checkParts(parts: unknown): Parts {
  if (!isParts(parts)) throw Error('The function of extension() returned no object.');
  const unknown = (value: object, known: object, what: string): void => {
    const name = Object.keys(value).find(name => !Object.hasOwn(known, name));
    if (name !== undefined) throw Error(`There is no ${what} ${name}. The names are ${Object.keys(known).join(', ')}.`);
  };
  unknown(parts, PARTS, 'part');
  for (const { task, handlers } of parts.hooks ?? []) unknown(handlers, HOOKS.get(task) ?? handlers, `hook of ${task}`);
  for (const { name, replay } of parts.tools ?? []) if (replay !== 'safe' && replay !== 'unsafe') throw Error(`The tool ${name} does not say replay: 'safe' or 'unsafe'.`);
  return parts;
}

export async function createExtension(name: string, { create }: KoaExtension, agent: Agent): Promise<Loaded> {
  const life = new AbortController(), making = (async () => create(createKoa(agent, life.signal)))();
  try {
    const parts = checkParts(await within(CREATE_MS, 'The function of extension()', making));
    const { commands = [], annotate, close: _close, ...own } = parts, extension: Extension = { ...own, name };
    // It throws for what durable cannot install.
    createRegistry().install(extension);
    let closing: Promise<void> | undefined;
    return {
      extension,
      commands: commands.map(command => ({
        ...command, run: async (args, ui) => { await command.run(args, ui); },
        ...(command.complete && { complete: async (prefix: string) => await command.complete?.(prefix) ?? [] }),
      })),
      annotate: annotate && (async markdown => await parts.annotate?.(markdown) ?? []),
      close: () => closing ??= (async () => {
        life.abort();
        if (parts.close) await within(CLOSE_MS, 'close()', (async () => parts.close?.())());
      })(),
    };
  } catch (error) {
    life.abort();
    // Also of a create() that ends after its limit.
    void making.then(async made => { if (isParts(made)) await made.close?.(); }).catch(() => {});
    throw error;
  }
}

type Kind = 'tool' | 'section' | 'task' | 'command';
// These can come later: MCP, code mode and tool search.
const isLate = (kind: Kind, name: string): boolean => kind === 'section' ? name === 'codemode'
  : kind === 'tool' && (name === CODEMODE_TOOL_NAME || name === TOOL_SEARCH_TOOL_NAME || /^(?:mcp__|list_mcp_resources$|list_mcp_resource_templates$|read_mcp_resource$)/.test(name));

// The first extension with a name keeps it. The function throws for an extension that has a name of another one.
export function createNames(registry: RegistrySnapshot, commands: readonly string[]): (loaded: Loaded) => void {
  const key = (kind: Kind, name: string): string => `${kind} ${name}`;
  const taken = new Set([
    ...registry.tools().map(({ tool }) => key('tool', tool.name)), ...registry.sections().map(({ section }) => key('section', section.key)),
    ...registry.tasks().map(({ definition }) => key('task', definition.name)), ...commands.map(name => key('command', name)),
  ]);
  return ({ extension: { tools = [], sections = [], tasks = [] }, commands }) => {
    const own = [
      ...tools.map(({ name }) => ({ kind: 'tool' as const, name })), ...sections.map(({ key: name }) => ({ kind: 'section' as const, name })),
      ...tasks.map(({ definition: { name } }) => ({ kind: 'task' as const, name })), ...commands.map(({ name }) => ({ kind: 'command' as const, name })),
    ], seen = new Set<string>();
    for (const { kind, name } of own) {
      const one = key(kind, name);
      if (taken.has(one) || seen.has(one) || isLate(kind, name)) throw Error(`the ${one} exists already.`);
      seen.add(one);
    }
    for (const one of seen) taken.add(one);
  };
}
