import { messageTopic, postMessage, resolveTopicRef, resolveTopic, pairedBashTopic, watchTopics, messageKey, type TopicChange, type Topics } from './koa-topics.ts';
import { parseTopicId, parseRootSelection, type RootSelection, type TopicId } from './records.ts';
import { countedMessage, firstRunPart, hasRunStep, isInput, liveSource, openWork, runParts } from './runs.ts';
import { digest, extendWork, work } from './koa-run-feed.ts';
import { historyFacts, newHistory, type HistoryMetrics } from './koa-history.ts';
import type { IncomingMessage, ServerResponse } from "node:http";
import { later } from "./koa-timer.ts";
import { respond, serveFile } from "./koa-http.ts";
import { createHash } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { imageInfo, imageExtensions } from "./koa-image.ts";
import { pathArg, type Annotation } from "./koa-records.ts";
import { isRelation, isAgentFailure } from "./records.ts";
import { decodePrompt } from "./prompt.ts";
import type { Text, Block, Item, Assistant, WireItem, FullItem, Work, Digest, Ref, State, PageRecord, ImageRef, Attachment, AgentCall, NotifyLevel, CommandResult, BashResult } from "./koa-records.ts";
import { send, forget, follow, take, expire, type ViewAddress } from "./koa-feed.ts";
import type { JobPlace, AgentRef, AgentOutcome, JobRef, JobEnd, Inbound, AgentDetails, NoticeDetails, StreamDetails } from "./records.ts";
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

function agentRef(value: unknown): AgentRef | undefined {
  if (!isRecord(value) || typeof value.name !== 'string' || !value.name || value.session !== undefined && typeof value.session !== 'string' || value.pane !== undefined && typeof value.pane !== 'string') return;
  return { name: value.name, ...(typeof value.session === 'string' ? { session: value.session } : {}), ...(typeof value.pane === 'string' ? { pane: value.pane } : {}) };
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
function inbound(value: unknown): Inbound | undefined {
  if (!isRecord(value) || value.relation !== undefined && !isRelation(value.relation)) return;
  const related = isRelation(value.relation) ? { relation: value.relation } : {};
  switch (value.form) {
    case 'message': return isRelation(value.relation) && (value.runtime === undefined || typeof value.runtime === 'string') ? { form: 'message', relation: value.relation, ...(typeof value.runtime === 'string' ? { runtime: value.runtime } : {}) } : undefined;
    case 'steer': return { form: 'steer', ...related };
    case 'report': return { form: 'report', ...related };
    case 'notice': return { form: 'notice' };
    default: return;
  }
}
function agentDetails(value: unknown): AgentDetails | undefined {
  if (!isRecord(value) || typeof value.body !== 'string') return;
  const agent = agentRef(value.agent), form = inbound(value.inbound);
  return agent && form ? { agent, body: value.body, inbound: form } : undefined;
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

function notRun(item: Assistant): void {
  for (const block of item.blocks) if (block.type === "tool" && block.state.type === "pending") block.state = { type: "not_run" };
}

export function transcript({ dir, flushMs, metrics = false, sessionEntryToContextMessages, topics, topicSeenAt, activityChanged, unreadChanged, historyMetrics }: { dir: string; flushMs: number; metrics?: boolean; sessionEntryToContextMessages: typeof import('@earendil-works/pi-coding-agent').sessionEntryToContextMessages; topics?: () => Topics; topicSeenAt?: (topic: TopicId) => number | undefined; activityChanged?: () => void; unreadChanged?: () => void; historyMetrics?: HistoryMetrics }) {
  const bashRows: number[] = [], bashCorrections = new Set<number>();
  let bound = topics?.();
  const userIndices = new Map<number, number>();
  const itemTopic = (item: Item): TopicId | undefined => {
    if (!bound) return undefined;
    switch (item.kind) {
      case 'user': return messageTopic(bound, item.at, item.index);
      case 'assistant': { const post = item.post && tools.get(item.post.call)?.block.post; return item.post ? postMessage(bound, item.post.call)?.topic ?? (post?.type === 'topic' ? resolveTopic(bound, post.topic) : undefined) : undefined; }
      case 'job': case 'agent': case 'bash': case 'notify': case 'command': return item.topic ? resolveTopic(bound, item.topic) : undefined;
      default: return undefined;
    }
  };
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
      case 'agent': { const { topic, ...wire } = item; return { ...wire, ...owner }; }
      case 'notice': return { ...item, ...owner };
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
  type Correction = { next?: { seqs: number[]; tail: Correction } };
  let epoch = mintId(), finalAfter = -1, corrections: Correction = {};
  const departures = new WeakMap<ServerResponse, { epoch: string; after: number; corrections: Correction }>();
  let items: Item[] = [];
  let session: { type: 'unbound' } | { type: 'bound'; id: string | undefined } = { type: 'unbound' };
  let assistant: number | undefined;
  let subscribers = new Set<ServerResponse>();
  const tools = new Map<string, { item: Assistant; block: Extract<Block, { type: "tool" }> }>();
  const posts = new Map<string, Assistant>();
  const postStarts = new Map<string, number>();
  const completedCalls = new Set<string>();
  let history = bound && newHistory(bound, historyMetrics), rebuilding = false;
  const activityBefore = new Map<TopicId, number | undefined>();
  const users = new Map<string, number>();
  const topicActivity = () => new Map(history?.maxima);
  const classify = (seq: number) => {
    if (!bound) throw Error('Root history has no topic fold');
    const item = items[seq];
    if (item.kind === 'user') users.set(messageKey({ type: 'user', at: item.at, index: item.index }), seq);
    const transient = item.kind === 'assistant' && !!item.post && !postMessage(bound, item.post.call);
    return historyFacts(item, itemTopic(item), bound, transient);
  };
  let unreadDirty = true, unreadRecord: Extract<PageRecord, { type: 'unread' }> | undefined;
  const unreadFrame = () => unreadRecord ? frame(JSON.stringify(unreadRecord)) : '';
  const foldChanged = (changes: readonly TopicChange[]) => {
    if (changes.some(change => change.type === 'merge' || change.type === 'message' && change.key.type === 'post')) unreadDirty = true;
    for (const change of changes) if (change.type === 'listing' || change.type === 'merge') {
      for (const seq of history?.topicRows(change.type === 'listing' ? change.topic : change.source) ?? []) {
        if (ranges.get(head(seq))?.kind === 'work') dirty.add(seq);
      }
    }
    history?.foldChanged(changes, key => key.type === 'user' ? users.get(messageKey(key)) : posts.get(key.call)?.seq, classify, activityBefore);
    let corrected = false;
    for (const change of changes) if (change.type === 'bash' && bound) {
      const seq = bashRows[change.index], item = items[seq], owner = pairedBashTopic(bound, change.index);
      if (item?.kind === 'bash' && owner) {
        item.topic = owner.topic; item.sendId = owner.sendId;
        bashCorrections.add(seq); publish(item); corrected = true;
      }
    }
    if (corrected) flush();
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
      if (id !== undefined && (item.kind === 'assistant' || item.kind === 'agent' || item.kind === 'job'))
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
        if (candidate.role !== 'mixed' && candidate.role !== 'input' && pending(seq - 1) && compatible(seq - 1)) { blocked.add(seq); continue; }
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
  const pendingTools = new Map<string, { type: "running"; content: Content } | { type: "done"; content: Content; error: boolean; at?: number; durationMs?: number; structuredContent?: unknown; details?: unknown }>();
  let flushTimer: NodeJS.Timeout | null = null;
  const frame = (json: string): string => "data: " + json + "\n\n";
  const body = (req: ServerResponse, text: string, mode: "live" | "reset" | "end" = "end"): void => send(req, text, mode, counters);
  const broadcast = (record: PageRecord): void => {
    const line = frame(JSON.stringify(record));
    for (const req of subscribers) body(req, line, "live");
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
    for (let row = items[start]; start > 0 && start < end && row && !(history ? history.messageBoundary(start) : isInput(row.kind === 'agent' ? { kind: 'agent', inbound: row.inbound } : row)); row = items[start]) start--;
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
      if (row) row.count++;
      else topics.set(topic, { topic, at: seen, count: 1, first: item.seq });
    }
    const record = { type: 'unread', epoch, topics: [...topics.values()] } satisfies PageRecord;
    if (unreadRecord?.epoch === epoch && unreadRecord.topics.length === topics.size && unreadRecord.topics.every(row => {
      const current = topics.get(row.topic);
      return current?.at === row.at && current.count === row.count && current.first === row.first;
    })) return;
    unreadRecord = record;
    if (notify) {
      const line = unreadFrame();
      for (const req of subscribers) body(req, line, 'live');
    }
    unreadChanged?.();
  };
  const reset = (): string => { const { items: rows, more } = window(items.length); return unreadFrame() + frame(JSON.stringify({ type: 'reset', epoch, items: rows, more })); };
  const schedule = (): void => {
    if (!flushTimer) flushTimer = later(flush, flushMs);
  };
  const publish = (item: Item): void => { dirty.add(item.seq); };
  const advanceFinal = (): void => {
    for (let seq = finalAfter + 1; items[seq]?.final; seq = finalAfter + 1) {
      const range = ranges.get(head(seq));
      if (!range && hasRunStep(items[seq])) break;
      finalAfter = range?.kind === 'work' ? range.through : seq;
    }
  };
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
  const flush = (notify = true): void => {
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
            const to = card.call.tool === 'spawn' ? agentRef(details) ?? card.to : { ...card.to, ...(typeof details?.to === 'string' ? { name: details.to } : {}) };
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
      epoch = mintId(); finalAfter = -1; corrections = {}; ranges.clear(); heads.clear(); sent.clear(); dirty.clear(); heldWork.clear(); blocked.clear();
      seal(new Set(items.map(item => item.seq)), currentState?.turn, true); advanceFinal();
      unreadDirty = true; updateUnread(false);
      const record = reset();
      for (const req of subscribers) body(req, record, 'reset');
      return;
    }
    const changedHeads = new Set([...dirty].map(head).concat([...sealed.emitted]));
    if (notify && changedHeads.size) {
      const seqs = [...changedHeads].filter(seq => seq <= finalAfter);
      if (seqs.length) {
        corrections.next = { seqs, tail: {} };
        corrections = corrections.next.tail;
        for (const seq of seqs) if (!items[seq]?.final) finalAfter = Math.min(finalAfter, seq - 1);
      }
    }
    advanceFinal();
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
    updateUnread(true);
    if (activityBefore.size) {
      let changed = false;
      for (const [id, at] of activityBefore) changed ||= at !== history?.maxima.get(id);
      activityBefore.clear();
      if (changed) activityChanged?.();
    }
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
      if (!branch) { if (phase === "update") schedule(); else flush(); }
      return item;
    }
    if (phase !== "end" && !branch) return;
    if (!branch) flush();

    const seq = items.length;
    let item: Item;
    switch (message.role) {
      case "user": {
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
        const owner = parseTopicId(details?.topic), topic = owner ? { topic: owner } : {};
        if (agent) item = { seq, revision: 0, at: message.timestamp, final: true, kind: 'agent', ...topic, direction: 'in', from: agent.agent, text: cap(agent.body, MAX_WEBVIEW_RESULT_BYTES), inbound: agent.inbound };
        else if (notice) { const { end, ...job } = notice.job; item = { seq, revision: 0, at: message.timestamp, final: true, kind: 'job', ...topic, job, event: { type: 'ended', end, tail: cap(notice.tail, MAX_WEBVIEW_RESULT_BYTES) } }; }
        else if (stream) item = { seq, revision: 0, at: message.timestamp, final: true, kind: 'job', ...topic, job: stream.job, event: { type: 'stream', batch: cap(stream.batch, MAX_WEBVIEW_RESULT_BYTES), omitted: stream.omitted, cut: stream.cut } };
        else item = { seq, revision: 0, at: message.timestamp, final: true, kind: 'notice', customType: message.customType, from: typeof details?.from === 'string' ? details.from : '', text: contentText(message.content) };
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
  const appendEntry = (entry: SessionEntry, send?: { id: string; text: string }): Item[] => {
    const start = items.length;
    for (const value of saved(entry)) {
      if (value.type === 'annotation') annotation(value.entry);
      else applyMessage(value.message, 'end', undefined, [], send);
    }
    return items.slice(start);
  };
  const rebuild = (branch: readonly SessionEntry[], nextSession?: string): void => {
    const notices = session.type === 'unbound' || session.id === nextSession ? items.filter(item => item.kind === 'notify' || item.kind === 'command').sort((a, b) => a.at - b.at) : [];
    session = { type: 'bound', id: nextSession };
    images.clear(); rmSync(imageDir, { recursive: true, force: true }); mkdirSync(imageDir, { mode: 0o700 });
    epoch = mintId(); finalAfter = -1; corrections = {};
    if (bound) watchTopics(bound);
    bound = topics?.(); history = bound && newHistory(bound, historyMetrics); rebuilding = true;
    items = [];
    users.clear(); userIndices.clear(); bashRows.length = 0; bashCorrections.clear(); ordinal.clear();
    ranges.clear(); heads.clear(); heldWork.clear(); blocked.clear();
    assistant = undefined;
    sent.clear();
    dirty.clear();
    pending.clear(); pendingTimes.length = 0;
    pendingTools.clear();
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
            applyMessage(event.message, 'branch');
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
      seal(new Set(items.map(item => item.seq)), undefined, true); advanceFinal();
      if (bound) watchTopics(bound, foldChanged);
    }
    sent.clear();
    unreadDirty = true;
    updateUnread(false);
    const record = reset();
    for (const req of [...subscribers]) body(req, record, "reset");
  };

  const catchUp = (after: number, since?: Correction): string => {
    let replay = unreadFrame();
    const corrected = new Set<number>();
    if (!since) for (const seq of bashCorrections) if (seq <= after) corrected.add(seq);
    for (let change = since?.next; change; change = change.tail.next) for (const seq of change.seqs) if (seq <= after) corrected.add(seq);
    for (let seq = after + 1; seq < items.length; seq++) {
      const item = items[seq];
      if (item.kind === 'retopic') for (const [first, last] of item.ranges) for (let moved = first; moved <= last; moved++) {
        const row = items[moved];
        const tool = row?.kind === 'assistant' && row.post ? tools.get(row.post.call) : undefined;
        if (tool) corrected.add(tool.item.seq);
      }
      corrected.add(seq);
    }
    for (const item of published(corrected)) replay += frame(JSON.stringify({ type: 'item', item } satisfies PageRecord));
    return replay + frame(JSON.stringify({ type: 'resume', epoch, after } satisfies PageRecord));
  };
  const release = (): Set<ServerResponse> => {
    flush();
    const responses = take(subscribers);
    if (currentState?.view.type === 'root') for (const req of responses) departures.set(req, { epoch, after: finalAfter, corrections });
    return responses;
  };
  const show = (previous: { release(): Set<ServerResponse> }): void => {
    const responses = previous.release();
    flush();
    const state = currentState && frame(JSON.stringify(currentState));
    let cold: string | undefined;
    for (const req of responses) {
      follow(subscribers, req, { type: 'selected' });
      if (state) body(req, state, 'live');
      const cursor = departures.get(req);
      departures.delete(req);
      body(req, cursor?.epoch === epoch ? catchUp(cursor.after, cursor.corrections) : cold ??= reset(), 'reset');
    }
  };
  const message: (message: AgentMessage, phase: "start" | "update" | "end", ended?: number, attachments?: Attachment[], send?: { id: string; text: string }) => Item | undefined = applyMessage;
  const textTime = (index: number, edge: "started" | "ended", at: number): void => {
    if (assistant !== undefined) { pendingTimes.push({ seq: assistant, index, edge, at }); schedule(); }
  };
  const append = (value: { kind: 'notify'; sendId?: string; topic?: TopicId; level: NotifyLevel; text: Text } | { kind: 'command'; sendId?: string; topic?: TopicId; result: CommandResult } | Pick<Extract<Item, { kind: 'retopic' }>, 'kind' | 'ranges' | 'topic'>): void => {
    flush();
    const item: Item = { seq: items.length, revision: 0, at: Date.now(), final: !(value.kind === 'command' && value.result.type === 'compaction' && value.result.state.type === 'running'), ...value };
    items.push(item); publish(item); flush();
  };
  const notify = (text: string, level: NotifyLevel, topic?: TopicId, sendId?: string): void => append({ kind: 'notify', ...(sendId ? { sendId } : {}), ...(topic ? { topic } : {}), level, text: cap(text, MAX_WEBVIEW_RESULT_BYTES) });
  const state = (record: State): void => {
    const settled = currentState?.turn && !record.turn;
    currentState = { ...record, type: 'state' }; broadcast(currentState);
    if (settled) flush();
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
    for (const response of subscribers) response.end();
    subscribers.clear();
  };
  const handle = (request: IncomingMessage, req: ServerResponse, address: ViewAddress = { type: "selected" }): boolean => {
    const url = new URL(request.url ?? "/", "http://ko");
    if (request.method === "GET" && url.pathname.startsWith("/images/")) {
      const image = images.get(url.pathname.slice(8));
      if (!image) { respond(req, 404, "{}"); return true; }
      void serveFile(req, image.path, image.ref.id + "." + (imageExtensions[image.ref.mimeType] ?? "bin"), 410);
    } else if (request.method === 'GET' && url.pathname === '/history') {
      const history: string[] = [];
      for (let index = items.length - 1; index >= 0 && history.length < 100; index--) {
        const item = items[index];
        const text = (item?.kind === 'user' ? item.text : item?.kind === 'bash' ? (item.excludeFromContext ? '!!' : '!') + item.command : '').trim();
        if (text && history.at(-1) !== text) history.push(text);
      }
      respond(req, 200, JSON.stringify({ entries: history }));
    } else if (request.method === "GET" && url.pathname === "/items") {
      flush();
      const before = Number(url.searchParams.get("before"));
      const topic = parseRootSelection(url.searchParams.get('topic'));
      if (!Number.isSafeInteger(before) || before < 0 || (topics ? !topic : url.searchParams.has('topic'))) respond(req, 400, JSON.stringify({ error: 'The history scope is invalid' }));
      else respond(req, 200, JSON.stringify({ epoch, ...window(before, topic) }));
    } else if (request.method === "GET" && url.pathname === "/events") {
      if (counters) counters.opens++;
      req.once("close", () => forget(req));
      flush();
      req.writeHead(200, { "Content-Type": "text/event-stream" });
      if (currentState) body(req, frame(JSON.stringify(currentState)), "live");
      if (url.searchParams.get("epoch") === epoch) {
        if (counters) counters.cursors++;
        const after = Number(url.searchParams.get("after") ?? -1);
        if (!Number.isSafeInteger(after) || after < -1) { body(req, ""); return true; }
        body(req, catchUp(after), "reset");
      } else { if (counters) counters.resets++; body(req, reset(), "reset"); }
      if (req.writableEnded || req.destroyed) return true;
      follow(subscribers, req, address, undefined, url.searchParams.has("koa"));
      if (counters) body(req, frame(JSON.stringify(flushRecord(counters.bytes, counters.flushes))), "live");
    } else return false;
    return true;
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
      if (!range) return { type: 'invalid' as const };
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
  const readRuns = (asked: string, refs: readonly Ref[]) => {
    const result = iterateRuns(asked, refs);
    return result.type !== 'details' ? result : { ...result, groups: result.groups.map(({ ref, items }) => ({ ref, items: [...items] })) };
  };
  return {
    readRuns, iterateRuns, items: (): readonly Item[] => items,
    get epoch() { return epoch; },
    userIndex(at: number) { return userIndices.get(at) ?? 0; },
    messageAt(seq: number): { type: 'user'; at: number; index: number } | { type: 'post'; at: number; call: string } | undefined { const item = items[seq]; return item?.kind === 'user' ? { type: 'user', at: item.at, index: item.index } : item?.kind === 'assistant' && item.post ? { type: 'post', at: item.at, call: item.post.call } : undefined; },
    post(call: string, topic: TopicId, text: string, at: number) { flush(); post(call, topic, text, at); flush(); },
    completeToolCall(call: string) { completedCalls.add(call); flush(); },
    postAt(call: string) { flush(); return posts.get(call)?.at ?? postStarts.get(call); },
    newestPosts() {
      const newest = new Map<TopicId, number>();
      for (const { topic, at } of storedPosts()) newest.set(topic, Math.max(at, newest.get(topic) ?? 0));
      return newest;
    },
    hasUnread(target: TopicId, seen: number) {
      for (const { item, topic, at } of storedPosts()) if (topic === target && at > seen && countedMessage(item)) return true;
      return false;
    },
    unreadTopics: () => unreadRecord?.topics ?? [],
    seenChanged() { unreadDirty = true; flush(); },
    topicActivity,
    hasTopicActivity: (id: TopicId) => history?.maxima.has(id) ?? false,
    lastAssistantText(topic?: TopicId): string | undefined {
      flush();
      const target = bound && topic ? resolveTopic(bound, topic) : topic;
      const item = items.findLast(row => row.kind === 'assistant' && countedMessage(row) && (!topics || target !== undefined && itemTopic(row) === target));
      return item?.kind === 'assistant' ? item.blocks.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n') : undefined;
    },
    retopic(seq: number, topic: TopicId) {
      flush();
      const row = items[seq], tool = row?.kind === 'assistant' && row.post ? tools.get(row.post.call) : undefined;
      if (tool) {
        if (!sent.has(tool.item.seq)) sent.set(tool.item.seq, { ...tool.item, topic: itemTopic(tool.item), blocks: tool.item.blocks.map(block => ({ ...block })) });
        tool.block.post = { type: 'topic', topic }; publish(tool.item);
      }
      append({ kind: 'retopic', ranges: [[seq, seq]], topic });
    },
    command, attachmentPath, itemFile, release, show, subscribed: () => subscribers.size !== 0, expire: (parent: string) => expire(subscribers, parent), message, textTime, annotation, appendEntry, rebuild, toolRunning, toolPartial, toolDone, state, notify, handle, close, get metrics() { return counters && { ...counters, subscribers: subscribers.size }; } };
}
