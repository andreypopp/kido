import { newestActivityFirst, type Topic, type TopicChild } from '../koa-records.ts';
import type { TopicKid } from '../../webview/ui/topic-row.ts';
import { sameRootSelection, type RootSelection, type TopicId } from '../records.ts';

const all: RootSelection = { type: 'all' };
export function resolveSelection(selection: RootSelection, topics: readonly Topic[], merged: readonly [TopicId, TopicId][]): RootSelection {
  if (selection.type === 'all') return all;
  const topic = merged.find(([from]) => from === selection.topic)?.[1] ?? selection.topic;
  return topics.some(row => row.id === topic) ? { type: 'topic', topic } : all;
}

export function createTopics(deps: { changed(): void }) {
  let session: string | undefined;
  const sessions = new Map<string | undefined, { shown: RootSelection; known: Map<TopicId, Topic>; aliases: Map<TopicId, TopicId> }>();
  const shownIn = (id: string | undefined) => sessions.get(id)?.shown ?? all;
  const shown = () => shownIn(session);
  return {
    shown, shownIn,
    state(id: string | undefined, topics: readonly Topic[], merged: readonly [TopicId, TopicId][]): { selection?: { from: RootSelection; to: RootSelection }; moves: { from: TopicId; to: TopicId | undefined }[] } {
      const from = shown(), sameSession = sessions.has(session) && session === id, before = sessions.get(id);
      const known = new Map(topics.map(topic => [topic.id, topic])), aliases = new Map(merged);
      const target = resolveSelection(before?.shown ?? all, topics, merged);
      const moves = [...before?.known.keys() ?? []].filter(topic => !known.has(topic)).map(topic => ({ from: topic, to: aliases.get(topic) }));
      session = id; sessions.set(id, { shown: target, known, aliases });
      if (!sameRootSelection(from, target)) deps.changed();
      return { ...(sameSession && !sameRootSelection(from, target) ? { selection: { from, to: target } } : {}), moves };
    },
    ordered(rows: readonly Topic[]): Topic[] {
      return [...rows].sort((a, b) => newestActivityFirst(a.at, b.at));
    },
    show(selection: RootSelection): void {
      const current = sessions.get(session);
      if (current && !sameRootSelection(selection, current.shown) && (selection.type === 'all' || current.known.has(selection.topic))) {
        current.shown = selection; deps.changed();
      }
    },
    aliases: (id: string | undefined): ReadonlyMap<TopicId, TopicId> => sessions.get(id)?.aliases ?? new Map(),
    resolveTopic(id: string | undefined, topic: TopicId): TopicId | undefined {
      const current = sessions.get(id), target = current?.aliases.get(topic) ?? topic;
      return current?.known.has(target) ? target : undefined;
    },
    memory: (): [string, RootSelection][] => [...sessions].flatMap<[string, RootSelection]>(([id, value]) => id === undefined ? [] : [[id, value.shown]]),
  };
}

export function topicKids(children: readonly TopicChild[], resolve: (topic: TopicId) => TopicId | undefined, time: (start: number) => string): Map<TopicId | undefined, TopicKid[]> {
  const known = new Set(children.map(child => child.id)), under = new Map<string | undefined, TopicChild[]>(), result = new Map<TopicId | undefined, TopicKid[]>();
  const add = <K, V>(map: Map<K, V[]>, key: K, value: V) => { const list = map.get(key); if (list) list.push(value); else map.set(key, [value]); };
  for (const child of children) add(under, child.parent !== undefined && known.has(child.parent) ? child.parent : undefined, child);
  const visit = (parent: string | undefined, depth: number, hops: number) => {
    if (hops > 64) return;
    for (const child of under.get(parent) ?? []) {
      const topic = child.topic && resolve(child.topic);
      const status: TopicKid['status'] = child.state === 'working' || child.state === 'idle' ? 'works' : child.state === 'blocked' ? 'waits' : child.state === 'error' ? 'failed' : 'ended';
      const clock = status === 'works' ? child.started : undefined;
      add(result, topic, { id: child.view, name: child.kind === 'agent' ? '@' + child.name : child.name, depth, status, time: clock === undefined ? '' : time(clock), ...(clock === undefined ? {} : { clock }) });
      visit(child.id, depth + 1, hops + 1);
    }
  };
  visit(undefined, 0, 0);
  return result;
}
