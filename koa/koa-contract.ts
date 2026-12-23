import type { AgentSessionEvent, ExtensionUIContext, ModelRuntime, PromptTemplate, SessionStartEvent, Skill } from '@earendil-works/pi-coding-agent';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { CodemodeSandbox } from '@earendil-works/pi-codemode';
import type { ImageContent, TextContent, Model, Api } from '@earendil-works/pi-ai';
import type { ConversationId, EntryRecord, Extension, Harness, RunFailureReason, Storage, Tx } from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import type { JsonValue } from '@earendil-works/chord/json';
import type { StoredEntry } from './extension/entries.ts';
import type { Command, KoaExtension } from './extension/index.ts';
import type { Bridge } from './koa-bridge.ts';
import type { AgentEnd, AgentRef, JobEnd } from './records.ts';

// koa's own directories: koaDirs() in koa/koa-sdk.ts. config is also the agent directory of pi's library and of the bridge.
export type Dirs = { config: string; state: string; cache: string };

// Store: koa/koa-store.ts
export type SessionFacts = { id: string; cwd: string; name?: string; parent?: string };
export type SessionRow = SessionFacts & { file: string; first: string; at: number; messages: number;
  empty?: true;                                         // of listSessions(): nobody used it; no message, command, job, topic, name or waiting input, and not imported
  imported?: { session: string; at: number };           // of listSessions(): the id of the pi session and the time of the import; a fork of the copy does not have it
};
export type { StoredEntry };
export type ToSessionEntry = (record: EntryRecord) => StoredEntry;   // sessionEntry()
export type ItemRow = {
  entry: number; part: number; kind: 'user' | 'assistant' | 'post' | 'agent' | 'job' | 'notice' | 'bash' | 'summary' | 'annotations'; role: 'input' | 'post' | 'joins' | 'work' | 'terminal' | 'inert';
  topic?: string; at: number; index?: number; call?: string; peer?: AgentRef; shown: boolean; starts: boolean; movable: boolean;
  start?: number; end?: number; failed: boolean; aborted: boolean; error?: string; sendId?: string;
  input?: true;                                         // agent: a message or a steer, also with a topic; not a report or a notice
  cut?: true;                                           // assistant: a part of an answer that a restart cut; its task stored a later answer; not shown
  until?: number;                                       // assistant: the newest entry of its tool results
  text?: number;                                        // post: the koa.message entry with its text; none: the text is in the call
  reply?: { entry: number; part: number };              // annotations: the item that they belong to
  sent?: (AgentRef & { tool: 'spawn' | 'message' })[];  // assistant: its successful spawn_agent and message_agent calls
};
export type TopicRow = { id: string; entry: number; name?: string; by?: 'user' | 'model' | 'command'; archived: boolean; dropped: boolean; into?: string; seen?: number;
  aliases?: { name: string; entry: number }[];          // earlier names; of two topics with one alias the higher entry counts
  receiver?: string;                                    // the topic that got its last moved message
  active?: number;                                      // the newest start of a job or subagent for it
  claimed?: number;                                     // the first topic: it owns the messages without a topic; the newest time of them
};
// One change for each commit; entry is its newest entry.
export type IndexChange = { type: 'rows'; entry: number; items: ItemRow[]; topics: TopicRow[]; floor?: number } | { type: 'rebuilt' };
export type Store = {
  readonly storage: Storage;                            // for Harness.open()
  conversation(): Promise<number | undefined>;          // koa.self; undefined: durable's root
  facts(): SessionRow;
  items(): Promise<ItemRow[]>; topics(): Promise<{ rows: TopicRow[]; floor?: number }>;
  follow(listener: (change: IndexChange) => void): () => void;   // after the COMMIT, in order
  entries(ids: readonly number[]): Promise<StoredEntry[]>;
  since(entry: number): Promise<StoredEntry[]>;        // since(0) is all
  custom(): Promise<StoredEntry[]>;                    // of extensions: no pi.*, koa.* or om.*
  ledger(): Promise<StoredEntry[]>;                    // om.* and compactions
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
export type RunEnd = { type: 'exit'; code: number } | { type: 'signal'; signal: string } | { type: 'failed'; message: string } | { type: 'timeout' } | { type: 'lost' };
export type Run = {
  readonly dir: string; readonly log: string; readonly ended: Promise<RunEnd>;
  onLog(listener: (bytes: number) => void): () => void;
  stop(graceMs: number): void; detach(): void; remove(): Promise<void>;
};
export type StartRun = (plan: { dir: string; argv: string[]; cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number; runtime?: { ko: string; name: string } }) => Promise<Run>;   // claims dir with one rename and starts, or attaches when dir is a run; the supervisor keeps the timeout
export type AttachRun = (dir: string) => Promise<Run | undefined>;

// One agent: koa/koa-session.ts
export type Input = { id: string; mode: 'prompt' | 'steer' | 'followUp'; topic?: string; line?: string; sendId?: string }   // with a sendId, id is the same
  & ({ type: 'user'; text: string; images: ImageContent[]; attachments?: JsonValue; modelText?: string; literal?: true } | { type: 'custom'; wakes?: true } & PluginMessage);   // text: as typed. modelText: for the model, when it differs. wakes: ends the wait after interrupt(), as a user's input does. literal: no template, no skill
export type Edit = { type: string; data: JsonValue };
export type SessionEvent = { type: 'entry'; entry: StoredEntry; live?: AgentMessage }   // live: the object that its message_end had
  | { type: 'queue'; inputs: readonly Input[] } | { type: 'failed'; message: string }
  | { type: 'agent_settled'; aborted: boolean; failure?: { reason: RunFailureReason; text: string; compaction?: true } }   // failure: the run ended with an error; text is for the user. compaction: compaction_end has shown it
  | { type: 'model_changed'; model: Model<Api> }
  | Extract<AgentSessionEvent, { type: 'message_start' | 'message_update' | 'message_end' | 'tool_execution_start' | 'tool_execution_update' | 'tool_execution_end' | 'agent_start' | 'turn_end' | 'compaction_start' | 'compaction_end' | 'thinking_level_changed' | 'session_info_changed' }>;
export type Drain = { safe: Promise<void>; holds(): string[]; release(): void };   // stops before the next step; release() goes on
export type CloseReason = 'stop' | 'switch' | 'quit' | 'reload' | 'lost';   // reload, lost: no abort, the work continues at the next open
export type Usage = {
  tokens: number | null; window: number; cost: number;   // of the context; cost of the session
  total: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
};
export type BashResultMessage = Extract<AgentMessage, { role: 'bashExecution' }> & { topic?: string; sendId?: string };
export type PluginMessage = { customType: string; content: string | (TextContent | ImageContent)[]; display: boolean; details?: JsonValue };
export type Session = {
  readonly store: Store; readonly harness: Harness; readonly models: ModelRuntime;
  readonly working: boolean; readonly running: boolean;   // running: a run is open or goes on; without the queue and without arriving inputs
  readonly queued: readonly Input[]; readonly model: Model<Api> | undefined; readonly thinking: string; readonly levels: string[];
  readonly commands: readonly Command[]; readonly prompts: readonly PromptTemplate[]; readonly skills: readonly Skill[];
  submit(input: Input, options?: { aborts?: boolean; draft?: { key: string; page: string; revision: number } }): Promise<'accepted' | 'duplicate'>;   // compacts first when the session was idle for long. draft: the commit of the input also removes this saved draft, or an older save of its page. aborts: the present run or manual compaction ends when the input is stored, and the queue goes on
  withdraw(ids: readonly string[]): Promise<Input[]>;   // those that were still in the queue
  commit(edits: readonly Edit[]): Promise<number[]>;    // one commit, one IndexChange
  append(customType: string, data: JsonValue, model?: string | (TextContent | ImageContent)[], display?: boolean): Promise<number>;   // model: also text for the model, starts no run; display false: koa does not show it
  recordCommand(message: BashResultMessage & { id: string }): Promise<number>;   // a "!" command; id: of the command, a repeat gives the same entry
  subscribe(listener: (event: SessionEvent) => void): () => void;
  setModel(model: Model<Api>): Promise<void>; setThinking(level: string): Promise<void>; setName(name: string): Promise<void>;
  readonly tools: readonly string[];                    // the names
  abort(): Promise<void>;                               // ends the run and withdraws nothing; a run for the queue follows
  compact(instructions?: string): Promise<void>;
  usage(): Promise<Usage>;
  counts(): Promise<{ user: number; assistant: number; toolCalls: number; toolResults: number; total: number }>;   // of the messages, for /session; the first call reads the whole session
  interrupt(edit: (tx: Tx, conversation: ConversationId) => Promise<void>): Promise<boolean>;   // before resume(): the stored work ends as interrupted, and nothing starts until a new input of the user or one with `wakes`, also in the next process. The user's inputs in the queue wait for withdraw(). edit is in the first commit. false: there was nothing to stop
  readonly waits: boolean;                              // interrupt() still holds the session: nothing starts until an input wakes it; changes with a 'queue' event
  resume(): void;                                       // starts the work that the open found: call it when all agents of the tree are open
  annotate(markdown: string): Promise<unknown[]> | undefined;   // of a post of this agent (docs/reply-annotations.md); undefined: no producer
  drain(): Drain;
  halt(): Promise<void>;                                // before a close that aborts: stores the end of the run at once, and no run for the queue follows
  close(reason: CloseReason): Promise<void>;            // abort (not for reload, lost), close() of the native extensions, Memory.shutdown(), Harness.close(), BridgeAgent.shutdown()
};
// Of the root of a tree. ended: the tree has closed, so nobody sees a notice there.
export type RootUi = Pick<Dialogs, 'notify'> & { readonly ended: boolean };
export type OpenSession = (plan: {
  store: Store; models: ModelRuntime; plugins: Plugins; extensions: Extension[]; installed?: Installed[]; model?: string; root: boolean;
  parent?: string;                                      // the id of the parent in the running tree; the one of the session file can be old
  dirs: Dirs; trusted: boolean; ui: Dialogs; reason: SessionStartEvent['reason']; skillPaths: string[]; sandbox: CodemodeSandbox;   // one sandbox for each host
  env: ExecutionEnv; routed?: Extension[];             // of OpenEnv
  rootUi: RootUi;                                       // for the bridge
  opened?(session: Session): Promise<void>;             // before the work starts: the caller decides about the stored work. It may call interrupt() and read; not resume(), submit() or append(). A throw fails the open
  prompt: {
    guidelines: string[]; sections?: Record<string, string>;
    context?(signal: AbortSignal): Promise<{ contextFiles: { path: string; content: string }[]; cwd: string } | undefined>;   // of a runtime: asked before the first model request, not at the open; a result is kept, undefined or a throw is asked again at the next request
  };
}) => Promise<Session>;                                 // then subscribe(), then session.resume(), when all agents of the tree are open; never harness.resume()

// Context files, skills, templates, trust: koa/koa-context.ts
export type LoadContext = (plan: { dirs: Dirs; cwd: string; trusted: boolean; skillPaths: string[] }) => Promise<{
  files: { path: string; content: string }[]; skills: Skill[]; templates: PromptTemplate[]; problems: Problem[];
  system?: string; append?: string;                     // the texts of SYSTEM.md and APPEND_SYSTEM.md
  expand(text: string): string;                         // a /template or /skill:name at the start
}>;
// trusted: the resources of cwd itself, as .pi. projects: the directories whose .koa/extensions load. grants: a subagent of this agent gets the trust; not when there was only nothing to trust.
export type Trust = { trusted: boolean; projects: string[]; grants: boolean };
export type ResolveTrust = (plan: { dirs: Dirs; cwd: string; granted?: string; ui?: Pick<Dialogs, 'notify'> }) => Promise<Trust>;   // granted: the directory that the parent trusts

// Extensions and models: koa/koa-plugins.ts
export type Problem = { path: string; message: string; guards?: true; level?: 'error' };   // guards: of an extension of the project, which can be a guard, so a subagent inherits it. level: a warning without it
export type Notice = { text: string; level: 'info' | 'warning' | 'error' };
export type Dialogs = Pick<ExtensionUIContext, 'select' | 'input' | 'confirm' | 'editor' | 'notify' | 'setStatus' | 'setEditorText'>;
export type Installed = {
  readonly extensions: readonly Extension[];
  onExtension(listener: (extension: Extension) => void): () => void;   // a changed extension: install it again, by its name
  readonly codemode?: boolean;                          // MCP: a server needs code mode and mcp.json does not forbid it; read it again after onExtension
};
// koa/koa-native.ts
export type NativeSource = { readonly name: string; readonly path: string; readonly guards: boolean; readonly extension: KoaExtension; readonly instead?: NativeSource };   // guards: of the project. instead: for an agent that this one refuses
export type Plugins = {
  readonly native: readonly NativeSource[];             // in the order in which they keep a name; the session creates them for each agent
  readonly models: ModelRuntime; readonly problems: readonly Problem[];
  readonly notices: readonly Notice[];                  // for the user of the root, and the warnings also for a subagent in another directory; unlike problems they do not stop a reload
  readonly bridge?: Bridge | undefined;                 // koa/koa-bridge.ts: the one that the host has now, also when another agent loaded it later. Read it at the open of a session
  readonly memory?: Memory;                             // of koa's own copy of the package, which "koa": { "memory": false } in the user's settings turns off
};
export type LoadPlugins = (plan: { dirs: Dirs; cwd: string } & Pick<Trust, 'trusted' | 'projects'>) => Promise<Plugins>;

// MCP: koa/koa-mcp.ts, one for each tree
export type LoadMcp = (plan: { dirs: Dirs; cwd: string; trusted: boolean; models: ModelRuntime }) => Promise<Installed & { command: Command; problems: readonly Problem[]; close(): Promise<void> }>;

// Memory: src/durable.ts of pi-observational-memory
export type MemoryHost = {
  durable: typeof import('@earendil-works/pi-durable'); models: ModelRuntime; sessionId: string; cwd: string;
  model(): Model<Api> | undefined; notify(message: string, level: 'info' | 'warning' | 'error'): void;
  working(): boolean;                                   // Session.working: memory never compacts then, because compact() aborts a live run
  ledger: Store['ledger']; since: Store['since']; entries: Store['entries'];
  append: Session['append']; compact: Session['compact']; usage(): Promise<Pick<Usage, 'tokens' | 'window'>>;
};
export type Memory = (host: MemoryHost) => Promise<{ extensions: Extension[]; commands: Command[]; shutdown(): Promise<void> }>;

// Tree: koa/koa-agents.ts, koa/koa-jobs.ts. Both are documents of the owner's session; a fork starts with empty ones.
export type AgentsDoc = {
  children: Record<string, {                            // by session id
    name: string; file: string; cwd: string; model: string; fork: boolean; runtime?: string; topic?: string;
    owes: boolean;                                      // it has a task and has not reported
    report?: number;                                    // the entry of its last report, in its own file
    reports?: number[];                                 // the koa.report entries in this file, oldest first; written with the entry in one commit
    ended?: AgentEnd;                                   // none: open it at a start
  }>;
  peers: Record<string, { name: string; cwd: string; runtime?: string }>;
};
export type JobsDoc = { jobs: Record<string, {          // by job id
  name: string; command: string; topic?: string; dir: string; runtime?: string; startedAt: number;
  origin: 'async_bash' | 'bash'; service: boolean; stream: boolean; timeoutMs?: number;
  read: number;                                         // the byte of the log up to which the stream is delivered
  stop?: JobEnd; end?: JobEnd;                          // stop: asked for, not ended yet
  announced: boolean;
}> };

// Reload: koa/koa-generation.ts
export type MovableTree = {                             // Tree has these; close() replaces dispose()
  dialogs(): string[];                                  // open dialogs and external editors
  drain(): Drain;                                       // also for agents that open later
  close(reason: CloseReason): Promise<void>;
};
export type Move = { readonly done: Promise<'moved' | 'cancelled'>; cut(): void };   // cut: go now, for /restart
export type Generations = {
  start(id: string): Promise<Problem[]>;                // a new host, loaded and checked; [] is ready
  move(tree: MovableTree, id: string, options: { waitMs: number; signal: AbortSignal }): Move;   // throws when the tree has a move; signal cancels before the close
};
