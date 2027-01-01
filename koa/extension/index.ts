import type { JsonValue } from '@earendil-works/chord/json';
import type { Api, ImageContent, Model, Models, TextContent } from '@earendil-works/pi-ai';
import type { ExtensionUIContext, ProviderConfig, SessionEntry } from '@earendil-works/pi-coding-agent';
import type { ConversationId, Extension, ToolRegistration, Tx } from '@earendil-works/pi-durable';

export * from '@earendil-works/pi-durable';
export { StringEnum } from '@earendil-works/pi-ai';
export { arr, bool, int, num, obj, oneOf, opt, str, type Static } from '@earendil-works/pi-schema';
export type { Api, ImageContent, JsonValue, Model, Models, ProviderConfig, SessionEntry, TextContent };

export type Ui = Pick<ExtensionUIContext, 'notify' | 'select' | 'confirm' | 'input' | 'editor' | 'setEditorText'>;

export type SqlValue = null | boolean | number | string | readonly SqlValue[] | { readonly [key: string]: SqlValue | undefined };   // a list or an object is stored as JSON text
export type SqlRow = Readonly<Record<string, SqlValue>>;
export type SqlResult<R = SqlRow> = { readonly columns: readonly string[]; readonly rows: readonly R[]; readonly rowCount: number };
export interface SqlWatch<R = SqlRow> extends AsyncIterable<readonly R[]> { close(): Promise<void> }
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

// The data and the services of the dashboard of the ko session.
export type Data = {
  execute<R = SqlRow>(sql: string, params?: readonly SqlValue[], options?: { signal?: AbortSignal }): Promise<SqlResult<R>>;
  watch<R = SqlRow>(sql: string, params?: readonly SqlValue[], options?: { signal?: AbortSignal }): SqlWatch<R>;   // all rows again after each change; ends without an error at close() and when koa.signal aborts
  call(name: string, args: { readonly [key: string]: Json }, options?: { signal?: AbortSignal }): Promise<Json>;
};

export type EntryQuery =
  | { type: 'stored' }   // the entries of extensions and the compactions, oldest first
  | { type: 'after'; entry: number }
  | { type: 'ids'; ids: readonly number[] };

export type ModelText = string | (TextContent | ImageContent)[];

// One agent, for one extension. commit, append, compact and usage reject until the session is open.
export type Koa = {
  readonly id: string;
  readonly parent: string | undefined;   // the id of the agent that started this subagent
  readonly cwd: string;
  readonly signal: AbortSignal;          // ends when the agent starts to close
  readonly ui: Ui;
  readonly data: Data;                    // of the koapp dashboard in the same ko session
  readonly models: Models;
  readonly model: Model<Api> | undefined;
  readonly working: boolean;
  settings(key: string): JsonValue | undefined;   // a block of the user's settings.json
  secret(provider: string): Promise<string | undefined>;
  entries(query: EntryQuery): Promise<SessionEntry[]>;
  commit<T>(change: (tx: Tx, conversation: ConversationId) => T | Promise<T>): Promise<T>;
  append(type: string, data: JsonValue): Promise<number>;                  // gives the number of the entry
  append(type: string, data: JsonValue, text: ModelText): Promise<void>;   // the model reads the text at its next step; not after signal aborted
  compact(instructions?: string): Promise<void>;                           // rejects while the agent works
  usage(): Promise<{ tokens: number | null; window: number }>;
};

// promptSnippet: the line of the tool in the list of the system prompt. promptGuidelines: rules in the prompt while the model has the tool.
export type ToolFields = { readonly replay: 'safe' | 'unsafe'; readonly promptSnippet?: string; readonly promptGuidelines?: readonly string[] };
export const defineTool = <P extends object, D extends JsonValue = JsonValue, C extends JsonValue = JsonValue>(tool: ToolRegistration<P, D, C> & ToolFields): ToolRegistration<P, D, C> & ToolFields => tool;

export type Command = {
  readonly name: string;
  readonly description: string;
  complete?(prefix: string): Promise<{ value: string; label: string; description?: string }[]>;
  run(args: string, ui: Ui): Promise<void>;
};

export type Parts = Omit<Extension, 'name' | 'tools'> & {
  readonly tools?: readonly (ToolRegistration & ToolFields)[];
  readonly commands?: readonly Command[];
  annotate?(markdown: string): Promise<JsonValue[]>;
  close?(): Promise<void>;
};

export type KoaExtension = {
  readonly create: (koa: Koa) => Parts | Promise<Parts>;
  readonly providers: Readonly<Record<string, ProviderConfig>>;
};

export const extension = (create: KoaExtension['create'], { providers = {} }: Partial<Pick<KoaExtension, 'providers'>> = {}): KoaExtension => ({ create, providers });
