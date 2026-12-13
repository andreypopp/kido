import { newestTopic, type Topic, type TopicChild } from '../koa-records.ts';
import type { TopicKid } from '../../webview/ui/topic-row.ts';
import type { TopicId } from '../records.ts';

export function createTopics(deps: { mint(): TopicId; changed(): void; since?: readonly [TopicId, string, number][] }) {
  let fresh = deps.mint(), session: string | undefined;
  const sessions = new Map<string | undefined, { shown: TopicId; known: Set<TopicId>; aliases: Map<TopicId, TopicId> }>();
  const notices = new Map((deps.since ?? []).map(([topic, epoch, seq]) => [topic, { epoch, seq }]));
  const shown = () => sessions.get(session)?.shown ?? fresh;
  return {
    shown,
    newId: () => fresh,
    state(id: string | undefined, topics: readonly Topic[], merged: readonly [TopicId, TopicId][], saved: TopicId | undefined): { selection?: { from: TopicId; to: TopicId }; moves: { from: TopicId; to: TopicId }[] } {
      const from = shown(), same = sessions.has(session) && session === id, before = sessions.get(id);
      const known = new Set(topics.map(topic => topic.id)), aliases = new Map(merged);
      const oldFresh = fresh;
      if (known.has(fresh) || aliases.has(fresh)) fresh = deps.mint();
      const remembered = before?.shown ?? saved, resolved = remembered && (aliases.get(remembered) ?? remembered);
      const target = resolved === undefined ? newestTopic(topics) ?? fresh : known.has(resolved) || resolved === fresh ? resolved : fresh;
      const removed = [...before?.known ?? []];
      if (aliases.has(oldFresh) && !removed.includes(oldFresh)) removed.push(oldFresh);
      const moves = removed.filter(topic => !known.has(topic)).map(topic => ({ from: topic, to: aliases.get(topic) ?? fresh }));
      for (const move of moves) notices.delete(move.from);
      session = id; sessions.set(id, { shown: target, known, aliases });
      if (from !== target) deps.changed();
      return { ...(same && from !== target ? { selection: { from, to: target } } : {}), moves };
    },
    ordered(rows: readonly Topic[]): Topic[] {
      return [...rows].sort((a, b) => b.at - a.at);
    },
    show(topic: TopicId, sending = false): { moves: { from: TopicId; to: TopicId }[] } {
      const current = sessions.get(session), moves: { from: TopicId; to: TopicId }[] = [];
      if (current && topic !== current.shown && (topic === fresh || current.known.has(topic))) {
        if (current.shown === fresh && !current.known.has(fresh) && !sending) { const from = fresh; fresh = deps.mint(); notices.delete(from); moves.push({ from, to: fresh }); }
        current.shown = topic; deps.changed();
      }
      return { moves };
    },
    notice(epoch: string, seq: number): boolean {
      if (shown() !== fresh || sessions.get(session)?.known.has(fresh) || notices.get(fresh)?.epoch === epoch) return false;
      notices.set(fresh, { epoch, seq }); return true;
    },
    since(topic: TopicId, epoch: string): number | undefined {
      const value = notices.get(topic);
      if (value?.epoch !== epoch) { notices.delete(topic); return undefined; }
      return value.seq;
    },
    sinceMemory: (): [TopicId, string, number][] => [...notices].map(([topic, value]) => [topic, value.epoch, value.seq]),
    aliases: (id: string | undefined): ReadonlyMap<TopicId, TopicId> => sessions.get(id)?.aliases ?? new Map(),
    resolve(id: string | undefined, topic: TopicId): TopicId {
      const current = sessions.get(id), target = current?.aliases.get(topic) ?? topic;
      return target === fresh || current?.known.has(target) ? target : fresh;
    },
    memory: (): [string, TopicId][] => [...sessions].flatMap<[string, TopicId]>(([id, value]) => id === undefined ? [] : [[id, value.shown]]),
  };
}

export function topicKids(children: readonly TopicChild[], resolve: (topic: TopicId) => TopicId, seen: (topic: TopicId) => number | undefined, time: (child: TopicChild) => string): Map<TopicId, TopicKid[]> {
  const byId = new Map(children.map(child => [child.id, child]));
  const topicOf = (child: TopicChild, hops = 0): TopicId | undefined => { if (child.topic) return resolve(child.topic); const parent = child.parent === undefined || hops > 64 ? undefined : byId.get(child.parent); return parent ? topicOf(parent, hops + 1) : undefined; };
  const shown = (child: TopicChild, topic: TopicId) => { if (child.status !== 'ended' && child.status !== 'failed') return true; const boundary = seen(topic); return child.endSeq !== undefined && (boundary === undefined || boundary < child.endSeq); };
  const result = new Map<TopicId, TopicKid[]>(), under = new Map<string | undefined, TopicChild[]>();
  for (const child of children) { const parent = child.parent !== undefined && byId.has(child.parent) ? child.parent : undefined; under.set(parent, [...under.get(parent) ?? [], child]); }
  const visit = (parent: string | undefined, depth: number, hops: number) => {
    if (hops > 64) return;
    for (const child of under.get(parent) ?? []) {
      const topic = topicOf(child), visible = !!topic && shown(child, topic);
      if (topic && visible) result.set(topic, [...result.get(topic) ?? [], { id: child.id, name: child.kind === 'agent' ? '@' + child.name : child.name, depth, status: child.status, time: time(child) }]);
      visit(child.id, visible ? depth + 1 : depth, hops + 1);
    }
  };
  visit(undefined, 0, 0);
  return result;
}
