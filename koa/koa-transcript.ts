import { messageTopic, postMessage, resolveTopicRef, resolveTopic, pairedBashTopic, watchTopics, messageKey, type MessageKey, type TopicChange, type Topics } from './koa-topics.ts';
import { refuse } from './koa-program.ts';
import { createStage } from './row-stage.ts';
import { parseTopicId, parseRootSelection, type RootSelection, type TopicId } from './records.ts';
import { countedMessage, finalItemRef, firstRunPart, isInput, isInputForm, liveSource, openWork, runParts, terminalStop } from './runs.ts';
import { digest, extendWork, work } from './koa-run-feed.ts';
import { historyFacts, newHistory, type HistoryMetrics } from './koa-history.ts';

import { later } from "./koa-timer.ts";
import { fileBlob } from "./koa-file.ts";
import { createHash } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { imageInfo, imageExtensions } from "./koa-image.ts";
import { pathArg, through, type Annotation } from "./koa-records.ts";
import { isAgentFailure } from "./records.ts";
import { decodePrompt } from "./prompt.ts";
import type { Text, Block, Item, Assistant, WireItem, FullItem, Work, Digest, Ref, State, PageRecord, ImageRef, Attachment, AgentCall, NotifyLevel, CommandResult, BashResult, FeedCursor, RowCursor, RowScope, RowWorkScope, MovedTurn } from "./koa-records.ts";
import { send, follow, expire, closeFeeds, broadcastRecord, type Subscriber } from "./koa-feed.ts";
import { agentRef, agentDetails } from './koa-delivery.ts';
import type { AgentRef, JobPlace, AgentOutcome, JobRef, JobEnd, NoticeDetails, StreamDetails } from "./records.ts";
import { mintId, contentText, utf8Prefix, isRecord, errorText, cleanLine, type Content } from "./text.ts";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

function decodeAnnotation(entry: SessionEntry): { at: number; reply: { at: number; block: number; length: number }; annotations: unknown[] } | undefined {
  if (entry.type !== 'custom' || entry.customType !== 'reply-annotations' || !isRecord(entry.data)) return;
  const { reply, annotations } = entry.data, at = Date.parse(entry.timestamp);
  if (!Number.isFinite(at) || !isRecord(reply) || typeof reply.at !== 'number' || !Number.isFinite(reply.at) || typeof reply.block !== 'number' || !Number.isSafeInteger(reply.block) || reply.block < 0 || typeof reply.length !== 'number' || !Number.isSafeInteger(reply.length) || reply.length < 0 || !Array.isArray(annotations)) return;
  return { at, reply: { at: reply.at, block: reply.block, length: reply.length }, annotations };
}

const MAX_WEBVIEW_WINDOW_MESSAGES = 100;
const MAX_WEBVIEW_ARGS_BYTES = 4 * 1024;
const MAX_WEBVIEW_RESULT_BYTES = 16 * 1024;

const sameText = (a: Text | undefined, b: Text | undefined): boolean => a?.text === b?.text && a?.cut === b?.cut;
const sameTiming = (a: Block, b: Block): boolean => a.started === b.started && a.ended === b.ended;

export function appendBashOutput(output: Text, delta: string): Text {
  const bytes = Buffer.from(output.text + delta);
  let start = Math.max(0, bytes.length - MAX_WEBVIEW_RESULT_BYTES);
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  return { text: bytes.toString('utf8', start), cut: output.cut + start };
}

export function bashResult(value: { output: string; exitCode?: number; cancelled: boolean; truncated: boolean; fullOutputPath?: string }): BashResult {
  return { output: cap(value.output, MAX_WEBVIEW_RESULT_BYTES), cancelled: value.cancelled, truncated: value.truncated, ...(value.exitCode === undefined ? {} : { exit: value.exitCode }), ...(value.fullOutputPath === undefined ? {} : { fullOutputPath: value.fullOutputPath }) };
}

function cap(text: string, limit: number): Text {
  const bytes = Buffer.byteLength(text);
  const prefix = utf8Prefix(text, limit);
  return { text: prefix, cut: bytes - Buffer.byteLength(prefix) };
}

function jobRef(value: unknown): JobRef | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id || typeof value.name !== 'string' || typeof value.log !== 'string' || typeof value.service !== 'boolean') return;
  const where = value.place;
  const place: JobPlace | undefined = !isRecord(where) ? undefined : where.type === 'runtime' && typeof where.name === 'string' ? { type: 'runtime', name: where.name } : where.type === 'remote' && typeof where.host === 'string' ? { type: 'remote', host: where.host } : where.type === 'mac' || where.type === 'machine' ? { type: where.type } : undefined;
  if (typeof value.command !== 'string' || typeof value.startedAt !== 'number' || !Number.isFinite(value.startedAt) || !place) return;
  return { id: value.id, name: value.name, log: value.log, service: value.service, command: value.command, startedAt: value.startedAt, place };
}
function outcome(value: unknown): AgentOutcome | undefined {
  if (!isRecord(value)) return;
  if (value.ok === true) return { ok: true };
  if (value.ok === false && typeof value.message === 'string' && isAgentFailure(value.failure)) return { ok: false, failure: value.failure, message: cap(value.message, MAX_WEBVIEW_RESULT_BYTES).text };
}
function jobEnd(value: unknown): JobEnd | undefined {
  if (!isRecord(value)) return;
  switch (value.type) {
    case 'exit': return typeof value.code === 'number' && Number.isInteger(value.code) ? { type: 'exit', code: value.code } : undefined;
    case 'signal': return typeof value.signal === 'string' ? { type: 'signal', signal: value.signal } : undefined;
    case 'failed': return typeof value.message === 'string' ? { type: 'failed', message: cap(value.message, MAX_WEBVIEW_RESULT_BYTES).text } : undefined;
    case 'stopped': return { type: 'stopped' };
    case 'timeout': return typeof value.seconds === 'number' && Number.isFinite(value.seconds) && value.seconds >= 0 ? { type: 'timeout', seconds: value.seconds } : undefined;
    default: return;
  }
}
function noticeDetails(value: unknown): Extract<NoticeDetails, { kind: 'job' }> | undefined {
  if (!isRecord(value)) return;
  const job = jobRef(value.job), end = isRecord(value.job) ? jobEnd(value.job.end) : undefined;
  return value.kind === 'job' && job && end && typeof value.tail === 'string' ? { kind: 'job', job: { ...job, end }, tail: value.tail } : undefined;
}
function streamDetails(value: unknown): StreamDetails | undefined {
  if (!isRecord(value)) return;
  const job = jobRef(value.job);
  return job && typeof value.batch === 'string' && typeof value.omitted === 'number' && Number.isSafeInteger(value.omitted) && value.omitted >= 0 && typeof value.cut === 'boolean' ? { job, batch: value.batch, omitted: value.omitted, cut: value.cut } : undefined;
}
function sameJob(a: JobRef | undefined, b: JobRef | undefined): boolean {
  return a === b || !!a && !!b && a.id === b.id && a.name === b.name && a.service === b.service && a.log === b.log && a.command === b.command && a.startedAt === b.startedAt;
}

function agentCall(name: string, value: unknown): AgentCall | undefined {
  if (!isRecord(value)) return;
  if (name === 'spawn_agent' && typeof value.name === 'string') return { direction: 'out', to: { name: value.name }, text: cap(typeof value.task === 'string' ? value.task : '', MAX_WEBVIEW_RESULT_BYTES), call: { tool: 'spawn', fork: value.fork === true, ...(typeof value.model === 'string' ? { model: value.model } : {}), ...(typeof value.runtime === 'string' ? { runtime: value.runtime } : {}) } };
  if (name !== 'message_agent' || typeof value.to !== 'string' || typeof value.message !== 'string') return;
  const mode = value.mode ?? 'message';
  if (mode !== 'message' && mode !== 'steer' && mode !== 'interrupt-and-steer') return;
  return { direction: 'out', to: { name: value.to.replace(/^@/, '') }, text: cap(value.message, MAX_WEBVIEW_RESULT_BYTES), call: { tool: 'message', mode } };
}
function sameAgent(a: AgentCall | undefined, b: AgentCall | undefined): boolean {
  return a === b || !!a && !!b && a.to.name === b.to.name && a.to.session === b.to.session && a.to.pane === b.to.pane && sameText(a.text, b.text)
    && (a.call.tool === 'spawn' && b.call.tool === 'spawn' ? a.call.model === b.call.model && a.call.fork === b.call.fork && a.call.runtime === b.call.runtime : a.call.tool === 'message' && b.call.tool === 'message' && a.call.mode === b.call.mode)
    && (a.outcome === b.outcome || !!a.outcome && !!b.outcome && a.outcome.ok === b.outcome.ok && (a.outcome.ok || !b.outcome.ok && a.outcome.failure === b.outcome.failure && a.outcome.message === b.outcome.message));
}

const samePeer = (a: AgentRef, b: AgentRef) => a.session && b.session ? a.session === b.session : !(a.pane && b.pane && a.pane !== b.pane) && a.name === b.name;

const assistantText = (item: Assistant) => item.blocks.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');

function notRun(item: Assistant): void {
  for (const block of item.blocks) if (block.type === "tool" && block.state.type === "pending") block.state = { type: "not_run" };
}

export function transcript({ dir, flushMs, metrics = false, verifyRows = false, sessionEntryToContextMessages, topics, topicSeenAt, activityChanged, turnChanged, unreadChanged, historyMetrics }: { dir: string; flushMs: number; metrics?: boolean; verifyRows?: boolean; sessionEntryToContextMessages: typeof import('@earendil-works/pi-coding-agent').sessionEntryToContextMessages; topics?: () => Topics; topicSeenAt?: (topic: TopicId) => number | undefined; activityChanged?: () => void; turnChanged?: () => void; unreadChanged?: () => void; historyMetrics?: HistoryMetrics }) {
  const bashRows: number[] = [], bashCorrections = new Set<number>();
  let bound = topics?.();
  const userIndices = new Map<number, number>(), deliveryIndices = new Map<number, number>();
  const itemTopic = (item: Item): TopicId | undefined => {
    if (!bound) return undefined;
    switch (item.kind) {
      case 'user': return messageTopic(bound, { type: 'user', at: item.at, index: item.index });
      case 'assistant': { const post = item.post && tools.get(item.post.call)?.block.post; return item.post ? postMessage(bound, item.post.call)?.topic ?? (post?.type === 'topic' ? resolveTopic(bound, post.topic) : undefined) : undefined; }
      case 'agent': return item.topic ? resolveTopic(bound, item.topic) : messageTopic(bound, { type: 'delivery', at: item.at, index: item.index });
      case 'job': case 'notice': case 'bash': case 'notify': case 'command': return item.topic ? resolveTopic(bound, item.topic) : undefined;
      default: return undefined;
    }
  };
  const movableDelivery = (item: Extract<Item, { kind: 'agent' }>) => !item.topic && isInputForm(item.inbound.form);
  const wireItem = (item: Item): FullItem => {
    const topic = itemTopic(item), owner = topic ? { topic } : {}, fold = bound;
    switch (item.kind) {
      case 'assistant': {
        const { lifecycle, ...wire } = item;
        return { ...wire, ...owner, blocks: wire.blocks.map(block => block.type === 'tool' ? { ...block, ...(block.post?.type === 'topic' && fold ? { post: { type: 'topic' as const, topic: resolveTopic(fold, block.post.topic) } } : {}) } : block) };
      }
      case 'job': {
        const { topic, ...wire } = item;
        return { ...wire, ...owner };
      }
      case 'user': { const { index, ...wire } = item; return { ...wire, ...owner }; }
      case 'agent': { const { index, topic, ...wire } = item; return { ...wire, ...owner, ...(messageAt(item.seq)?.type === 'delivery' && { movable: true as const }) }; }
      case 'notice': { const { topic, ...wire } = item; return { ...wire, ...owner }; }
      case 'bash': {
        const { topic, ...wire } = item;
        return { ...wire, ...owner };
      }
      case 'notify': case 'command': { const { topic, ...wire } = item; return { ...wire, ...owner }; }
      default: return item;
    }
  };
  const imageDir = join(dir, "images");
  mkdirSync(imageDir, { recursive: true, mode: 0o700 });
  const images = new Map<string, { ref: ImageRef; path: string; digest: string }>();
  const saveImages = (prefix: string, content: Content, previous: ImageRef[] = []): ImageRef[] => {
    const refs: ImageRef[] = [];
    if (typeof content !== "string") for (const block of content) {
      if (block.type !== "image") continue;
      const bytes = Buffer.from(block.data, "base64"), id = prefix + "." + refs.length;
      const digest = createHash("sha1").update(bytes).digest("hex");
      const old = images.get(id);
      if (old?.digest === digest) { refs.push(old.ref); continue; }
      const path = join(imageDir, id);
      writeFileSync(path + ".tmp", bytes, { mode: 0o600 }); renameSync(path + ".tmp", path);
      const ref: ImageRef = { id, revision: old ? old.ref.revision + 1 : 0, bytes: bytes.length, ...(imageInfo(bytes) ?? { mimeType: "application/octet-stream" }) };
      images.set(id, { ref, path, digest }); refs.push(ref);
    }
    for (const ref of previous.slice(refs.length)) { const saved = images.get(ref.id); if (saved) rmSync(saved.path, { force: true }); images.delete(ref.id); }
    return refs;
  };
  const counters = metrics ? { flushes: 0, bytes: 0, highWater: 0, opens: 0, resets: 0, cursors: 0, caps: 0 } : undefined;
  let currentState: Extract<PageRecord, { type: "state" }> | undefined;
  let epoch = mintId();
  let items: Item[] = [];
  let session: { type: 'unbound' } | { type: 'bound'; id: string | undefined } = { type: 'unbound' };
  let assistant: number | undefined, idle = true;
  const subscribers = new Set<Subscriber>(), rowSubscribers = new Set<Subscriber>();
  let stage: ReturnType<typeof createStage> | undefined, installed = 0, lastRowVersion = -1;
  type RowTiming = { max: number; count: number; samples: { ms: number; scopes: number }[]; maxScopes: ReturnType<typeof createStage>['scopeTimes'] };
  const rowTimes: { unchanged: RowTiming; changed: RowTiming } | undefined = metrics ? {
    unchanged: { max: 0, count: 0, samples: [], maxScopes: [] }, changed: { max: 0, count: 0, samples: [], maxScopes: [] },
  } : undefined;
  let rowApplyMs = 0;
  const rowMoves = metrics ? { corrected: 0, reopened: 0 } : undefined;
  const tools = new Map<string, { item: Assistant; block: Extract<Block, { type: "tool" }> }>();
  const posts = new Map<string, Assistant>();
  const postStarts = new Map<string, number>();
  const completedCalls = new Set<string>();
  let history = bound && newHistory(bound, historyMetrics), rebuilding = false;
  const turnTopicIds = (from?: number) => history?.turnTopics(from) ?? [];
  let publishedTurnTopics: readonly TopicId[] = [];
  const notifyTurnTopics = () => {
    if (!turnChanged) return;
    const topics = turnTopicIds();
    if (publishedTurnTopics.length === topics.length && topics.every((topic, index) => topic === publishedTurnTopics[index])) return;
    publishedTurnTopics = [...topics];
    turnChanged();
  };
  const activityBefore = new Map<TopicId, number | undefined>();
  const inputs = new Map<string, number>();
  const rowKey = (seq: number): (MessageKey & { at: number }) | undefined => {
    const item = items[seq];
    if (item?.kind === 'user') return { type: 'user', at: item.at, index: item.index };
    if (item?.kind === 'agent' && movableDelivery(item)) return { type: 'delivery', at: item.at, index: item.index };
    if (item?.kind === 'assistant' && item.post) return { type: 'post', at: item.at, call: item.post.call };
  };
  const messageAt = (seq: number) => {
    const key = rowKey(seq);
    if (key?.type === 'delivery' && !itemTopic(items[seq])) return;
    return key;
  };
  const topicActivity = () => new Map(history?.maxima);
  const classify = (seq: number) => {
    if (!bound) throw Error('Root history has no topic fold');
    const item = items[seq];
    const key = rowKey(seq);
    if (key && key.type !== 'post') inputs.set(messageKey(key), seq);
    const transient = item.kind === 'assistant' && !!item.post && !postMessage(bound, item.post.call);
    return historyFacts(item, itemTopic(item), transient);
  };
  let unreadDirty = true, unreadRecord: Extract<PageRecord, { type: 'unread' }> | undefined;
  const unreadRecords = () => unreadRecord ? [JSON.stringify(unreadRecord)] : [];
  const foldChanged = (changes: readonly TopicChange[]) => {
    if (changes.some(change => change.type === 'merge' || change.type === 'message' && change.key.type === 'post')) unreadDirty = true;
    for (const change of changes) if (change.type === 'merge') {
      for (const seq of history?.topicRows(change.source) ?? []) {
        if (ranges.get(head(seq))?.kind === 'work') dirty.add(seq);
      }
    }
    history?.foldChanged(changes, key => key.type === 'post' ? posts.get(key.call)?.seq : inputs.get(messageKey(key)), classify, activityBefore);
    let corrected = false;
    for (const change of changes) if (change.type === 'bash' && bound) {
      const seq = bashRows[change.index], item = items[seq], owner = pairedBashTopic(bound, change.index);
      if (item?.kind === 'bash' && owner) {
        item.topic = owner.topic; item.sendId = owner.sendId;
        bashCorrections.add(seq); publish(item); corrected = true;
      }
    }
    refreshThreads();
    if (corrected) flush(); else notifyTurnTopics();
  };
  if (bound) watchTopics(bound, foldChanged);
  let replayCalls: Set<string> | undefined;
  const dirty = new Set<number>(), ordinal = new Map<number, number>();
  const ranges = new Map<number, Work | Digest>(), heads = new Map<number, number>();
  let heldWork = new Set<number>();
  const blocked = new Set<number>();
  let publishedTurn: number | undefined;
  const activeShapes = new Map<number, string>();
  const head = (seq: number) => heads.get(seq) ?? seq;
  const published = (seqs: Iterable<number>): WireItem[] => [...new Set([...seqs].map(head))].sort((a, b) => a - b)
    .map(seq => ranges.get(seq) ?? wireItem(items[seq]));
  const seal = (changed: ReadonlySet<number>, turn: State['turn'], rebuild = false) => {
    if (!rebuild && changed.size === 0 && publishedTurn === turn?.from) return { emitted: new Set<number>(), split: false };
    let structureChanged = rebuild || publishedTurn !== turn?.from;
    publishedTurn = turn?.from;
    if (structureChanged) activeShapes.clear();
    const shape = (item: Item) => [item.kind === 'assistant' && item.post && !item.final ? 'pending-post' : '', ...runParts(item).map(part =>
      part.kind === 'boundary' ? 'boundary' : part.kind + (liveSource(item, part.source) ? ':live' : ''))].join('|');
    if (turn && !structureChanged) for (const seq of changed) if (seq >= turn.from) {
      const next = shape(items[seq]);
      if (activeShapes.get(seq) !== next) { structureChanged = true; activeShapes.set(seq, next); }
    }
    let held = heldWork;
    if (structureChanged) {
      const active = turn ? items.slice(turn.from) : [];
      held = turn ? new Set(openWork(active, turn.from).steps.map(source => source.seq)) : new Set();
      for (const item of active) {
        if (!activeShapes.has(item.seq)) activeShapes.set(item.seq, shape(item));
        if (item.kind !== 'assistant' || !item.post || item.final) continue;
        for (let seq = item.seq - 1; seq >= (turn?.from ?? 0); seq--) {
          if (firstRunPart(items[seq])?.kind === 'boundary') break;
          held.add(seq);
        }
      }
    }
    const refresh = new Set([...changed, ...blocked, ...[...heldWork].filter(seq => !held.has(seq))].map(head));
    const emitted = new Set<number>();
    blocked.clear();
    heldWork = held;
    let split = false;
    const resolve = (topic: TopicId) => bound ? resolveTopic(bound, topic) : topic;
    const compact = (seq: number): Work | Digest | undefined => {
      const item = items[seq];
      if (!item || !item.final || held.has(seq)) return;
      if (item.kind === 'summary') return digest(item);
      const id = ordinal.get(seq);
      if (id !== undefined && (item.kind === 'assistant' || item.kind === 'agent' && !(bound && movableDelivery(item)) || item.kind === 'job'))
        return work({ ...item, topic: itemTopic(item) }, id, resolve);
    };
    pendingRanges: for (const seq of [...refresh].sort((a, b) => a - b)) {
      if (head(seq) !== seq) continue;
      const candidate = compact(seq);
      if (!candidate) continue;
      let first = seq, last = seq, result = candidate;
      if (candidate.kind === 'work') {
        const owner = history?.owner(seq), row = items[seq];
        const topic = row.kind === 'agent' || row.kind === 'job' ? row.topic : undefined;
        const compatible = (other: number) => {
          const item = items[other], original = item?.kind === 'agent' || item?.kind === 'job' ? item.topic : undefined;
          return original === topic && (!history || owner !== undefined && owner === history.owner(other));
        };
        const hasError = (seq: number) => { const item = items[seq]; return item?.kind === 'assistant' && !!item.error; };
        const pending = (seq: number) => { const item = items[seq]; return item?.kind === 'assistant' && !item.post && !item.final && !item.error; };
        if (candidate.role !== 'mixed' && candidate.role !== 'input' && candidate.role !== 'start' && pending(seq - 1) && compatible(seq - 1)) { blocked.add(seq); continue; }
        const previous = ranges.get(head(seq - 1));
        const joined = previous?.kind === 'work' && !hasError(previous.through) && compatible(previous.seq) ? extendWork(previous, candidate) : undefined;
        let stretch = joined ?? candidate;
        first = stretch.seq;
        for (let next = seq + 1; next < items.length && !hasError(next - 1) && compatible(next); next++) {
          if (stretch.role === 'work' && pending(next)) { blocked.add(seq); continue pendingRanges; }
          const part = compact(next);
          const joined = part?.kind === 'work' ? extendWork(stretch, part) : undefined;
          if (!joined) break;
          stretch = joined;
        }
        result = stretch; last = stretch.through;
      }
      const old = ranges.get(first);
      if (old?.kind === 'work' && old.through > last) { split = true; continue; }
      if (!rebuild) items[first].revision++;
      result = { ...result, revision: items[first].revision };
      for (let member = seq; member <= last; member++) {
        if (member !== first) { heads.set(member, first); ranges.delete(member); emitted.delete(member); }
        sent.delete(member);
      }
      ranges.set(first, result);
      emitted.add(first);
    }
    return { emitted, split };
  };
  const sent = new Map<number, Assistant & { topic?: TopicId }>();
  const pending = new Map<number, { message: Extract<AgentMessage, { role: "assistant" }>; phase: "update" | "end" }>();
  const pendingTimes: { seq: number; index: number; edge: 'started' | 'ended'; at: number }[] = [];
  const savedPeerCalls = new Set<string>();
  const pendingTools = new Map<string, { type: "running"; content: Content } | { type: "done"; content: Content; error: boolean; at?: number; durationMs?: number; structuredContent?: unknown; details?: unknown }>();
  let flushTimer: NodeJS.Timeout | null = null;
  const body = (req: Subscriber, text: string | string[], mode: "live" | "reset" | "end"): void => send(req, text, mode, counters);
  const applyRowsInput = (record: Parameters<ReturnType<typeof createStage>['apply']>[0]) => {
    if (!stage) return;
    const start = rowTimes && performance.now();
    const under = record.type === 'item' && record.item.kind !== 'retopic' && through(record.item) < stage.floor ? record.item.seq
      : record.type === 'patch' && record.seq < stage.floor ? record.seq : undefined;
    if (under !== undefined) {
      const membership = history?.membership(under) ?? 'wide';
      for (const scope of stage.scopes()) if (membership === 'wide' || membership !== 'none' && (scope.type === 'agent' || membership.includes(scope.topic))) stage.reopen(scope);
    }
    stage.apply(record);
    if (start !== undefined) rowApplyMs += performance.now() - start;
  };
  const broadcast = (record: PageRecord): void => {
    const json = subscribers.size || rowSubscribers.size && record.type !== 'item' && record.type !== 'patch' ? JSON.stringify(record) : undefined;
    if (json !== undefined && subscribers.size) broadcastRecord(subscribers, json, counters);
    switch (record.type) {
      case 'item': case 'patch': applyRowsInput(record); break;
      case 'unread': case 'state':
        applyRowsInput(record);
        if (json !== undefined && rowSubscribers.size) broadcastRecord(rowSubscribers, json, counters);
        break;
      case 'flush': if (json !== undefined && rowSubscribers.size) broadcastRecord(rowSubscribers, json, counters); break;
      default: break;
    }
  };
  const flushRecord = (bytes: number, id: number): Extract<PageRecord, { type: "flush" }> => ({ type: "flush", id, t: Date.now(), bytes });
  const window = (before: number, selection?: RootSelection) => {
    before = head(before);
    if (history && selection) {
      const { rows, from, more } = history.window(before, selection, MAX_WEBVIEW_WINDOW_MESSAGES);
      return { items: published(rows), from: head(from), more };
    }
    const end = Math.min(before, items.length);
    let start = end, messages = 0;
    while (start > 0 && messages < MAX_WEBVIEW_WINDOW_MESSAGES) { start--; if (countedMessage(items[start])) messages++; }
    while (start > 0 && firstRunPart(items[start])?.kind !== 'boundary') start--;
    for (let row = items[start]; start > 0 && start < end && row && !(history ? history.messageBoundary(start) : isInput(row)); row = items[start]) start--;
    start = head(start);
    return { items: published(items.slice(start, end).map(item => item.seq)), more: start > 0, from: start < end ? start : before };
  };
  function* storedPosts() {
    if (bound) for (const [call, item] of posts) {
      const stored = postMessage(bound, call);
      if (stored) yield { item, ...stored };
    }
  }
  const updateUnread = (notify: boolean) => {
    if (!topicSeenAt || !unreadDirty) return;
    unreadDirty = false;
    const topics = new Map<TopicId, Extract<PageRecord, { type: 'unread' }>['topics'][number]>();
    for (const { item, topic, at } of storedPosts()) {
      if (!countedMessage(item)) continue;
      const row = topics.get(topic), seen = row?.at ?? topicSeenAt(topic);
      if (seen === undefined || at <= seen) continue;
      if (row) { row.count++; row.first = Math.min(row.first, item.seq); }
      else topics.set(topic, { topic, at: seen, count: 1, first: item.seq });
    }
    const record = { type: 'unread', epoch, topics: [...topics.values()] } satisfies PageRecord;
    if (unreadRecord?.epoch === epoch && unreadRecord.topics.length === topics.size && unreadRecord.topics.every(row => {
      const current = topics.get(row.topic);
      return current?.at === row.at && current.count === row.count && current.first === row.first;
    })) return;
    unreadRecord = record;
    if (notify) broadcast(record);
    refreshThreads();
    unreadChanged?.();
  };
  const snapshot = () => ({ type: 'reset' as const, epoch, ...window(items.length) });
  const reset = (record = snapshot()): string[] => {
    const { items, more } = record;
    return [...unreadRecords(), JSON.stringify({ type: 'reset', epoch, items, more })];
  };
  const inboxItems = (before: number) => history ? published(history.inbox(head(before), new Map(unreadRecord?.topics.map(row => [row.topic, row])))) : [];
  const refreshThreads = () => { if (stage && history) stage.threads(inboxItems(stage.floor)); };
  const emitRows = (sendChanges = true, moved?: MovedTurn) => {
    if (!stage) return;
    const rootHistory = history, active = stage;
    const filing = rootHistory && (() => rootHistory.filing(active.seqs()));
    const past = (scope: RowScope, before: number) => {
      const seq = scope.type === 'topic' ? rootHistory?.lastVisible(scope.topic, before) : items[Math.min(before, items.length) - 1]?.seq;
      return seq === undefined ? undefined : head(seq);
    };
    const start = rowTimes && performance.now(), records = active.flush(filing, past, { moved });
    let scopes = active.projectedScopes, verification = active.verifyMs, scopeTimes = active.scopeTimes;
    const publish = (batch: typeof records) => {
      if (sendChanges && rowSubscribers.size) for (const record of batch) broadcastRecord(rowSubscribers, JSON.stringify(record), counters);
    };
    publish(records);
    if (stage === active && active.size > 2 * installed) {
      const updates = active.rewindow(window(items.length), filing, rootHistory && inboxItems, past);
      installed = active.size;
      scopes += active.projectedScopes; verification += active.verifyMs;
      if (rowTimes) scopeTimes = [...scopeTimes, ...active.scopeTimes];
      publish(updates);
      records.push(...updates);
    }
    if (rowTimes && start !== undefined) {
      const ms = performance.now() - start + rowApplyMs - verification;
      rowApplyMs = 0;
      const bucket = records.some(record => record.type === 'text' || record.type === 'rows' && (record.changes.length || record.scopes.length))
        ? rowTimes.changed : rowTimes.unchanged;
      if (ms > bucket.max) { bucket.max = ms; bucket.maxScopes = scopeTimes; }
      bucket.samples[bucket.count++ % 512] = { ms, scopes };
    }
  };
  const installRows = (record: ReturnType<typeof snapshot>) => {
    if (!stage) return;
    if (unreadRecord) applyRowsInput(unreadRecord);
    applyRowsInput(record);
    installed = stage.size;
    refreshThreads();
    emitRows(false);
  };
  const resetSubscribers = () => {
    const record = snapshot(), json = reset(record);
    for (const req of subscribers) body(req, json, 'reset');
    if (!stage) return;
    installRows(record);
    const rows = [...unreadRecords(), JSON.stringify(stage.reset())];
    for (const req of rowSubscribers) body(req, rows, 'reset');
  };
  const ensureRows = () => {
    if (!stage) {
      stage = createStage({ verify: verifyRows, startVersion: lastRowVersion + 1, measure: metrics });
      if (currentState) applyRowsInput(currentState);
      installRows(snapshot());
    }
    return stage;
  };
  const schedule = (): void => {
    if (!flushTimer) flushTimer = later(flush, flushMs);
  };
  const publish = (item: Item): void => { dirty.add(item.seq); };
  const final = (item: Assistant): boolean => {
    if (item.post) { const state = tools.get(item.post.call)?.block.state; return !state || state.type === 'done' || state.type === 'not_run'; }
    return item.lifecycle === 'ended' && item.blocks.every(block => block.type !== 'tool' || block.state.type === 'done' || block.state.type === 'not_run');
  };
  const post = (call: string, topic: TopicId | undefined, text: string, at: number): void => {
    let item = posts.get(call);
    const tool = tools.get(call);
    if (item && item.blocks.length === 1 && item.blocks[0].type === 'text' && item.blocks[0].text === text && tool?.block.post?.type === 'topic' && tool.block.post.topic === topic) return;
    if (!item) {
      item = { kind: 'assistant', post: { call }, seq: items.length, revision: 0, at, blocks: [], stop: '', error: '', lifecycle: 'ended', get final() { return final(this); } };
      posts.set(call, item); postStarts.delete(call); items.push(item);
    }
    item.blocks = [{ type: 'text', text }];
    if (tool && topic) tool.block.post = { type: 'topic', topic };
    publish(item);
  };
  const applyAssistant = (item: Assistant, message: Extract<AgentMessage, { role: "assistant" }>, ended: boolean): void => {
    const previousBlocks = item.blocks;
    item.blocks = message.content.flatMap((block, index): Block[] => {
      if (block.type === "text") { const previous = previousBlocks[index]; return [{ type: topics ? 'output' : 'text', text: block.text, ...(previous?.type === 'output' ? { started: previous.started, ended: previous.ended } : {}) }]; }
      if (block.type === "thinking") {
        const previous = previousBlocks[index];
        return [{ type: "thinking", text: block.thinking, redacted: !!block.redacted, ...(previous?.type === "thinking" ? { started: previous.started, ended: previous.ended } : {}) }];
      }
      const existing = tools.get(block.id)?.block;
      const next: Extract<Block, { type: "tool" }> = { ...existing, type: "tool", id: block.id, name: block.name, args: existing && existing.state.type !== "pending" ? existing.args : cap(JSON.stringify(block.arguments), MAX_WEBVIEW_ARGS_BYTES), state: existing?.state ?? { type: "pending" } };
      const card = existing && existing.state.type !== 'pending' ? existing.agent : agentCall(block.name, block.arguments);
      if (card) next.agent = sameAgent(existing?.agent, card) ? existing?.agent : card;
      tools.set(block.id, { item, block: next });
      if (bound && block.name === 'post_message') {
        const stored = postMessage(bound, block.id);
        const keys = Object.keys(block.arguments), topicIndex = keys.indexOf('topic');
        const complete = ended || completedCalls.has(block.id) || topicIndex >= 0 && topicIndex < keys.length - 1;
        const ref = !stored && complete && typeof block.arguments.topic === 'string' ? resolveTopicRef(bound, block.arguments.topic) : undefined;
        const topic = stored?.topic ?? (ref?.type === 'known' ? ref.topic : undefined);
        if (topic) {
          next.post = { type: 'topic', topic };
          if (typeof block.arguments.message === 'string' && (!replayCalls || replayCalls.has(block.id) && stored)) post(block.id, topic, block.arguments.message, stored?.at ?? posts.get(block.id)?.at ?? postStarts.get(block.id) ?? Date.now());
        } else if (typeof block.arguments.topic === 'string') next.post = { type: 'name', name: cleanLine(block.arguments.topic, MAX_WEBVIEW_ARGS_BYTES) };
      }
      return [next];
    });
    item.stop = message.stopReason;
    item.error = message.stopReason === "aborted" ? "" : message.errorMessage ?? "";
    item.lifecycle = ended ? "ended" : "streaming";
    if (ended && (message.stopReason === "error" || message.stopReason === "aborted")) {
      notRun(item);
      for (const block of item.blocks) if (block.type === 'tool' && block.state.type === 'not_run') {
        const row = posts.get(block.id);
        if (row) { row.blocks = [{ type: 'text', text: '' }]; publish(row); }
      }
    }
    publish(item);
  };
  const sameBlock = (a: Block, b: Block): boolean => {
    if (a.type !== b.type) return false;
    if (a.type !== "tool" && b.type !== "tool") return a.text === b.text && a.redacted === b.redacted && (a.type === 'text' || sameTiming(a, b));
    if (a.type !== "tool" || b.type !== "tool") return false;
    const left = "result" in a.state ? a.state.result?.images : undefined, right = "result" in b.state ? b.state.result?.images : undefined;
    return sameTiming(a, b) && a.durationMs === b.durationMs && a.exit === b.exit && a.id === b.id && a.name === b.name && JSON.stringify(a.post) === JSON.stringify(b.post) && sameAgent(a.agent, b.agent) && sameJob(a.job, b.job) && sameText(a.args, b.args) && a.state.type === b.state.type
      && sameText("result" in a.state ? a.state.result : undefined, "result" in b.state ? b.state.result : undefined)
      && left?.length === right?.length && (left?.every((ref, index) => ref === right?.[index]) ?? true)
      && (a.state.type !== "done" || b.state.type === "done" && a.state.error === b.state.error);
  };
  const flush = (notify = true, moved?: MovedTurn): void => {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    for (const [seq, held] of pending) {
      pending.delete(seq);
      try {
        const item = items[seq];
        if (item?.kind === "assistant") applyAssistant(item, held.message, held.phase === "end");
      } catch (error) { process.stderr.write(`koa: transcript: ${errorText(error)}\n`); }
    }
    for (const { seq, index, edge, at } of pendingTimes.splice(0)) {
      const item = items[seq], block = item?.kind === 'assistant' ? item.blocks[index] : undefined;
      if ((block?.type === 'thinking' || block?.type === 'output') && item) { block[edge] = at; publish(item); }
    }
    for (const [id, held] of pendingTools) {
      pendingTools.delete(id);
      try {
        const found = tools.get(id);
        if (!found) continue;
        let text = contentText(held.content);
        if (held.type === "done" && found.block.name === "bash") {
          const footer = text.match(/\n*Command exited with code (\d+)\s*$/);
          const structured = held.structuredContent;
          const code = structured && typeof structured === "object" && "exit_code" in structured ? structured.exit_code : footer ? Number(footer[1]) : undefined;
          if (typeof code === "number" && Number.isInteger(code) && code >= 0) {
            found.block.exit = code;
            if (footer && code !== 0 && code === Number(footer[1])) text = text.slice(0, footer.index);
          }
        }
        if (held.type === 'done') {
          const details = isRecord(held.details) ? held.details : undefined;

          const done = outcome(details?.outcome), card = found.block.agent;
          if (card && done) {
            const to = agentRef(details?.agent) ?? (typeof details?.to === 'string' ? { name: details.to } : card.to);
            found.block.agent = { ...card, to, text: !done.ok && (card.call.tool === 'spawn' || !card.text.text) ? cap(done.message, MAX_WEBVIEW_RESULT_BYTES) : card.text, outcome: done };
          } else if (card) delete found.block.agent;
          if ((found.block.name === 'async_bash' || found.block.name === 'bash') && details) { const job = jobRef(details.job); if (job) found.block.job = job; }
        }
        const previous = "result" in found.block.state ? found.block.state.result?.images : undefined;
        const index = found.item.blocks.indexOf(found.block);
        const result = { ...cap(text, MAX_WEBVIEW_RESULT_BYTES), images: saveImages(found.item.seq + "." + index, held.content, previous) };
        found.block.state = held.type === "done" ? { type: "done", result, error: held.error } : { type: "running", result };
        if (held.type === "done") {
          if (held.at !== undefined) found.block.ended = held.at;
          if (held.durationMs !== undefined) found.block.durationMs = held.durationMs;
        }
        const row = posts.get(id);
        if (row && held.type === 'done') {
          if (held.error) row.blocks = [{ type: 'text', text: '' }];
          publish(row);
        }
        publish(found.item);
      } catch (error) { process.stderr.write(`koa: transcript: ${errorText(error)}\n`); }
    }
    if (history && !rebuilding && (dirty.size || history.length < items.length)) {
      const changed = new Set(dirty);
      for (const seq of dirty) {
        const item = items[seq];
        if (item?.kind === 'assistant' && !item.post) for (const block of item.blocks) if (block.type === 'tool') {
          const post = posts.get(block.id);
          if (post) changed.add(post.seq);
        }
      }
      history.update(changed, classify, items.length, activityBefore);
    }
    const sealed = notify ? seal(dirty, currentState?.turn) : { emitted: new Set<number>(), split: false };
    if (sealed.split) {
      epoch = mintId(); ranges.clear(); heads.clear(); sent.clear(); dirty.clear(); heldWork.clear(); blocked.clear();
      seal(new Set(items.map(item => item.seq)), currentState?.turn, true);
      unreadDirty = true; updateUnread(false);
      notifyTurnTopics();
      resetSubscribers();
      return;
    }
    const changedHeads = new Set([...dirty].map(head).concat([...sealed.emitted]));
    if (!notify) { dirty.clear(); return; }
    for (const seq of changedHeads) {
      const item = items[seq];
      if (!item) continue;
      const compact = ranges.get(seq);
      if (compact) { broadcast({ type: 'item', item: compact }); continue; }
      if (bound && item.kind === 'assistant' && item.post && postMessage(bound, item.post.call)) unreadDirty = true;
      const previous = sent.get(seq);
      if (item.kind === "assistant" && previous && previous.topic === itemTopic(item) && item.blocks.length === previous.blocks.length) {
        const blocks = item.blocks.flatMap<{ index: number; suffix: string } | { index: number; block: Block }>((block, index) => {
          const old = previous.blocks[index];
          if (sameBlock(block, old)) return [];
          if (block.type !== "tool" && old.type === block.type && block.redacted === old.redacted && (block.type === 'text' || sameTiming(block, old)) && block.text.startsWith(old.text)) return [{ index, suffix: block.text.slice(old.text.length) }];
          return [{ index, block }];
        });
        if (blocks.length || item.final !== previous.final || item.stop !== previous.stop || item.error !== previous.error || item.ended !== previous.ended) {
          const baseRevision = item.revision++;
          broadcast({ type: "patch", seq, baseRevision, revision: item.revision, blocks, final: item.final, stop: item.stop, error: item.error, ended: item.ended });
        }
      } else { item.revision++; broadcast({ type: "item", item: wireItem(item) }); }
      if (item.kind === "assistant" && !item.final) sent.set(seq, { ...item, topic: itemTopic(item), blocks: item.blocks.map((block) => ({ ...block })) });
      else sent.delete(seq);
    }
    if (counters && dirty.size) { counters.flushes++; broadcast(flushRecord(counters.bytes, counters.flushes)); }
    dirty.clear();
    notifyTurnTopics();
    updateUnread(true);
    if (moved) emitRows(true, moved);
    if (activityBefore.size) {
      let changed = false;
      for (const [id, at] of activityBefore) changed ||= at !== history?.maxima.get(id);
      activityBefore.clear();
      if (changed) activityChanged?.();
    }
    if (!moved) emitRows();
  };
  const applyMessage = (message: AgentMessage, phase: "start" | "update" | "end" | "branch", ended?: number, attachments: Attachment[] = [], send?: { id: string; text: string }): Item | undefined => {
    const branch = phase === "branch";
    if (message.role === "toolResult") {
      if (phase === "end" || branch) {
        pendingTools.set(message.toolCallId, { type: "done", content: message.content, error: message.isError, details: message.details, ...(branch ? { at: message.timestamp } : {}) });
        if (!branch) flush();
      }
      return;
    }
    if (message.role === "assistant") {
      if (!branch && topics) for (const block of message.content) if (block.type === 'toolCall' && block.name === 'post_message' && !posts.has(block.id) && !postStarts.has(block.id)) postStarts.set(block.id, Date.now());
      let item = !branch && assistant !== undefined ? items[assistant] : undefined;
      if (phase === "start" || branch || item?.kind !== "assistant") {
        idle = false;
        item = { seq: items.length, revision: 0, at: message.timestamp, get final() { return final(this); }, kind: "assistant", blocks: [], stop: "", error: "", lifecycle: "streaming" };
        items.push(item);
        ordinal.set(item.seq, ordinal.size);
        if (!branch) assistant = item.seq;
      }
      if (item.kind !== "assistant") return;
      if (branch || phase === "start") {
        applyAssistant(item, message, branch);
        if (branch) for (const block of item.blocks) if (block.type === "tool") block.started ??= message.timestamp;
      } else pending.set(item.seq, { message, phase });
      if (phase === "end") { item.ended = ended; assistant = undefined; }
      if (branch || phase === 'end') idle = terminalStop(message.stopReason);
      if (!branch) { if (phase === "update") schedule(); else flush(); }
      return item;
    }
    if (phase !== "end" && !branch) return;
    if (!branch) flush();

    const seq = items.length;
    let item: Item;
    switch (message.role) {
      case "user": {
        idle = false;
        const files = phase === "branch" ? [] : attachments;
        const decoded = decodePrompt(send?.text ?? contentText(message.content), files);
        item = { seq, revision: 0, at: message.timestamp, final: true, kind: "user", index: userIndices.get(message.timestamp) ?? 0, ...decoded,
          ...(send ? { sendId: send.id } : {}), images: saveImages(String(seq), message.content), attachments: files };
        userIndices.set(message.timestamp, item.index + 1); break;
      }
      case 'custom': {
        if (!message.display) return;
        const details = isRecord(message.details) ? message.details : undefined;
        const agent = agentDetails(details), notice = agent ? undefined : noticeDetails(details), stream = agent || notice ? undefined : streamDetails(details);
        const topic = agent ? agent.topic : parseTopicId(details?.topic), delivery = agent || notice || stream || topic;
        const starts = bound && (idle && delivery || agent && !topic && isInputForm(agent.inbound.form));
        const placement = { ...(topic && { topic }), ...(starts && { starts: true as const }) };
        if (delivery) idle = false;
        if (agent) {
          const index = deliveryIndices.get(message.timestamp) ?? 0;
          deliveryIndices.set(message.timestamp, index + 1);
          item = { seq, revision: 0, at: message.timestamp, final: true, kind: 'agent', index, ...placement, direction: 'in', from: agent.agent, text: cap(agent.body, MAX_WEBVIEW_RESULT_BYTES), inbound: agent.inbound };
        }
        else if (notice) { const { end, ...job } = notice.job; item = { seq, revision: 0, at: message.timestamp, final: true, kind: 'job', ...placement, job, event: { type: 'ended', end, tail: cap(notice.tail, MAX_WEBVIEW_RESULT_BYTES) } }; }
        else if (stream) item = { seq, revision: 0, at: message.timestamp, final: true, kind: 'job', ...placement, job: stream.job, event: { type: 'stream', batch: cap(stream.batch, MAX_WEBVIEW_RESULT_BYTES), omitted: stream.omitted, cut: stream.cut } };
        else item = { seq, revision: 0, at: message.timestamp, final: true, kind: 'notice', ...placement, customType: message.customType, from: typeof details?.from === 'string' ? details.from : '', text: contentText(message.content) };
        break;
      }
      case "bashExecution": {
        const owner = bound ? pairedBashTopic(bound, bashRows.length) : send ? { sendId: send.id } : undefined;
        bashRows.push(seq);
        item = { seq, revision: 0, at: message.timestamp, final: true, kind: "bash", ...owner, command: message.command, excludeFromContext: message.excludeFromContext ?? false, result: bashResult(message) }; break;
      }
      case "branchSummary": case "compactionSummary": item = { seq, revision: 0, at: message.timestamp, final: true, kind: "summary", source: message.role === "branchSummary" ? "branch" : "compaction", text: message.summary }; break;
      default: return;
    }
    const running = !branch && message.role === 'compactionSummary' ? items.findLast(value => value.kind === 'command' && value.result.type === 'compaction' && value.result.state.type === 'running') : undefined;
    if (running) { item.seq = running.seq; item.revision = running.revision; if (running.sendId) item.sendId = running.sendId; items[running.seq] = item; }
    else items.push(item);
    if (item.kind === 'agent' || item.kind === 'job') ordinal.set(item.seq, ordinal.size);
    if (!branch) { publish(item); flush(); }
    return item;
  };
  const annotation = (entry: SessionEntry, notify = true): void => {
    const decoded = decodeAnnotation(entry);
    if (!decoded) return;
    flush(notify);
    const { reply, at } = decoded;
    const target = items.findLast(item => item.kind === 'assistant' && !item.post && item.at === reply.at);
    if (target?.kind !== 'assistant') return;
    const block = target.blocks[reply.block];
    const post = block?.type === 'tool' && block.name === 'post_message' ? posts.get(block.id) : undefined;
    const text = post ? post.blocks[0] : block;
    if (text?.type !== 'text' || Array.from(text.text).length !== reply.length) return;
    const span = (value: unknown, start: number, end: number): value is [number, number] => Array.isArray(value) && value.length === 2 && value.every(Number.isSafeInteger) && value[0] >= start && value[0] < value[1] && value[1] <= end;
    const disjoint = <T>(spans: T[], range: (value: T) => [number, number]): T[] => {
      let end = 0;
      return spans.sort((a, b) => range(a)[0] - range(b)[0]).filter(value => {
        const next = range(value);
        if (next[0] < end) return false;
        end = next[1]; return true;
      });
    };
    const annotations = disjoint(decoded.annotations.flatMap((value): Annotation[] => {
      if (!isRecord(value) || value.type !== 'question' || !span(value.range, 0, reply.length)) return [];
      const range = value.range;
      switch (value.kind) {
        case 'choice':
          if (!Array.isArray(value.options)) return [];
          return [{ type: 'question', kind: value.kind, range, options: disjoint(value.options.filter((option): option is [number, number] => span(option, range[0], range[1])), option => option) }];
        case 'yes_no': case 'open': return [{ type: 'question', kind: value.kind, range }];
        default: return [];
      }
    }), value => value.range);
    if (!annotations.length) return;
    const item: Item = { kind: 'annotations', seq: items.length, revision: 0, at, final: true, reply: { seq: post?.seq ?? target.seq, block: post ? 0 : reply.block }, annotations };
    items.push(item);
    if (notify) publish(item);
    if (notify) flush();
  };
  type Saved = { type: 'annotation'; at: number; entry: SessionEntry } | { type: 'message'; message: AgentMessage };
  const saved = (entry: SessionEntry): Saved[] => {
    if (entry.type === 'custom') {
      const decoded = decodeAnnotation(entry);
      return decoded ? [{ type: 'annotation', at: decoded.at, entry }] : [];
    }
    return sessionEntryToContextMessages(entry).map(message => ({ type: 'message', message }));
  };
  const recordSavedResult = (message: AgentMessage) => {
    if (history && message.role === 'toolResult' && !message.isError && (message.toolName === 'message_agent' || message.toolName === 'spawn_agent')) savedPeerCalls.add(message.toolCallId);
  };
  const applySavedMessage = (message: AgentMessage, phase: 'end' | 'branch', send?: { id: string; text: string }) => {
    recordSavedResult(message);
    applyMessage(message, phase, undefined, [], send);
  };
  const appendEntry = (entry: SessionEntry, send?: { id: string; text: string }): Item[] => {
    const start = items.length;
    for (const value of saved(entry)) {
      if (value.type === 'annotation') annotation(value.entry);
      else applySavedMessage(value.message, 'end', send);
    }
    return items.slice(start);
  };
  const rebuild = (branch: readonly SessionEntry[], nextSession?: string): void => {
    const notices = session.type === 'unbound' || session.id === nextSession ? items.filter(item => item.kind === 'notify' || item.kind === 'command').sort((a, b) => a.at - b.at) : [];
    session = { type: 'bound', id: nextSession };
    images.clear(); rmSync(imageDir, { recursive: true, force: true }); mkdirSync(imageDir, { mode: 0o700 });
    epoch = mintId();
    if (bound) watchTopics(bound);
    bound = topics?.(); history = bound && newHistory(bound, historyMetrics); rebuilding = true;
    items = [];
    inputs.clear(); userIndices.clear(); deliveryIndices.clear(); bashRows.length = 0; bashCorrections.clear(); ordinal.clear();
    ranges.clear(); heads.clear(); heldWork.clear(); blocked.clear();
    assistant = undefined; idle = true;
    sent.clear();
    dirty.clear();
    pending.clear(); pendingTimes.length = 0;
    pendingTools.clear(); savedPeerCalls.clear();
    tools.clear(); posts.clear(); postStarts.clear(); completedCalls.clear();
    try {
      const events = branch.flatMap(saved);
      const replayMessages = events.filter(event => event.type === 'message');
      replayCalls = new Set(replayMessages.flatMap(({ message }) => message.role === 'toolResult' && !message.isError ? [message.toolCallId] : []));
      const extra = [
        ...notices.map(notice => ({ type: 'notice' as const, at: notice.at, notice })),
        ...events.filter(event => event.type === 'annotation'),
      ].sort((a, b) => a.at - b.at);
      let next = 0;
      const replay = replayMessages.flatMap(event => {
        const start = next;
        while (next < extra.length && extra[next].at < event.message.timestamp) next++;
        return [...extra.slice(start, next), event];
      });
      replay.push(...extra.slice(next));
      for (const event of replay) {
        switch (event.type) {
          case 'message': {
            applySavedMessage(event.message, 'branch');
            break;
          }
          case 'notice': items.push({ ...event.notice, seq: items.length, revision: 0 }); break;
          case 'annotation': annotation(event.entry, false); break;
        }
      }
    } finally {
      flush(false);
      replayCalls = undefined;
      for (const item of items) if (item.kind === "assistant") notRun(item);
      history?.build(classify, items.length); rebuilding = false; activityBefore.clear();
      seal(new Set(items.map(item => item.seq)), undefined, true);
      if (bound) watchTopics(bound, foldChanged);
    }
    sent.clear();
    unreadDirty = true;
    updateUnread(false);
    resetSubscribers();
  };

  const catchUp = (after: number): string[] => {
    const replay = unreadRecords();
    const corrected = new Set<number>();
    for (const seq of bashCorrections) if (seq <= after) corrected.add(seq);
    for (let seq = after + 1; seq < items.length; seq++) {
      const item = items[seq];
      if (item.kind === 'retopic') for (const [first, last] of item.ranges) for (let moved = first; moved <= last; moved++) {
        const row = items[moved];
        const tool = row?.kind === 'assistant' && row.post ? tools.get(row.post.call) : undefined;
        if (tool) corrected.add(tool.item.seq);
      }
      corrected.add(seq);
    }
    for (const item of published(corrected)) replay.push(JSON.stringify({ type: 'item', item } satisfies PageRecord));
    replay.push(JSON.stringify({ type: 'resume', epoch, after } satisfies PageRecord));
    return replay;
  };
  const message: (message: AgentMessage, phase: "start" | "update" | "end", ended?: number, attachments?: Attachment[], send?: { id: string; text: string }) => Item | undefined = applyMessage;
  const textTime = (index: number, edge: "started" | "ended", at: number): void => {
    if (assistant !== undefined) { pendingTimes.push({ seq: assistant, index, edge, at }); schedule(); }
  };
  const append = (value: { kind: 'notify'; sendId?: string; topic?: TopicId; level: NotifyLevel; text: Text } | { kind: 'command'; sendId?: string; topic?: TopicId; result: CommandResult } | Pick<Extract<Item, { kind: 'retopic' }>, 'kind' | 'ranges' | 'topic'>,
    beforeItem?: () => void, moved?: MovedTurn): void => {
    flush();
    beforeItem?.();
    const item: Item = { seq: items.length, revision: 0, at: Date.now(), final: !(value.kind === 'command' && value.result.type === 'compaction' && value.result.state.type === 'running'), ...value };
    items.push(item); publish(item); flush(true, moved);
  };
  const notify = (text: string, level: NotifyLevel, topic?: TopicId, sendId?: string): void => append({ kind: 'notify', ...(sendId ? { sendId } : {}), ...(topic ? { topic } : {}), level, text: cap(text, MAX_WEBVIEW_RESULT_BYTES) });
  const state = (record: State): void => {
    const settled = currentState?.turn && !record.turn;
    currentState = { ...record, type: 'state' }; broadcast(currentState);
    if (settled) flush();
    else emitRows();
  };
  const toolRunning = (id: string, at: number): void => {
    flush();
    const found = tools.get(id);
    if (found) { found.block.started = at; found.block.state = { type: "running" }; publish(found.item); flush(); }
  };
  const toolPartial = (id: string, content: Content): void => {
    pendingTools.set(id, { type: "running", content }); schedule();
  };
  const toolDone = (id: string, content: Content, error: boolean, at: number, durationMs?: number, structuredContent?: unknown, details?: unknown): void => {
    pendingTools.set(id, { type: "done", content, error, at, durationMs, structuredContent, details }); flush();
  };
  const close = (): void => {
    if (bound) watchTopics(bound);
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    closeFeeds(subscribers);
    closeFeeds(rowSubscribers);
  };
  const open = (subscriber: Subscriber, view: string, cursor?: FeedCursor): void => {
    if (counters) counters.opens++;
    flush();
    if (currentState) body(subscriber, JSON.stringify(currentState), "live");
    if (cursor?.epoch === epoch) {
      if (counters) counters.cursors++;
      if (!Number.isSafeInteger(cursor.after) || cursor.after < -1) { body(subscriber, [], "end"); return; }
      body(subscriber, catchUp(cursor.after), "reset");
    } else { if (counters) counters.resets++; body(subscriber, reset(), "reset"); }
    if (subscriber.closed) return;
    follow(subscribers, subscriber, view);
    if (counters) body(subscriber, JSON.stringify(flushRecord(counters.bytes, counters.flushes)), "live");
  };
  const openRows = (subscriber: Subscriber, view: string, cursor?: RowCursor): void => {
    if (counters) counters.opens++;
    flush();
    if (currentState) body(subscriber, JSON.stringify(currentState), 'live');
    if (subscriber.closed) return;
    const existing = stage, active = ensureRows();
    if (existing && cursor?.epoch === active.epoch && cursor.version === active.version) {
      if (counters) counters.cursors++;
      body(subscriber, [...unreadRecords(), JSON.stringify({ type: 'resume', epoch: active.epoch, version: active.version })], 'reset');
    } else {
      if (counters) counters.resets++;
      body(subscriber, [...unreadRecords(), JSON.stringify(active.reset())], 'reset');
    }
    if (!subscriber.closed) follow(rowSubscribers, subscriber, view, () => {
      lastRowVersion = active.version;
      stage = undefined;
    });
  };
  const historyEntries = (selection?: string) => {
    const scope = parseRootSelection(selection);
    if (topics ? !scope : selection !== undefined) throw new Error('The history scope is invalid');
    const topic = scope?.type === 'topic' && bound ? resolveTopic(bound, scope.topic) : undefined;
    const entries: string[] = [];
    for (let index = items.length - 1; index >= 0 && entries.length < 100; index--) {
      const item = items[index];
      if (item.kind !== 'user' && item.kind !== 'bash' || topic !== undefined && itemTopic(item) !== topic) continue;
      const text = (item.kind === 'user' ? item.text : (item.excludeFromContext ? '!!' : '!') + item.command).trim();
      if (text && entries.at(-1) !== text) entries.push(text);
    }
    return { entries };
  };
  const page = (before: number, selection?: string, inbox?: true) => {
    flush();
    const topic = parseRootSelection(selection);
    if (!Number.isSafeInteger(before) || before < 0 || (topics ? !topic : selection !== undefined)
      || inbox !== undefined && (inbox !== true || !history || topic?.type !== 'all')) throw new Error('The history scope is invalid');
    if (inbox && history) return { epoch, items: inboxItems(before), from: before, more: false };
    return { epoch, ...window(before, topic) };
  };
  const rowWindow = (scope: RowScope, from: number, end: number, more: boolean, selection = { until: from, seqs: new Set<number>() }) => {
    const start = selection.until;
    const selected = history && scope.type === 'topic'
      ? [...history.between(scope.topic, start, end), ...history.inputs(start, end)]
      : items.slice(start, end).map(item => item.seq);
    for (const seq of selected) selection.seqs.add(seq);
    selection.until = end;
    const rows = published(selection.seqs);
    return { items: rows, from, more, filing: history?.filing(rows.map(item => item.seq)) };
  };
  const pageUpper = (scope: RowScope, before: number, count: number): number => {
    if (history && scope.type === 'topic') return history.countedNear(scope.topic, before, count) ?? items.length;
    for (let seq = before + 1; seq < items.length; seq++) if (countedMessage(items[seq]) && --count === 0) return seq;
    return items.length;
  };
  const rowsPage = (scope: RowScope, before: number) => {
    flush();
    const selection = scope?.type === 'topic' ? parseRootSelection(scope.topic) : undefined;
    if (!Number.isSafeInteger(before) || before < 0 || (topics ? selection?.type !== 'topic' : scope?.type !== 'agent'))
      throw Error('The history scope is invalid');
    if (!stage || !rowSubscribers.size) throw refuse('The row feed is not open', { kind: 'stale' });
    const covered = window(before, selection), selected = { until: covered.from, seqs: new Set<number>() };
    for (let count = 2;; count *= 2) {
      const upper = pageUpper(scope, before, count), b = rowWindow(scope, covered.from, upper, covered.more, selected);
      const { answer, common } = stage.page(scope, before, b);
      if (common || upper === items.length) return { epoch, ...answer };
    }
  };
  const workDetails = (scope: RowWorkScope, keys: readonly string[]) => {
    flush();
    return stage?.workDetails(scope, keys);
  };
  const rowsTop = (scope: RowScope) => {
    flush();
    const active = stage, before = active?.ownedFrom(scope);
    if (!active || before === undefined) throw refuse('The row feed is not open', { kind: 'stale' });
    const ownUpper = pageUpper(scope, before, 2);
    const upper = ownUpper < items.length ? ownUpper : history?.nextInput(before) ?? items.length;
    const first = scope.type === 'topic' ? history?.firstVisible(scope.topic, before) : items.length && before ? 0 : undefined;
    if (first === undefined) return { type: 'top' as const, epoch, version: active.version, change: { scope, from: before, to: before, rows: [] } };
    for (let count = 1;; count *= 2) {
      let from = first;
      if (history && scope.type === 'topic') from = history.countedNear(scope.topic, before, -count) ?? first;
      else for (let seq = Math.min(before, items.length) - 1, remaining = count; seq >= 0; seq--) {
        if (countedMessage(items[seq]) && --remaining === 0) { from = seq; break; }
      }
      const answer = active.top(scope, rowWindow(scope, from, upper, false), before, from === first);
      if (answer) return answer;
    }
  };
  const imageFile = (id: string, key: { epoch: string; revision: number }): Promise<File> => {
    const image = images.get(id);
    if (!image || key.epoch !== epoch || key.revision !== image.ref.revision) throw Error('Image is not available');
    return fileBlob(image.path, image.ref.id + '.' + (imageExtensions[image.ref.mimeType] ?? 'bin'));
  };
  const itemFile = (seq: number, index: number): string | undefined => {
    const item = items[seq];
    if (item?.kind === 'assistant') return pathArg(item.blocks[index]);
    if (item?.kind === 'command' && item.result.type === 'export' && index === 0) return item.result.path;
  };
  const command = (result: CommandResult, topic?: TopicId, sendId?: string): void => {
    flush();
    const current = result.type === 'compaction' ? items.findLast(item => item.kind === 'command' && item.result.type === 'compaction' && item.result.state.type === 'running') : undefined;
    if (current?.kind === 'command') { current.result = result; current.final = result.type !== 'compaction' || result.state.type !== 'running'; publish(current); flush(); }
    else append({ kind: 'command', result, ...(sendId ? { sendId } : {}), ...(topic ? { topic } : {}) });
  };
  const attachmentPath = (seq: number, index: number): string | undefined => {
    const item = items[seq];
    const file = item?.kind === 'user' ? item.attachments[index] : undefined;
    return file?.kind === 'file' ? file.path : undefined;
  };
  const iterateRuns = (asked: string, refs: readonly Ref[]) => {
    flush();
    if (asked !== epoch) return { type: 'stale' as const };
    const groups: { ref: Ref; items: Iterable<FullItem>; current(): boolean }[] = [];
    for (const ref of refs) {
      const range = ranges.get(ref.seq);
      if (!range) {
        const item = items[ref.seq], address = finalItemRef(item);
        if (!address || head(ref.seq) !== ref.seq || ref.part !== undefined) return { type: 'invalid' as const };
        if (ref.revision !== address.revision) return { type: 'stale' as const };
        groups.push({ ref, items: [wireItem(item)], current: () => asked === epoch && head(ref.seq) === ref.seq
          && items[ref.seq]?.revision === address.revision });
        continue;
      }
      if (range.revision !== ref.revision) return { type: 'stale' as const };
      const current = () => asked === epoch && ranges.get(ref.seq) === range;
      if (range.kind === 'work' && range.role === 'mixed') {
        const part = ref.part, index = range.parts.findIndex(entry => entry.type === 'work' && entry.index === part), row = items[ref.seq];
        if (part === undefined || index < 0 || row.kind !== 'assistant') return { type: 'invalid' as const };
        const end = range.parts[index + 1]?.index ?? row.blocks.length;
        groups.push({ ref, current, items: { *[Symbol.iterator]() {
          yield wireItem({ ...row, blocks: row.blocks.slice(part, end), error: end === row.blocks.length ? row.error : '' });
        } } });
      } else {
        if (ref.part !== undefined) return { type: 'invalid' as const };
        const end = range.kind === 'work' ? range.through : range.seq;
        groups.push({ ref, current, items: { *[Symbol.iterator]() { for (let seq = range.seq; seq <= end; seq++) yield wireItem(items[seq]); } } });
      }
    }
    return { type: 'details' as const, epoch, groups };
  };
  function* peerRows(peer: AgentRef) {
    for (let seq = items.length - 1; seq >= 0; seq--) {
      const item = items[seq];
      if (item.kind === 'agent' && samePeer(item.from, peer)) yield { type: 'in' as const, topic: itemTopic(item), text: item.text.text };
      if (item.kind !== 'assistant' || item.post) continue;
      for (let index = item.blocks.length - 1; index >= 0; index--) {
        const block = item.blocks[index];
        if (block.type === 'tool' && savedPeerCalls.has(block.id) && block.agent?.outcome?.ok && samePeer(block.agent.to, peer)) {
          yield { type: block.agent.call.tool, topic: history?.segmentTopics(seq)[0] ?? history?.segmentStartTopic(seq), text: block.agent.text.text };
        }
      }
    }
  }
  return {
    iterateRuns, filing: (seqs: Iterable<number>) => history?.filing(seqs), items: (): readonly Item[] => items,
    turnTopicIds,
    turnTopics(): { topic: TopicId; text: string }[] {
      flush();
      const hints = new Map(turnTopicIds().map(topic => [topic, '']));
      const missing = new Set(hints.keys());
      for (let seq = items.length - 1; seq >= 0 && missing.size; seq--) {
        const item = items[seq], topic = itemTopic(item);
        if (topic && missing.has(topic)) {
          let text: string | undefined;
          switch (item.kind) {
            case 'user': case 'notice': text = item.text; break;
            case 'agent': text = item.text.text; break;
            case 'job': text = item.job.command; break;
            case 'assistant': if (item.post) text = assistantText(item); break;
          }
          if (text !== undefined) { hints.set(topic, text); missing.delete(topic); }
        }
        if (isInput({ ...item, topic })) break;
      }
      return [...hints].map(([topic, text]) => ({ topic, text }));
    },
    get epoch() { return epoch; },
    userIndex(at: number) { return userIndices.get(at) ?? 0; },
    deliveryIndex(at: number) { return deliveryIndices.get(at) ?? 0; },
    messageAt,
    inputSeq(key: MessageKey): number | undefined { return inputs.get(messageKey(key)); },
    lastPeerTopic(peer: AgentRef): TopicId | undefined {
      flush();
      for (const row of peerRows(peer)) if (row.type !== 'in') return row.topic;
    },
    peerContext(peer: AgentRef) {
      const inbound: { topic: TopicId; text: string }[] = [], outbound: typeof inbound = [];
      for (const row of peerRows(peer)) {
        const list = row.type === 'in' ? inbound : row.type === 'message' ? outbound : undefined;
        if (list && list.length < 5 && row.topic) list.push({ topic: row.topic, text: row.text });
        if (inbound.length === 5 && outbound.length === 5) break;
      }
      return { inbound, outbound };
    },
    recentTopicMessages(topic: TopicId) {
      const messages: { role: 'user' | 'agent'; text: string }[] = [];
      for (const seq of history?.recentMessages(topic) ?? []) {
        const row = items[seq];
        if (row.kind === 'user') messages.push({ role: 'user', text: row.text });
        if (row.kind === 'assistant') messages.push({ role: 'agent', text: assistantText(row) });
        if (messages.length === 3) break;
      }
      return messages.reverse();
    },
    post(call: string, topic: TopicId, text: string, at: number) { flush(); post(call, topic, text, at); flush(); },
    completeToolCall(call: string) { completedCalls.add(call); flush(); },
    postAt(call: string) { flush(); return posts.get(call)?.at ?? postStarts.get(call); },
    newestPosts() {
      const newest = new Map<TopicId, number>();
      for (const { topic, at } of storedPosts()) newest.set(topic, Math.max(at, newest.get(topic) ?? 0));
      return newest;
    },
    firstUnreadAt(target: TopicId, seen: number): number | undefined {
      let first: number | undefined;
      for (const { item, topic, at } of storedPosts()) {
        if (topic === target && at > seen && (first === undefined || at < first) && countedMessage(item)) first = at;
      }
      return first;
    },
    unreadTopics: () => unreadRecord?.topics ?? [],
    seenChanged() { unreadDirty = true; flush(); },
    topicActivity,
    lastAssistantText(topic?: TopicId): string | undefined {
      flush();
      const target = bound && topic ? resolveTopic(bound, topic) : topic;
      const item = items.findLast(row => row.kind === 'assistant' && countedMessage(row) && (!topics || target !== undefined && itemTopic(row) === target));
      return item?.kind === 'assistant' ? assistantText(item) : undefined;
    },
    retopic(seq: number, topic: TopicId, move: () => void) {
      flush();
      const row = items[seq], tool = row?.kind === 'assistant' && row.post ? tools.get(row.post.call) : undefined;
      const active = stage, source = row && itemTopic(row), to = bound ? resolveTopic(bound, topic) : topic;
      const moved = source && source !== to ? { from: source, to, seq } : undefined;
      const scope = moved && active && seq < active.floor ? { type: 'topic' as const, topic: moved.from } : undefined;
      const affected = new Set(scope ? history?.segmentTopics(seq) : []);
      const lo = scope ? history?.countedNear(scope.topic, seq, -1) : undefined;
      const upper = scope ? history?.countedNear(scope.topic, seq, 2) : undefined;
      const before = scope && lo !== undefined && upper !== undefined ? active?.historyList(scope, rowWindow(scope, lo, upper, false)) : undefined;
      move();
      if (tool) {
        if (!sent.has(tool.item.seq)) sent.set(tool.item.seq, { ...tool.item, topic: itemTopic(tool.item), blocks: tool.item.blocks.map(block => ({ ...block })) });
        tool.block.post = { type: 'topic', topic }; publish(tool.item);
      }
      if (row?.kind === 'agent' || row?.kind === 'assistant' && !tool) publish(row);
      append({ kind: 'retopic', ranges: [[seq, seq]], topic }, () => {
        if (!scope || !active || stage !== active) return;
        active.reopen({ type: 'topic', topic });
        for (const id of history?.segmentTopics(seq) ?? []) affected.add(id);
        for (const id of affected) if (id !== source && id !== topic) active.reopen({ type: 'topic', topic: id });
        if (!before || lo === undefined || upper === undefined) {
          active.reopen(scope);
          if (rowMoves) rowMoves.reopened++;
          return;
        }
        const result = active.correct(before, rowWindow(scope, lo, upper, false));
        if (rowMoves && result) rowMoves[result]++;
      }, moved);
    },
    open, openRows, historyEntries, page, rowsPage, rowsTop, workDetails, command, attachmentPath, itemFile, subscribed: () => subscribers.size + rowSubscribers.size !== 0,
    expire(parent: string) { expire(subscribers, parent); expire(rowSubscribers, parent); }, message, textTime, annotation, appendEntry, recordSavedResult, rebuild, toolRunning, toolPartial, toolDone, state, notify, imageFile, close, get metrics() { return counters && { ...counters, subscribers: subscribers.size + rowSubscribers.size, rowTimes, rowMoves }; } };
}
