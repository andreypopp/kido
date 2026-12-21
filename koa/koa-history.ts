import type { Item } from './koa-records.ts';
import type { RootSelection, TopicId } from './records.ts';
import { allOwner, countedMessage, fileStep, filingRole, isFilingMessage, firstRunPart, nextWork, segmentContext, segmentTopics, startFiling, topicMembership, type Filing, type Placed, type Role, type Segment } from './runs.ts';
import { adjustWeight, buildOrder, countBefore, keys, lowerBound, seek, setKey, type Order } from './seq-index.ts';
import { firstTopic, topicListing, type TopicChange, type Topics } from './koa-topics.ts';

export type HistoryMetrics = { nodes: number; members: number; contexts: number; steps: number; entryReads: number };
type Rows = { direct: Order; segments: Order };
type Chat = { own: Rows; replies: Order };
type Facts = { kind: Item['kind']; topic?: TopicId; role: Role; counted: boolean; startsRun: boolean; reply?: number; activity?: number; postAt?: number };
type Entry = Facts & { segment?: Filed; replies?: Set<number> };
type Filed = { segment: Segment; members: number[]; counted: Order; topics: Set<TopicId>; replies: Set<number> };
export function newHistory(topics: Topics, metrics?: HistoryMetrics) {
  let pending: Map<Order, Map<number, number>> | undefined;
  const visitMember = metrics && (() => { metrics.members++; });
  const order = (): Order => metrics ? { visit: () => { metrics.nodes++; } } : {};
  const rows = (): Rows => ({ direct: order(), segments: order() });
  const entries: Entry[] = metrics ? new Proxy<Entry[]>([], { get(array, key, receiver) {
    if (typeof key === 'string' && /^\d+$/.test(key)) metrics.entryReads++;
    return Reflect.get(array, key, receiver);
  } }) : [];
  const chats = new Map<TopicId, Chat>();
  const byTopic = new Map<TopicId, Set<number>>(), byOwner = new Map<TopicId, Set<Filed>>();
  const segments = new Map<Segment, Filed>(), postSegments = new Map<number, Segment>();
  const activity = new Map<TopicId, Order>(), maxima = new Map<TopicId, number>();
  const inputs = order(), wide = rows(), all = rows();
  let frontier = startFiling(new Set());
  const write = (posting: Order, seq: number, weight: number | undefined) => {
    if (!pending) { setKey(posting, seq, weight); return; }
    let rows = pending.get(posting);
    if (weight === undefined) rows?.delete(seq);
    else {
      if (!rows) pending.set(posting, rows = new Map());
      rows.set(seq, weight);
    }
  };
  const weightOf = (filed: Filed) => pending?.get(filed.counted)?.size ?? filed.counted.root?.count ?? 0;
  const chat = (id: TopicId) => {
    let value = chats.get(id);
    if (!value) chats.set(id, value = { own: rows(), replies: order() });
    return value;
  };
  function link<T>(map: Map<TopicId, Set<T>>, id: TopicId | undefined, value: T, add: boolean): void {
    if (!id) return;
    let set = map.get(id);
    if (add) { if (!set) map.set(id, set = new Set()); set.add(value); }
    else if (set?.delete(value) && !set.size) map.delete(id);
  }
  const live = (id: TopicId | undefined) => !id || topicListing(topics, id) === 'live';
  const own = (entry: Entry) => {
    if (entry.segment) return entry.segment.topics;
    const membership = topicMembership(entry);
    if (typeof membership !== 'string') return membership;
  };
  const replyLinks = (target: Entry, seq: number, add: boolean) => {
    const weight = add ? 0 : undefined;
    if (topicMembership(target) === 'none') return;
    if (!add || live(allOwner(target.topic, target.segment?.segment))) write(all.direct, seq, weight);
    for (const id of own(target) ?? []) write(chat(id).replies, seq, weight);
  };
  const direct = (entry: Entry, seq: number, add: boolean) => {
    if (entry.reply !== undefined) {
      const target = entries[entry.reply];
      if (add) { (target.replies ??= new Set()).add(seq); target.segment?.replies.add(seq); }
      else { target.replies?.delete(seq); target.segment?.replies.delete(seq); }
      replyLinks(target, seq, add); return;
    }
    const membership = topicMembership(entry), weight = add ? Number(entry.counted) : undefined;
    if (membership === 'none') return;
    if (membership === 'wide') write(wide.direct, seq, weight);
    else for (const id of membership) write(chat(id).own.direct, seq, weight);
    if (!add || live(entry.topic)) write(all.direct, seq, weight);
    for (const reply of entry.replies ?? []) replyLinks(entry, reply, add);
  };
  const allSegment = (filed: Filed, add: boolean) => {
    if (!filed.members.length) return;
    const owner = allOwner(undefined, filed.segment);
    if (!add || live(owner)) write(all.segments, filed.members[0], add ? weightOf(filed) : undefined);
  };
  const segmentPostings = (filed: Filed, add: boolean) => {
    if (!filed.members.length) return;
    const key = filed.members[0], weight = add ? weightOf(filed) : undefined;
    if (filed.topics.size) for (const id of filed.topics) write(chat(id).own.segments, key, weight);
    else write(wide.segments, key, weight);
    allSegment(filed, add);
  };
  const getSegment = (segment: Segment) => {
    let value = segments.get(segment);
    if (!value) {
      value = { segment, members: [], counted: order(), topics: new Set(segmentTopics(segment)), replies: new Set() };
      segments.set(segment, value);
      link(byOwner, allOwner(undefined, segment), value, true);
    }
    return value;
  };
  const addMember = (segment: Segment, seq: number) => {
    const filed = getSegment(segment), entry = entries[seq];
    entry.segment = filed; filed.members.push(seq);
    if (entry.counted) write(filed.counted, seq, 1);
    if (filed.members.length === 1 || entry.counted) segmentPostings(filed, true);
    for (const reply of entry.replies ?? []) { filed.replies.add(reply); replyLinks(entry, reply, true); }
  };
  const changedSegment = (segment: Segment, previousOwner: TopicId | undefined, owner: TopicId | undefined, edit: { topic: TopicId; type: 'add' | 'replace' } | undefined) => {
    const old = segments.get(segment);
    if (!old) return;
    if (previousOwner !== owner) {
      link(byOwner, previousOwner, old, false);
      link(byOwner, owner, old, true);
      if (live(previousOwner) !== live(owner)) {
        allSegment(old, live(owner));
        for (const reply of old.replies) write(all.direct, reply, live(owner) ? 0 : undefined);
      }
    }
    if (!edit) return;
    const { type, topic } = edit, wasWide = !old.topics.size;
    if (type === 'replace') for (const id of old.topics) {
      if (id === topic) continue;
      if (old.members.length) write(chat(id).own.segments, old.members[0], undefined);
      for (const reply of old.replies) write(chat(id).replies, reply, undefined);
      old.topics.delete(id);
    }
    if (!old.topics.has(topic)) {
      if (old.members.length) {
        if (wasWide) write(wide.segments, old.members[0], undefined);
        write(chat(topic).own.segments, old.members[0], weightOf(old));
        for (const reply of old.replies) write(chat(topic).replies, reply, 0);
      }
      old.topics.add(topic);
    }
  };
  const clearSegment = (filed: Filed) => {
    segmentPostings(filed, false);
    link(byOwner, allOwner(undefined, filed.segment), filed, false);
    segments.delete(filed.segment);
    if (filed.segment.end.type === 'posts') for (const post of filed.segment.end.messages) if (postSegments.get(post.seq) === filed.segment) postSegments.delete(post.seq);
    for (const reply of filed.replies) {
      write(all.direct, reply, undefined);
      for (const id of filed.topics) write(chat(id).replies, reply, undefined);
    }
  };
  const step = (state: ReturnType<typeof startFiling>, seq: number, entry: Entry, closing = false) => {
    if (metrics) metrics.steps++;
    if (entry.role.type !== 'post') postSegments.delete(seq);
    fileStep(state, { seq, topic: entry.topic }, entry.role, addMember, (segment, previousOwner, owner, topic) => {
      changedSegment(segment, previousOwner, owner, topic);
      if (entry.role.type === 'post') postSegments.set(seq, segment);
    }, (segment, tail, members) => {
      clearSegment(getSegment(tail));
      for (const seq of members) addMember(segment, seq);
    }, closing);
    if (closing) return;
    if (entry.role.type === 'input') write(inputs, seq, 0);
    if (!entry.segment) direct(entry, seq, true);
  };
  const setActivity = (entry: Facts, add: boolean) => {
    const id = entry.topic, at = entry.activity;
    if (id === undefined || at === undefined) return;
    let bucket = activity.get(id);
    if (!bucket) activity.set(id, bucket = {});
    adjustWeight(bucket, at, add ? 1 : -1);
    const max = seek(bucket, Infinity, 'previous');
    if (max === undefined) { activity.delete(id); maxima.delete(id); }
    else maxima.set(id, max);
  };
  const append = (classify: (seq: number) => Facts, end: number, before?: Map<TopicId, number | undefined>) => {
    for (let seq = entries.length; seq < end; seq++) {
      const entry = classify(seq);
      if (before && entry.topic && entry.activity !== undefined && !before.has(entry.topic)) before.set(entry.topic, maxima.get(entry.topic));
      entries.push(entry); link(byTopic, entry.topic, seq, true); setActivity(entry, true);
      step(frontier, seq, entry);
    }
  };
  const build = (classify: (seq: number) => Facts, end: number) => {
    pending = new Map();
    try {
      append(classify, end);
      for (const [posting, weights] of pending) buildOrder(posting, [...weights].sort(([a], [b]) => a - b));
    } finally { pending = undefined; }
  };
  const update = (changed: ReadonlySet<number>, classify: (seq: number) => Facts, end: number, before: Map<TopicId, number | undefined>) => {
    const updates = new Map<number, Facts>(), cuts: number[] = [];
    for (const seq of changed) {
      const old = entries[seq];
      if (!old) continue;
      const next = classify(seq);
      if (old.topic !== next.topic || old.activity !== next.activity) {
        for (const id of [old.topic, next.topic]) if (id && !before.has(id)) before.set(id, maxima.get(id));
        setActivity(old, false); setActivity(next, true);
      }
      if (old.topic !== next.topic) { link(byTopic, old.topic, seq, false); link(byTopic, next.topic, seq, true); }
      if (old.kind !== next.kind || old.topic !== next.topic || old.role.type !== next.role.type || old.role.type === 'work' && next.role.type === 'work' && old.role.terminal !== next.role.terminal) {
        updates.set(seq, next);
        if (old.role.type !== 'inert' || next.role.type !== 'inert') cuts.push(seq);
      } else {
        if (old.counted !== next.counted) {
          const filed = old.segment;
          if (filed) {
            setKey(filed.counted, seq, next.counted ? 1 : undefined);
            segmentPostings(filed, true);
          } else direct(old, seq, false);
          Object.assign(old, next);
          if (!filed) direct(old, seq, true);
        } else Object.assign(old, next);
      }
    }
    const intervals: { from: number; end: number }[] = [];
    for (const seq of cuts.sort((a, b) => a - b)) {
      const from = seek(inputs, seq, 'previous') ?? 0, end = seek(inputs, seq + 1, 'lower') ?? entries.length;
      const previous = intervals.at(-1);
      if (previous && from <= previous.end) previous.end = end;
      else intervals.push({ from, end });
    }
    for (const interval of intervals) {
      const removed = new Set<Filed>();
      for (let seq = interval.from; seq < interval.end; seq++) {
        const entry = entries[seq];
        if (entry.segment) removed.add(entry.segment);
      }
      const state = startFiling(new Set());
      for (const filed of removed) clearSegment(filed);
      for (let seq = interval.from; seq < interval.end; seq++) if (!entries[seq].segment) direct(entries[seq], seq, false);
      for (let seq = interval.from; seq < interval.end; seq++) {
        const entry = entries[seq];
        if (entry.role.type === 'input') write(inputs, seq, undefined);
        delete entry.segment;
        Object.assign(entry, updates.get(seq)); updates.delete(seq);
      }
      for (let seq = interval.from; seq < interval.end; seq++) step(state, seq, entries[seq]);
      if (interval.end < entries.length) step(state, interval.end, entries[interval.end], true);
      else frontier = state;
    }
    for (const [seq, next] of updates) {
      const entry = entries[seq]; direct(entry, seq, false); Object.assign(entry, next); direct(entry, seq, true);
    }
    append(classify, end, before);
  };
  const archive = (topic: TopicId) => {
    for (const seq of byTopic.get(topic) ?? []) {
      const entry = entries[seq];
      if (entry.segment || entry.topic !== topic) continue;
      write(all.direct, seq, live(topic) ? Number(entry.counted) : undefined);
      for (const reply of entry.replies ?? []) write(all.direct, reply, live(topic) ? 0 : undefined);
    }
    for (const filed of byOwner.get(topic) ?? []) {
      allSegment(filed, live(topic));
      for (const reply of filed.replies) write(all.direct, reply, live(topic) ? 0 : undefined);
    }
  };
  const stream = (rows: Rows, start: number) => ({ rows, start });
  const rank = ({ rows, start }: ReturnType<typeof stream>, bound: number) => {
    const prefix = (end: number) => {
      const last = seek(rows.segments, end, 'previous'), segment = last === undefined ? undefined : entries[last].segment;
      return countBefore(rows.direct, end) + countBefore(rows.segments, end) - (segment ? weightOf(segment) - countBefore(segment.counted, end) : 0);
    };
    return bound > start ? prefix(bound) - prefix(start) : 0;
  };
  const firstIn = (rows: Rows, from: number, end: number) => {
    const last = seek(rows.segments, from, 'previous'), members = last === undefined ? undefined : entries[last].segment?.members;
    const segment = members?.[lowerBound(members.length, index => members[index], from, visitMember)] ?? seek(rows.segments, from, 'lower');
    const first = Math.min(segment ?? Infinity, seek(rows.direct, from, 'lower') ?? Infinity);
    return first < end ? first : undefined;
  };
  const lastIn = (rows: Rows, before: number): number | undefined => {
    const segment = seek(rows.segments, before, 'previous');
    const members = segment === undefined ? undefined : entries[segment].segment?.members;
    const member = members && members[lowerBound(members.length, at => members[at], before) - 1];
    const direct = seek(rows.direct, before, 'previous');
    return member === undefined ? direct : direct === undefined ? member : Math.max(member, direct);
  };
  const hasBefore = (rows: Rows, end: number) => seek(rows.direct, end, 'previous') !== undefined || seek(rows.segments, end, 'previous') !== undefined;
  const collect = (streams: ReturnType<typeof stream>[], replies: Order | undefined, cut: number, end: number, allScopes: boolean) => {
    const answer = new Set<number>(), retained = new Set<Filed>();
    let firstRetained = Infinity;
    const add = (seq: number) => {
      firstRetained = Math.min(firstRetained, seq); answer.add(seq);
      const entry = entries[seq], segment = postSegments.get(seq);
      const tail = segment?.tailFrom !== undefined ? segments.get(segment) : undefined;
      if (entry.segment && (allScopes || entry.role.type === 'work')) retained.add(entry.segment);
      if (tail) retained.add(tail);
    };
    for (const source of streams) {
      const start = Math.max(cut, source.start);
      for (const seq of keys(source.rows.direct, start, end)) add(seq);
      const previous = seek(source.rows.segments, start, 'previous');
      const visit = (key: number) => {
        const members = entries[key].segment?.members;
        if (!members) return;
        for (let i = lowerBound(members.length, index => members[index], start, visitMember); i < members.length && members[i] < end; i++) {
          visitMember?.();
          add(members[i]);
        }
      };
      if (start < end && previous !== undefined) visit(previous);
      for (const key of keys(source.rows.segments, start, end)) visit(key);
    }
    if (replies) for (const seq of keys(replies, cut, end)) add(seq);
    for (const filed of retained) {
      if (metrics) metrics.contexts++;
      for (const seq of segmentContext(filed.segment)) answer.add(seq);
    }
    const rows = [...answer].sort((a, b) => a - b);
    return { rows, firstRetained };
  };
  const window = (before: number, selection: RootSelection, limit: number) => {
    const end = Math.min(before, entries.length), topic = selection.type === 'topic' ? selection.topic : undefined;
    const primary = topic !== undefined && topic === firstTopic(topics), selectedChat = topic && chats.get(topic);
    const firstOwn = selectedChat ? firstIn(selectedChat.own, 0, end) : undefined;
    const wideFrom = primary ? 0 : firstOwn;
    const streams = topic === undefined ? [stream(all, 0)] : [...(selectedChat ? [stream(selectedChat.own, 0)] : []), ...(wideFrom !== undefined ? [stream(wide, wideFrom)] : [])];
    const replies = selectedChat ? selectedChat.replies : undefined;
    const ranks = (key: number) => streams.reduce((sum, source) => sum + rank(source, key), 0);
    const first = Math.min(...streams.map(source => firstIn(source.rows, source.start, end) ?? Infinity), replies ? seek(replies, 0, 'lower') ?? Infinity : Infinity);
    let cut = first;
    const count = ranks(end);
    if (count >= limit) {
      let low = 0, high = end;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (ranks(mid + 1) <= count - limit) low = mid + 1; else high = mid;
      }
      cut = low;
    } else if (cut < end) {
      const entry = entries[cut], filed = entry.segment;
      if (entry.startsRun && filed?.segment.tailFrom !== undefined && cut >= filed.segment.tailFrom && filed.segment.end.type === 'posts') {
        const post = filed.segment.end.messages[filed.segment.end.messages.length - 1];
        const selected = topic === undefined ? live(post.topic) : post.topic === topic;
        if (post.seq < end && selected && filed.segment.span && post.seq < filed.segment.span.last.seq) cut = post.seq;
      }
    }
    const trimWide = topic !== undefined && !primary;
    let ownStart = trimWide && selectedChat ? firstIn(selectedChat.own, cut, end) : undefined;
    if (trimWide && selectedChat && firstOwn !== undefined && ownStart === undefined) {
      cut = ownStart = lastIn(selectedChat.own, end) ?? -Infinity;
    }
    const chosen = streams.map(source => source.rows === wide && trimWide ? stream(wide, ownStart ?? end) : source);
    const { rows, firstRetained } = collect(chosen, replies, cut, end, topic === undefined);
    if (topic === undefined) return { rows, from: cut > first && cut < end ? cut : 0, more: cut > first && cut < end };
    const from = firstRetained < end ? firstRetained : before;
    return { rows, from, more: !!selectedChat && hasBefore(selectedChat.own, from) || primary && hasBefore(wide, from) };
  };
  const inbox = (before: number, unread: ReadonlyMap<TopicId, { at: number; first: number }>) => {
    const retained: number[] = [];
    for (const [topic, { own }] of chats) {
      if (!live(topic)) continue;
      const unseen = unread.get(topic);
      let user = false, post = false;
      for (let seq = seek(own.direct, entries.length, 'previous'); seq !== undefined; seq = seek(own.direct, seq, 'previous')) {
        const entry = entries[seq];
        if (entry.kind === 'user' && !user) { user = true; if (seq < before) retained.push(seq); }
        if (entry.postAt !== undefined) {
          if ((!post || unseen && entry.postAt > unseen.at) && seq < before) {
            retained.push(seq);
            for (const reply of entry.replies ?? []) if (reply < before) retained.push(reply);
          }
          post = true;
        }
        if (user && post && (!unseen || seq <= unseen.first)) break;
      }
    }
    return retained.sort((a, b) => a - b);
  };
  const foldChanged = (changes: readonly TopicChange[], lookup: (key: Extract<TopicChange, { type: 'message' }>['key']) => number | undefined, classify: (seq: number) => Facts, before: Map<TopicId, number | undefined>) => {
    const affected = new Set<number>(), owners = new Set<TopicId>();
    for (const change of changes) switch (change.type) {
      case 'message': {
        const seq = lookup(change.key);
        if (seq !== undefined && seq < entries.length) affected.add(seq);
        break;
      }
      case 'merge': for (const seq of byTopic.get(change.source) ?? []) affected.add(seq); break;
      case 'listing': case 'archive': owners.add(change.topic); break;
      case 'bash': break;
    }
    update(affected, classify, entries.length, before);
    for (const id of owners) archive(id);
  };
  const activityMaxima: ReadonlyMap<TopicId, number> = maxima;
  return { get length() { return entries.length; }, messageBoundary: (seq: number) => isFilingMessage(entries[seq].role),
    owner(seq: number) { const entry = entries[seq]; return entry && allOwner(entry.topic, entry.segment?.segment); },
    topicRows: (topic: TopicId): Iterable<number> => byTopic.get(topic) ?? [],
    turnTopics: (from?: number): readonly TopicId[] => from === undefined || seek(inputs, from, 'lower') !== undefined ? [...frontier.turn ?? []] : [],
    *recentMessages(topic: TopicId): Iterable<number> {
      const direct = chats.get(topic)?.own.direct;
      if (!direct) return;
      for (let seq = seek(direct, Infinity, 'previous'); seq !== undefined; seq = seek(direct, seq, 'previous')) {
        const entry = entries[seq];
        if (entry.kind === 'user' || entry.postAt !== undefined) yield seq;
      }
    },
    segmentStartTopic(seq: number): TopicId | undefined {
      const segment = entries[seq]?.segment?.segment;
      if (segment?.end.type === 'open') return segment.start?.topic;
    },
    membership(seq: number): ReturnType<typeof topicMembership> {
      let entry = entries[seq];
      if (entry?.reply !== undefined) entry = entries[entry.reply];
      return entry ? topicMembership({ ...entry, filed: entry.segment && segmentTopics(entry.segment.segment) }) : 'none';
    },
    segmentTopics(seq: number): readonly TopicId[] {
      return segmentTopics(postSegments.get(seq) ?? entries[seq]?.segment?.segment) ?? [];
    },
    firstVisible(topic: TopicId, before: number): number | undefined {
      const selected = chats.get(topic), own = selected && firstIn(selected.own, 0, before);
      if (topic !== firstTopic(topics)) return own;
      const shared = firstIn(wide, 0, before);
      return own === undefined ? shared : shared === undefined ? own : Math.min(own, shared);
    },
    lastVisible(topic: TopicId, before: number): number | undefined {
      const selected = chats.get(topic), own = selected && lastIn(selected.own, before), shared = lastIn(wide, before);
      const reply = selected && seek(selected.replies, before, 'previous');
      if (shared === undefined || topic !== firstTopic(topics) && (own === undefined || !selected || firstIn(selected.own, 0, shared + 1) === undefined)) return reply === undefined ? own : Math.max(own ?? -1, reply);
      return Math.max(shared, own ?? -1, reply ?? -1);
    },
    nextInput(seq: number): number | undefined { return seek(inputs, seq + 1, 'lower'); },
    inputs(from: number, until: number): number[] { return [...keys(inputs, from, until)]; },
    between(topic: TopicId, from: number, end: number): number[] {
      const selected = chats.get(topic), streams = selected ? [stream(selected.own, from), stream(wide, from)] : [stream(wide, from)];
      return collect(streams, selected?.replies, from, end, false).rows.filter(seq => seq < end);
    },
    countedNear(topic: TopicId, seq: number, offset: number): number | undefined {
      const direct = chats.get(topic)?.own.direct;
      if (!direct) return;
      const total = countBefore(direct, entries.length);
      const target = offset > 0 ? countBefore(direct, seq + 1) + offset : countBefore(direct, seq) + offset + 1;
      if (target < 1 || target > total) return;
      return lowerBound(entries.length, index => countBefore(direct, index + 1), target);
    },
    filing(seqs: Iterable<number>): Filing {
      const segments = new Map<number, Segment>(), folded = new Set<Segment>();
      for (const seq of seqs) {
        const segment = entries[seq]?.segment?.segment;
        if (!segment) continue;
        segments.set(seq, segment);
        if (segment.tailFrom !== undefined) folded.add(segment);
      }
      return { segments, folded, nextWork: nextWork(frontier.segment) };
    },
    maxima: activityMaxima, build, update, foldChanged, window, inbox };
}

export function historyFacts(item: Item, topic: TopicId | undefined, transient: boolean): Facts {
  const final = item.final, starts = 'starts' in item ? item.starts : undefined;
  const place: Placed = { kind: item.kind, topic, starts, ...(item.kind === 'assistant' ? { stop: item.stop, final, blocks: item.blocks } : item.kind === 'agent' ? { inbound: item.inbound } : {}) };
  const counted = !!countedMessage(item);
  const first = firstRunPart(item, final);
  return { kind: item.kind, topic, role: filingRole(place), counted, startsRun: !!first && first.kind !== 'boundary', reply: item.kind === 'annotations' ? item.reply.seq : undefined,
    postAt: item.kind === 'assistant' && item.post && counted && !transient ? item.at : undefined,
    activity: topic && (item.kind === 'notify' || item.kind === 'command' || transient && counted && !final) ? item.at : undefined };
}
