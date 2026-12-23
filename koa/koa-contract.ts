import type { SessionEntry, AgentSessionEvent, ExtensionUIContext, ModelRuntime, SessionStartEvent } from '@earendil-works/pi-coding-agent';
import type { ImageContent, Model, Api } from '@earendil-works/pi-ai';
import type { Extension, Harness, Storage } from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import type { JsonValue } from '@earendil-works/chord/json';
import type { AgentRef } from './records.ts';

// Store: koa/koa-store.ts
export type SessionFacts = { id: string; cwd: string; name?: string; parent?: string };
export type SessionRow = SessionFacts & { file: string; first: string; at: number };
export type ItemRow = {
  entry: number; part: number; kind: 'user' | 'assistant' | 'post' | 'agent' | 'job' | 'notice' | 'bash' | 'summary' | 'annotations'; role: 'input' | 'post' | 'joins' | 'work' | 'terminal' | 'inert';
  topic?: string; at: number; index?: number; call?: string; peer?: AgentRef; shown: boolean; starts: boolean; movable: boolean;
  start?: number; end?: number; failed: boolean; aborted: boolean; error?: string; sendId?: string;
  until?: number;                                       // assistant: the newest entry of its tool results
  text?: number;                                        // post: the koa.message entry with its text; none: the text is in the call
  reply?: { entry: number; part: number };              // annotations: the item that they belong to
  sent?: (AgentRef & { tool: 'spawn' | 'message' })[];  // assistant: its successful spawn_agent and message_agent calls
};
export type TopicRow = { id: string; entry: number; name?: string; by?: 'user' | 'model' | 'command'; archived: boolean; dropped: boolean; into?: string; seen?: number;
  aliases?: { name: string; entry: number }[];          // earlier names; of two topics with one alias the higher entry counts
  receiver?: string;                                    // the topic that got its last moved message
  active?: number;                                      // the newest start of a job or subagent for it
  claimed?: number;                                     // import only: it owns the messages of a time before topics; the newest of them
};
export type IndexChange = { type: 'rows'; entry: number; items: ItemRow[]; topics: TopicRow[]; floor?: number } | { type: 'rebuilt'; epoch: string };
export type Store = {
  readonly storage: Storage;                            // for Harness.open()
  conversation(): Promise<number | undefined>;          // koa.self; undefined: durable's root
  facts(): SessionRow; epoch(): string;
  items(): Promise<ItemRow[]>; topics(): Promise<{ rows: TopicRow[]; floor?: number }>;
  follow(listener: (change: IndexChange) => void): () => void;   // after the COMMIT, in order
  entries(ids: readonly number[]): Promise<SessionEntry[]>;
  since(entry: number): Promise<SessionEntry[]>;        // since(0) is all
  custom(): Promise<SessionEntry[]>;                    // of extensions: no pi.*, koa.* or om.*
  ledger(): Promise<SessionEntry[]>;                    // om.* and compactions
  importedAgents(): Promise<{ name: string; session: string }[]>;
  repair(): { reason: string; left: number[] } | undefined;   // the last repair of the index; left: entries with a fault
};
export type OpenStore = (file: string, create?: SessionFacts) => Promise<Store | { type: 'busy' }>;   // takes the lock; Harness.close() releases it
export type ListSessions = (dir: string, signal: AbortSignal) => Promise<SessionRow[]>;
export type ForkSession = (plan: { source: string; target: string; facts: SessionFacts }) => Promise<void>;
export type ImportSession = (plan: { source: string; target: string; id: string }) => Promise<{ entries: number; left: string[] }>;


// Runtimes: koa/koa-env.ts
export type OpenEnv = (plan: { ko: string; runtime: string; cwd: string; env: NodeJS.ProcessEnv }) => Promise<{ env: ExecutionEnv; extensions: Extension[] }>;   // extensions: grep, find, ls

// Commands: koa/koa-job-run.ts
export type RunEnd = { type: 'exit'; code: number } | { type: 'signal'; signal: string } | { type: 'failed'; message: string } | { type: 'lost' };
export type Run = {
  readonly dir: string; readonly log: string; readonly ended: Promise<RunEnd>;
  onLog(listener: (bytes: number) => void): () => void;
  stop(graceMs: number): void; detach(): void; remove(): Promise<void>;
};
export type StartRun = (plan: { dir: string; argv: string[]; cwd: string; env: NodeJS.ProcessEnv; runtime?: { ko: string; name: string } }) => Promise<Run>;   // starts it, or attaches when dir exists
export type AttachRun = (dir: string) => Promise<Run | undefined>;

// One agent: koa/koa-session.ts
export type Input = { id: string; mode: 'prompt' | 'steer' | 'followUp'; keep: boolean; topic?: string; sendId?: string }
  & ({ type: 'user'; text: string; images: ImageContent[]; attachments?: JsonValue } | { type: 'custom'; customType: string; content: string; display: boolean; details?: JsonValue });
export type SessionEvent = { type: 'entry'; entry: SessionEntry } | { type: 'queue'; inputs: readonly Input[] } | { type: 'failed'; message: string }
  | Extract<AgentSessionEvent, { type: 'message_start' | 'message_update' | 'message_end' | 'tool_execution_start' | 'tool_execution_update' | 'tool_execution_end' | 'agent_start' | 'agent_settled' | 'turn_end' | 'compaction_start' | 'compaction_end' | 'thinking_level_changed' | 'session_info_changed' }>;
export type Drain = { safe: Promise<void>; holds(): string[]; release(): void };   // stops before the next step; release() goes on
export type CloseReason = 'stop' | 'switch' | 'quit' | 'reload';
export type Session = {
  readonly store: Store; readonly harness: Harness; readonly models: ModelRuntime;
  readonly working: boolean; readonly queued: readonly Input[]; readonly model: Model<Api> | undefined; readonly thinking: string; readonly levels: string[];
  submit(input: Input): Promise<'accepted' | 'duplicate'>;
  append(customType: string, data: JsonValue): Promise<number>;
  subscribe(listener: (event: SessionEvent) => void): () => void;
  setModel(model: Model<Api>): Promise<void>; setThinking(level: string): Promise<void>; setName(name: string): Promise<void>;
  abort(): Promise<Input[]>;                            // the withdrawn prompts
  compact(instructions?: string): Promise<void>;
  usage(): Promise<{ tokens: number | null; window: number; cost: number }>;
  drain(): Drain;
  close(reason: CloseReason): Promise<void>;            // aborts first, except for 'reload'
};
export type OpenSession = (plan: { store: Store; models: ModelRuntime; plugins: Plugins; extensions: Extension[]; model?: string; root: boolean }) => Promise<Session>;

// Plugins and models: koa/koa-extensions.ts, koa/koa-models.ts
export type Problem = { path: string; message: string };
export type Dialogs = Pick<ExtensionUIContext, 'select' | 'input' | 'confirm' | 'editor' | 'notify' | 'setStatus' | 'setEditorText'>;
export type Command = { name: string; description: string; complete?(prefix: string): Promise<{ value: string; label: string; description?: string }[]>; run(args: string, ui: Dialogs): Promise<void> };
export type Installed = { readonly extensions: readonly Extension[]; onExtension(listener: (extension: Extension) => void): () => void };   // a changed extension: install it again, by its name
export type Plugins = {
  readonly models: ModelRuntime; readonly problems: readonly Problem[];
  readonly memory: Memory | undefined;                  // the default export that a package names in "koa": { "extensions": [...] }
  annotate(markdown: string): Promise<unknown[]> | undefined;   // docs/reply-annotations.md; undefined: no producer
  bind(plan: { id: string; cwd: string; parent?: string; ui: Dialogs; session(): Session }): Bound;   // before Harness.open(); session() is called from start() on
};
export type Bound = Installed & {
  readonly commands: readonly Command[];
  start(reason: SessionStartEvent['reason']): Promise<void>;   // after Harness.open(), before resume()
  shutdown(reason: CloseReason): Promise<void>;         // before Harness.close()
};
export type LoadPlugins = (plan: { agentDir: string; cwd: string; trusted: boolean }) => Promise<Plugins>;

// MCP: koa/koa-mcp.ts, one for each tree
export type LoadMcp = (plan: { agentDir: string; cwd: string; trusted: boolean; plugins: Plugins }) => Promise<Installed & { command: Command; problems: readonly Problem[]; close(): Promise<void> }>;

// Memory: src/durable.ts of pi-observational-memory
export type MemoryHost = {
  durable: typeof import('@earendil-works/pi-durable'); models: ModelRuntime; sessionId: string; cwd: string;
  model(): Model<Api> | undefined; notify(message: string, level: 'info' | 'warning' | 'error'): void;
  ledger: Store['ledger']; since: Store['since']; entries: Store['entries'];
  append: Session['append']; compact: Session['compact']; usage: Session['usage'];
};
export type Memory = (host: MemoryHost) => Promise<{ extensions: Extension[]; commands: Command[]; shutdown(): Promise<void> }>;

// Tree and reload: koa/koa-agents.ts, koa/koa-generation.ts
export type AgentsDoc = { children: Record<string, { name: string; file: string; state: 'working' | 'reported' | 'ended'; report?: number; topic?: string; cause?: string }> };
export type MovableTree = { drain(): Drain; close(reason: CloseReason): Promise<void> };   // Tree has both; close() replaces dispose()
export type Generations = {
  start(id: string): Promise<Problem[]>;                // a new host, loaded and checked; [] is ready
  move(tree: MovableTree, id: string, waitMs: number): Promise<void>;   // drain, close('reload'), restart record to this stub
};
