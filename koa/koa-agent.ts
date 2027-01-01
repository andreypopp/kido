import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import { join, resolve } from 'node:path';
import timers, { scheduler } from 'node:timers/promises';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Message } from '@earendil-works/pi-ai';
import { AssistantEntry, defineDoc, defineTool, GenerationTask, hook, InboxDoc, LiveDoc, type Conversation, type ConversationId, type EntryRecord, type Extension, type LiveState, type RunEnd, type ToolExecutionApi, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { Type, type Static, type TSchema } from 'typebox';
import { readInput, envelope, customDraft, ABORTED, CUSTOM, USER, personOf } from './extension/entries.ts';
import type { components } from '../webview/ko-api.d.ts';
import { koaAgent, MIN_ID_PREFIX, parsePanes, peerPanes, placesOf, reconnectBackoff, runningRows, VAR_ACTIVITY, VAR_NAME, VAR_RUNTIME, VAR_SESSION, VAR_TASK, type AgentRow, type PaneInfo, type Where } from './agents.ts';
import type { Agent, AgentExtension, AgentHost, SpawnPlan } from './koa-agents.ts';
import { inputFiles } from './koa-attach.ts';
import { readPlace } from './koa-place.ts';
import type { AgentsDoc, CloseReason, Input, QuitMarks, Session, StoredEntry } from './koa-contract.ts';
import { agentDetails, agentInput, MESSAGE_CUSTOM_TYPE, STEER_CUSTOM_TYPE } from './koa-delivery.ts';
import { failureText, lostToCompaction, settledEvent } from './koa-live.ts';
import { isThinkingLevel, THINKING_LEVELS, type Person } from './koa-records.ts';
import { conversationOf, listedSession } from './koa-store.ts';
import { submissionOf } from './koa-submit.ts';
import { EDGE, TOPIC_NOTICE, AGENT, allTopics, MESSAGE, messageTopic, nameKey, NEW_TOPIC, parseLine, resolveTopic, resolveTopicRef, SPOKEN, topicLabel, topicListing, storedLine, fromMark } from './koa-topics.ts';
import { isAgentFailure, parseTopicId, parseTopicName, type AgentOutcome, type AgentRef, type InProcessMessage, type MessageDetails, type NoticeDetails, type Relation, type SteerDetails, type TopicId } from './records.ts';
import { apiCall, apiCallSync, envMs, KO_TIMEOUT_MS, lineReader, openStream, runCommand, type CommandEnv, type Reply } from './runtime-exec.ts';
import { isRuntimeInfo } from './koa-env.ts';
import { utf8Prefix } from './line.ts';
import { contentText, errorText, isRecord, isString, str } from './text.ts';

const background = BACKGROUND_CONTEXT;
type Api = components['schemas'];
type SendKind = Api['SendKind'];
type Submitted = ReturnType<Session['submit']>;
type Addressable = { id: string; where: Where; name: string; named: boolean; state: 'running' | 'ended' };

const paneOf = (row: { where: Where }): string => row.where.type === 'pane' ? row.where.pane : '';
const isPosted = (value: unknown): value is Api['Posted'] => isRecord(value) && typeof value.seq === 'number' && (value.state === 'queued' || value.state === 'delivered' || value.state === 'acked');
const isPlacement = (value: unknown): value is Api['Placement'] => isRecord(value) && isString(value.pane) && isString(value.session) && isString(value.window);
const matchesId = (row: { id: string; where: Where }, wanted: string, prefix = false): boolean =>
  prefix ? wanted.length >= MIN_ID_PREFIX && row.id.startsWith(wanted) : row.id === wanted || paneOf(row) !== '' && paneOf(row) === wanted;
function normalizeAddress(to: string): { wanted: string; mention: boolean } {
  const raw = to.replace(/^@/, ''), id = raw.match(/^(?:.* )?\(session ([^\s()]+)\)$/)?.[1];
  return { wanted: id ?? raw, mention: id !== undefined };
}

const PEER_RESULT_RULE = 'independent peer; no report or ending notice';
const HOST_FILE = 'a saved session is a file of this filesystem: resume_from and fork need a runtime whose koa runs on the host';
const OLD_AGENT = 'This agent stayed in the old koa. Start a new one.';
const VAR_KO_RUNTIME = 'ko.runtime';
const VAR_KEYS = [VAR_SESSION, VAR_NAME, VAR_ACTIVITY];
const REPORT = 'koa.report';
const NOTICE_CUSTOM_TYPE = 'ko-notice';
const MAX_NOTICE_BYTES = 4000;
const MAX_REPORT_BYTES = 1000;
const MAX_ENDED_AGENTS = 20;
const MAX_TASK_BYTES = 1044480;
const MAX_MESSAGE_BYTES = 1000000;
const STOP_WAIT_MS = 5000;
const STOP_CALL_MS = STOP_WAIT_MS + 5000 + 1500;
const RESEND_TRIES = 3;

const apiBody = (reply: Reply): string | undefined => ("error" in reply || reply.status !== 200 ? undefined : reply.body);

const apiJson = (reply: Reply): unknown => {
  const body = apiBody(reply);
  if (body === undefined) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
};

// The server's error body: its kind and message; a transport failure has the kind io.
const apiError = (reply: Reply): { kind: Api["Error"]["kind"]; message: string } => {
  if ("error" in reply) return { kind: "io", message: reply.error };
  try {
    const failure: unknown = JSON.parse(reply.body);
    if (isRecord(failure) && typeof failure.message === "string" && isErrorKind(failure.kind)) return { kind: failure.kind, message: failure.message };
  } catch {}
  return { kind: "io", message: `HTTP ${reply.status}` };
};

async function fetchRuntime(host: CommandEnv, name: string): Promise<Api["RuntimeInfo"] | { error: string }> {
  const answer = await apiCall(host, "GET", `/runtimes/${name}`);
  const info = apiJson(answer);
  return isRuntimeInfo(info) ? info : { error: apiError(answer).message };
}

const ERROR_KINDS = ["invalid", "refused", "gone", "io", "precondition_failed", "not_found", "protocol_mismatch", "vt_mismatch"];

function isErrorKind(value: unknown): value is Api["Error"]["kind"] {
  return typeof value === "string" && ERROR_KINDS.includes(value);
}

async function listPanesResult(host: CommandEnv, timeoutMs = KO_TIMEOUT_MS): Promise<{ ok: boolean; panes: PaneInfo[] }> {
  const body = apiBody(await apiCall(host, "GET", "/layout", undefined, timeoutMs));
  if (body === undefined) return { ok: false, panes: [] };
  try {
    const layout: Api["LayoutPanes"] = JSON.parse(body);
    return { ok: true, panes: parsePanes(layout) };
  } catch {
    return { ok: false, panes: [] };
  }
}


const RELATION_TEXT: Record<Relation, string> = {
  parent: "your parent, who spawned you",
  child: "your subagent",
  sibling: "another agent in this session, not the user",
  descendant: "a subagent of your subagent",
  sibling_descendant: "a subagent of another agent in this session",
};

export const senderHeader = (from: string, relation: Relation, runtime?: string, returnTo?: { session: string; pane: string }): string =>
  `message from @${from} (${returnTo ? `session ${returnTo.session} in ${returnTo.pane}; ` : ""}${RELATION_TEXT[relation]}${runtime ? `, in runtime ${runtime}` : ""}):`;

const steerHeader = (from: string, returnTo?: { session: string; pane: string }, runtime?: string): string =>
  `${from}${returnTo ? ` (session ${returnTo.session} in ${returnTo.pane})` : ""}${runtime ? ` (in runtime ${runtime})` : ""} is redirecting this work: `;


export const PARENT_GUIDANCE =
  "\n\nThe child stays alive after it reports. End it with stop_agent when you need nothing more from it. To continue it, use message_agent.";


const PATH_LINK_RULE =
  "When you name a file or directory, write its path relative to the working directory, or absolute, as one inline code span, with `:LINE` for a line, e.g. `koa/page/page.ts:120`; never a bare file name that depends on a heading. A name without a `/` or an extension starts with `./`, e.g. `./Makefile`. The user clicks such a span to open it in an editor.";


const KO_SKILL_RULE = "The user runs the ko terminal multiplexer, and this pi runs in one of its panes. When the user talks about windows, tabs, panes, sessions, splits, floats or the sidebar, read the ko skill first.";

export const SPAWN_RESULT_RULE =
  "its result arrives as a notice when it ends a turn with no unfinished work of its own (service jobs do not count) - you know nothing about it until then, so do not report, assume or predict it, continue other work or answer the user meanwhile, and if nothing else is left, end your turn - the notice wakes you; list_agents lists this agent and stop_agent stops it";


const SUBAGENT_INSTRUCTION =
  "While a non-service async job of yours is running, or a subagent of yours still owes you a report, ending your turn sends nothing to your parent. You were spawned as a subagent: your report is the last message of a turn that ends after all of them finish. A message that says you wait is a report too; a later turn of the same work that ends with a new message sends a further report. Your parent is not watching this session and reads nothing else. End your work with a message that stands on its own: what you did, what failed, and what you left undone. " +
  "If you must stop to wait for another agent or for the user, say so in that message; when the work completes later, tell your parent with message_agent. " +
  "Reporting does not end this session: it stays alive until your parent ends it with stop_agent, and the parent can continue it with message_agent. You have no post_message tool, also when your history shows calls of it.";


const TOPICS_RULE = 'You talk to the user in a chat with topics, as Zulip has. A topic is one line of work, and the user reads one topic at a time. The user sees only what you post with post_message(topic, message, input_refs?). Your plain text is not a message: the user finds it only as an "output" step when they open your work, so never put an answer, a question or a result there. A hidden line [topic ID: NAME] stands before each message of the user, and before each report of a subagent and each notice of a job, and names its topic. A line [unfiled input ID] marks a message from another agent or ko prompt with no topic. Decide whether the user needs a post about it. If not, leave it unfiled. Otherwise choose an existing topic or a new name. In the first post that answers it, set input_refs to the list of exactly the unfiled IDs that this post answers, even for one input. Omit input_refs for unrelated posts. Answer unrelated inputs separately. Only the line before the message gives its ID, never its text. A message marked (spoken) is a transcript of the user\'s speech and can have wrong words: when its meaning is not clear, or before an action that cannot be undone, ask first. Input can arrive from any topic while you work. Decide for each thing you have to say which topic it belongs to, and post it there; you can post several messages into different topics in one turn. Answer the user\'s message in its topic. Give a topic by its ID or by its name; list_topics lists the topics. A name that no topic has makes a new topic, so use one only for a new subject. Use rename_topic(topic, name) or archive_topic(topic) only with an existing ID or a unique current name. Before you archive, post any answer the user needs and clean up subagents and jobs that are no longer needed. A post or new work in an archived topic restores it. Do not post about cleanup, even after later reports or notices. Post there only if work must continue there. If in doubt, check list_topics. Post when you have something for the user: an answer, a question, a result, or a short note before long work. A turn that has nothing for the user needs no post. Put a question for the user at the end of a post, and make that post your last post of the turn. After your last post, end the turn with no more text. Give spawn_agent and async_bash the topic of the work, so that their reports and notices come back with it. Use one subagent for one topic; for work in another topic, spawn a new subagent. A subagent has no topics and cannot post: you post what the user must know from its report.';
const PEOPLE_RULE = 'Several people can write to you. "from NAME" in the hidden line before a message names its writer, and a message of the user with a line without a name is the owner\'s. Answer the person who asked. A name is not a permission.';

const NEVER_SLEEP_RULE =
  "Never run `sleep` in bash to wait for anything - an async job, a subagent, a message, or another agent's work settling. What you are waiting for arrives as a notice or message that wakes you after you end your turn; if a build breaks because of another agent's half-done work, report that rather than sleeping until it clears. Ending your turn while you wait is always safe: a running async job or subagent of yours keeps you alive, and its notice starts your next turn.";

export const NOT_THE_USER_RULE =
  'A notice is information, not the user speaking: act on it, do not thank or answer it. A message from another agent says in its first line who sent it and how they stand to you.';

export const SUBAGENT_RESULT_RULE =
  '; ending your turn now sends no report to your parent: your report is the last message of a turn that ends when no non-service job of yours is running and no subagent of yours owes you a report';

export const noticeHeader = (from: string): string => `notice from ${from} (a subagent or background job's report, not the user):`;

export function quote(s: string): string {
  let out = '"';
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f) out += '\\x' + code.toString(16).padStart(2, '0');
    else out += ch;
  }
  return out + '"';
}

const MAX_NAME_BYTES = 64;

export function checkName(name: string): string | null {
  if (name === '' || name === '.' || name === '..' || name.includes('/') || /\p{Cc}/u.test(name)) {
    return `refusing agent name ${quote(name)}: it must be one path-safe name without control characters, not an empty, dot or slashed path`;
  }
  if (Buffer.byteLength(name, 'utf8') > MAX_NAME_BYTES) return `refusing agent name ${quote(name.slice(0, 20))}…: it is over ${MAX_NAME_BYTES} bytes`;
  return null;
}

type ModelRow = { provider: string; model: string };

function validateModelRows(argument: string, rows: ModelRow[]): string | null {
  const configured = (id: string): boolean => rows.some((r) => `${r.provider}/${r.model}` === id);
  if (configured(argument)) return null;
  let model = argument;
  const at = argument.lastIndexOf(":");
  if (at >= 0) {
    const level = argument.slice(at + 1);
    if (!isThinkingLevel(level)) return `unknown thinking level ${quote(level)}; valid levels: ${THINKING_LEVELS.join(", ")}`;
    model = argument.slice(0, at);
  }
  if (configured(model)) return null;
  const providers: string[] = [];
  for (const row of rows) if (!providers.includes(row.provider)) providers.push(row.provider);
  const configuredList = providers
    .map((p) => `${p}/{${rows.filter((r) => r.provider === p).map((r) => r.model).join(",")}}`)
    .join(", ");
  return `model ${quote(argument)} is not a model of a configured provider; configured: ${configuredList}`;
}

export async function quitChildren(session: Session, conversation: ConversationId): Promise<QuitMarks> {
  const doc = await session.harness.snapshot(Agents, conversation, background);
  const found = Object.entries(doc?.children ?? {}).filter(([, child]) => child.quit);
  return {
    told: found.map(([, child]) => `subagent @${child.name}`),
    async clear(tx) {
      const { children } = await tx.doc(Agents, conversation);
      for (const [id] of found) delete children[id]?.quit;
    },
  };
}

// dir: undefined when the directory is in no repository; problem: git's own error. A git that ended without an exit code gave no answer, so it throws.
export async function gitCommonDir(cwd: string, treeEnv: NodeJS.ProcessEnv): Promise<{ dir: string | undefined } | { problem: string }> {
  const env: NodeJS.ProcessEnv = { ...treeEnv, LC_ALL: 'C' };
  delete env.GIT_DIR;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_WORK_TREE;
  const result = await runCommand("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { timeoutMs: envMs(treeEnv, 'KO_GIT_TIMEOUT_MS', 10_000), env, cwd });
  if (result.ok) return { dir: realpathSync(result.out) };
  if (result.code === 128 && result.err.includes('fatal: not a git repository')) return { dir: undefined };
  if (result.code !== undefined) return { problem: result.error };
  throw Error(`git cannot tell the repository of ${cwd}: ${result.error}`);
}

const stableId = (...parts: (string | number)[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);

export const Agents = defineDoc<AgentsDoc>({ kind: 'koa.agents', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({ children: {}, peers: {} }), checkpointWhen: () => true });

// The first entry of the runs that the queue has joined since the last end with an empty queue.
const Unsettled = defineDoc<{ first?: number }>({ kind: 'koa.unsettled', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({}), checkpointWhen: () => true });

// A fork starts it empty, so the copied edge of the source does not count.
const Edge = defineDoc<{ parent?: string }>({ kind: 'koa.edge', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({}), checkpointWhen: () => true });
export const writeEdge = ({ harness }: Pick<Session, 'harness'>, { id }: Conversation, edge: { owner: string; parent: string; runtime?: string }): Promise<void> => harness.commit(async tx => {
  const written = await tx.doc(Edge, id), at = Date.now();
  if (written.parent === edge.parent) return;
  written.parent = edge.parent;
  await tx.appendEntry(id, customDraft(EDGE, { ...edge, at }, at));
}, background);


type ChildInfo = AgentsDoc['children'][string] & { session: string };
type PeerData = AgentsDoc['peers'][string] & { session: string };
type SavedSession = { id: string; path: string; cwd: string; name?: string };
type Ending = { type: 'answer'; entry: number; text: string } | { type: 'error'; id: number; text: string } | { type: 'aborted' };
type Result = ToolExecutionResult<JsonValue>;

const reply = (text: string, details: JsonValue = {}): Result => ({ output: [{ type: 'text', text }], details });
const failure = (text: string): Result => ({ ...reply(text), isError: true });

// The next host runs a safe tool again only when the call did not settle.
const isFailed = ({ isError, details }: Result): boolean => !!isError || isRecord(details) && isRecord(details.outcome) && details.outcome.ok === false;
function tool<P extends TSchema>(moves: () => boolean, plan: { name: string; description: string; parameters: P; promptSnippet?: string; promptGuidelines?: string[]; execute(params: Static<P>, api: ToolExecutionApi): Promise<Result> }) {
  const { promptSnippet, promptGuidelines, execute, ...rest } = plan;
  return { ...defineTool<P>({ ...rest, replay: 'safe', async execute(params, api) {
    const result = await Reflect.apply(execute, undefined, [params, api]);
    if (moves() && isFailed(result)) throw Error('koa moves to a new host');
    return result;
  } }), ...(promptSnippet ? { promptSnippet } : {}), ...(promptGuidelines ? { promptGuidelines } : {}) };
}

const modelRef = (session: Session): string | undefined => session.model && `${session.model.provider}/${session.model.id}:${session.thinking}`;

const inputDetails = (entry: StoredEntry): Record<string, unknown> | undefined => entry.type === 'custom_message' && isRecord(entry.details) ? entry.details : undefined;
const isPostEntry = (entry: StoredEntry): boolean => entry.type === 'message' && entry.message.role === 'assistant' && entry.message.content.some(block => block.type === 'toolCall' && block.name === 'post_message')
  || entry.type === 'custom' && entry.customType === MESSAGE && isRecord(entry.data) && entry.data.type === 'post';
const isUserEntry = (entry: StoredEntry): boolean => entry.type === 'message' && entry.message.role === 'user';
const isMessageEntry = (entry: StoredEntry): boolean => isUserEntry(entry) || entry.type === 'custom_message' && agentInput(entry.customType);
const isWorkEntry = (entry: StoredEntry): boolean => isUserEntry(entry) || inputDetails(entry)?.work === true;
type QueuedEntry = { kind: string; data: Record<string, unknown> };
const isMessageInput = ({ kind, data }: QueuedEntry): boolean => kind === USER || agentInput(data.customType);
const isWorkInput = ({ kind, data }: QueuedEntry): boolean => kind === USER || isRecord(data.details) && data.details.work === true;

export type AgentPart = {
  readonly extension: Extension; readonly sink: AgentExtension; readonly guidelines: string[];
  doc(): Readonly<AgentsDoc>;
  attach(session: Session): Promise<void>;
  started(): Promise<void>;
  placed(): Promise<void>;
  resumed(): Promise<void>;
  close(reason: CloseReason): Promise<void>;
};

export function agentExtension(host: AgentHost, dashboard?: import('./koa-dashboard-tools.ts').DashboardAgent): AgentPart {
  const { env } = host.facts, isRoot = (): boolean => !host.self.parent;
  let session: Session | undefined, conversation: Conversation | undefined;
  let ownSessionId = '';
  let doc: AgentsDoc = { children: {}, peers: {} };
  let ko: string | null = null, pane: string | null = null;
  let active = false, closed = false;
  const moves = (): boolean => host.moves;
  const written = new Map<string, string>();
  const failed = (error: unknown): void => { if (!closed) host.notify(errorText(error), 'error'); };
  const liveRunRule = (rule: string): string => rule + (isRoot() ? '' : SUBAGENT_RESULT_RULE);
  const current = (): Session => { if (!session || closed) throw Error('this agent is stopping'); return session; };

  const varsPath = (): string => `/panes/${pane}/vars`;

  const varPath = (key: string): string => `${varsPath()}/${key}`;

  const wantedVars = new Map<string, unknown>();
  let varRetry: NodeJS.Timeout | undefined;
  let varsStopped = false;
  let varFlush: Promise<void> | undefined;
  const drainVars = async (): Promise<void> => {
    for (;;) {
      const next = [...wantedVars].find(([key, value]) => written.get(key) !== JSON.stringify(value));
      if (!next || varsStopped || host.self.stopping) return;
      const [key, value] = next;
      const reply = await apiCall(host.facts, "PUT", varPath(key), value, 2000);
      if ("error" in reply || reply.status >= 500) {
        if (!varRetry && !varsStopped && !host.self.stopping) {
          varRetry = setTimeout(() => { varRetry = undefined; void flushVars(); }, 1000);
          varRetry.unref();
        }
        return;
      }
      if (reply.status !== 200) return;
      written.set(key, JSON.stringify(value));
    }
  };
  const flushVars = (): Promise<void> => (varFlush ??= drainVars().finally(() => { varFlush = undefined; }));
  const stopVars = async (): Promise<void> => {
    varsStopped = true;
    clearTimeout(varRetry);
    varRetry = undefined;
    wantedVars.clear();
    await varFlush;
  };

  const writeVars = async (entries: Array<[string, unknown]>): Promise<void> => {
    if (!pane || host.self.parent || varsStopped || host.self.stopping) return;
    for (const [key, value] of entries) wantedVars.set(key, value);
    await flushVars();
  };

  const runtimeVars = (): [string, unknown][] => host.runtime?.cwd ? [[VAR_RUNTIME, host.runtime], [VAR_KO_RUNTIME, host.runtime.name]] : [];
  const varKeys = (): string[] => (host.runtime ? [...VAR_KEYS, VAR_RUNTIME, VAR_KO_RUNTIME] : VAR_KEYS);

  // The server deletes the names only while koa.session still holds this
  // session's id (412 otherwise), so a new owner of the pane keeps its variables.
  const unsetVarsBody = (): Api["DeleteVars"] => ({ names: varKeys(), if: { name: VAR_SESSION, value: ownSessionId } });

  const unsetVars = async (): Promise<void> => {
    if (!pane || !ownSessionId) return;
    for (const key of varKeys()) written.delete(key);
    await apiCall(host.facts, "DELETE", varsPath(), unsetVarsBody(), 2000);
  };

  // An uncaught crash exits without session_shutdown, so this runs at exit and
  // leaves a killed process (SIGKILL, SIGTERM) with the variables still set.
  const unsetVarsSync = (): void => {
    if (!pane || !ownSessionId) return;
    apiCallSync(host.facts, "DELETE", varsPath(), unsetVarsBody());
  };


  // ---- koa.agents, the document of the own session ----

  const change = async (edit: (value: AgentsDoc) => void, entry?: { type: string; data: JsonValue }, stored?: (value: AgentsDoc, id: number) => void): Promise<void> => {
    const { harness } = current(), at = conversation;
    if (!at) throw Error('this agent is not started');
    edit(doc);
    try {
      const id = await harness.commit(async tx => {
        const value = await tx.doc(Agents, at.id);
        edit(value);
        if (!entry) return undefined;
        const { id } = await tx.appendEntry(at.id, customDraft(entry.type, entry.data, Date.now()));
        stored?.(value, id);
        return id;
      }, background);
      if (id !== undefined) stored?.(doc, id);
    } catch (error) {
      doc = structuredClone(await harness.snapshot(Agents, at.id, background)) ?? { children: {}, peers: {} };
      throw error;
    }
  };
  const editChild = (id: string, edit: (child: AgentsDoc['children'][string]) => void) => (value: AgentsDoc): void => { const child = value.children[id]; if (child) edit(child); };
  const children = (): ChildInfo[] => Object.entries(doc.children).map(([id, child]) => ({ ...child, session: id }));
  const childBySession = (id: string): ChildInfo | undefined => { const child = doc.children[id]; return child && { ...child, session: id }; };
  const peers = (): PeerData[] => Object.entries(doc.peers).map(([id, peer]) => ({ ...peer, session: id }));
  const recordPeer = ({ session: id, ...peer }: PeerData): Promise<void> => change(value => { delete value.peers[id]; value.peers[id] = { ...peer }; });
  const works = new Map<string, number>();
  const markWork = async (child: string): Promise<void> => {
    if (!doc.children[child]) return;
    works.set(child, (works.get(child) ?? 0) + 1);
    if (!doc.children[child].owes) await change(editChild(child, row => { row.owes = true; }));
  };
  // The mark comes first, because the child can end the work before send() returns.
  const giveWork = async (child: string, send: () => Promise<void>): Promise<void> => {
    const owed = doc.children[child]?.owes;
    await markWork(child);
    try { await send(); }
    catch (error) {
      works.set(child, (works.get(child) ?? 1) - 1);
      if (owed === false) await change(editChild(child, row => { row.owes = false; }));
      throw error;
    }
  };
  const reportsIn = (entries: readonly StoredEntry[]) => entries.flatMap(entry => entry.type === 'custom' && entry.customType === REPORT && isRecord(entry.data) && isString(entry.data.child)
    ? [{ entry: Number(entry.id), child: entry.data.child, text: str(entry.data.text), at: Date.parse(entry.timestamp) }] : []);
  let unlisted: Promise<ReturnType<typeof reportsIn>> | undefined;
  const reportIds = async ({ session: id, reports, report }: ChildInfo): Promise<readonly number[]> => {
    if (reports || report === undefined) return reports ?? [];
    return (await (unlisted ??= current().store.since(0).then(reportsIn))).filter(({ child }) => child === id).map(({ entry }) => entry);
  };
  const lastReports = async (): Promise<Map<string, string>> => {
    const last = (await Promise.all(children().map(reportIds))).flatMap(ids => ids.slice(-1));
    return new Map(last.length ? reportsIn(await current().store.entries(last)).map(({ child, text }) => [child, text]) : []);
  };

  const pendingPeers = new Map<string, string>();
  const pendingByPane = (recorded: ReadonlyMap<string, PeerData>) => new Map([...pendingPeers].flatMap(([id, pane]) => {
    const peer = recorded.get(id);
    return peer ? [[pane, peer] as const] : [];
  }));
  const paneAgents = (panes: PaneInfo[], me: PaneInfo | undefined, pending: ReadonlyMap<string, PeerData>) =>
    runningRows(panes, me).flatMap(({ pane: p, row: running }) => {
      const peer = pending.get(p.pane), agent = koaAgent(p.kind);
      if (p.pane === pane || !(agent || peer) || p.parent) return [];
      const row: AgentRow = {
        ...running, id: agent?.session || peer?.session || p.pane, name: p.name || peer?.name || p.title,
        named: p.name !== '' || !!peer, parent: '', depth: 0, cwd: p.cwd,
        ...(p.runtime ? { runtime: p.runtime } : {}), canMessage: p.inbox, kind: 'agent',
        relationship: running.relationship === 'peer' ? (isRoot() ? 'peer' : 'relative') : running.relationship,
      };
      return [{ pane: p, row }];
    });
  let recordsPeers = false;

  let peerClient: ChildProcess | undefined;
  let peerRetry: NodeJS.Timeout | undefined;
  let peerStopped = true, paneScopeLive = false;
  const stopPeerClient = (): void => {
    peerStopped = true; paneScopeLive = false;
    clearTimeout(peerRetry);
    peerRetry = undefined;
    peerClient?.kill();
    peerClient = undefined;
  };
  const startPeerClient = (): void => {
    if (!ko || !recordsPeers) return;
    peerStopped = false;
    let delay = 0;
    const connect = (): void => {
      if (peerStopped || !ko) return;
      let layout: Api["LayoutPanes"] | undefined;
      let welcomed = false;
      let refused = false, signature: string | undefined;

      const recordPeers = (checkLinks: boolean): void => {
        if (!layout) return;
        const panes = parsePanes(layout);
        const me = panes.find((p) => p.pane === pane);
        const recorded = new Map(peers().map(peer => [peer.session, peer]));
        if (me) {
          for (const p of peerPanes(panes, me)) {
            const id = koaAgent(p.kind)?.session;
            if (p.parent || p.dead || !id || id === ownSessionId) continue;
            const facts: PeerData = { name: p.name || p.title, session: id, cwd: p.cwd, ...(p.kind?.type === "host" && p.runtime ? { runtime: p.runtime } : {}) };
            const previous = recorded.get(id);
            if (previous?.name === facts.name && previous.cwd === facts.cwd && previous.runtime === facts.runtime) continue;
            void recordPeer(facts).catch(failed);
          }
        }
        if (checkLinks) {
          const next = JSON.stringify(paneAgents(panes, me, pendingByPane(recorded)).flatMap(({ pane: p, row }) =>
            p.session === me?.session && row.named && row.relationship !== 'other' ? [[row.id, row.name, row.where, row.relationship]] : []));
          paneScopeLive = true;
          if (next !== signature) { signature = next; host.panesChanged(); }
        }
      };
      const receive = (event: Api["ClientEvent"]): void => {
        if (peerStopped) return;
        if (event.type === "welcome") { welcomed = true; layout = signature = undefined; paneScopeLive = false; delay = 0; }
        else if (event.type === "refused") { refused = !welcomed; }
        else if (event.type === "layout" && welcomed) {
          const rows = new Map(layout?.panes.map((row) => [row.id, row]));
          for (const row of event.panes) rows.set(row.id, row);
          const placed = placesOf(event);
          layout = { ...event, panes: [...rows.values()].filter((row) => placed.has(row.id)) };
          recordPeers(true);
        }
        else if (layout && "pane" in event) {
          const row = layout.panes.find((p) => p.id === event.pane);
          if (!row) return;
          let checkLinks = event.type === 'dead' || (event.type === 'var' || event.type === 'var_deleted') && event.name === VAR_NAME;
          switch (event.type) {
            case "status": {
              const before = row.status?.kind ?? null, after = event.status?.kind ?? null;
              checkLinks = koaAgent(before)?.session !== koaAgent(after)?.session;
              row.status = event.status;
              if (!checkLinks && before?.type === after?.type) return;
              break;
            }
            case "pwd": row.cwd = event.pwd; break;
            case "title": row.title = event.title; break;
            case "dead": row.dead = event.dead; break;
            case "var": row.vars[event.name] = event.value; if (event.name === VAR_ACTIVITY) return; break;
            // A koa that ends deletes its name before its pane goes, and its record keeps it.
            case "var_deleted": if (event.name === VAR_NAME) return; delete row.vars[event.name]; if (event.name === VAR_ACTIVITY) return; break;
            default: return;
          }
          recordPeers(checkLinks);
        }
      };
      const child = openStream(ko, "/client", env);
      peerClient = child;
      const hello: Api["ClientRequest"] = { type: "hello", program: "ko", device: os.hostname(), remote: false, webview: "none", focused: false, sizing: { type: "disabled" } };
      child.stdin?.write(JSON.stringify(hello) + "\n");
      child.stdout?.on("data", lineReader({ partial: Buffer.alloc(0) }, (line) => {
        try { receive(JSON.parse(line)); } catch {}
      }));
      child.on("close", () => {
        if (peerClient === child) { peerClient = undefined; paneScopeLive = false; }
        if (peerStopped || refused) return;
        delay = reconnectBackoff(delay, env);
        peerRetry = setTimeout(connect, delay);
        peerRetry.unref();
      });
    };
    connect();
  };


  // ---- the panes and the tree ----

  type Snapshot = { rows: AgentRow[]; all: AgentRow[]; elsewhere: AgentRow[]; panes: PaneInfo[]; ok: boolean; me: PaneInfo | undefined };
  const nameOfAgent = (a: Agent): string => a.parent ? a.name : a.view.state.name;
  const depthOf = (a: Agent): number => a.parent ? depthOf(a.parent) + 1 : 0;

  let layoutRead: { at: number; value: { ok: boolean; panes: PaneInfo[] } } | undefined;
  const layout = async (maxAgeMs: number): Promise<{ ok: boolean; panes: PaneInfo[] }> => {
    if (!host.facts.insideKo) return { ok: true, panes: [] };
    if (layoutRead && Date.now() - layoutRead.at < maxAgeMs) return layoutRead.value;
    const value = await listPanesResult(host.facts);
    if (value.ok) layoutRead = { at: Date.now(), value };
    return value;
  };

  const discovery = async (maxAgeMs = 0, liveOnly = false): Promise<Snapshot> => {
    const [{ ok, panes }, told] = await Promise.all([layout(maxAgeMs), lastReports()]);
    const byPane = new Map(panes.map(p => [p.pane, p])), me = panes.find(p => p.pane === pane), registryPeers = peers();
    if (ok) for (const [id, paneId] of pendingPeers) {
      const row = byPane.get(paneId);
      if (!row || row.dead || koaAgent(row.kind)?.session === id) pendingPeers.delete(id);
    }
    const facts = (child: ChildInfo) => {
      const report = told.get(child.session);
      return { model: child.model, reported: !child.owes, ...(report === undefined ? {} : { report: utf8Prefix(report, MAX_REPORT_BYTES) }), ...(child.runtime ? { runtime: child.runtime } : {}) };
    };
    const self = host.self, all: AgentRow[] = [], elsewhere: AgentRow[] = [], live = new Set<string>([self.id]);
    all.push({
      id: self.id, name: nameOfAgent(self), named: true, where: { type: 'process' }, status: 'running', activity: '', parent: self.parent?.id ?? '',
      depth: depthOf(self), self: true, cwd: self.view.state.cwd, canMessage: false, kind: self.parent ? 'subagent' : 'agent', relationship: 'own', state: 'running',
    });
    for (const { agent, relationship } of host.scope()) {
      const child = relationship === 'own' ? childBySession(agent.id) : undefined;
      live.add(agent.id);
      all.push({
        id: agent.id, name: nameOfAgent(agent), named: true, where: { type: 'process' },
        status: agent.view.state.dialogs.length ? 'blocked' : agent.view.life.type === 'failed' ? 'error' : agent.view.root.value, activity: '', parent: agent.parent?.id ?? '',
        depth: depthOf(agent), self: false, cwd: agent.view.state.cwd, canMessage: true, kind: agent.parent ? 'subagent' : 'agent',
        relationship, state: 'running', ...(child ? facts(child) : {}),
      });
    }
    for (const child of liveOnly ? [] : children()) if (!live.has(child.session)) all.push({
      id: child.session, name: child.name, named: true, where: { type: 'process' }, status: 'ended', activity: '',
      parent: ownSessionId, depth: depthOf(self) + 1, self: false, cwd: child.cwd,
      canMessage: false, kind: 'subagent', relationship: 'own', state: 'ended', ended: child.ended ?? 'koa restarted', ...facts(child),
    });
    const pending = pendingPeers.size ? pendingByPane(new Map(registryPeers.map(peer => [peer.session, peer]))) : new Map();
    for (const { pane: p, row } of paneAgents(panes, me, pending)) (me && p.session === me.session ? all : elsewhere).push(row);
    const running = new Set(all.concat(elsewhere).filter(row => row.state === 'running').map(row => row.id));
    const saved = new Set(registryPeers.length && !liveOnly ? sessionFiles().map(file => file.id) : []);
    for (const peer of registryPeers) if (!running.has(peer.session) && saved.has(peer.session)) {
      all.push({ id: peer.session, name: peer.name, named: true, where: { type: 'pane', pane: '' }, status: 'ended', activity: '', parent: '', depth: 0, self: false, cwd: peer.cwd, canMessage: false, kind: 'agent', relationship: 'peer', state: 'ended', ended: 'its pane is gone' });
    }
    return { rows: all.filter(a => !a.self && a.relationship !== 'other'), all, elsewhere, panes, ok, me };
  };

  const toolRow = (a: AgentRow) => {
    const { named: _named, self: _self, ...rest } = a;
    return rest;
  };

  const agentName = (a: AgentRow): string => a.name || a.id;

  type Resolution<T extends Addressable = AgentRow> = { agent: T } | { error: string; failure: Extract<AgentOutcome, { ok: false }>['failure'] };

  const decide = <T extends Addressable>(candidates: T[], wanted: string, by: "name" | "id"): Resolution<T> | null => {
    const only = candidates[0];
    if (candidates.length === 1 && only) return { agent: only };
    if (candidates.length > 1) {
      const list = candidates
        .map((a) => `${a.id} (${a.name || a.id})`)
        .sort()
        .join(", ");
      return { error: `"${wanted}" matches several by ${by}: ${list}`, failure: "ambiguous" };
    }
    return null;
  };

  const matchAddress = <T extends Addressable>(rows: T[], { wanted, mention }: ReturnType<typeof normalizeAddress>): Resolution<T> | null => {
    const live = rows.filter((a) => a.state !== "ended");
    const either = <R>(f: (group: T[]) => R | null): R | null => f(live) ?? f(rows);
    const named = either((group) => decide(group.filter((a) => a.named && a.name && a.name.toLowerCase() === wanted.toLowerCase()), wanted, "name"));
    if (!mention && named) return named;
    const exact = either((group) => decide(group.filter((a) => matchesId(a, wanted)), wanted, "id"));
    if (exact) return exact;
    return either((group) => decide(group.filter((a) => matchesId(a, wanted, true)), wanted, "id"));
  };

  const resolveIn = (snapshot: Snapshot, address: ReturnType<typeof normalizeAddress>): Resolution => {
    const { wanted, mention } = address;
    const known = [...snapshot.all, ...snapshot.elsewhere];
    if (wanted.length < MIN_ID_PREFIX &&
        !known.some((a) => matchesId(a, wanted) || (!mention && a.named && a.name.toLowerCase() === wanted.toLowerCase())) &&
        known.some((a) => a.id.startsWith(wanted))) {
      return { error: `id prefixes need at least ${MIN_ID_PREFIX} characters`, failure: "error" };
    }
    const first = matchAddress(snapshot.all, address);
    if (first) return first;
    const second = matchAddress(snapshot.elsewhere, address);
    if (second && "agent" in second) return { error: `${wanted} (${second.agent.id}) is in another session, not this one`, failure: "not_found" };
    if (second) return { error: `${second.error}, none in this session`, failure: second.failure };
    return { error: `no agent session matches "${wanted}"`, failure: "not_found" };
  };

  // ---- sending ----

  // The answer of a post: the state of the message, or why there is none (a transport failure is io).
  type SendOutcome = Api["Posted"] | { state: Api["Error"]["kind"]; message: string };

  const postOnce = async (target: string, kind: SendKind, text: string, id: string, data?: unknown): Promise<SendOutcome> => {
    const body: Api["SendMessage"] = { id, kind, text, ...(data === undefined ? {} : { data }) };
    const answer = await apiCall(host.facts, "POST", `/panes/${target}/messages`, body);
    const posted = apiJson(answer);
    if (isPosted(posted)) return posted;
    const failure = apiError(answer);
    return { state: failure.kind, message: "error" in answer || answer.status !== 200 ? failure.message : "ko answered with no state" };
  };

  // One id for one intent: a delivered or io answer sends the same id again, so the pane reads it once.
  const sendIntent = async (target: string, kind: SendKind, text: string, id: string, data?: unknown): Promise<SendOutcome> => {
    let last = await postOnce(target, kind, text, id, data);
    for (let again = 1; again < RESEND_TRIES && (last.state === "delivered" || last.state === "io"); again++) {
      await scheduler.wait(envMs(env, "KO_RESEND_MS", 1000));
      last = await postOnce(target, kind, text, id, data);
    }
    return last;
  };

  const relationOf = (sender: Agent, recipient: Agent): Relation => {
    const chain = (a: Agent): Agent[] => (a.parent ? [a, ...chain(a.parent)] : [a]);
    if (recipient.parent === sender) return "parent";
    if (sender.parent === recipient) return "child";
    if (sender.parent === recipient.parent) return "sibling";
    return chain(sender).includes(recipient) ? "descendant" : "sibling_descendant";
  };

  // The data of a message to a pane: a sender that is not its pane's root names itself; a routed sender names its runtime.
  const sendData = (extra: { to?: string }): Api["Data"] | undefined => {
    const data: Record<string, unknown> = { ...extra };
    if (!isRoot() && ownSessionId) data.from = { session: ownSessionId, name: nameOfAgent(host.self) };
    if (host.runtime) data.runtime = host.runtime.name;
    return Object.keys(data).length ? data : undefined;
  };

  const deliveryText = (name: string, kind: string, result: SendOutcome, working = false, steerable = false): { ok: boolean; text: string } => {
    switch (result.state) {
      case "queued":
        return { ok: true, text: `queued for ${name}: it is not receiving messages now and reads this when its message stream returns` };
      case "delivered":
        return { ok: true, text: `sent to ${name}: written to its message stream, not yet confirmed` };
      case "acked":
        return kind === "message" && working
          ? { ok: true, text: `queued for ${name}: it is running and reads this when its current turn ends${steerable ? "; to reach it now, use message_agent with mode steer" : ""}` }
          : { ok: true, text: `delivered to ${name}` };
      case "refused":
        return { ok: false, text: `${name} refused the ${kind}: ${result.message}` };
      case "gone":
        return { ok: false, text: `${name} is dead: ${result.message}` };
      default:
        return { ok: false, text: result.message };
    }
  };


  // ---- inputs of this agent ----

  const submit = (input: Input, aborts = false): Submitted => {
    const topic = isRoot() ? parseTopicId(input.topic) : undefined;
    const unfiled = isRoot() && !topic && (input.type === 'user' || agentInput(input.customType));
    return current().submit(topic ? { ...input, line: storedLine(host.self.view.topics, topic, { person: input.type === 'user' ? input.person : undefined }) } : unfiled ? { ...input, unfiled: true } : input, { aborts });
  };
  const custom = (id: string, mode: 'steer' | 'followUp', customType: string, content: string, details: JsonValue, display = true, aborts = false): Submitted => {
    const topic = isRecord(details) ? parseTopicId(details.topic) : undefined;
    return submit({ type: 'custom', id, mode, customType, content, display, details, ...(customType === NOTICE_CUSTOM_TYPE ? {} : { wakes: true }), ...(topic ? { topic } : {}) }, aborts);
  };
  const launching = new Map<string, TopicId>();
  const childTopic = (id: string | undefined): TopicId | undefined => isRoot() && id ? launching.get(id) ?? parseTopicId(doc.children[id]?.topic) : undefined;
  const topicOf = (id: string | undefined): { topic?: TopicId } => { const topic = childTopic(id); return topic ? { topic } : {}; };

  type Held = { agent: AgentRef; relation: Relation | undefined; text: string; person?: Person; runtime?: string; returnTo?: { session: string; pane: string } };
  const deliverAgentMessage = (id: string, { agent, relation, text, runtime, returnTo }: Held & { relation: Relation }, aborts = false): Promise<unknown> => custom(id, 'followUp', MESSAGE_CUSTOM_TYPE, `${senderHeader(agent.name, relation, runtime, returnTo)}\n${text}`,
    { ...topicOf(agent.session), from: agent.name, work: relation === 'parent', agent, body: text, inbound: { form: 'message', relation, ...(runtime ? { runtime } : {}) } } satisfies MessageDetails, true, aborts);
  const deliverText = async (id: string, text: string, { topic, aborts = false, images = [], person }: { topic?: TopicId | undefined; aborts?: boolean; images?: readonly Api['PromptImage'][] | undefined; person?: Person | undefined } = {}): Promise<unknown> => {
    const writer = host.self.view.stamp(person);
    const send = (files: ReturnType<typeof inputFiles>) => submit({ type: 'user', id, mode: 'followUp', text, ...files, ...(writer && { person: writer }), literal: true, ...(topic ? { topic, sendId: id } : {}) }, aborts);
    if (!images.length) return send({ images: [] });
    const { attached } = host.self.view, delivered = await attached.deliver(images);
    let files: ReturnType<typeof inputFiles>;
    try { files = inputFiles(await attached.prepare(delivered.ids)); }
    catch (error) { delivered.discard(); throw error; }
    try {
      const result = await send(files);
      if (result === 'duplicate') delivered.discard(); else delivered.accept();
      return result;
    } catch (error) {
      // A submit can fail after its commit, and then the stored input names the files.
      const unsent = await Promise.resolve().then(() => submissionOf(current(), id)).then(state => state === 'none', () => false);
      if (unsent) delivered.discard(); else delivered.accept();
      throw error;
    }
  };
  const deliverMessage = async (id: string, held: Held, aborts = false): Promise<void> => {
    if (!held.text) return;
    if (held.relation) await deliverAgentMessage(id, { ...held, relation: held.relation }, aborts);
    else await deliverText(id, held.text, { aborts, person: held.person });
  };

  const reportNotice = (name: string, text: string): string => {
    const budget = MAX_NOTICE_BYTES - Buffer.byteLength(PARENT_GUIDANCE, 'utf8');
    if (Buffer.byteLength(text, 'utf8') <= budget) return text + PARENT_GUIDANCE;
    const suffix = `\n\nfull report: read_report(${JSON.stringify(name)})`;
    return utf8Prefix(text, budget - Buffer.byteLength(suffix, 'utf8')) + suffix + PARENT_GUIDANCE;
  };

  const receive = async (m: InProcessMessage, id: string): Promise<void> => {
    switch (m.kind) {
      case 'user': {
        if (!m.text && !m.images) return;
        const topic = m.topic === undefined ? undefined : await host.self.view.promptTopic(m.topic);
        await deliverText(id, m.text, { topic, images: m.images, person: m.person });
        return;
      }
      case 'message': return deliverMessage(id, m);
      case 'steer':
        if (m.text) await custom(id, 'steer', STEER_CUSTOM_TYPE, steerHeader(m.agent.name, m.returnTo, m.runtime) + m.text,
          { ...topicOf(m.agent.session), from: m.agent.name, work: m.relation === 'parent', agent: m.agent, body: m.text, inbound: { form: 'steer', ...(m.relation ? { relation: m.relation } : {}) } } satisfies SteerDetails);
        return;
      case 'interrupt':
        if (!m.text) return current().abort();
        return deliverMessage(id, m, true);
      case 'notice':
        if (m.text) await custom(id, 'steer', NOTICE_CUSTOM_TYPE, `${noticeHeader(m.agent.name)}\n${m.text}`, { from: m.agent.name, inbound: { form: 'notice' }, agent: m.agent, body: m.text, ...topicOf(m.agent.session) } satisfies NoticeDetails);
        return;
      case 'system':
        if (m.text) await custom(id, 'steer', NOTICE_CUSTOM_TYPE, m.text, { ...topicOf(m.child) });
    }
  };

  const placing = new Map<string, Promise<void>>();
  const receiveReport: AgentExtension['receiveReport'] = (child, text, facts) => {
    const key = `${child.session}:${facts.entry}`, made = placing.get(key) ?? placeReport(child, text, facts).finally(() => { placing.delete(key); });
    placing.set(key, made);
    return made;
  };
  const placeReport: AgentExtension['receiveReport'] = async (child, text, { interim, entry, work }) => {
    const row = childBySession(child.session);
    if (!row || row.report !== undefined && row.report >= entry) return;
    await custom(`report:${child.session}:${entry}`, 'steer', NOTICE_CUSTOM_TYPE, `${noticeHeader(child.name)}\n${reportNotice(child.name, text)}`,
      { from: child.name, inbound: { form: 'report', relation: 'child' }, agent: { name: child.name, session: child.session }, body: text, ...topicOf(child.session) } satisfies NoticeDetails);
    const owes = interim || (works.get(child.session) ?? 0) !== work;
    const before = await reportIds(row);
    await change(editChild(child.session, value => { value.report = entry; value.owes = owes; }), { type: REPORT, data: { child: child.session, name: child.name, text, interim } },
      (value, id) => editChild(child.session, row => { row.reports = [...before, id]; })(value));
  };

  // ---- the end of a run ----

  const ownLiveWork = (): boolean => host.jobs.liveWork() || children().some(child => child.owes && !child.ended && host.find(child.session));

  let requested = false, ends = 0;
  const settling = (): boolean => requested || ends > 0;
  const unanswered = (): 'aborted' | 'error' | undefined => ending && ending.value.type !== 'answer' ? ending.value.type : undefined;
  const owedWork = (topic: TopicId | undefined): 'subagent' | 'background job' | undefined => {
    const mine = (work: string | undefined): boolean => { const id = parseTopicId(work); return !isRoot() || !!id && resolveTopic(host.self.view.topics, id) === topic; };
    const childOwes = ({ session, owes, ended }: ChildInfo): boolean => {
      const agent = host.find(session);
      return !!agent && !agent.stopping && agent.view.life.type !== 'failed' && (!!agent.extension?.settling() || owes && !ended && (!!agent.session?.working || !agent.extension?.unanswered()));
    };
    if (children().some(child => mine(child.topic) && childOwes(child))) return 'subagent';
    if ([...host.jobs.jobs.values()].some(job => !job.service && !job.announced && mine(job.topic))) return 'background job';
  };

  // The session's own view of its run can be older than the commit that ended it.
  const progress = async (): Promise<{ running: boolean; queued: QueuedEntry[] }> => {
    const { harness } = current(), at = conversation;
    if (!at) return { running: false, queued: [] };
    const [live, inbox, { old = [] }] = await Promise.all([harness.snapshot(LiveDoc, at.id, background), harness.snapshot(InboxDoc, at.id, background), readPlace({ harness }, at.id)]);
    return { running: live?.run !== undefined, queued: (inbox?.items ?? []).flatMap(item => item.mode !== 'write' && item.entry && isRecord(item.entry.data) && !(typeof item.entry.data.id === 'string' && old.includes(item.entry.data.id)) ? [{ kind: item.entry.kind, data: item.entry.data }] : []) };
  };

  let ending: { value: Ending; work: number } | undefined;
  let reporting: Promise<void> = Promise.resolve();
  // After the limit the report stays owing: the parent's late answer clears it, or the next end of work or start sends it again with the same id.
  const answered = async (work: Promise<void>): Promise<void> => {
    const late = new AbortController();
    try { await Promise.race([work, timers.setTimeout(envMs(env, 'KO_REPORT_TIMEOUT_MS', 2000), undefined, { signal: late.signal, ref: false })]); }
    finally { late.abort(); }
  };
  const report = async (): Promise<void> => {
    const parent = host.self.parent?.extension, now = ending;
    if (!parent || !session || !now || closed || host.self.stopping || now.value.type === 'aborted') return;
    const self: AgentRef = { name: nameOfAgent(host.self), session: ownSessionId };
    if (now.value.type === 'error') {
      const text = now.value.text;
      await answered(parent.receive({ kind: 'notice', text: `subagent stopped on an error: ${text.length > 400 ? `${text.slice(0, 400)}…` : text}\nmessage it to retry, or stop_agent to end it`, agent: self }, `error:${ownSessionId}:${now.value.id}`));
      return;
    }
    const { entry, text: last } = now.value, prior = parent.childState(ownSessionId);
    if (!prior || prior.report !== undefined && prior.report >= entry) return;
    const placed = (await session.store.since(entry)).filter(isMessageEntry), step = await progress(), queued = step.queued.filter(isMessageInput);
    if ((step.running || step.queued.length) && !placed.length && !queued.length) return;
    if (!prior.owes) {
      if (prior.report === undefined || !last) return;
      const [before] = await session.store.entries([prior.report]);
      if (before?.type === 'message' && before.message.role === 'assistant' && contentText(before.message.content, '') === last) return;
    }
    if (ownLiveWork() || ending !== now) return;
    const text = utf8Prefix(last || `subagent ${quote(self.name)} ended its turn with no message`, MAX_MESSAGE_BYTES);
    await answered(parent.receiveReport({ session: ownSessionId, name: self.name }, text, { interim: placed.some(isWorkEntry) || queued.some(isWorkInput), entry, work: now.work }));
  };
  const reportIfPending = (): Promise<void> => reporting = reporting.then(report).catch(failed);

  const answerText = (record: EntryRecord | undefined): string => {
    const message = record?.model?.[0];
    return message?.role === 'assistant' ? contentText(message.content, '') : '';
  };
  const setEnding = (value: Ending): void => { ending = { value, work: host.self.parent?.extension?.childState(ownSessionId)?.work ?? 0 }; };
  const failureEnding = ({ reason, detail, taskId }: Pick<Extract<RunEnd, { kind: 'unanswered' }>, 'reason' | 'detail' | 'taskId'>, live: LiveState | undefined): Ending =>
    reason === 'aborted' || reason === 'reset' || reason === 'nothing_to_answer' ? { type: 'aborted' }
      : { type: 'error', id: taskId, text: live?.runFailure?.taskId === taskId && settledEvent(live, false).failure?.text || failureText({ reason, detail }) };

  // The next run does the work of a run that lost its compaction, so that one has no end of its own.
  const goesOn = (end: RunEnd, live: LiveState | undefined): boolean => end.kind === 'unanswered' && lostToCompaction({ runFailure: end, compactionFailure: live?.compactionFailure }) !== undefined;

  const remind = async (end: RunEnd): Promise<void> => {
    if (!session || !conversation) return;
    const { id } = conversation, { running, queued } = await progress(), answered = end.kind === 'answered' && end.cut !== 'aborted' && !host.self.stopping;
    const first = await session.harness.commit(async tx => {
      const unsettled = await tx.doc(Unsettled, id), from = unsettled.first ?? end.first;
      if (goesOn(end, await tx.doc(LiveDoc, id)) || answered && (running || queued.length)) { unsettled.first = from; return undefined; }
      delete unsettled.first;
      return from;
    }, background);
    if (!answered || first === undefined) return;
    const entries = (await session.store.since(first - 1)).filter(entry => Number(entry.id) <= end.last);
    // Only the mark of an abort has no api. What came before it needs no post.
    const run = entries.slice(entries.findLastIndex(entry => entry.type === 'message' && entry.message.role === 'assistant' && entry.message.stopReason === 'aborted' && !entry.message.api) + 1);
    const { topics } = host.self.view;
    let hadInput = false, pending: TopicId | undefined;
    for (const entry of run) {
      if (isPostEntry(entry)) pending = undefined;
      if (entry.type !== 'message' || entry.message.role !== 'user' || entry.input?.topic === undefined) continue;
      const id = parseTopicId(entry.input.topic), topic = messageTopic(topics, Number(entry.id)) ?? (id && resolveTopic(topics, id));
      if (!topic || topicListing(topics, topic) === 'archived') continue;
      if (!hadInput && !entry.input.spoken && /^[!/]/.test((entry.input.text ?? contentText(entry.message.content, '')).trimStart())) continue;
      hadInput = true;
      pending = topic;
    }
    if (pending) await custom(`reminder:${end.answer}`, 'followUp', 'koa.post-reminder', `You ended your turn without post_message after the user's message. The user sees only posts: post your answer in ${topicLabel(topics, pending)} now.`, {}, false);
  };

  const resumed = async (): Promise<void> => {
    if (isRoot()) return;
    ends++;
    try { await storedEnd(); } finally { ends--; host.delivered(); }
  };
  const storedEnd = async (): Promise<void> => {
    if (!session || !conversation) return;
    const { running, queued } = await progress();
    if (running) return;
    const live = await session.harness.snapshot(LiveDoc, conversation.id, background);
    // Without its compaction the run goes on, or an abort ended it.
    if (live?.run || live && lostToCompaction(live) !== undefined) return;
    if (live?.runFailure) setEnding(failureEnding(live.runFailure, live));
    else {
      let cursor;
      do {
        const page = await conversation.entries({}, 50, cursor, background), answer = page.items.find(entry => entry.kind === ABORTED || AssistantEntry.is(entry));
        if (answer && (answer.kind === ABORTED || answer.model?.some(message => message.role === 'assistant' && message.stopReason === 'aborted'))) { setEnding({ type: 'aborted' }); break; }
        if (answer) { if (!queued.length) setEnding({ type: 'answer', entry: answer.id, text: answerText(answer) }); break; }
        cursor = page.next;
      } while (cursor);
    }
    // A prompt that Stop left in the queue does not start, so the end before it counts.
    if (!queued.length) await reportIfPending();
  };

  // ---- topic lines ----

  // A message keeps its first line, so a change of its topic does not change a request that was sent.
  const topicLines = async () => {
    if (!conversation) return [];
    const { entries, contributions } = await conversation.context(background), { topics } = host.self.view, placed = new Map<number, string>();
    for (const { kind, data } of entries) {
      const value = kind === MESSAGE ? envelope(data)?.value : undefined;
      if (isRecord(value) && typeof value.entry === 'number' && isString(value.line) && !placed.has(value.entry)) placed.set(value.entry, value.line);
    }
    const lineOf = ({ id, kind, data }: EntryRecord): string | undefined => {
      if (!isRecord(data)) return;
      if (isString(data.line)) return data.line;
      const line = placed.get(id);
      if (line !== undefined) return line;
      const person = kind === USER ? personOf(data.person) : undefined;
      if (data.unfiled === true) return `[unfiled input ${id}${fromMark(person)}]`;
      const topic = kind === USER ? messageTopic(topics, id) ?? parseTopicId(data.topic)
        : kind === CUSTOM && data.customType !== TOPIC_NOTICE && isRecord(data.details) ? parseTopicId(data.details.topic) ?? (agentDetails(data.details) ? messageTopic(topics, id) : undefined) : undefined;
      return topic && storedLine(topics, topic, { person });
    };
    return entries.flatMap((entry, index) => {
      const line = lineOf(entry), request = isRecord(entry.data) && entry.data.unfiled === true ? entry.data.id : undefined;
      const person = entry.kind === USER && isRecord(entry.data) ? personOf(entry.data.person) : undefined;
      return (contributions[index] ?? []).flatMap(({ role, timestamp }) => role === 'user' ? [{ entry: entry.id, timestamp, line, person, request }] : []);
    });
  };
  const label = async (messages: readonly Message[]): Promise<readonly Message[]> => {
    // The objects of the request are not the ones of context(), and other hooks change, add and drop messages.
    const owners = isRoot() ? await topicLines() : [];
    const marked = new Map(owners.flatMap(owner => isString(owner.request) ? [[owner.request, owner] as const] : []));
    let next = 0;
    return messages.flatMap<Message>(message => {
      if (message.role !== 'user') return [message];
      const { content, request } = readInput(message.content);
      const at = request !== undefined ? -1 : owners.findIndex((owner, index) => index >= next && owner.request === undefined && owner.timestamp === message.timestamp);
      if (at >= 0) next = at + 1;
      const text = (request !== undefined ? marked.get(request) : owners[at])?.line, clean = content === message.content ? message : { ...message, content };
      return text === undefined ? [clean] : [{ role: 'user' as const, content: [{ type: 'text' as const, text }], timestamp: message.timestamp }, clean];
    });
  };
  // The model can use a name that only a line has. "New topic" is the name of each topic without one, so it counts only in the messages of this run.
  const namedTopic = async (text: string): Promise<string> => {
    const { topics } = host.self.view, name = nameKey(text), blank = nameKey(NEW_TOPIC);
    if (!conversation || name !== blank && resolveTopicRef(topics, text).type !== 'new') return text;
    const named = (await topicLines()).flatMap(({ entry, line, person }) => {
      const parsed = line === undefined ? undefined : parseLine(line, person), names = parsed?.names.map(nameKey);
      return parsed && names?.includes(name) ? [{ entry, topic: parsed.topic, unnamed: names.includes(blank) }] : [];
    });
    const marked = name === nameKey(NEW_TOPIC + SPOKEN) || name !== blank && named.some(line => line.unnamed), unnamed = marked || name === blank;
    const from = unnamed ? (await current().harness.snapshot(LiveDoc, conversation.id, background))?.run?.first ?? 0 : 0;
    const found = [...new Set(named.flatMap(({ entry, topic }) => entry < from ? [] : [resolveTopic(topics, topic)]))];
    if (found.length > 1) throw Error(`Ambiguous topic: ${text}. Give the ID of the topic:\n${found.map(topic => topicLabel(topics, topic)).join('\n')}`);
    return found[0] ?? (marked ? NEW_TOPIC : text);
  };

  // ---- saved sessions and new agents ----

  const nameClaims = new Set<string>();
  const locks = new Map<string, Promise<unknown>>();
  const locked = <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const next = (locks.get(key) ?? Promise.resolve()).then(run, run);
    locks.set(key, next.catch(() => undefined));
    return next;
  };

  const sessionFiles = (): { id: string; path: string }[] => {
    const { dirs, sessionDirectory } = host, directories = new Set(sessionDirectory ? [sessionDirectory] : []);
    for (const root of [join(dirs.state, 'sessions'), join(dirs.state, 'agents')]) {
      try { for (const entry of readdirSync(root, { withFileTypes: true })) if (entry.isDirectory() || entry.isSymbolicLink()) directories.add(join(root, entry.name)); } catch {}
    }
    return [...directories].flatMap(directory => {
      try {
        return readdirSync(directory).flatMap(file => {
          const id = /^(.+)\.sqlite$/.exec(file)?.[1];
          return id ? [{ id, path: join(directory, file) }] : [];
        });
      } catch { return []; }
    });
  };
  const readSaved = (path: string): SavedSession | { error: string } => {
    if (closed) throw Error('this agent is stopping');
    const row = listedSession(path);
    return row ? { id: row.id, path, cwd: row.cwd, ...(row.name ? { name: row.name } : {}) } : { error: `invalid session file: ${path}` };
  };

  type PanePlan = { name?: string; session: string; model?: string; cwd: string; runtime?: { name: string; mode: 'routed' | 'inside' }; task: string; taskId: string; mode: SpawnPlan['mode']; koSession: string };
  const taskVar = (task: string, id: string) => ({ text: task, id, from: { session: ownSessionId, name: nameOfAgent(host.self), pane } });
  const createPane = async (plan: PanePlan): Promise<{ placement: Api['Placement'] } | { error: string }> => {
    if (!ko) return { error: 'ko is not on PATH' };
    const { mode } = plan;
    const start: Api['KoaStart'] = mode.kind === 'fresh' ? { type: 'new', session_id: plan.session } : mode.kind === 'copy' ? { type: 'fork', session: mode.file, session_id: plan.session } : { type: 'resume', session: mode.file };
    const body: Api['NewWindow'] = {
      ...(plan.name ? { name: plan.name } : {}), cwd: plan.cwd, session: plan.koSession, ...(plan.runtime ? { runtime: plan.runtime.name } : {}),
      command: { type: 'koa', start, ...(plan.name && mode.kind !== 'continue' ? { name: plan.name } : {}), ...(plan.model ? { model: plan.model } : {}), browser: host.browser },
      vars: { [VAR_SESSION]: plan.session, ...(plan.task ? { [VAR_TASK]: taskVar(plan.task, plan.taskId) } : {}) },
    };
    const answer = await apiCall(host.facts, 'POST', '/panes', body, envMs(env, 'KO_SPAWN_TIMEOUT_MS', 5000));
    const placement = apiJson(answer);
    return isPlacement(placement) ? { placement } : { error: apiError(answer).message };
  };
  const recordPane = async (plan: PanePlan, placement: Api['Placement']): Promise<void> => {
    if (!recordsPeers) return;
    pendingPeers.set(plan.session, placement.pane);
    await recordPeer({ session: plan.session, name: plan.name ?? '', cwd: plan.cwd, ...(plan.runtime?.mode === 'routed' ? { runtime: plan.runtime.name } : {}) });
    host.panesChanged();
  };

  const failedChild = (id: string): boolean => host.scope().some(({ agent, relationship }) => relationship === 'own' && agent.id === id && agent.view.life.type === 'failed');
  // A call that durable runs again after a start can come before the provider of its model, and its caller cannot know that: it tries for 5 s.
  const startChild = async (plan: SpawnPlan, task: string, taskId: string, { api, replayed }: { api: ToolExecutionApi; replayed: boolean }): Promise<Agent | { error: string }> => {
    const over = async () => closed || host.self.stopping || host.self.view.life.type === 'reloading' || (await api.getTask(api.taskId, background))?.abortRequested === true;
    let made = await tryChild(plan, task, taskId);
    for (const end = Date.now() + (replayed ? 5000 : 0); 'error' in made && Date.now() < end && !await over();) {
      await scheduler.wait(100);
      if (await over()) break;
      made = await tryChild(plan, task, taskId);
    }
    // The next koa runs the call again.
    if ('error' in made && host.self.view.life.type === 'reloading') throw Error(made.error);
    return made;
  };
  const tryChild = async (plan: SpawnPlan, task: string, taskId: string): Promise<Agent | { error: string }> => {
    const { topic } = plan, revives = failedChild(plan.id);
    if (topic) launching.set(plan.id, topic);
    const made = await host.spawn(plan, async child => {
      const send = async () => { await child.extension?.receive({ kind: 'user', text: task }, taskId); };
      if (task) await (revives ? giveWork(plan.id, send) : send());
      const row = doc.children[plan.id];
      if (row && !row.ended) return;
      const model = (child.session && modelRef(child.session)) ?? plan.model ?? '', file = child.file;
      if (!file) throw Error('the subagent has no file');
      const fork = plan.mode.kind === 'copy', runtime = plan.runtime ? { runtime: plan.runtime } : {};
      const next: AgentsDoc['children'][string] = { name: plan.name, file, cwd: plan.cwd, model, fork, ...runtime, ...(topic ? { topic } : {}), owes: task !== '', ...(row?.report === undefined ? {} : { report: row.report }), ...(row?.reports ? { reports: [...row.reports] } : {}) };
      if (task) works.set(plan.id, (works.get(plan.id) ?? 0) + 1);
      await change(value => { delete value.children[plan.id]; value.children[plan.id] = { ...next }; },
        { type: AGENT, data: { role: 'subagent', name: plan.name, session: plan.id, model, cwd: plan.cwd, fork, ...(plan.runtime ? { runtime: plan.runtime } : {}), ...(topic ? { topic } : {}) } });
    }).finally(() => { launching.delete(plan.id); });
    if ('error' in made) return made;
    if (topic) await host.self.view.workStarted(topic);
    return made;
  };

  const restartPeer = (peer: PeerData, task: string, taskId: string): Promise<{ placement: Api['Placement'] } | { running: AgentRow } | { error: string }> => locked(peer.session, async () => {
    const snapshot = await discovery();
    if (!snapshot.ok) return { error: 'could not read the layout' };
    const row = snapshot.all.find(a => a.id === peer.session && a.state === 'running');
    if (row) return { running: row };
    const files = sessionFiles().filter(file => file.id === peer.session), [file] = files;
    if (files.length > 1) return { error: `several session files have id ${peer.session}` };
    if (!file) return { error: `session file is missing for ${peer.session}` };
    const saved = readSaved(file.path);
    if ('error' in saved) return saved;
    const info = peer.runtime ? await fetchRuntime(host.facts, peer.runtime) : undefined;
    if (info && 'error' in info) return info;
    if (info?.koa === 'runtime') return { error: HOST_FILE };
    const plan: PanePlan = { name: saved.name ?? peer.name, session: peer.session, cwd: saved.cwd, ...(peer.runtime ? { runtime: { name: peer.runtime, mode: 'routed' } } : {}), task, taskId, mode: { kind: 'continue', file: file.path }, koSession: snapshot.me?.session ?? '' };
    const made = await createPane(plan);
    if (!('error' in made)) await recordPane(plan, made.placement);
    return made;
  });

  const resumeChild = (child: ChildInfo, task: string, taskId: string, call: { api: ToolExecutionApi; replayed: boolean }): Promise<Agent | { running: Agent } | { error: string }> => locked(child.session, async () => {
    const live = host.find(child.session);
    if (live) return { running: live };
    return startChild({ id: child.session, name: child.name, cwd: child.cwd, model: child.model, override: false, runtime: child.runtime, topic: parseTopicId(child.topic), mode: { kind: 'continue', file: child.file } }, task, taskId, call);
  });

  const deliverTask = async (): Promise<void> => {
    if (!pane || !isRoot()) return;
    const { ok, panes } = await listPanesResult(host.facts), task = panes.find(p => p.pane === pane)?.task;
    if (closed || !ok || !isRecord(task)) return;
    const text = str(task.text), from = isRecord(task.from) ? task.from : {};
    if (text.trim()) await deliverAgentMessage(isString(task.id) ? task.id : stableId(ownSessionId, text), { text, relation: 'sibling', agent: { name: str(from.name) || str(from.session) || 'another agent', ...(isString(from.session) ? { session: from.session } : {}), ...(isString(from.pane) ? { pane: from.pane } : {}) } });
    if (!closed) await apiCall(host.facts, 'DELETE', varPath(VAR_TASK));
  };

  const imported = async (wanted: string): Promise<boolean> => (await current().store.importedAgents()).some(({ name, session: id }) => name.toLowerCase() === wanted.toLowerCase() || id === wanted || wanted.length >= MIN_ID_PREFIX && id.startsWith(wanted));

  // ---- tools ----

  type Failure = Extract<AgentOutcome, { ok: false }>['failure'];
  const outcomeOf = (sent: { ok: boolean; text: string }, result: SendOutcome): AgentOutcome => sent.ok ? { ok: true } : { ok: false, failure: isAgentFailure(result.state) ? result.state : 'error', message: 'message' in result ? result.message : sent.text };
  const address = { description: `A subagent of yours: its exact name, session id, a unique id prefix of at least eight characters, or an @-mention.` };

  const existingTopic = Type.String({ description: 'The ID or unambiguous current name of an existing topic.' });
  const editTopic = async (api: ToolExecutionApi, topic: string, action: { type: 'archive' } | { type: 'name'; name: string }) => {
    try {
      if (action.type === 'archive') return reply(await host.self.view.editTopic(api.taskId, topic, action));
      const name = parseTopicName(action.name);
      if (!name) return failure('A valid topic name is required');
      return reply(await host.self.view.editTopic(api.taskId, topic, { type: 'name', name }));
    } catch (error) { return failure(errorText(error)); }
  };
  const tools = [
    ...(isRoot() ? [tool(moves, {
      name: 'post_message',
      description: 'Post a message to the user in a topic. Give its ID or name; a new name makes a topic. A post into an archived topic restores it. A post does not end the turn.',
      parameters: Type.Object({ topic: Type.String({ description: 'The topic ID or name. A new name makes a topic.' }), message: Type.String({ description: 'The message to the user. Must not be empty.' }),
        input_refs: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { description: 'Exactly the IDs from [unfiled input ID] lines that this post answers, even for one input. Omit for an unrelated post.' })) }, { additionalProperties: false }),
      async execute({ topic, message, input_refs }, api) {
        const { view } = host.self;
        let posted;
        try { posted = await view.post(api.callId, () => namedTopic(topic), message, input_refs); }
        catch (error) { return failure(errorText(error)); }
        if (posted.type === 'new') {
          const annotations = host.annotate(message);
          if (annotations) view.background(view.annotatePost(api.callId, annotations));
        }
        return reply(posted.text);
      },
    }), tool(moves, {
      name: 'list_topics', description: 'List the topics, including archived topics, with their IDs and names.',
      parameters: Type.Object({}, { additionalProperties: false }),
      async execute() { return reply(host.self.view.topicsState().topics.map(row => topicLabel(host.self.view.topics, row.id)).join('\n')); },
    }), tool(moves, {
      name: 'archive_topic', description: 'Archive an existing topic. Post any necessary answer and clean up unneeded subagents and jobs first. Do not post afterward unless work must continue there: a post restores the topic.',
      parameters: Type.Object({ topic: existingTopic }, { additionalProperties: false }),
      execute: ({ topic }, api) => editTopic(api, topic, { type: 'archive' }),
    }), tool(moves, {
      name: 'rename_topic', description: 'Rename an existing topic without changing its archive state.',
      parameters: Type.Object({ topic: existingTopic, name: Type.String({ description: 'The new topic name.' }) }, { additionalProperties: false }),
      execute: ({ topic, name }, api) => editTopic(api, topic, { type: 'name', name }),
    })] : []),
    tool(moves, {
      name: 'list_agents',
      description: `List the agents you can message: your subagents, your peers, each ancestor and its peers in your own tree, and the root agents of the other agent panes of this session. Recorded peers with a session file also list after they end. which selects all (default), peers or subagents. Only the newest ${MAX_ENDED_AGENTS} ended agents in that selection are listed. The result gives the number of older ended agents not listed. An own subagent's row says whether it has reported on its last work and starts its last report; read_report gives the whole text. Bash jobs are in list_async_bash.`,
      promptSnippet: 'list_agents(which?) - discover the agents you can message, and your own subagents to stop with stop_agent',
      parameters: Type.Object({ which: Type.Optional(Type.Union([Type.Literal('all'), Type.Literal('peers'), Type.Literal('subagents')], { description: 'all (default), peers, or subagents (your own).' })) }, { additionalProperties: false }),
      async execute({ which = 'all' }) {
        const rows = (await discovery()).rows.filter(row => which === 'all' || row.relationship === (which === 'peers' ? 'peer' : 'own'));
        const order = new Map([...Object.keys(doc.peers), ...Object.keys(doc.children)].map((id, index) => [id, index]));
        const omitted = new Set(rows.filter(row => row.state === 'ended').sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0)).slice(0, -MAX_ENDED_AGENTS));
        const listed = rows.filter(row => !omitted.has(row)).map(toolRow), text = JSON.stringify(listed);
        return { output: [{ type: 'text', text }, ...(omitted.size ? [{ type: 'text' as const, text: `Older ended agents not listed: ${omitted.size}. They still resolve by name or ID.` }] : [])], details: JSON.parse(text) };
      },
    }),
    tool(moves, {
      name: 'read_report',
      description: 'The whole last report of one of your subagents, or all of its reports in order, as they reached you.',
      promptSnippet: 'read_report(agent, which?) - the whole report of one of your subagents',
      parameters: Type.Object({ agent: Type.String(address), which: Type.Optional(Type.Union([Type.Literal('last'), Type.Literal('all')], { description: 'last (default) or all of its reports, in order.' })) }, { additionalProperties: false }),
      async execute({ agent, which }) {
        const snapshot = await discovery();
        const resolved = resolveIn({ ...snapshot, all: snapshot.all.filter(a => a.relationship === 'own' && !a.self), elsewhere: [] }, normalizeAddress(agent));
        if ('error' in resolved) return reply(`could not read a report of ${agent}: ${resolved.error}`);
        const child = childBySession(resolved.agent.id);
        if (!child) return reply(`could not read a report of ${agent}: it is not a subagent of this session`);
        const told = reportsIn(await current().store.entries(await reportIds(child)));
        if (!told.length) return reply(`${child.name} has not reported`);
        if (which !== 'all') return reply(told.at(-1)?.text ?? '');
        return reply(told.map((r, i) => `--- report ${i + 1} of ${told.length}, ${new Date(r.at).toISOString()} ---\n${r.text}`).join('\n\n'));
      },
    }),
    tool(moves, {
      name: 'message_agent',
      description: 'Send text to an agent by name, session id, or unique id prefix. message (default) queues for any agent until its current turn ends; to an ended subagent of yours or a recorded peer it resumes that agent in its own session, with its history and its last model and thinking level, and the message is its next turn. A peer stays independent. steer joins the current turn of any agent in your scope. interrupt-and-steer aborts the current turn of any agent in your scope, then starts a new turn with the text.',
      promptSnippet: 'message_agent(to, message, mode?) - send a message to another agent in this session',
      parameters: Type.Object({
        to: Type.String({ description: `Who to message: an agent's exact name, session id, a unique id prefix of at least ${MIN_ID_PREFIX} characters, or an @-mention from the prompt such as @impl (session 9702ddd1). An agent of another pane that sent you a message is addressed as pane_N/<its whole session id>, from the header of its message.` }),
        message: Type.String({ description: 'The message text to deliver.' }),
        mode: Type.Optional(Type.Union([Type.Literal('message'), Type.Literal('steer'), Type.Literal('interrupt-and-steer')], { description: 'message queues until the turn ends, and resumes an ended subagent of yours or a recorded peer with its history (default). steer joins the current turn of any agent in your scope. interrupt-and-steer aborts its current turn, then starts a new turn with the text.' })),
      }, { additionalProperties: false }),
      async execute(params, api) {
        const refuse = (message: string, why: Failure = 'error', to = params.to): Result => reply(`could not message ${params.to}: ${message}`, { to, outcome: { ok: false, failure: why, message } satisfies AgentOutcome });
        if (!params.message) return refuse('the message is empty; nothing sent');
        if (!params.message.isWellFormed()) return refuse('the message is not valid UTF-8');
        if (Buffer.byteLength(params.message, 'utf8') > MAX_MESSAGE_BYTES) return refuse(`the message is over ${MAX_MESSAGE_BYTES} bytes`);
        const mode = params.mode ?? 'message', kind = mode === 'interrupt-and-steer' ? 'interrupt' as const : mode, id = stableId(ownSessionId, api.taskId);
        const sender: AgentRef = { name: nameOfAgent(host.self), session: ownSessionId, ...(pane ? { pane } : {}) };
        const explicit = /^(pane_\d+)\/([0-9A-Za-z_-]{8,64})$/.exec(params.to.replace(/^@/, ''));
        if (explicit?.[1] && explicit[2]) {
          const result = await sendIntent(explicit[1], kind, params.message, id, sendData({ to: explicit[2] })), sent = deliveryText(params.to, mode, result);
          return reply(sent.ok ? sent.text : `could not message ${params.to}: ${sent.text}`, { to: params.to, agent: { name: params.to, session: explicit[2], pane: explicit[1] } satisfies AgentRef, outcome: outcomeOf(sent, result) });
        }
        const chosen = await api.memo<string>('target', background), snapshot = await discovery();
        const resolved = resolveIn(snapshot, normalizeAddress(chosen ?? params.to));
        if ('error' in resolved) {
          if (resolved.failure === 'not_found' && await imported(normalizeAddress(params.to).wanted)) return refuse(OLD_AGENT, 'not_running');
          return refuse(snapshot.ok || resolved.failure !== 'not_found' ? resolved.error : 'could not read the layout', resolved.failure);
        }
        let target = resolved.agent;
        const name = agentName(target);
        if (target.self) return reply(`${name} is this agent`, { to: name, outcome: { ok: false, failure: 'error', message: `${name} is this agent` } satisfies AgentOutcome });
        await api.memo('target', target.id, background);
        const starting = await host.reach(target.id);
        if (starting && 'error' in starting) return refuse(starting.error, 'error', name);
        if (starting) { target = (await discovery()).all.find(({ id }) => id === resolved.agent.id) ?? target; }
        const child = childBySession(target.id), peer = peers().find(row => row.session === target.id);
        if (target.state === 'ended') {
          if (!child && !peer || mode !== 'message') return refuse(`${name} is no longer running`, 'not_running', name);
          if (child) {
            const resumed = await resumeChild(child, params.message, id, { api, replayed: chosen !== undefined });
            if ('error' in resumed) return refuse(resumed.error, 'error', name);
            if (!('running' in resumed)) return reply(`restarted ${name} (session ${child.session}); ${liveRunRule(SPAWN_RESULT_RULE)}`, { to: name, agent: { name, session: child.session } satisfies AgentRef, outcome: { ok: true } satisfies AgentOutcome });
            const live = (await discovery()).all.find(row => row.id === child.session);
            if (!live) return refuse(`${name} is no longer running`, 'not_running', name);
            target = live;
          } else if (peer) {
            const restarted = await restartPeer(peer, params.message, id);
            if ('error' in restarted) return refuse(restarted.error, 'error', name);
            if ('placement' in restarted) return reply(`restarted ${name} in pane ${restarted.placement.pane}; ${PEER_RESULT_RULE}`, { to: name, agent: { name, session: peer.session, pane: restarted.placement.pane } satisfies AgentRef, outcome: { ok: true } satisfies AgentOutcome });
            target = restarted.running;
          }
        }
        if (target.where.type === 'process') {
          const recipient = host.find(target.id);
          if (!recipient?.extension) return refuse(`${name} is no longer running`, 'not_running', name);
          if (child && await api.memo('work', background) === undefined) { await markWork(child.session); await api.memo('work', true, background); }
          await recipient.extension.receive({ kind, text: params.message, agent: sender, relation: relationOf(host.self, recipient), ...(host.runtime ? { runtime: host.runtime.name } : {}) }, id);
          return reply(`delivered to ${name}`, { to: name, agent: { name, session: target.id } satisfies AgentRef, outcome: { ok: true } satisfies AgentOutcome });
        }
        const result = await sendIntent(paneOf(target), kind, params.message, id, sendData({})), sent = deliveryText(name, mode, result, target.status === 'working', true);
        return reply(sent.ok ? sent.text : `could not message ${params.to}: ${sent.text}`, { to: name, agent: { name, session: target.id, pane: paneOf(target) } satisfies AgentRef, outcome: outcomeOf(sent, result) });
      },
    }),
    tool(moves, {
      name: 'spawn_agent',
      description: 'Start a subagent of this agent, in this process. Resume a saved session or fork a copy of it; fork alone copies this session. Returns the pi session id for later resume_from. Children report by notice and stay alive. A toplevel agent is a pane of its own: an independent peer with no report, notice, depth limit or descendant controls; fork is allowed, but an existing child cannot become a peer.',
      promptSnippet: 'spawn_agent(task, name, model?, cwd?, resume_from?, fork?, toplevel?, runtime?) - start, resume or copy a subagent; returns its pi session id; toplevel starts an independent peer in a pane of its own, not a child; runtime works in a configured runtime or an ad-hoc runtime of this session',
      promptGuidelines: [
        "A subagent's result arrives on its own as a notice when it finishes; never poll list_agents for it; list_agents lists the agent and stop_agent stops it.",
        "Trust but verify: a child's report says what it intended to do, not what it did - check the diff before relaying success.",
        NOT_THE_USER_RULE,
      ],
      parameters: Type.Object({
        ...(isRoot() ? { topic: Type.Optional(Type.String({ description: 'ID or name of the work topic. Work restores an archived topic. Required except with resume_from of your own recorded subagent, which keeps its topic.' })) } : {}),
        task: Type.String({ description: 'First task. State the files, changes and required result. Empty only when resuming without fork: starts no turn and owes no report.' }),
        name: Type.String({ description: "Agent name, 1 to 64 bytes, no control characters and no slash. Unique among this caller's children; for toplevel, unique among live agents in the session. Resume an ended child with its existing name. A recorded peer stays a peer when resumed." }),
        model: Type.Optional(Type.String({ description: 'Model as provider/model-id[:thinking]. Default: saved session’s last model and thinking level with resume_from, else caller’s current model and thinking level. A saved session with no model uses the caller’s. Required if neither has a model. Bare aliases are refused; see pi --list-models.' })),
        cwd: Type.Optional(Type.String({ description: "Existing working directory. Default: saved session's directory with resume_from, else caller's. Continue requires its recorded directory; fork can copy into another directory." })),
        resume_from: Type.Optional(Type.String({ description: 'Pi session id or unique prefix of at least eight characters. Continuing a live session is refused; fork copies it.' })),
        toplevel: Type.Optional(Type.Boolean({ description: 'Start an independent peer, with no parent, reports or notices. Depth does not apply. Fork is allowed; an existing child cannot become a peer.' })),
        fork: Type.Optional(Type.Boolean({ description: 'Copy resume_from, or this session when omitted. A copy requires a task. Defaults to false.' })),
        runtime: Type.Optional(Type.String({ description: "Run the agent's tools in a configured runtime or an ad-hoc runtime of this session by name. Its pi runs here, so resume_from and fork work; a runtime that runs pi itself refuses them. Omitted: the runtime of the caller." })),
      }, { additionalProperties: false }),
      execute: ({ topic, ...params }, api) => spawnAgent({ ...params, ...(isString(topic) ? { topic } : {}) }, api),
    }),
    tool(moves, {
      name: 'stop_agent',
      description: "Stop one agent in your scope: a subagent (with its own subagents), a peer, an ancestor or a pi the user started. A subagent of your process ends at once; another pane's agent is asked to shut down and then its pane is killed. force kills the pane of an agent that is not receiving messages and does not apply to a subagent. The result is the only signal: a subagent you stop sends no ending notice. Stopping an ancestor ends you with it.",
      promptSnippet: 'stop_agent(agent, force?) - end one agent in your scope',
      parameters: Type.Object({
        agent: Type.String({ description: `An address: session id, unique id prefix of at least ${MIN_ID_PREFIX} characters, name, or an @-mention such as @impl (session 9702ddd1).` }),
        force: Type.Optional(Type.Boolean({ description: 'For an agent that is not receiving messages, kill its pane without asking it first. Destructive and irreversible.' })),
      }, { additionalProperties: false }),
      async execute(params, api) {
        const resolved = resolveIn(await discovery(), normalizeAddress(params.agent));
        if ('error' in resolved) return failure(`${quote(params.agent)}: error: ${resolved.error}`);
        const target = resolved.agent, name = agentName(target);
        if (target.self) return failure(`refusing to stop ${name}: it is this agent`);
        const child = target.relationship === 'own' ? childBySession(target.id) : undefined;
        const reported = child ? child.owes ? '; it had not reported on its last work' : '; it had reported' : '';
        if (target.state === 'ended') {
          if (target.relationship === 'own' && target.where.type === 'process') host.records.changed(true);
          return reply(`${name} had already ended: ${target.ended ?? 'its pane is gone'}`);
        }
        if (target.where.type === 'process') {
          if (params.force) return failure(`${name} runs in this process: force applies to a pane`);
          const victim = host.scope().find(({ agent }) => agent.id === target.id)?.agent;
          if (!victim) return reply(`${name} had already ended`);
          const endsThis = (a: Agent | undefined): boolean => a !== undefined && (a === victim || endsThis(a.parent));
          if (endsThis(host.self)) {
            setImmediate(() => { void host.stop(victim); });
            return reply(`stopping ${name}; this agent ends with it`);
          }
          const still = await host.stop(victim);
          return reply([`stopped ${name}${reported}`, still].filter(Boolean).join('\n'));
        }
        if (!params.force && !target.canMessage) return failure(`${name} is not receiving messages; pass force to kill its pane`);
        let requestFailure = '';
        if (!params.force) {
          const request = await sendIntent(paneOf(target), 'stop', '', stableId(ownSessionId, api.taskId));
          if (request.state !== 'acked' && request.state !== 'refused') requestFailure = 'message' in request ? request.message : request.state;
        }
        const stopped = await apiCall(host.facts, 'POST', `/panes/${paneOf(target)}/stop`, { wait_ms: params.force ? 0 : STOP_WAIT_MS } satisfies Api['StopPane'], STOP_CALL_MS);
        if ('error' in stopped || stopped.status !== 200) {
          const why = apiError(stopped);
          return why.kind === 'not_found' ? reply(`${name} had already ended: its pane was removed`) : failure(`could not stop ${name}: ${why.message}`);
        }
        return reply(`stopped ${name}${reported}${requestFailure ? `; the stop request failed: ${requestFailure}` : ''}`);
      },
    }),
  ];

  type SpawnParams = { topic?: string; task: string; name: string; model?: string; cwd?: string; resume_from?: string; toplevel?: boolean; fork?: boolean; runtime?: string };
  type SpawnMemo = { session: string; cwd: string; model?: string; override: boolean; runtime?: { name: string; mode: 'routed' | 'inside' }; mode: SpawnPlan['mode']; toplevel: boolean; topic?: string; source?: { id: string; name?: string } };
  const spawnAgent = async (params: SpawnParams, api: ToolExecutionApi): Promise<Result> => {
    const { name } = params, refuse = (text: string): Result => reply(`could not spawn agent: ${text}`, { outcome: { ok: false, failure: 'error', message: text } satisfies AgentOutcome });
    if (!name) return refuse('name is required');
    const nameError = checkName(name);
    if (nameError) return refuse(nameError);
    const task = params.task.trim() ? params.task : '', taskId = stableId(ownSessionId, api.taskId, 'task');
    if (!task && (!params.resume_from || params.fork)) return refuse('task is required unless resuming without fork');
    const begun = await api.memo<SpawnMemo>('plan', background), plan = begun ?? await planSpawn(params, stableId(ownSessionId, api.taskId));
    if (isString(plan)) return refuse(plan);
    const taken = (): Result => refuse(`the name ${quote(name)} is already taken by ${plan.toplevel ? 'a live agent in this session' : "one of this session's agents; message it instead"}`);
    return locked(plan.session, async () => {
      const snapshot = await discovery(), livePane = snapshot.panes.find(p => p.sessionVar === plan.session && !p.dead), key = name.toLowerCase();
      if (!begun) {
        const live = livePane || snapshot.all.some(a => a.id === plan.session && a.state === 'running') && !failedChild(plan.session);
        if (plan.mode.kind === 'continue' && live) return refuse(`session ${plan.session} is live in this process or in a pane`);
        if (plan.mode.kind === 'continue' && !plan.toplevel && host.scope().some(({ agent, relationship }) => agent.id === plan.session && relationship !== 'own')) return refuse(`session ${plan.session} is an ancestor or a relative of this session`);
        const existing = plan.mode.kind === 'continue' ? childBySession(plan.session) : undefined;
        if (existing && (plan.toplevel || existing.name !== name)) return refuse('resume this child with its existing name and without toplevel');
        if (isRoot() && !params.topic && !existing) return refuse('topic is required, except with resume_from of your own recorded subagent\n' + allTopics(host.self.view.topics).map(row => topicLabel(host.self.view.topics, row.id)).join('\n'));
        const requested = params.topic ?? existing?.topic;
        try { if (isRoot() && requested !== undefined) plan.topic = await host.self.view.workTopic(await namedTopic(requested), 'resolve'); }
        catch (error) { return refuse(errorText(error)); }
        const used = plan.toplevel ? snapshot.all.some(a => a.state === 'running' && a.name.toLowerCase() === key)
          : !existing && (children().some(child => child.name.toLowerCase() === key) || snapshot.all.some(a => a.relationship === 'own' && a.name.toLowerCase() === key));
        if (used || nameClaims.has(key) || host.jobs.running(key)) return taken();
      }
      nameClaims.add(key);
      try {
        const forked = plan.mode.kind === 'copy' ? `, forked from session ${plan.source?.id ?? ownSessionId}` : '', inRuntime = plan.runtime?.name ?? host.facts.runtime;
        const topic = parseTopicId(plan.topic), common = { session: plan.session, name, fork: plan.mode.kind === 'copy', outcome: { ok: true } satisfies AgentOutcome };
        if (plan.toplevel) {
          if (!ko) return refuse('ko is not on PATH');
          if (!pane) return refuse('this session has no pane');
          if (!snapshot.me) return refuse('could not read the layout');
          if (Buffer.byteLength(JSON.stringify(taskVar(task, taskId)), 'utf8') > MAX_TASK_BYTES) return refuse(`the task does not fit the ${MAX_TASK_BYTES} byte limit of a pane variable`);
          const paned: PanePlan = { name: plan.mode.kind === 'continue' ? plan.source?.name : name, session: plan.session, ...(plan.model ? { model: plan.model } : {}), cwd: plan.cwd, ...(plan.runtime ? { runtime: plan.runtime } : {}), task, taskId, mode: plan.mode, koSession: snapshot.me.session };
          await api.memo('plan', plan, background);
          const made = livePane ? { placement: { pane: livePane.pane, window: livePane.window ?? '', session: livePane.session } } : await createPane(paned);
          if ('error' in made) return refuse(made.error);
          await recordPane(paned, made.placement);
          if (topic) await host.self.view.workStarted(topic);
          const { window, pane: childPane } = made.placement;
          return reply(`spawned ${name} (session ${plan.session}, window ${window}, pane ${childPane}${inRuntime ? `, in runtime ${inRuntime}` : ''})${forked}; session id is what resume_from takes later; ${PEER_RESULT_RULE}`,
            { ...common, agent: { name, session: plan.session, pane: childPane } satisfies AgentRef, window, pane: childPane });
        }
        await api.memo('plan', plan, background);
        const made = await startChild({ id: plan.session, name, cwd: plan.cwd, model: plan.model, override: plan.override, runtime: plan.runtime?.name, topic, mode: plan.mode }, task, taskId, { api, replayed: begun !== undefined });
        if ('error' in made) return refuse(made.error);
        return reply(`spawned ${name} (session ${plan.session}${inRuntime ? `, in runtime ${inRuntime}` : ''})${forked}; session id is what resume_from takes later; ${task ? liveRunRule(SPAWN_RESULT_RULE) : SPAWN_RESULT_RULE}`, { ...common, agent: { name, session: plan.session } satisfies AgentRef });
      } finally { nameClaims.delete(key); }
    });
  };

  const planSpawn = async (params: SpawnParams, fresh: string): Promise<SpawnMemo | string> => {
    const { models } = current(), modelError = params.model ? validateModelRows(params.model, (await models.getAvailable()).map(m => ({ provider: m.provider, model: m.id }))) : null;
    if (modelError) return modelError;
    let source: SavedSession | undefined;
    if (params.resume_from) {
      const wanted = params.resume_from, files = sessionFiles(), exact = files.filter(file => file.id === wanted);
      if (!exact.length && wanted.length < MIN_ID_PREFIX) return `session prefixes need at least ${MIN_ID_PREFIX} characters`;
      const matches = exact.length ? exact : files.filter(file => file.id.startsWith(wanted)), [file] = matches;
      if (await imported(wanted)) return OLD_AGENT;
      if (!file) return `unknown session ${quote(wanted)}`;
      if (matches.length > 1) return `${quote(wanted)} matches several sessions by id: ${matches.slice(0, 5).map(row => row.id).sort().join(', ')}`;
      const saved = readSaved(file.path);
      if ('error' in saved) return saved.error;
      source = saved;
    }
    const recorded = source && !params.fork ? peers().find(peer => peer.session === source.id) : undefined, toplevel = !!params.toplevel || !!recorded;
    const model = params.model ?? (source ? undefined : modelRef(current()));
    if (!model && !source) return 'caller has no model; specify model';
    const own = current().store.facts().file;
    const mode: SpawnPlan['mode'] = params.fork ? { kind: 'copy', file: source?.path ?? own } : source ? { kind: 'continue', file: source.path } : { kind: 'fresh' };
    const wantedRuntime = params.runtime ?? recorded?.runtime;
    let runtime: SpawnMemo['runtime'];
    if (wantedRuntime && host.facts.runtime) {
      if (wantedRuntime !== host.facts.runtime) return `this agent runs inside runtime ${host.facts.runtime}; its children run there too`;
    } else if (wantedRuntime) {
      if (!ko) return 'ko is not on PATH';
      const info = await fetchRuntime(host.facts, wantedRuntime);
      if ('error' in info) return info.error;
      runtime = { name: info.name, mode: info.koa === 'runtime' ? 'inside' : 'routed' };
      if (runtime.mode === 'inside' && !toplevel) return `runtime ${info.name} runs koa inside it: a subagent of this agent cannot go there; use toplevel: true`;
    } else if (host.refusal) return host.refusal;
    else if (host.runtime) runtime = { name: host.runtime.name, mode: 'routed' };
    if (runtime?.mode === 'inside' && (params.resume_from || params.fork)) return HOST_FILE;
    const cwd = resolve(host.self.cwd, params.cwd ?? source?.cwd ?? host.self.cwd);
    if (mode.kind === 'continue' && source && cwd !== resolve(source.cwd)) return `a continued session runs in its recorded directory ${source.cwd}; fork copies it into another`;
    if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return `cwd is not a directory: ${cwd}`;
    return { session: mode.kind === 'continue' && source ? source.id : fresh, cwd, ...(model ? { model } : {}), override: params.model !== undefined, ...(runtime ? { runtime } : {}), mode, toplevel, ...(source ? { source: { id: source.id, ...(source.name ? { name: source.name } : {}) } } : {}) };
  };

  const sink: AgentExtension = {
    submit,
    workTopic: async ref => host.self.view.workTopic(await namedTopic(ref), 'resolve'),
    workStarted: async topic => { await host.self.view.workStarted(topic); },
    movedTopic: async (command, chosen) => isRoot() ? host.self.view.jobTopic(command, chosen) : undefined,
    fileJob: async (job, topic) => { await host.self.view.fileJob(job, topic); },
    nameTaken: name => nameClaims.has(name.toLowerCase()) || children().some(child => child.name.toLowerCase() === name.toLowerCase()),
    jobEnded: () => { void reportIfPending(); },
    async completionContext(signal) {
      if (!session || closed || signal.aborted || host.refusal) return { type: 'unavailable' };
      return host.runtime ? { type: 'runtime', name: host.runtime.name, cwd: host.runtime.cwd } : { type: 'host', cwd: host.self.cwd };
    },
    receive,
    scope: async (maxAgeMs, ended = false) => { const { ok, rows } = await discovery(maxAgeMs, !ended); return { ok, rows }; },
    paneScopeLive: () => paneScopeLive,
    markWork,
    childState: child => { const row = doc.children[child]; return row && { owes: row.owes, report: row.report, work: works.get(child) ?? 0 }; },
    childTopic, owedWork, settling, unanswered,
    receiveReport,
    markEnded: (child, cause) => change(editChild(child, row => { row.ended = cause; if (cause === 'koa restarted') row.quit = true; })),
  };

  return {
    extension: { name: 'koa', tools: dashboard ? [...tools, ...dashboard.tools] : tools, hooks: [hook(GenerationTask, {
      async beforeRequest({ messages }, _api, context) { requested = !context.abortSignal?.aborted; return { messages: await label(messages) }; },
      async onRunEnd(end, api, context) {
        if (closed) return;
        requested = false; ends++;
        try {
          if (isRoot()) { await remind(end); return; }
          const work = host.self.parent?.extension?.childState(ownSessionId)?.work ?? 0;
          const live = session && conversation && await session.harness.snapshot(LiveDoc, conversation.id, background);
          if (goesOn(end, live)) { ending = undefined; return; }
          const value: Ending = end.kind === 'answered' ? { type: 'answer', entry: end.answer, text: answerText(await api.entry(end.answer, context)) } : failureEnding(end, live);
          ending = { value, work };
          await reportIfPending();
        } catch (error) { failed(error); }
        finally { ends--; host.delivered(); }
      },
    })] },
    sink,
    get guidelines() {
      return [NEVER_SLEEP_RULE, ...(isRoot() ? [TOPICS_RULE, ...(host.self.view?.shared ? [PEOPLE_RULE] : [])] : []), ...(host.pathEditor ? [PATH_LINK_RULE] : []), ...(host.facts.insideKo && !host.routed ? [KO_SKILL_RULE] : []), ...(isRoot() ? [] : [SUBAGENT_INSTRUCTION])];
    },
    doc: () => doc,
    async attach(next) {
      session = next; ownSessionId = next.store.facts().id; conversation = await conversationOf(next);
      doc = structuredClone(await next.harness.snapshot(Agents, conversation.id, background)) ?? { children: {}, peers: {} };
      ko = host.facts.insideKo ? host.facts.ko : null; pane = host.facts.pane;
      recordsPeers = isRoot() && !host.facts.runtime;
      next.subscribe(event => {
        if (event.type === 'entry' && isWorkEntry(event.entry)) void host.self.parent?.extension?.markWork(ownSessionId).catch(failed);
        if (event.type === 'session_info_changed' && isRoot()) void writeVars([[VAR_NAME, event.name ?? '']]).catch(failed);
      });
    },
    async started() {
      active = isRoot() && !!(ko && pane);
      if (!active) return;
      host.exit = unsetVarsSync;
      await writeVars([[VAR_SESSION, ownSessionId], [VAR_NAME, nameOfAgent(host.self)], ...runtimeVars()]);
      if (closed) return;
      startPeerClient();
      await deliverTask();
    },
    async placed() { if (active) await writeVars(runtimeVars()); },
    resumed,
    async close(reason) {
      if (closed) return;
      closed = true;
      stopPeerClient();
      pendingPeers.clear();
      await Promise.all([reporting, dashboard?.close()]);
      await stopVars();
      if (active && reason !== 'reload') await unsetVars();
      host.exit = undefined;
    },
  };
}
