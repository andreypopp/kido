import { newestTopic, type Topic, type RootState } from '../koa-records.ts';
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
export function topicFacts(state: RootState, topic: TopicId, unread: number) {
  const owns = state.turn?.topic === topic;
  return { working: state.working && owns, waiting: state.dialogs.length > 0 && owns, queued: state.held.some(row => row.topic === topic), unread };
}
