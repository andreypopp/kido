import type { components } from "../webview/ko-api.d.ts";
import type { AgentRef, AgentOutcome, JobRef, JobEnd, JobSnapshot, Inbound, Relation, TopicId } from "./records.ts";
import type { Source } from './runs.ts';

type Colour = 0 | 1 | 2 | 3 | 4 | 5;
export type Topic = { id: TopicId; record?: string; name?: string; archived: boolean; at?: number; colour: Colour };
export function newestActivityFirst(a: number | undefined, b: number | undefined): number {
  return a === undefined ? (b === undefined ? 0 : 1) : b === undefined ? -1 : b - a;
}

export const ATTACHMENT_LIMITS = { files: 16, fileBytes: 64 * 1024 * 1024, pendingBytes: 256 * 1024 * 1024 };

export type CompletionCommand = { name: string; description?: string; source: "extension" | "prompt" | "skill" | "builtin" };
export type CompletionOption = { label: string; detail?: string; insert: string; cursor?: number } & ({ kind: "command"; source: CompletionCommand["source"]; matched: number[] } | { kind: "agent"; matched: number[] } | { kind: "file" | "directory" });
export type CompletionQuery = { text: string; pos: number };
export type PromptCompletion = { type: 'prompt'; from: number; to: number; options: CompletionOption[] };
export type ShellCompletion = { type: 'shell'; from: number; to: number; options: { label: string; insert: string }[]; common: string; more: number };
export type CompletionResult = PromptCompletion | ShellCompletion;
export type CommandAction = { type: 'warning'; text: string } | { type: 'copy'; text: string } | { type: 'none' } | { type: 'picker'; kind: 'model' | 'thinking'; search: string } | { type: 'session'; kind: 'resume' | 'new' } | { type: 'quit' } | { type: 'reload' } | { type: 'messages' };
export type PromptResult = { disposition: 'handled'; action: CommandAction; row: boolean; token?: string } | { disposition: 'started' | 'queued' };
export type CommandResult = { type: 'export'; path: string } | { type: 'session'; stats: SessionStats; name: string; model?: { provider: string; id: string }; thinking?: ThinkingLevel } | { type: 'compaction'; state: { type: 'running' } | { type: 'failed'; message: string } | { type: 'cancelled' } };
export type SessionStats = { sessionFile: string | undefined; sessionId: string; userMessages: number; assistantMessages: number; toolCalls: number; toolResults: number; totalMessages: number; tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }; cost: number; contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null } };
export type SessionScope = "current" | "all";
export type SessionRow = { path: string; id: string; cwd: string; name?: string; firstMessage: string; modified: number; messageCount: number };
export type PromptMode = "prompt" | "follow_up";
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const isThinkingLevel = (value: string | undefined): value is ThinkingLevel => THINKING_LEVELS.some(known => known === value);
export type Text = { text: string; cut: number };
export type NotifyLevel = "info" | "warning" | "error";
export type Attachment = { id: string; name: string; size: number; path: string } & ({ kind: "image"; mimeType: string; width?: number; height?: number } | { kind: "file" });

// The save of a draft: the page document that made it, and that page's own count.
export type DraftSave = { page: string; revision: number };
export type DraftText = {
  text: string; selection: { anchor: number; head: number };
  resend?: { sendId: string; topic?: TopicId };   // of a send without an answer: the same prompt goes again with this id
  editor?: { opener: string; start: number; text: string; combined: boolean; pane?: string };
};
// By the topic id, "new" (the field of a new topic) or "agent" (a subagent's field).
export type Drafts = Record<string, DraftText & DraftSave & { attachments: Attachment[] }>;
export type DraftEdits = Record<string, { draft: DraftText & { attachments: string[] } | null; base?: DraftSave }>;   // base: the save that the page last had from koa

export type QueuedPrompt = { id: string; text: string; attachments: Attachment[]; topic?: TopicId; spoken?: true };

export type ImageRef = { id: string; revision: number; mimeType: string; bytes: number; width?: number; height?: number };
export type AgentCall = { direction: "out"; to: AgentRef; text: Text; call: { tool: "spawn"; model?: string; fork: boolean; runtime?: string } | { tool: "message"; mode: "message" | "steer" | "interrupt-and-steer" }; outcome?: AgentOutcome };
type ToolResult = Text & { images: ImageRef[] };
type ToolState = { type: "pending" } | { type: "running"; result?: ToolResult } | { type: "done"; result: ToolResult; error: boolean } | { type: "not_run" };
export type PostTarget = { type: 'topic'; topic: TopicId } | { type: 'name'; name: string };
export type Block = ((({ type: "text" } | { type: "output" } | { type: "thinking" }) & { text: string; redacted?: boolean; started?: number; ended?: number }) | { type: "tool"; id: string; name: string; args: Text; state: ToolState; started?: number; ended?: number; durationMs?: number; exit?: number; post?: PostTarget; agent?: AgentCall; job?: JobRef });
export type Annotation = { type: "question"; range: [number, number] } & ({ kind: "choice"; options: [number, number][] } | { kind: "yes_no" } | { kind: "open" });
export type Item = { seq: number; revision: number; at: number; final: boolean; sendId?: string } & (
  { kind: "user"; index: number; text: string; images: ImageRef[]; attachments: Attachment[]; spoken?: true } |
  { kind: "assistant"; post?: { call: string }; blocks: Block[]; stop: string; error: string; ended?: number; lifecycle: "streaming" | "ended" } |
  { kind: "agent"; index: number; direction: "in"; from: AgentRef; text: Text; inbound: Inbound; topic?: TopicId; starts?: true } |
  { kind: "job"; topic?: TopicId; starts?: true; job: JobRef; event: { type: "ended"; end: JobEnd; tail: Text } | { type: "stream"; batch: Text; omitted: number; cut: boolean } } |
  { kind: "annotations"; reply: { seq: number; block: number }; annotations: Annotation[] } |
  { kind: 'retopic'; ranges: [first: number, last: number][]; topic: TopicId } |
  { kind: "notify"; topic?: TopicId; level: NotifyLevel; text: Text } |
  { kind: 'command'; topic?: TopicId; result: CommandResult } |
  { kind: "notice"; customType: string; from: string; text: string; topic?: TopicId; starts?: true } |
  { kind: "bash"; topic?: TopicId; command: string; excludeFromContext: boolean; result: BashResult } |
  { kind: "summary"; source: "branch" | "compaction"; text: string }
);
export type Assistant = Extract<Item, { kind: "assistant" }>;
export type WireAssistant = Extract<WireItem, { kind: 'assistant' }>;
export type Summary = { span?: { start: number; end: number }; failed: boolean; aborted: boolean };
type Header = { seq: number; at: number; revision: number; final: true };
export type Work = Header & { kind: 'work'; id: number; through: number } & (
  | { role: 'work' | 'terminal'; summary?: Summary; posts?: { topic: TopicId; span?: Summary['span'] }[]; ended?: number; error?: string }
  | { role: 'start' | 'input' | 'report'; topic?: TopicId; summary: Summary }
  | { role: 'mixed'; parts: ({ type: 'text'; index: number; text: string } | { type: 'work'; index: number; summary: Summary })[]; error?: string; ended?: number }
);
export type Digest = Header & { kind: 'digest'; source: 'branch' | 'compaction'; lead: string; sendId?: string };
export type NoticeData = { key: string; at: number; name: 'note' | 'notify' | 'command' | 'error' | 'branch' | 'compacted'; level?: 'warning' | 'error'; content: { type: 'text'; text: string } | { type: 'markdown'; text: string } | { type: 'summary'; lead: string; text: string } | { type: 'command'; seq: number; result: CommandResult } };
export type StepLabel = 'name' | 'command' | 'path' | 'plain' | 'agent' | 'job' | 'post' | 'notice';
export type StepPart =
  | { kind: 'notice'; row: NoticeData }
  | { kind: 'redacted' | 'command' | 'cut' | 'head' | 'agent' | 'prose'; text: string }
  | { kind: 'cwd' }
  | { kind: 'diff'; text: string; change: 'ctx' | 'del' | 'add' }
  | { kind: 'log'; job: JobRef }
  | { kind: 'result'; text: string; note: boolean }
  | { kind: 'job'; job: JobRef; text: string; facts: string };
export type Step = {
  key: string; source: Source;
  kind: 'thinking' | 'output' | 'tool' | 'post' | 'agent' | 'job' | 'notice';
  tool?: string; name?: string;
  label: string; labelKind: StepLabel; level?: 'warning' | 'error';
  detail: string; delta?: { added: number; removed: number };
  failed: boolean; aborted: boolean; live: boolean;
  time: { type: 'at'; at: number } | { type: 'span'; start: number; ms?: number };
  final: boolean;
  post?: PostTarget;
  job?: JobRef;
  agent?: { direction: 'in' | 'out'; ref: AgentRef; relation?: Relation };
  move?: { topic?: TopicId };
  file: boolean; images: ImageRef[]; large: boolean;
  body?: { text: string; style: 'output' | 'plain' };
  parts: StepPart[];
};
export type RowScope = { type: 'agent' } | { type: 'topic'; topic: TopicId };
export type RunTime = { type: 'span'; start: number; end: number } | { type: 'elapsed'; ms: number };
type WireRunSummary = { time?: RunTime; failed: boolean; aborted: boolean };
export type RunPart = { type: 'ref'; ref: Ref } | { type: 'step'; step: Step };
export type WireRun = { key: string; seq: number; summary: WireRunSummary; parts: RunPart[]; sends: string[] };
export type WireRow = { key: string; seq: number } & (
  | { kind: 'user'; item: number; at: number; text: string; images: ImageRef[]; attachments: Attachment[]; topic?: TopicId; sendId?: string; spoken?: true; counted: boolean }
  | { kind: 'waiting'; prompt: QueuedPrompt; mode: 'steer' | 'follow-up' }
  | { kind: 'text'; item: number; index: number; at: number; text: string; first: boolean; final: boolean; topic?: TopicId; post?: { at: number }; counted: boolean; annotations: Annotation[] }
  | (WireRun & { kind: 'run'; split?: { at: number; rows: [WireRun, WireRun]; live?: string } })
  | { kind: 'notice'; item: number; notice: NoticeData; sendId?: string }
  | { kind: 'bash'; item: number; at: number; command: string; excludeFromContext: boolean; result: BashResult; topic?: TopicId; sendId?: string }
  | { kind: 'card'; id: string; sendId?: string }
);
export type RowLive = { row?: string; history: number[] };
export type RowList = { scope: RowScope; from: number; more: boolean; rows: WireRow[]; live?: RowLive };
export type RowChange = { scope: RowScope; from: number; to?: number; rows: WireRow[]; live?: RowLive };
export type Thread = { topic: TopicId; rows: WireRow[] };
export type WorkStep = { key: string; revision: number; start: number; name: string; summary: string; post?: PostTarget; state: { type: 'live' } | { type: 'ended'; ms?: number; failed: boolean } };
export type RowWorkScope = RowScope | { type: 'inbox' } | { type: 'session' };
type RowWorkValue = { topic?: TopicId; steps: WorkStep[] };
export type RowWork = { scope: RowWorkScope } & RowWorkValue;
export type ScopeHistory = { scope: RowScope; history: { type: 'gone' } | { type: 'reopen'; from: number; more: boolean } | { type: 'stale'; from: number } | { type: 'own'; from: number; more: boolean } | { type: 'live'; live?: RowLive } };
export type MovedTurn = { from: TopicId; to: TopicId; seq: number };
export type RowRecord =
  | { type: 'reset'; epoch: string; version: number; through: number; lists: RowList[]; threads: Thread[]; work: RowWork[] }
  | { type: 'rows'; version: number; through: number; changes: RowChange[]; scopes: ScopeHistory[]; moved?: MovedTurn }
  | { type: 'text'; version: number; key: string; suffix: string }
  | { type: 'threads'; version: number; threads: Thread[] }
  | { type: 'work'; version: number; scope: RowWorkScope; value?: RowWorkValue }
  | { type: 'resume'; epoch: string; version: number };
export type RowCursor = { epoch: string; version: number };
export type RowFeedRecord = PageRecord | RowRecord | { type: 'flush'; id: number; bytes: number; t: number };
export type RowsRequest = { type: 'page'; scope: RowScope; before: number } | { type: 'top'; scope: RowScope };
export type RowsTop = { type: 'top'; epoch: string; version: number; change: RowChange };
export type RowsPage = { type: 'page'; before: number; epoch: string; version: number; from: number; more: boolean; change: RowChange };
export type Ref = { seq: number; revision: number; part?: number };
export type RunsOperation = { refs: Ref[] } & ({ type: 'details' } | { type: 'find'; query: string } | { type: 'copy' });
export type RunsRequest = Session & { epoch: string } & (RunsOperation & { topic?: TopicId | 'all' }
  | { type: 'work'; scope: RowWorkScope; keys: string[] });
export type RunsReply = { epoch: string } & (
  | { type: 'details'; groups: { ref: Ref; steps: Step[] }[] }
  | { type: 'work'; version: number; steps: Step[] }
  | { type: 'find'; counts: number[] }
  | { type: 'copy'; groups: { seq: number; text: string }[][] }
);
export type WireItem = FullItem | Work | Digest;
export const through = (item: WireItem) => item.kind === 'work' ? item.through : item.seq;
export type FullItem = { [K in Item['kind']]: Omit<Extract<Item, { kind: K }>, 'index' | 'lifecycle'> & (K extends 'user' | 'assistant' | 'agent' | 'job' | 'notice' | 'bash' ? { topic?: TopicId } : {}) & (K extends 'agent' ? { movable?: true } : {}) }[Item['kind']];
export type AbortTarget = 'command' | 'turn';
export type Life = { type: "starting" } | { type: "picking" } | { type: "ready" } | { type: "switching" } | { type: "reloading" } | { type: "failed"; at: number; message: string };
export type Dialog = { id: string; title: string; expires?: number } & (
  { method: "select"; options: string[]; timeout?: number } |
  { method: "confirm"; message: string; timeout?: number } |
  { method: "close"; message: string } |
  { method: "input"; placeholder?: string; timeout?: number } |
  { method: "editor"; prefill?: string } |
  { method: "search"; options: string[] } |
  { method: "secret"; placeholder?: string } |
  { method: "browser"; url: string; message?: string; code?: string } |
  { method: "paste"; url: string; message: string; placeholder?: string } |
  { method: "wait"; message: string }
);
export type BashResult = { output: Text; exit?: number; cancelled: boolean; truncated: boolean; fullOutputPath?: string };
export type Bash = { sendId?: string; topic?: TopicId; id: string; command: string; excludeFromContext: boolean; started: number } & ({ phase: 'running' | 'cancelling'; output: Text } | { phase: 'completed'; ended: number; result: BashResult });
export type LogChunk = { start: number; end: number; data: string };
type ViewEntry = { id: string; name: string; type: "agent" | "job" };
export type View = { id: string; path: ViewEntry[] } & ({ type: "root" } | { type: "subagent" } | { type: "job"; job: JobSnapshot; record: string });
export type StateData = { jobs: string[]; pathEditor: boolean; compaction: 'idle' | 'running'; agents: { name: string; target: { type: "view"; id: string } | { type: "pane"; pane: string } }[]; bash: Bash[]; turn?: { since: number; from: number }; aborted: boolean; name: string; model?: { provider: string; id: string }; thinking?: ThinkingLevel; levels: ThinkingLevel[]; context?: { tokens: number | null; window: number; percent: number | null }; cwd: string; home: string; sessionId?: string; sessionFile?: string; queue: { steering: readonly QueuedPrompt[]; followUp: readonly QueuedPrompt[] }; dialogs: Dialog[]; statuses: Record<string, string>; editor?: { id: string; text: string; opener?: string; attachments?: Attachment[]; topic?: TopicId }; edit?: { editor: string; pane?: string }; life: Life };
type RecordState = components["schemas"]["StatusRecord"]["state"];
export type TopicChild = { id: string; view: string; kind: 'agent' | 'job'; name: string; parent?: string; topic?: TopicId; state: RecordState; started?: number };
export type RootState = StateData & { view: Extract<View, { type: 'root' }>; turn?: StateData['turn'] & { topics: TopicId[] }; topics: Topic[]; merged: [from: TopicId, into: TopicId][]; first?: TopicId; children?: TopicChild[] };
type OtherState = StateData & { view: Exclude<View, { type: 'root' }> };
export type State = RootState | OtherState;
export type StateDraft = (Omit<RootState, 'turn'> & Pick<StateData, 'turn'>) | OtherState;
export function toolArgs(block: Extract<Block, { type: 'tool' }>): Record<string, unknown> {
  try { const value = JSON.parse(block.args.text); return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
  catch { return {}; }
}

export function pathArg(block: Block | undefined, args?: Record<string, unknown>): string | undefined {
  if (block?.type !== 'tool' || !['read', 'edit', 'write'].includes(block.name)) return;
  const { path } = args ?? toolArgs(block);
  return typeof path === 'string' && path && !/[\p{Cc}]/u.test(path) ? path : undefined;
}

export type JobCursor = { epoch: string; after: number };
export type DialogAnswer = { type: 'cancelled' } | { type: 'confirmed'; confirmed: boolean } | { type: 'value'; value: string };
export type Notice = { id: number; at: number; level?: 'warning' | 'error'; source: string; text: Text };
export type NoticesRecord = { type: 'notices'; epoch: string; reset: boolean; read: number; notices: Notice[]; gone: number[] };
export type PageRecord = NoticesRecord | { type: 'hello'; process: string; schema: string; metrics?: MetricsMode } | { type: "unread"; epoch: string; topics: { topic: TopicId; at: number; count: number; first: number; newest: number }[] } | ({ type: "state" } & State) | { type: "reload" } | { type: "job-reset"; view: string; epoch: string; start: number; end: number; data: string } | { type: "job-append"; view: string; epoch: string; start: number; data: string } | { type: "view_gone"; view: string; parent: string };
export type ViewRequest = { view?: string };
export type SeenTime = { topic: TopicId; at: number };
export type Session = { sessionId: string | undefined } & ViewRequest;
export const sessionOf = ({ sessionId, view }: Pick<State, 'sessionId' | 'view'>): Session => ({ sessionId, ...(view.type === 'root' ? {} : { view: view.id }) });
export type Refusal = { kind: 'view_gone'; view: string } | { kind: 'topic_required' } | { kind: 'stale' } | { kind: 'unsent'; steering: QueuedPrompt[]; followUp: QueuedPrompt[] };

const pageSources = { frame: true, key: true, scroll: true, pointer: true, animationend: true, ResizeObserver: true, other: true };
export type ProbeRecord = PageRecord['type'] | 'flush' | 'item' | 'patch' | 'reset' | 'resume';
export type WriteSource = keyof typeof pageSources | `apply:${ProbeRecord}`;
export type MetricsMode = "applied" | "frame" | "probe";
export type Stages = { id: number; received: number; visibility: "visible" | "hidden"; request?: { at: number; fired: number } };
export type MetricsSample = { t: number; bytes: number; clockError: number; applied?: number; frame?: number; stages?: Stages };
export type Observation =
  | { type: "frame"; at: number; duration: number; gap?: number; lex: number; strays: number; by: Partial<Record<WriteSource, number>> }
  | { type: "apply"; at: number; duration: number; record: ProbeRecord; lex: number; strays: number; by: Partial<Record<WriteSource, number>> }
  | { type: "markdown"; at: number; words: number; lex: number; fallbacks: number }
  | { type: "stray"; at: number; source: WriteSource }
  | { type: "key"; at: number; latency: number }
  | { type: "nodes"; at: number; count: number };
export type MetricsRequest = { samples: MetricsSample[]; observations: Observation[] };
