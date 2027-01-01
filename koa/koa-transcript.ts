import { resolveTopicRef, resolveTopic, watchTopics, type MessageKey, type TopicChange, type Topics, readersOf } from './koa-topics.ts';
import { refuse } from './koa-program.ts';
import { createStage } from './row-stage.ts';
import { sessionFields } from './steps.ts';
import { parseTopicId, parseRootSelection, type TopicId } from './records.ts';
import { finalItemRef, isUnfiled, liveSource, mergePostBuckets, openWork, runParts } from './runs.ts';
import { bodyRange, extendWork, work } from './koa-run-feed.ts';
import { createNotices, type NewNotice } from './koa-notices.ts';
import { historyFacts, newHistory, type HistoryMetrics } from './koa-history.ts';
import { applyResult, bodyEntries, capText, emptyItem, factOfItem, factOfRow, itemOf, messageBlocks, newAssistant, notRun, sameBlock, sameTiming, type AssistantMessage, type Fact, type ToolBlock, type ToolResult } from './koa-item.ts';
import type { ItemRow, Store, StoredEntry } from './koa-contract.ts';

import { later } from "./koa-timer.ts";
import { fileBlob } from "./koa-file.ts";
import { createHash } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { imageInfo, imageExtensions } from "./koa-image.ts";
import { type Person, pathArg, through, type Assistant, type Block, type CommandResult, type FullItem, type ImageRef, type Item, type MovedTurn, type NotifyLevel, type PageRecord, type PostTarget, type Ref, type RowCursor, type RowFeedRecord, type RowScope, type RowWorkScope, type State, type Text, type WireItem, type Work } from "./koa-records.ts";
import { send, follow, expire, closeFeeds, broadcastRecord, type Subscriber, whenWritten } from "./koa-feed.ts";
import { cleanLine } from "./line.ts";
import { mintId, errorText, isRecord, type Content } from "./text.ts";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

const WINDOW_MESSAGES = 100, NAME_BYTES = 4 * 1024;
const DETAIL_ITEMS = 100;
const HOT_ITEMS = 400;

export const assistantText = (item: Assistant, separator = '\n') => item.blocks.flatMap(block => block.type === 'text' ? [block.text] : []).join(separator);
const rowKey = (row: Pick<ItemRow, 'entry' | 'part'>) => `${row.entry}:${row.part}`;

// A slot with no row lives only in memory, so its body stays.
type Slot = { fact: Fact; revision: number; run?: number } & ({ row: ItemRow; body?: Item } | { row?: undefined; body: Item });
type Post = { seq?: number; row?: ItemRow; started?: number; complete?: true };
type Range = Work | { kind: 'body' };
type Stage = ReturnType<typeof createStage>;

export function transcript({ dir, flushMs, metrics = false, verifyRows = false, topics, topicSeenAt, activityChanged, turnChanged, unreadChanged, historyMetrics }: { dir: string; flushMs: number; metrics?: boolean; verifyRows?: boolean; topics?: () => Topics; topicSeenAt?: (topic: TopicId, reader?: string) => number | undefined; activityChanged?: () => void; turnChanged?: () => void; unreadChanged?: () => void; historyMetrics?: HistoryMetrics }) {
  const root = topics !== undefined;
  let bound = topics?.();
  let slots: Slot[] = [], runCount = 0;
  const seqs = new Map<string, number>(), posts = new Map<string, Post>(), postCalls = new Map<number, Set<string>>(), waiting = new Map<number, ItemRow>();
  const hot = new Set<number>(), moving = new Set<readonly number[]>();   // moving: the bodies that each prepared move needs
  let hotLimit = HOT_ITEMS, reading = 0;
  let source: { store: Store; id: string } | undefined, loading: Promise<void> | undefined;
  const resolve = (topic: TopicId) => bound ? resolveTopic(bound, topic) : topic;
  const topicOf = (seq: number): TopicId | undefined => { const topic = slots[seq]?.fact.topic; return topic && resolve(topic); };
  const wireItem = (seq: number, item: Item): FullItem => {
    const topic = topicOf(seq), { revision, row } = slots[seq], owner = { revision, ...(topic && { topic }) };
    switch (item.kind) {
      case 'assistant': {
        const { lifecycle, ...wire } = item;
        return { ...wire, ...owner, blocks: wire.blocks.map(block => block.type === 'tool' && block.post?.type === 'topic' ? { ...block, post: { type: 'topic' as const, topic: resolve(block.post.topic) } } : block) };
      }
      case 'user': { const { index, ...wire } = item; return { ...wire, ...owner }; }
      case 'agent': { const { index, topic: _own, ...wire } = item; return { ...wire, ...owner, ...(topic && row?.movable && { movable: true as const }) }; }
      case 'job': case 'notice': case 'bash': case 'failure': case 'command': { const { topic: _own, ...wire } = item; return { ...wire, ...owner }; }
      case 'unshown': { const { stored, ...wire } = item; return { ...wire, revision }; }
      default: return { ...item, revision };
    }
  };
  const imageDir = join(dir, "images");
  const images = new Map<string, { ref: ImageRef; path: string; digest: string }>();
  const rmImage = (path: string) => { try { rmSync(path, { recursive: true, force: true }); } catch (error) { report(error); } };
  const saveImages = (prefix: string, content: Content, previous: ImageRef[] = []): ImageRef[] => {
    const refs: ImageRef[] = [];
    if (typeof content !== "string") for (const block of content) {
      if (block.type !== "image") continue;
      const bytes = Buffer.from(block.data, "base64"), id = prefix + "." + refs.length;
      const digest = createHash("sha1").update(bytes).digest("hex");
      const old = images.get(id);
      if (old?.digest === digest) { refs.push(old.ref); continue; }
      const path = join(imageDir, id);
      let saved = digest;
      try { mkdirSync(imageDir, { recursive: true, mode: 0o700 }); writeFileSync(path + ".tmp", bytes, { mode: 0o600 }); renameSync(path + ".tmp", path); }
      // Only a request for this image fails, and the next read of its item writes it again.
      catch (error) { report(error); saved = ''; rmImage(path); }
      const ref: ImageRef = { id, revision: old ? old.ref.revision + 1 : 0, bytes: bytes.length, ...(imageInfo(bytes) ?? { mimeType: "application/octet-stream" }) };
      images.set(id, { ref, path, digest: saved }); refs.push(ref);
    }
    for (const ref of previous.slice(refs.length)) { const saved = images.get(ref.id); if (saved) rmSync(saved.path, { force: true }); images.delete(ref.id); }
    return refs;
  };
  const counters = metrics ? { flushes: 0, bytes: 0, highWater: 0, opens: 0, resets: 0, cursors: 0, caps: 0 } : undefined;
  let currentState: Extract<PageRecord, { type: "state" }> | undefined;
  let epoch = mintId();
  let streaming: Assistant | undefined;
  const ended = new WeakMap<AgentMessage, Assistant>();
  const subscribers = new Set<Subscriber>(), rowSubscribers = new Set<Subscriber>();
  let stage: Stage | undefined, installed = 0, lastRowVersion = -1;
  type RowTiming = { max: number; count: number; samples: { ms: number; scopes: number }[]; maxScopes: Stage['scopeTimes'] };
  const rowTimes: { unchanged: RowTiming; changed: RowTiming } | undefined = metrics ? {
    unchanged: { max: 0, count: 0, samples: [], maxScopes: [] }, changed: { max: 0, count: 0, samples: [], maxScopes: [] },
  } : undefined;
  let rowApplyMs = 0;
  const rowMoves = metrics ? { corrected: 0, reopened: 0 } : undefined;
  const tools = new Map<string, { item: Assistant; block: ToolBlock }>();
  let history = bound && newHistory(bound, historyMetrics);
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
  const classify = (seq: number) => historyFacts(slots[seq].fact, topicOf(seq));
  const report = (error: unknown) => { process.stderr.write(`koa: transcript: ${errorText(error)}\n`); };

  let missing: Set<number> | undefined;
  const attempt = <T>(run: () => T): { value: T; missing?: undefined } | { missing: Set<number> } => {
    const outer = missing, own = missing = new Set<number>();
    try {
      const value = run();
      if (!own.size) return { value };
    } catch (error) { if (!own.size) throw error; } finally { missing = outer; }
    return { missing: own };
  };
  const settle = () => { if (missing?.size) throw Error('The bodies are not loaded'); };
  const body = (seq: number): Item | undefined => {
    const item = slots[seq]?.body;
    if (!item && slots[seq]) { if (!missing) throw Error(`The body of item ${seq} is not loaded`); missing.add(seq); }
    return item;
  };
  const final = (item: Assistant): boolean => {
    if (item.post) { const state = tools.get(item.post.call)?.block.state; return !state || state.type === 'done' || state.type === 'not_run'; }
    return item.lifecycle === 'ended' && item.blocks.every(block => block.type !== 'tool' || block.state.type === 'done' || block.state.type === 'not_run');
  };
  const postTarget = (call: string, args: Record<string, unknown>, ended: boolean): PostTarget | undefined => {
    const known = posts.get(call), stored = parseTopicId(known?.row?.topic);
    if (stored) return { type: 'topic', topic: stored };
    if (!bound || typeof args.topic !== 'string') return;
    const keys = Object.keys(args), index = keys.indexOf('topic');
    const ref = ended || known?.complete || index < keys.length - 1 ? resolveTopicRef(bound, args.topic) : undefined;
    return ref?.type === 'known' ? { type: 'topic', topic: ref.topic } : { type: 'name', name: cleanLine(args.topic, NAME_BYTES) };
  };
  const itemFrom = (seq: number, row: ItemRow, entries: ReadonlyMap<number, StoredEntry>, reply?: { seq: number; row: ItemRow }, continues = !!currentState?.turn && seq >= currentState.turn.from): Item =>
    itemOf(row, { seq, revision: slots[seq]?.revision ?? 0, root, entries, reply, final, images: saveImages, target: (call, args) => postTarget(call, args, true), continues });
  const replyOf = (row: ItemRow) => {
    const seq = row.reply && seqs.get(rowKey(row.reply)), target = seq === undefined ? undefined : slots[seq].row;
    return seq !== undefined && target ? { seq, row: target } : undefined;
  };
  const fetch = async (wanted: Iterable<number>): Promise<Map<number, Item>> => {
    const from = source, at = epoch, answer = new Map<number, Item>();
    const cold = [...wanted].flatMap(seq => { const slot = slots[seq]; return slot?.row && !slot.body ? [{ seq, slot, row: slot.row, reply: replyOf(slot.row) }] : []; });
    if (!cold.length) return answer;
    if (!from) throw Error('The session is closed');
    const ids = new Set(cold.flatMap(({ row, reply }) => bodyEntries(row, reply?.row)));
    let entries: ReadonlyMap<number, StoredEntry>;
    try { entries = new Map((await from.store.entries([...ids].sort((a, b) => a - b))).map(entry => [Number(entry.id), entry])); }
    catch (error) { if (source !== from) return answer; throw error; }
    if (at === epoch) for (const { seq, slot, row, reply } of cold) if (slots[seq] === slot && slot.row === row && !slot.body) answer.set(seq, itemFrom(seq, row, entries, reply));
    return answer;
  };
  const warm = (seq: number, item: Item) => {
    const slot = slots[seq];
    slot.body = item; hot.add(seq);
    if (item.kind === 'assistant' && !item.post) for (const block of item.blocks) if (block.type === 'tool') tools.set(block.id, { item, block });
    if (slot.fact.first === 'unread') slot.fact = factOfItem(item, slot.fact.topic, slot.row);
  };
  const load = async (wanted: Iterable<number>) => { for (const [seq, item] of await fetch(wanted)) warm(seq, item); };
  const complete = async <T>(run: () => T): Promise<T> => {
    reading++;
    try {
      for (;;) {
        const answer = attempt(run);
        if (!answer.missing) return answer.value;
        await load(answer.missing);
      }
    } finally { reading--; }
  };
  // The one way to an answer that needs bodies: `run` computes it again after each load and changes nothing before settle().
  const whole = async <T>(run: () => T): Promise<T> => {
    for (;;) {
      while (loading) await loading;
      const answer = await complete(() => loading ? undefined : { value: run() });
      if (answer) return answer.value;
    }
  };
  // The seqs of an epoch mean nothing in the next one, and its load publishes everything again.
  const soon = (seqs: ReadonlySet<number>, then: () => void) => {
    const asked = epoch;
    void load(seqs).then(() => { if (asked === epoch) then(); }).catch(error => { if (source) report(error); });
  };

  type Unread = Extract<PageRecord, { type: 'unread' }>;
  // A record for each reader, and one for the stage: threads are one list for all.
  let unreadDirty = true, unreadJoined: Unread | undefined, opening: string | undefined;
  const unreadBy = new Map<string | undefined, Unread>();
  const unreadRecords = (reader: string | undefined) => { const record = unreadBy.get(reader); return record ? [JSON.stringify(record)] : []; };
  const connectedReaders = (): string[] => [...new Set([...subscribers, ...rowSubscribers].flatMap(({ reader }) => reader === undefined ? [] : [reader]))];
  let changing = false;
  const foldChanged = (changes: readonly TopicChange[]) => {
    for (const change of changes) if (change.type === 'merge') {
      unreadDirty = true;
      for (const seq of history?.topicRows(change.source) ?? []) if (ranges.get(head(seq))?.kind === 'work') dirty.add(seq);
    }
    history?.foldChanged(changes, classify, activityBefore);
    if (changing) return;
    refreshThreads();
    notifyTurnTopics();
  };
  if (bound) watchTopics(bound, foldChanged);
  const dirty = new Set<number>();
  const ranges = new Map<number, Range>(), heads = new Map<number, number>();
  let heldWork = new Set<number>();
  const blocked = new Set<number>();
  let publishedTurn: number | undefined;
  const activeShapes = new Map<number, string>();
  const head = (seq: number) => heads.get(seq) ?? seq;
  const wireOf = (seq: number): WireItem | undefined => {
    const { fact, revision } = slots[seq];
    if (isUnfiled(fact.role)) return { kind: 'unshown', seq, at: fact.at, revision, final: true, starts: true };
    const range = ranges.get(seq);
    if (range?.kind === 'work') return { ...range, ...('topic' in range && range.topic && { topic: resolve(range.topic) }), ...('posts' in range && range.posts && { posts: mergePostBuckets(range.posts, resolve) }) };
    const item = body(seq);
    if (!item) return;
    const full = wireItem(seq, item);
    return range && bodyRange(full, slots[seq].run) || full;
  };
  const published = (seqs: Iterable<number>): WireItem[] => [...new Set([...seqs].map(head))].sort((a, b) => a - b).flatMap(seq => wireOf(seq) ?? []);
  const seal = (changed: ReadonlySet<number>, turn: State['turn'], rebuild = false): { emitted: Set<number>; split: boolean } => {
    const emitted = new Set<number>();
    if (!rebuild && changed.size === 0 && publishedTurn === turn?.from) return { emitted, split: false };
    let structureChanged = rebuild || publishedTurn !== turn?.from;
    publishedTurn = turn?.from;
    if (structureChanged) activeShapes.clear();
    const shape = (item: Item) => [item.kind === 'assistant' && item.post && !item.final ? 'pending-post' : '', ...runParts(item).map(part =>
      part.kind === 'boundary' ? 'boundary' : part.kind + (liveSource(item, part.source) ? ':live' : ''))].join('|');
    if (turn && !structureChanged) for (const seq of changed) if (seq >= turn.from) {
      const item = slots[seq].body, next = item && shape(item);
      if (next !== undefined && activeShapes.get(seq) !== next) { structureChanged = true; activeShapes.set(seq, next); }
    }
    let held = heldWork;
    if (structureChanged) {
      const active = turn ? slots.slice(turn.from).flatMap(slot => slot.body ?? []) : [];
      held = turn ? new Set(openWork(active, turn.from).steps.map(source => source.seq)) : new Set();
      for (const item of active) {
        if (!activeShapes.has(item.seq)) activeShapes.set(item.seq, shape(item));
        if (item.kind !== 'assistant' || !item.post || item.final) continue;
        for (let seq = item.seq - 1; seq >= (turn?.from ?? 0) && slots[seq].fact.first !== 'boundary'; seq--) held.add(seq);
      }
    }
    const refresh = new Set([...changed, ...blocked, ...[...heldWork].filter(seq => !held.has(seq))].map(head));
    blocked.clear();
    heldWork = held;
    let split = false;
    for (const seq of new Set([...changed, ...held])) {
      const range = ranges.get(head(seq));
      if (!range || slots[seq].fact.final && !held.has(seq)) continue;
      if (range.kind === 'work' && range.through !== range.seq) return { emitted, split: true };
      ranges.delete(seq); emitted.add(seq);
    }
    const compact = (seq: number): Range | undefined => {
      const slot = slots[seq];
      if (!slot?.fact.final || held.has(seq) || !slot.fact.range) return;
      if (slot.fact.range.role === 'body') return { kind: 'body' };
      if (slot.run !== undefined) return work(slot.fact.range, { id: slot.run, seq, at: slot.fact.at, revision: slot.revision }, topicOf(seq), resolve);
    };
    pendingRanges: for (const seq of [...refresh].sort((a, b) => a - b)) {
      if (head(seq) !== seq) continue;
      const candidate = compact(seq);
      if (!candidate) continue;
      let first = seq, last = seq, result = candidate;
      if (candidate.kind === 'work') {
        const owner = history?.owner(seq);
        const given = (seq: number) => { const fact = slots[seq]?.fact; return fact?.kind === 'agent' || fact?.kind === 'job' ? fact.topic : undefined; };
        const compatible = (other: number) => given(other) === given(seq) && (!history || owner !== undefined && owner === history.owner(other));
        const hasError = (seq: number) => !!slots[seq]?.fact.error;
        const pending = (seq: number) => { const fact = slots[seq]?.fact; return fact?.kind === 'assistant' && fact.call === undefined && !fact.final && !fact.error; };
        if (candidate.role !== 'input' && candidate.role !== 'start' && pending(seq - 1) && compatible(seq - 1)) { blocked.add(seq); continue; }
        const previous = ranges.get(head(seq - 1));
        const joined = previous?.kind === 'work' && !hasError(previous.through) && compatible(previous.seq) ? extendWork(previous, candidate) : undefined;
        let stretch = joined ?? candidate;
        first = stretch.seq;
        for (let next = seq + 1; next < slots.length && !hasError(next - 1) && compatible(next); next++) {
          if (stretch.role === 'work' && pending(next)) { blocked.add(seq); continue pendingRanges; }
          const part = compact(next);
          const joined = part?.kind === 'work' ? extendWork(stretch, part) : undefined;
          if (!joined) break;
          stretch = joined;
        }
        result = stretch; last = stretch.through;
      }
      const old = ranges.get(first);
      if (old?.kind === 'work' && old.through > last) return { emitted, split: true };
      if (!rebuild) slots[first].revision++;
      if (result.kind === 'work') result = { ...result, revision: slots[first].revision };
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
  const pending = new Map<Assistant, { message: AssistantMessage; phase: "update" | "end" }>();
  const pendingTimes: { item: Assistant; index: number; edge: 'started' | 'ended'; at: number }[] = [];
  const pendingTools = new Map<string, ToolResult>();
  let flushTimer: NodeJS.Timeout | null = null;
  const write = (req: Subscriber, text: string | string[], mode: "live" | "reset"): void => send(req, text, mode, counters);
  // The state 'reloading' is the last record of a connected page: the next koa sends the rest.
  let silent = false;
  const tell = (set: Set<Subscriber>, json: string): void => { if (!silent) broadcastRecord(set, json, counters); };
  const reopenUnder = (active: Stage, seq: number) => {
    const membership = history?.membership(seq) ?? 'wide';
    for (const scope of active.scopes()) if (membership === 'wide' || membership !== 'none' && (scope.type === 'agent' || membership.includes(scope.topic))) active.reopen(scope);
  };
  const applyRowsInput = (record: Parameters<Stage['apply']>[0]) => {
    if (!stage) return;
    const start = rowTimes && performance.now();
    const under = record.type === 'item' && record.item.kind !== 'retopic' && through(record.item) < stage.floor ? record.item.seq
      : record.type === 'patch' && record.seq < stage.floor ? record.seq : undefined;
    if (under !== undefined) reopenUnder(stage, under);
    stage.apply(record);
    if (start !== undefined) rowApplyMs += performance.now() - start;
  };
  const broadcast = (record: Extract<PageRecord, { type: 'state' }>): void => {
    applyRowsInput(record);
    if (!subscribers.size && !rowSubscribers.size) return;
    const json = JSON.stringify(record);
    tell(subscribers, json);
    tell(rowSubscribers, json);
  };
  const list = createNotices(record => {
    if (!subscribers.size && !rowSubscribers.size) return;
    const json = JSON.stringify(record);
    tell(subscribers, json);
    tell(rowSubscribers, json);
  });
  const flushRecord = (bytes: number, id: number): Extract<RowFeedRecord, { type: "flush" }> => ({ type: "flush", id, t: Date.now(), bytes });
  const span = (start: number, end: number) => Array.from({ length: Math.max(0, end - start) }, (_, index) => start + index);
  const window = (before: number) => {
    before = head(before);
    const end = Math.min(before, slots.length);
    let start = end, messages = 0;
    const boundary = (seq: number) => slots[seq].fact.first === 'boundary' || slots[seq].fact.first === 'unread' && !body(seq);
    while (start > 0 && messages < WINDOW_MESSAGES) { start--; if (slots[start].fact.counted) messages++; }
    while (start > 0 && start < slots.length && !boundary(start)) start--;
    while (start > 0 && start < end && !(history ? history.messageBoundary(start) : slots[start].fact.role.type === 'input')) start--;
    start = head(start);
    return { items: published(span(start, end)), more: start > 0, from: start < end ? start : before };
  };
  const unreadOf = (posts: readonly { seq: number; topic: TopicId; at: number }[], reader: string | undefined): Unread => {
    const topics = new Map<TopicId, Unread['topics'][number]>();
    for (const { seq, topic, at } of posts) {
      const row = topics.get(topic), seen = row?.at ?? topicSeenAt?.(topic, reader);
      if (seen === undefined || at <= seen) continue;
      if (row) { row.count++; row.first = Math.min(row.first, seq); row.newest = Math.max(row.newest, at); }
      else topics.set(topic, { topic, at: seen, count: 1, first: seq, newest: at });
    }
    return { type: 'unread', epoch, topics: [...topics.values()] };
  };
  const joinedUnread = (records: readonly Unread[]): Unread => {
    if (records.length === 1) return records[0];
    const topics = new Map<TopicId, Unread['topics'][number]>();
    for (const row of records.flatMap(record => record.topics)) {
      const old = topics.get(row.topic);
      topics.set(row.topic, old ? { ...old, at: Math.min(old.at, row.at), first: Math.min(old.first, row.first), count: Math.max(old.count, row.count), newest: Math.max(old.newest, row.newest) } : row);
    }
    return { type: 'unread', epoch, topics: [...topics.values()] };
  };
  const sameUnread = (old: Unread | undefined, next: Unread): boolean => {
    if (old?.epoch !== next.epoch || old.topics.length !== next.topics.length) return false;
    const rows = new Map(next.topics.map(row => [row.topic, row]));
    return old.topics.every(row => {
      const current = rows.get(row.topic);
      return current?.at === row.at && current.count === row.count && current.first === row.first && current.newest === row.newest;
    });
  };
  const updateUnread = (notify: boolean) => {
    if (!topicSeenAt || !unreadDirty) return;
    unreadDirty = false;
    const connected = new Set(connectedReaders());
    if (opening !== undefined) connected.add(opening);
    const wanted = new Set([undefined, ...topics ? readersOf(topics()) : [], ...connected]);
    for (const reader of unreadBy.keys()) if (!wanted.has(reader)) unreadBy.delete(reader);
    const posts = [...storedPosts()].filter(({ seq }) => slots[seq].fact.counted);
    let changed = false;
    for (const reader of wanted) {
      const record = unreadOf(posts, reader);
      if (sameUnread(unreadBy.get(reader), record)) continue;
      unreadBy.set(reader, record);
      changed = true;
      if (!notify) continue;
      const json = JSON.stringify(record);
      for (const set of [subscribers, rowSubscribers]) tell(new Set([...set].filter(subscriber => subscriber.reader === reader)), json);
    }
    const joined = joinedUnread([undefined, ...connected].flatMap(reader => unreadBy.get(reader) ?? []));
    if (!sameUnread(unreadJoined, joined)) {
      unreadJoined = joined;
      if (notify) applyRowsInput(joined);
      refreshThreads();
    }
    if (changed) unreadChanged?.();
  };
  function* storedPosts() {
    for (const { seq, row } of posts.values()) {
      const topic = seq === undefined || !row?.topic ? undefined : topicOf(seq);
      if (seq !== undefined && row && topic) yield { seq, topic, at: row.at };
    }
  }
  const inboxSeqs = (before: number) => history?.inbox(head(before), new Map(unreadJoined?.topics.map(row => [row.topic, row]))) ?? [];
  const refreshThreads = () => {
    const active = stage;
    if (!active || !history) return;
    const answer = attempt(() => published(inboxSeqs(active.floor)));
    if (answer.missing) soon(answer.missing, () => { refreshThreads(); emitRows(); });
    else active.threads(answer.value);
  };
  const firstWindow = () => {
    const next = window(slots.length);
    return { next, threads: history ? published(inboxSeqs(next.items[0]?.seq ?? 0)) : undefined };
  };
  const rowHooks = (active: Stage) => {
    const rows = history;
    return { filing: rows && (() => rows.filing(active.seqs())), past: (scope: RowScope, before: number) => {
      const seq = scope.type === 'topic' ? rows?.lastVisible(scope.topic, before) : Math.min(before, slots.length) - 1;
      return seq === undefined || seq < 0 ? undefined : head(seq);
    } };
  };
  const emitRows = (sendChanges = true, moved?: MovedTurn) => {
    if (!stage) return;
    const active = stage, { filing, past } = rowHooks(active);
    const start = rowTimes && performance.now(), records = active.flush(filing, past, { moved });
    let scopes = active.projectedScopes, verification = active.verifyMs, scopeTimes = active.scopeTimes;
    const publish = (batch: typeof records) => {
      if (sendChanges && rowSubscribers.size) for (const record of batch) tell(rowSubscribers, JSON.stringify(record));
    };
    publish(records);
    if (stage === active && active.size > 2 * installed) {
      const answer = attempt(firstWindow);
      if (answer.missing) soon(answer.missing, () => emitRows());
      else {
        const { next, threads } = answer.value;
        const updates = active.rewindow(next, filing, threads && (() => threads), past);
        installed = active.size;
        scopes += active.projectedScopes; verification += active.verifyMs;
        if (rowTimes) scopeTimes = [...scopeTimes, ...active.scopeTimes];
        publish(updates);
        records.push(...updates);
        trim();
      }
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
  const openStage = (): Stage => {
    if (stage) return stage;
    const { next } = firstWindow();
    settle();
    stage = createStage({ verify: verifyRows, startVersion: lastRowVersion + 1, measure: metrics });
    if (currentState) applyRowsInput(currentState);
    if (unreadJoined) applyRowsInput(unreadJoined);
    applyRowsInput({ type: 'reset', epoch, ...next });
    installed = stage.size;
    refreshThreads();
    emitRows(false);
    const reset = JSON.stringify(stage.reset());
    if (!silent) for (const req of rowSubscribers) write(req, [...unreadRecords(req.reader), reset], 'reset');
    return stage;
  };
  const closeStage = () => {
    if (stage) lastRowVersion = stage.version;
    stage = undefined;
  };
  const sealAll = () => {
    ranges.clear(); heads.clear(); sent.clear(); dirty.clear(); heldWork.clear(); blocked.clear();
    seal(new Set(slots.keys()), currentState?.turn, true);
    unreadDirty = true; updateUnread(false);
    notifyTurnTopics();
    if (!silent) for (const req of subscribers) write(req, unreadRecords(req.reader), 'live');
  };
  const trim = () => {
    if (reading) return;
    const floor = stage?.floor ?? slots.length, from = Math.min(currentState?.turn?.from ?? Infinity, openTurn()?.from ?? Infinity, slots.length - 1);
    const kept = new Set([...inboxSeqs(floor), ...dirty, ...[...moving].flat()]);
    for (const seq of hot) {
      const slot = slots[seq];
      if (!slot.row || !slot.fact.final || seq >= from || kept.has(seq) || seq >= floor && !ranges.has(head(seq))) continue;
      if (slot.body?.kind === 'assistant') for (const block of slot.body.blocks) if (block.type === 'tool') tools.delete(block.id);
      delete slot.body; hot.delete(seq);
    }
    hotLimit = Math.max(HOT_ITEMS, 2 * hot.size);
  };
  const schedule = (): void => {
    if (!flushTimer) flushTimer = later(flush, flushMs);
  };
  const remember = (seq: number, row: ItemRow) => {
    seqs.set(rowKey(row), seq);
    if (row.call !== undefined) postOf(row.call).seq = seq;
  };
  const push = (slot: Slot): number => {
    const seq = slots.length, { kind, call } = slot.fact;
    if (kind === 'assistant' && call === undefined || kind === 'agent' || kind === 'job') slot.run = runCount++;
    slots.push(slot);
    if (slot.row) remember(seq, slot.row);
    return seq;
  };
  const add = (item: Item, topic?: TopicId): void => { dirty.add(push({ fact: factOfItem(item, topic), revision: 0, body: item })); };
  const addRow = (row: ItemRow, item: (seq: number) => Item): Item => {
    const seq = push({ fact: factOfRow(row, root, replyOf(row)?.seq), revision: 0, row });
    const made = item(seq);
    warm(seq, made);
    if (made.kind === 'assistant' && !made.post) slots[seq].fact = factOfItem(made, undefined, row);
    dirty.add(seq);
    return made;
  };
  const postOf = (call: string): Post => {
    let known = posts.get(call);
    if (!known) posts.set(call, known = {});
    return known;
  };
  const publish = (item: Item): void => { dirty.add(item.seq); };
  const post = (call: string, topic: TopicId, text: string): void => {
    const known = postOf(call), item = known.seq === undefined ? undefined : slots[known.seq].body;
    if (item?.kind !== 'assistant') {
      known.seq = slots.length;
      add(newAssistant({ post: { call }, seq: slots.length, revision: 0, at: known.started ?? Date.now(), blocks: [{ type: 'text', text }], stop: '', error: '', lifecycle: 'ended' }, final), topic);
      return;
    }
    const slot = slots[item.seq], [block] = item.blocks;
    if (block?.type === 'text' && block.text === text && slot.fact.topic === topic) return;
    item.blocks = [{ type: 'text', text }]; slot.fact.topic = topic;
    publish(item);
  };
  const applyAssistant = (item: Assistant, message: AssistantMessage, ended: boolean): void => {
    item.blocks = messageBlocks(message, root, (call, args) => postTarget(call, args, ended), item.blocks, call => tools.get(call)?.block);
    for (const [index, block] of item.blocks.entries()) {
      if (block.type !== 'tool') continue;
      tools.set(block.id, { item, block });
      const call = message.content[index];
      if (block.post?.type === 'topic' && call.type === 'toolCall' && typeof call.arguments.message === 'string' && !posts.get(block.id)?.row?.topic) post(block.id, block.post.topic, call.arguments.message);
    }
    item.stop = message.stopReason;
    item.error = message.stopReason === "aborted" ? "" : message.errorMessage ?? "";
    item.lifecycle = ended ? "ended" : "streaming";
    if (ended && (message.stopReason === "error" || message.stopReason === "aborted")) {
      notRun(item.blocks);
      for (const block of item.blocks) if (block.type === 'tool' && block.state.type === 'not_run') emptyPost(block.id);
    }
    publish(item);
  };
  const emptyPost = (call: string) => {
    const seq = posts.get(call)?.seq, row = seq === undefined ? undefined : slots[seq].body;
    if (row?.kind === 'assistant') { row.blocks = [{ type: 'text', text: '' }]; publish(row); }
  };
  // A block that did not run belongs to a final item, and a reader may keep what it made of it. Its result makes a new block.
  const answering = (tool: { item: Assistant; block: ToolBlock }): ToolBlock => {
    if (tool.block.state.type === 'not_run') { const old = tool.block; tool.block = { ...old }; tool.item.blocks[tool.item.blocks.indexOf(old)] = tool.block; }
    return tool.block;
  };
  const flush = (moved?: MovedTurn): void => {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    for (const [item, held] of pending) {
      pending.delete(item);
      try { applyAssistant(item, held.message, held.phase === "end"); } catch (error) { report(error); }
    }
    for (const { item, index, edge, at } of pendingTimes.splice(0)) {
      const block = item.blocks[index];
      if (block?.type === 'thinking' || block?.type === 'output') { block[edge] = at; publish(item); }
    }
    for (const [id, held] of pendingTools) {
      pendingTools.delete(id);
      try {
        const found = tools.get(id);
        if (!found) continue;
        const block = answering(found), { item } = found, previous = "result" in block.state ? block.state.result?.images : undefined;
        applyResult(block, held, saveImages(item.seq + "." + item.blocks.indexOf(block), held.content, previous));
        const post = posts.get(id)?.seq;
        if (held.type === 'done' && post !== undefined) { if (held.error) emptyPost(id); dirty.add(post); }
        publish(item);
      } catch (error) { report(error); }
    }
    const changed = new Set(dirty);
    for (const seq of changed) {
      const { body, row, fact } = slots[seq];
      if (body?.kind !== 'assistant' && row) continue;
      if (body) slots[seq].fact = factOfItem(body, fact.topic, row);
      if (body?.kind === 'assistant' && !body.post) for (const block of body.blocks) {
        const post = block.type === 'tool' ? posts.get(block.id)?.seq : undefined;
        if (post !== undefined) changed.add(post);
      }
    }
    if (history && (changed.size || history.length < slots.length)) history.update(changed, classify, slots.length, activityBefore);
    if (loading) return;
    const sealed = seal(dirty, currentState?.turn);
    if (sealed.split) {
      epoch = mintId(); closeStage(); sealAll();
      void show().catch(report);
      return;
    }
    const changedHeads = new Set([...dirty].map(head).concat([...sealed.emitted])), late = new Set<number>();
    for (const seq of changedHeads) {
      const slot = slots[seq], item = slot.body, topic = topicOf(seq);
      if (ranges.has(seq) || isUnfiled(slot.fact.role)) {
        const answer = attempt(() => wireOf(seq));
        if (answer.missing) late.add(seq); else if (answer.value) applyRowsInput({ type: 'item', item: answer.value });
        continue;
      }
      if (slot.fact.call !== undefined && slot.fact.stored) unreadDirty = true;
      const previous = sent.get(seq);
      if (item?.kind === "assistant" && previous && previous.topic === topic && item.blocks.length === previous.blocks.length) {
        const blocks = item.blocks.flatMap<{ index: number; suffix: string } | { index: number; block: Block }>((block, index) => {
          const old = previous.blocks[index];
          if (sameBlock(block, old)) return [];
          if (block.type !== "tool" && old.type === block.type && block.redacted === old.redacted && (block.type === 'text' || sameTiming(block, old)) && block.text.startsWith(old.text)) return [{ index, suffix: block.text.slice(old.text.length) }];
          return [{ index, block }];
        });
        if (blocks.length || item.final !== previous.final || item.stop !== previous.stop || item.error !== previous.error || item.ended !== previous.ended) {
          const baseRevision = slot.revision++;
          applyRowsInput({ type: "patch", seq, baseRevision, revision: slot.revision, blocks, final: item.final, stop: item.stop, error: item.error, ended: item.ended });
        }
      } else {
        slot.revision++;
        if (item) applyRowsInput({ type: "item", item: wireItem(seq, item) });
        else if (stage && seq < stage.floor) reopenUnder(stage, seq);
        else if (stage) late.add(seq);
      }
      if (item?.kind === "assistant" && !item.final) sent.set(seq, { ...item, topic, blocks: item.blocks.map((block) => ({ ...block })) });
      else sent.delete(seq);
    }
    if (late.size) soon(late, () => { for (const seq of late) dirty.add(seq); flush(); });
    if (counters && dirty.size) { counters.flushes++; if (rowSubscribers.size) tell(rowSubscribers, JSON.stringify(flushRecord(counters.bytes, counters.flushes))); }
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
    if (hot.size > hotLimit) trim();
  };
  const message = (message: AgentMessage, phase: "start" | "update" | "end", endedAt?: number): Item | undefined => {
    if (message.role !== 'assistant') return;
    if (root) for (const block of message.content) if (block.type === 'toolCall' && block.name === 'post_message') postOf(block.id).started ??= Date.now();
    let item = streaming;
    if (phase === 'start' || !item) {
      item = streaming = newAssistant({ seq: slots.length, revision: 0, at: message.timestamp, blocks: [], stop: "", error: "", lifecycle: "streaming" }, final);
      add(item);
    }
    if (phase === 'start') applyAssistant(item, message, false); else pending.set(item, { message, phase });
    if (phase === "end") { item.ended = endedAt; streaming = undefined; ended.set(message, item); }
    if (phase === "update") schedule(); else flush();
    return item;
  };
  const hide = ({ seq, at }: Item) => {
    const slot = slots[seq], body = emptyItem({ seq, revision: slot.revision, at }, final);
    Object.assign(slot, { body, fact: factOfItem(body, undefined) });
    dirty.add(seq);
  };
  const storedNotice = (item: Item, entry: number): (NewNotice & { entry: number }) | undefined => {
    if (item.kind === 'unshown' && item.stored) return { at: item.at, source: item.stored.source, text: capText(item.stored.text), entry };
  };
  const storedNotices = (after: number) => whole(() => slots.flatMap(({ row }, seq) => row && row.entry > after && (row.kind === 'summary' || root && row.kind === 'notice' && !row.topic) ? [{ seq, entry: row.entry }] : [])
    .slice(-100).flatMap(({ seq, entry }) => { const item = body(seq); return item && storedNotice(item, entry) || []; }));
  const entry = (entry: StoredEntry, live?: AgentMessage): Item[] => {
    const items = entryItems(entry, live);
    for (const item of items) {
      const notice = storedNotice(item, Number(entry.id));
      if (notice && notice.entry > list.through) list.add(notice);
    }
    return items;
  };
  const entryItems = (entry: StoredEntry, live?: AgentMessage): Item[] => {
    flush();
    if (entry.type === 'message' && entry.message.role === 'toolResult') {
      const { toolCallId, content, isError, details, timestamp } = entry.message, found = tools.get(toolCallId);
      if (found && found.block.state.type !== 'done') { pendingTools.set(toolCallId, { type: 'done', content, error: isError, details, at: timestamp }); flush(); }
      return [];
    }
    if (entry.type === 'custom' && isRecord(entry.data) && typeof entry.data.call === 'string' && typeof entry.data.message === 'string') {
      const known = posts.get(entry.data.call), row = known?.row, topic = root ? parseTopicId(row?.topic) : undefined;
      if (!known || !row || row.text !== Number(entry.id) || !topic) return [];
      if (known.seq !== undefined) post(entry.data.call, topic, entry.data.message);
      else if (row.shown) addRow(row, seq => itemFrom(seq, row, new Map([[Number(entry.id), entry]])));
      flush();
      return known.seq === undefined ? [] : [slots[known.seq].body ?? []].flat();
    }
    const id = Number(entry.id), row = waiting.get(id);
    waiting.delete(id);
    const answer = live && ended.get(live), known = seqs.get(rowKey({ entry: id, part: 0 }));
    if (answer && known !== undefined && known !== answer.seq && slots[answer.seq].body === answer) {
      // A load read the row of this answer while the answer still streamed.
      hide(answer);
      const { body } = slots[known];
      if (body) warm(known, body);
      flush();
    }
    if (!row || seqs.has(rowKey(row))) return [];
    if (answer) {
      const slot = slots[answer.seq];
      if (slot.body !== answer) return [];
      Object.assign(slot, { row }); hot.add(answer.seq); remember(answer.seq, row);
      publish(answer); flush();
      return [];
    }
    const reply = replyOf(row), entries = new Map([[id, entry]]);
    if (row.kind === 'annotations') {
      if (reply && !(root && reply.row.kind === 'assistant')) dirty.add(push({ fact: factOfRow(row, root, reply.seq), revision: 0, row }));
      flush();
      return [];
    }
    const item = addRow(row, seq => itemFrom(seq, row, entries, undefined, true));
    flush();
    return [item];
  };
  const moveWindow = (scope: Extract<RowScope, { type: 'topic' }>, seq: number, range?: { from: number; end: number }) => {
    const from = range?.from ?? history?.countedNear(scope.topic, seq, -1), end = range?.end ?? history?.countedNear(scope.topic, seq, 2);
    if (from === undefined || end === undefined) return;
    const rows = rowWindow(scope, from, end, false);
    settle();
    return { from, end, rows };
  };
  // Keeps the bodies that the move of `seq` needs, until the caller ends it: after the commit, also when the commit fails.
  const prepareMove = (seq: number): Promise<() => void> => {
    const asked = epoch;
    return whole(() => {
      const topic = asked === epoch ? topicOf(seq) : undefined;
      const range = stage && topic && seq < stage.floor ? moveWindow({ type: 'topic', topic }, seq) : undefined;
      const seqs = range?.rows.items.map(item => item.seq) ?? [];
      moving.add(seqs);
      return () => { moving.delete(seqs); };
    });
  };
  const planMove = (seq: number, target: TopicId) => {
    const active = stage, from = topicOf(seq), to = resolve(target), moved = from && from !== to ? { from, to, seq } : undefined;
    const scope = moved && active && seq < active.floor ? { type: 'topic' as const, topic: moved.from } : undefined;
    const affected = new Set(scope ? history?.segmentTopics(seq) : []);
    const old = scope && active ? attempt(() => { const range = moveWindow(scope, seq); return range && { range, list: active.historyList(scope, range.rows) }; }) : undefined;
    return () => {
      flush();
      if (scope && active && stage === active) {
        active.reopen({ type: 'topic', topic: target });
        for (const id of history?.segmentTopics(seq) ?? []) affected.add(id);
        for (const id of affected) if (id !== from && id !== target) active.reopen({ type: 'topic', topic: id });
        const before = old && !old.missing ? old.value : undefined, after = before && attempt(() => moveWindow(scope, seq, before.range));
        if (before && after && !after.missing && after.value) {
          const result = active.correct(before.list, after.value.rows);
          if (rowMoves && result) rowMoves[result]++;
        } else {
          active.reopen(scope);
          if (rowMoves) rowMoves.reopened++;
        }
      }
      add({ kind: 'retopic', seq: slots.length, revision: 0, at: Date.now(), final: true, ranges: [[seq, seq]], topic: target });
      flush(moved);
    };
  };
  const postRows = (entry: number) => [...postCalls.get(entry) ?? []].flatMap(call => posts.get(call)?.row ?? []);
  const rememberPost = (row: ItemRow, call: string) => {
    postOf(call).row = row;
    if (!row.part) return;
    let calls = postCalls.get(row.entry);
    if (!calls) postCalls.set(row.entry, calls = new Set());
    calls.add(call);
  };
  const retarget = (row: ItemRow, call: string, topic: TopicId) => {
    const tool = tools.get(call), owner = row.part ? seqs.get(rowKey({ entry: row.entry, part: 0 })) : undefined;
    if (tool) {
      const { item, block } = tool;
      if (block.post?.type === 'topic' && block.post.topic === topic) return;
      if (!sent.has(item.seq)) sent.set(item.seq, { ...item, topic: topicOf(item.seq), blocks: item.blocks.map(block => ({ ...block })) });
      block.post = { type: 'topic', topic };
      publish(item);
    } else if (owner !== undefined && slots[owner].row) {
      slots[owner].fact = factOfRow(slots[owner].row, root, undefined, postRows(row.entry));
      dirty.add(owner);
    }
  };
  const change = (items: readonly ItemRow[], fold: () => void): void => {
    flush();
    const known = items.flatMap(row => {
      const seq = row.call === undefined ? seqs.get(rowKey(row)) : posts.get(row.call)?.seq;
      return seq === undefined || row.kind === 'post' && !row.topic ? [] : [{ row, seq, topic: root ? parseTopicId(row.topic) : undefined }];
    });
    // A first filing has no source to correct. Dirty rows reopen cold destination windows in one flush.
    const moves = known.flatMap(({ row, seq, topic }) => topic && slots[seq].row && slots[seq].row.topic !== row.topic && !isUnfiled(slots[seq].fact.role) ? [planMove(seq, topic)] : []);
    for (const row of items) if (row.call !== undefined) { rememberPost(row, row.call); unreadDirty = true; } else if (!seqs.has(rowKey(row))) waiting.set(row.entry, row);
    const changed = new Set<number>();
    for (const { row, seq, topic } of known) {
      const slot = slots[seq], moved = slot.fact.topic !== topic, filing = moved && isUnfiled(slot.fact.role);
      Object.assign(slot, { row });
      if (row.cut && slot.body?.kind === 'assistant' && slot.body.blocks.length) { slot.body = itemFrom(seq, row, new Map()); dirty.add(seq); }
      if (slot.body) hot.add(seq);
      slot.fact = slot.body?.kind === 'assistant' ? factOfItem(slot.body, topic, row) : factOfRow(row, root, slot.fact.reply, row.kind === 'assistant' ? postRows(row.entry) : []);
      changed.add(seq);
      if (row.kind === 'post') remember(seq, row);
      if (filing || moved && (row.kind === 'agent' || row.kind === 'post' && !tools.has(row.call ?? ''))) dirty.add(seq);
    }
    for (const row of items) { const topic = parseTopicId(row.topic); if (row.call !== undefined && topic) retarget(row, row.call, topic); }
    changing = true;
    try { fold(); } finally { changing = false; }
    history?.update(changed, classify, slots.length, activityBefore);
    refreshThreads();
    for (const move of moves) move();
    flush();
  };
  const openTurn = (): { from: number; since: number } | undefined => {
    for (let seq = slots.length - 1; seq >= 0; seq--) {
      const { fact: { kind, at, call, role }, row } = slots[seq];
      // An input has the time when it was sent, and it can wait behind the work above it.
      if (role.type === 'input') return { from: seq, since: slots.slice(0, seq).reduce((since, { fact, row }) => Math.max(since, fact.at, row?.end ?? 0), at) };
      if (kind === 'assistant' && call === undefined && role.type === 'work' && role.terminal && !row?.aborted) return;
    }
  };
  const install = (rows: readonly ItemRow[], same: boolean) => {
    const old = same ? slots.flatMap(slot => slot.row || slot.fact.kind === 'retopic' ? [] : [slot]) : [], running = same ? new Map(tools) : new Map<string, never>();
    const stored = new Set(rows.flatMap(row => row.call !== undefined && row.topic ? [row.call] : []));
    const added = new Set(rows.flatMap(row => row.kind === 'assistant' && !seqs.has(rowKey(row)) ? [row.at] : []));
    const live = old.filter(({ body, fact }) => body.kind === 'assistant' && (body.post ? !fact.final && !stored.has(body.post.call) : body.lifecycle === 'streaming' || body.blocks.length > 0 && !added.has(body.at)));
    const lines = old.filter(({ fact }) => fact.kind === 'failure' || fact.kind === 'command').sort((a, b) => a.fact.at - b.fact.at);
    const begun = same ? [...posts].filter(([, { started }]) => started !== undefined) : [];
    if (!same) { images.clear(); rmImage(imageDir); streaming = undefined; pendingTools.clear(); list.clear(); }
    epoch = mintId(); closeStage();
    if (bound) watchTopics(bound);
    bound = topics?.(); history = bound && newHistory(bound, historyMetrics);
    slots = []; runCount = 0;
    seqs.clear(); posts.clear(); postCalls.clear(); waiting.clear(); hot.clear(); moving.clear(); tools.clear(); dirty.clear(); sent.clear(); ranges.clear(); heads.clear();
    for (const [call, { started, complete }] of begun) posts.set(call, { started, complete });
    for (const row of rows) if (row.call !== undefined) rememberPost(row, row.call);
    let next = 0;
    const keep = ({ body, fact }: Slot & { row?: undefined }) => {
      body.seq = slots.length; body.revision = 0;
      if (body.kind === 'assistant') for (const block of body.blocks) if (block.type === 'tool') tools.set(block.id, { item: body, block });
      if (body.kind === 'assistant' && body.post) postOf(body.post.call).seq = body.seq;
      push({ body, revision: 0, fact: factOfItem(body, fact.topic) });
    };
    for (const row of rows) {
      while (next < lines.length && lines[next].fact.at < row.at) keep(lines[next++]);
      const reply = replyOf(row);
      if (row.kind === 'post' ? !row.shown : row.kind === 'annotations' && (!reply || root && reply.row.kind === 'assistant')) continue;
      push({ row, revision: 0, fact: factOfRow(row, root, reply?.seq, row.kind === 'assistant' ? postRows(row.entry) : []) });
    }
    for (const slot of [...lines.slice(next), ...live]) keep(slot);
    for (const item of pending.keys()) if (slots[item.seq]?.body !== item) pending.delete(item);
    history?.build(classify, slots.length); activityBefore.clear();
    if (currentState?.turn) {
      const { turn, ...rest } = currentState;
      currentState = same ? Object.assign(rest, { turn: { ...turn, from: openTurn()?.from ?? slots.length } }) : rest;
    }
    if (bound) watchTopics(bound, foldChanged);
    return running;
  };
  const show = () => whole(() => { if (rowSubscribers.size) openStage(); else firstWindow(); });
  const loadSession = async (store: Store, rows: readonly ItemRow[], id: string): Promise<void> => {
    const running = install(rows, !source || source.id === id), own = source = { store, id };
    const turn = () => span(openTurn()?.from ?? slots.length, slots.length);
    const opening = loading = complete(() => { if (source === own) for (const seq of turn()) body(seq); }).then(() => {
      if (source !== own) return;
      for (const seq of turn()) {
        const slot = slots[seq], item = slot.body;
        if (item?.kind !== 'assistant') continue;
        for (const block of item.blocks) if (block.type === 'tool' && (block.state.type === 'pending' || block.state.type === 'not_run')) {
          const before = running.get(block.id)?.block;
          if (before && before.state.type !== 'pending') Object.assign(block, before);
        }
        slot.fact = factOfItem(item, slot.fact.topic, slot.row);
      }
      history?.update(new Set(turn()), classify, slots.length, activityBefore);
      sealAll();
    }).finally(() => { if (loading === opening) loading = undefined; });
    await opening;
    if (source === own) await show();
  };
  const clear = (): void => {
    source = loading = undefined;
    install([], false); sealAll();
    void show().catch(report);
  };

  const textTime = (index: number, edge: "started" | "ended", at: number): void => {
    if (streaming) { pendingTimes.push({ item: streaming, index, edge, at }); schedule(); }
  };
  type Line = { sendId?: string; at: number } & ({ kind: 'failure'; text: Text } | { kind: 'command'; result: CommandResult });
  const append = (value: Line, topic?: TopicId): void => {
    flush();
    add({ seq: slots.length, revision: 0, final: true, ...(topic && { topic }), ...value }, topic);
    flush();
  };
  const notice = (text: string, level: NotifyLevel, source = 'koa'): void => list.add({ at: Date.now(), ...(level !== 'info' && { level }), source, text: capText(text) });
  // True: it is a row. A root has no chat for an answer with no topic.
  const answer = (result: CommandResult, topic?: TopicId, sendId?: string): boolean => {
    if (root && !topic) {
      if (result.type === 'text') notice(result.text.text, result.level);
      else notice(result.type === 'export' ? 'exported ' + result.path : sessionFields(result).map(([name, value]) => name + ' ' + value).join('\n'), 'info');
      return false;
    }
    append({ kind: 'command', at: Date.now(), result, ...(sendId ? { sendId } : {}) }, topic);
    return true;
  };
  const failed = (text: string, topic?: TopicId): void => {
    if (root && !topic) notice(text, 'error');
    else append({ kind: 'failure', at: Date.now(), text: capText(text) }, topic);
  };
  const state = (record: State): void => {
    const settled = currentState?.turn && !record.turn;
    currentState = { ...record, type: 'state' }; broadcast(currentState);
    silent ||= record.life.type === 'reloading';
    if (settled) flush();
    else emitRows();
  };
  const toolRunning = (id: string, at: number): void => {
    flush();
    const found = tools.get(id);
    if (found) { const block = answering(found); block.started = at; block.state = { type: "running" }; publish(found.item); flush(); }
  };
  const toolPartial = (id: string, content: Content): void => {
    pendingTools.set(id, { type: "running", content }); schedule();
  };
  const toolDone = (id: string, content: Content, error: boolean, at: number, durationMs?: number, structuredContent?: unknown, details?: unknown): void => {
    pendingTools.set(id, { type: "done", content, error, at, durationMs, structuredContent, details }); flush();
  };
  const close = (): void => {
    source = undefined;
    if (bound) watchTopics(bound);
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    closeFeeds(subscribers);
    closeFeeds(rowSubscribers);
  };
  const openEvents = (subscriber: Subscriber, view: string): void => {
    flushFor(subscriber.reader);
    if (currentState) write(subscriber, JSON.stringify(currentState), 'live');
    write(subscriber, [...unreadRecords(subscriber.reader), JSON.stringify(list.record())], 'live');
    if (!subscriber.closed) follow(subscribers, subscriber, view);
  };
  // A reader who connects joins the stage's record before their reset.
  const flushFor = (reader: string | undefined) => {
    if (reader === undefined) { flush(); return; }
    opening = reader;
    if (!connectedReaders().includes(reader)) unreadDirty = true;
    try { flush(); } finally { opening = undefined; }
  };
  let reader: (() => void) | undefined;
  const pageHasRows = (): Promise<void> => new Promise(done => {
    const mine = reader = () => { if (reader === mine) reader = undefined; done(); };
    for (const subscriber of rowSubscribers) whenWritten(subscriber, mine);
  });
  const openRows = (subscriber: Subscriber, view: string, cursor?: RowCursor): Promise<void> => {
    if (counters) counters.opens++;
    return whole(() => {
      flushFor(subscriber.reader);
      if (subscriber.closed) return;
      const resumable = stage && cursor?.epoch === stage.epoch && cursor.version === stage.version, active = openStage();
      if (currentState) write(subscriber, JSON.stringify(currentState), 'live');
      if (subscriber.closed) return;
      if (counters) counters[resumable ? 'cursors' : 'resets']++;
      write(subscriber, [...unreadRecords(subscriber.reader), JSON.stringify(list.record()), JSON.stringify(resumable ? { type: 'resume', epoch: active.epoch, version: active.version } : active.reset())], 'reset');
      if (!subscriber.closed) follow(rowSubscribers, subscriber, view, closeStage);
      if (reader) whenWritten(subscriber, reader);
    });
  };
  const historyEntries = (selection?: string) => whole(() => {
    const scope = parseRootSelection(selection);
    if (root ? !scope : selection !== undefined) throw new Error('The history scope is invalid');
    const topic = scope?.type === 'topic' ? resolve(scope.topic) : undefined;
    const entries: string[] = [];
    for (let seq = slots.length - 1, unread = 0; seq >= 0 && entries.length + unread < 100; seq--) {
      const { kind } = slots[seq].fact;
      if (kind !== 'user' && kind !== 'bash' || topic !== undefined && topicOf(seq) !== topic) continue;
      const item = body(seq);
      if (!item) unread++;
      const text = item?.kind === 'user' ? item.text.trim() : item?.kind === 'bash' ? ((item.excludeFromContext ? '!!' : '!') + item.command).trim() : '';
      if (text && entries.at(-1) !== text) entries.push(text);
    }
    return { entries };
  });
  function rowWindow(scope: RowScope, from: number, end: number, more: boolean, selection = { until: from, seqs: new Set<number>() }) {
    const start = selection.until;
    const selected = history && scope.type === 'topic'
      ? [...history.between(scope.topic, start, end), ...history.inputs(start, end)]
      : span(start, Math.min(end, slots.length));
    for (const seq of selected) selection.seqs.add(seq);
    selection.until = end;
    const rows = published(selection.seqs);
    return { items: rows, from, more, filing: history?.filing(rows.map(item => item.seq)) };
  }
  const pageUpper = (scope: RowScope, before: number, count: number): number => {
    if (history && scope.type === 'topic') return history.countedNear(scope.topic, before, count) ?? slots.length;
    for (let seq = before + 1; seq < slots.length; seq++) if (slots[seq].fact.counted && --count === 0) return seq;
    return slots.length;
  };
  const noFeed = () => refuse('The row feed is not open', { kind: 'stale' });
  const rowsPage = (scope: RowScope, before: number) => {
    const asked = epoch;
    return whole(() => {
      flush();
      const selection = scope?.type === 'topic' ? parseRootSelection(scope.topic) : undefined;
      if (!Number.isSafeInteger(before) || before < 0 || (root ? selection?.type !== 'topic' : scope?.type !== 'agent'))
        throw Error('The history scope is invalid');
      if (!stage || !rowSubscribers.size || epoch !== asked) throw noFeed();
      const covered = history && selection?.type === 'topic' ? history.coverage(head(before), selection.topic, WINDOW_MESSAGES) : window(before);
      const from = head(covered.from), selected = { until: from, seqs: new Set<number>() };
      for (let count = 2;; count *= 2) {
        const upper = pageUpper(scope, before, count), b = rowWindow(scope, from, upper, covered.more, selected);
        settle();
        const { answer, common } = stage.page(scope, before, b);
        if (common || upper === slots.length) return { epoch, ...answer };
      }
    });
  };
  const workDetails = (scope: RowWorkScope, keys: readonly string[]) => {
    flush();
    return stage?.workDetails(scope, keys);
  };
  const rowsTop = (scope: RowScope) => {
    const asked = epoch;
    return whole(() => {
      flush();
      const active = stage, before = active?.ownedFrom(scope);
      if (!active || before === undefined || epoch !== asked) throw noFeed();
      const ownUpper = pageUpper(scope, before, 2);
      const upper = ownUpper < slots.length ? ownUpper : history?.nextInput(before) ?? slots.length;
      const first = scope.type === 'topic' ? history?.firstVisible(scope.topic, before) : slots.length && before ? 0 : undefined;
      if (first === undefined) return { type: 'top' as const, epoch, version: active.version, change: { scope, from: before, to: before, rows: [] } };
      for (let count = 1;; count *= 2) {
        let from = first;
        if (history && scope.type === 'topic') from = history.countedNear(scope.topic, before, -count) ?? first;
        else for (let seq = Math.min(before, slots.length) - 1, remaining = count; seq >= 0; seq--) {
          if (slots[seq].fact.counted && --remaining === 0) { from = seq; break; }
        }
        const rows = rowWindow(scope, from, upper, false);
        settle();
        const answer = active.top(scope, rows, before, from === first);
        if (answer) return answer;
      }
    });
  };
  const imageFile = (id: string, key: { epoch: string; revision: number }): Promise<File> => {
    const image = images.get(id);
    if (!image || key.epoch !== epoch || key.revision !== image.ref.revision) throw Error('Image is not available');
    return fileBlob(image.path, image.ref.id + '.' + (imageExtensions[image.ref.mimeType] ?? 'bin'));
  };
  const bodyIn = (asked: string, seq: number) => asked === epoch ? body(seq) : undefined;
  const itemFile = (seq: number, index: number, asked = epoch): Promise<string | undefined> => whole(() => {
    const item = bodyIn(asked, seq);
    if (item?.kind === 'assistant') return pathArg(item.blocks[index]);
    if (item?.kind === 'command' && item.result.type === 'export' && index === 0) return item.result.path;
  });
  const attachmentPath = (seq: number, index: number, asked = epoch): Promise<string | undefined> => whole(() => {
    const item = bodyIn(asked, seq), file = item?.kind === 'user' ? item.attachments[index] : undefined;
    return file?.kind === 'file' ? file.path : undefined;
  });
  async function* details(from: number, end: number, current: () => boolean): AsyncGenerator<FullItem> {
    for (let start = from; start <= end; start += DETAIL_ITEMS) {
      const part = span(start, Math.min(end + 1, start + DETAIL_ITEMS)).filter(seq => !isUnfiled(slots[seq].fact.role)), cold = await fetch(part);
      for (const seq of part) {
        if (!current()) return;
        const item = slots[seq].body ?? cold.get(seq);
        if (item) yield wireItem(seq, item);
      }
    }
  }
  const iterateRuns = (asked: string, refs: readonly Ref[]) => whole(() => {
    flush();
    if (asked !== epoch) return { type: 'stale' as const };
    const groups: { ref: Ref; items: AsyncIterable<FullItem>; current(): boolean }[] = [];
    for (const ref of refs) {
      const slot = slots[ref.seq], range = ranges.get(ref.seq);
      if (!slot || isUnfiled(slot.fact.role) || head(ref.seq) !== ref.seq) return { type: 'invalid' as const };
      const current = () => asked === epoch && slots[ref.seq].revision === ref.revision && head(ref.seq) === ref.seq && ranges.has(ref.seq) === !!range;
      if (range?.kind === 'work' && ref.part === undefined) {
        if (!current()) return { type: 'stale' as const };
        groups.push({ ref, current, items: details(ref.seq, range.through, current) });
        continue;
      }
      const item = body(ref.seq);
      if (!item) continue;
      const wire = wireOf(ref.seq), part = ref.part;
      if (range && wire?.kind === 'work' && wire.role === 'mixed') {
        const index = wire.parts.findIndex(entry => entry.type === 'work' && entry.index === part);
        if (slot.revision !== ref.revision) return { type: 'stale' as const };
        if (part === undefined || index < 0 || item.kind !== 'assistant') return { type: 'invalid' as const };
        const end = wire.parts[index + 1]?.index ?? item.blocks.length;
        groups.push({ ref, current, items: { async *[Symbol.asyncIterator]() {
          yield wireItem(ref.seq, { ...item, blocks: item.blocks.slice(part, end), error: end === item.blocks.length ? item.error : '' });
        } } });
        continue;
      }
      if (part !== undefined || !finalItemRef(item)) return { type: 'invalid' as const };
      if (!current()) return { type: 'stale' as const };
      groups.push({ ref, current, items: details(ref.seq, ref.seq, current) });
    }
    return { type: 'details' as const, epoch, groups };
  });
  async function* newestMessages(): AsyncGenerator<Item> {
    const asked = epoch;
    for (let seq = slots.length - 1; seq >= 0 && asked === epoch; seq--) {
      const { counted } = slots[seq].fact;
      if (!counted) continue;
      const item = slots[seq].body ?? (await fetch([seq])).get(seq);
      if (item && asked === epoch) yield item;
    }
  }
  const inputSeq = (key: MessageKey): number | undefined => key.type === 'post' ? posts.get(key.call)?.seq : seqs.get(rowKey({ entry: key.entry, part: 0 }));
  return {
    load: loadSession, clear, change, entry, message, prepareMove, openTurn,
    items: (): readonly Fact[] => slots.map(slot => slot.fact), newestMessages, notices: list, notice, storedNotices,
    iterateRuns,
    turnTopicIds,
    turnTopics: () => whole((): { topic: TopicId; text: string }[] => {
      flush();
      const hints = new Map(turnTopicIds().map(topic => [topic, '']));
      const open = new Set(hints.keys());
      for (let seq = slots.length - 1; seq >= 0 && open.size; seq--) {
        const { kind, call, role } = slots[seq].fact, topic = topicOf(seq);
        if (topic && open.has(topic) && (kind === 'user' || kind === 'notice' || kind === 'agent' || kind === 'job' || call !== undefined)) {
          const item = body(seq);
          open.delete(topic);
          switch (item?.kind) {
            case 'user': case 'notice': hints.set(topic, item.text); break;
            case 'agent': hints.set(topic, item.text.text); break;
            case 'job': hints.set(topic, item.job.command); break;
            case 'assistant': hints.set(topic, assistantText(item)); break;
          }
        }
        if (role.type === 'input') break;
      }
      return [...hints].map(([topic, text]) => ({ topic, text }));
    }),
    get epoch() { return epoch; },
    messageAt(seq: number): (MessageKey & { at: number; topic?: TopicId; person?: Person }) | undefined {
      const slot = slots[seq], topic = topicOf(seq);
      if (!slot) return;
      const { fact: { kind, at, call }, row } = slot;
      if (call !== undefined) return { type: 'post', call, at, topic };
      if (row && !isUnfiled(slot.fact.role) && (kind === 'user' || topic && row.movable)) return { type: 'entry', entry: row.entry, at, topic, ...(row.person && { person: row.person }) };
    },
    inputSeq,
    unfiledInput(entry: number): { entry: number; at: number; person?: Person } | undefined {
      const seq = inputSeq({ type: 'entry', entry }), fact = seq === undefined ? undefined : slots[seq].fact;
      const person = seq === undefined ? undefined : slots[seq].row?.person;
      return fact && isUnfiled(fact.role) ? { entry, at: fact.at, ...(person && { person }) } : undefined;
    },
    recentTopicMessages: (topic: TopicId, count: number) => whole(() => {
      const messages: { role: 'user' | 'agent'; text: string }[] = [];
      let read = 0;
      for (const seq of history?.recentMessages(topic) ?? []) {
        const item = body(seq);
        if (item?.kind === 'user') messages.push({ role: 'user', text: item.text });
        if (item?.kind === 'assistant') messages.push({ role: 'agent', text: assistantText(item) });
        if (++read === count) break;
      }
      return messages.reverse();
    }),
    // For the voice: the rows after a prompt of the user, without the bodies of the posts that it has said.
    after: (sendId: string, said: ReadonlySet<string>) => whole(() => {
      flush();
      const seq = slots.findLastIndex(({ row }) => row?.kind === 'user' && row.sendId === sendId);
      if (seq < 0) return;
      const later = slots.slice(seq + 1).map(({ fact }, index) => ({ fact, seq: seq + 1 + index }));
      const read = (at: number | undefined): Assistant | undefined => { const item = at === undefined ? undefined : body(at); return item?.kind === 'assistant' ? item : undefined; };
      return {
        topic: topicOf(seq),
        posts: later.flatMap(({ fact: { call, stored, topic }, seq }) => call !== undefined && stored && topic && !said.has(call) ? [{ call, topic: resolve(topic), item: read(seq) }] : []),
        reply: root ? undefined : read(later.findLast(({ fact }) => fact.kind === 'assistant' && fact.counted)?.seq),
        model: read(later.findLast(({ fact }) => fact.kind === 'assistant' && fact.call === undefined)?.seq),
      };
    }),
    taskAndReply: (since: number) => whole(() => {
      flush();
      const task = slots.findIndex(({ fact: { kind, at } }) => at >= since && (kind === 'user' || kind === 'agent')), reply = slots.findLastIndex(({ fact }) => fact.at >= since && fact.kind === 'assistant' && fact.counted);
      return { task: task < 0 ? undefined : body(task), reply: reply < 0 ? undefined : body(reply) };
    }),
    completeToolCall(call: string) { postOf(call).complete = true; flush(); },
    postAt(call: string) { flush(); const known = posts.get(call); return known?.seq === undefined ? known?.started : slots[known.seq].fact.at; },
    newestPosts() {
      const newest = new Map<TopicId, number>();
      for (const { topic, at } of storedPosts()) newest.set(topic, Math.max(at, newest.get(topic) ?? 0));
      return newest;
    },
    firstUnreadAt(target: TopicId, seen: number): number | undefined {
      let first: number | undefined;
      for (const { seq, topic, at } of storedPosts()) if (topic === target && at > seen && (first === undefined || at < first) && slots[seq].fact.counted) first = at;
      return first;
    },
    connectedReaders,
    unreadTopics: (reader?: string) => unreadBy.get(reader)?.topics ?? [],
    seenChanged() { unreadDirty = true; flush(); },
    topicActivity: () => new Map(history?.maxima),
    lastAssistantText: (topic?: TopicId) => whole((): string | undefined => {
      flush();
      const target = topic && resolve(topic);
      const seq = slots.findLastIndex(({ fact }, seq) => fact.kind === 'assistant' && fact.counted && (!root || target !== undefined && topicOf(seq) === target));
      const item = seq < 0 ? undefined : body(seq);
      return item?.kind === 'assistant' ? assistantText(item) : undefined;
    }),
    openEvents, openRows, pageHasRows, historyEntries, rowsPage, rowsTop, workDetails, attachmentPath, itemFile, subscribed: () => subscribers.size + rowSubscribers.size !== 0,
    expire(parent: string) { expire(subscribers, parent); expire(rowSubscribers, parent); }, textTime, toolRunning, toolPartial, toolDone, state, answer, failed, imageFile, close, get metrics() { return counters && { ...counters, subscribers: subscribers.size + rowSubscribers.size, bodies: hot.size, rowTimes, rowMoves }; } };
}
