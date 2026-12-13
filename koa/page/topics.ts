import type { Topic, TopicChild } from '../koa-records.ts';
import type { TopicKid } from '../../webview/ui/topic-row.ts';
import type { RootSelection, TopicId } from '../records.ts';

export function createTopics(deps: { changed(): void }) {
  let session: string | undefined;
  const all: RootSelection = { type: 'all' };
  const sessions = new Map<string | undefined, { shown: RootSelection; known: Map<TopicId, Topic>; aliases: Map<TopicId, TopicId> }>();
  const shown = () => sessions.get(session)?.shown ?? all;
  const same = (a: RootSelection, b: RootSelection) => a.type === 'all' ? b.type === 'all' : b.type === 'topic' && a.topic === b.topic;
  return {
    shown,
    state(id: string | undefined, topics: readonly Topic[], merged: readonly [TopicId, TopicId][], saved: RootSelection | undefined): { selection?: { from: RootSelection; to: RootSelection }; moves: { from: TopicId; to: TopicId | undefined }[] } {
      const from = shown(), sameSession = sessions.has(session) && session === id, before = sessions.get(id);
      const known = new Map(topics.map(topic => [topic.id, topic])), aliases = new Map(merged);
      const remembered = before?.shown ?? saved ?? all;
      const resolved = remembered.type === 'topic' ? aliases.get(remembered.topic) ?? remembered.topic : undefined;
      const target: RootSelection = resolved && known.has(resolved) ? { type: 'topic', topic: resolved } : all;
      const moves = [...before?.known.keys() ?? []].filter(topic => !known.has(topic)).map(topic => ({ from: topic, to: aliases.get(topic) }));
      session = id; sessions.set(id, { shown: target, known, aliases });
      if (!same(from, target)) deps.changed();
      return { ...(sameSession && !same(from, target) ? { selection: { from, to: target } } : {}), moves };
    },
    ordered(rows: readonly Topic[]): Topic[] {
      return [...rows].sort((a, b) => b.at - a.at);
    },
    show(selection: RootSelection): void {
      const current = sessions.get(session);
      if (current && !same(selection, current.shown) && (selection.type === 'all' || current.known.has(selection.topic))) {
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

export function topicKids(children: readonly TopicChild[], resolve: (topic: TopicId) => TopicId, time: (child: TopicChild) => string): Map<TopicId, TopicKid[]> {
  const known = new Set(children.map(child => child.id)), under = new Map<string | undefined, TopicChild[]>(), result = new Map<TopicId, TopicKid[]>();
  const add = <K, V>(map: Map<K, V[]>, key: K, value: V) => { const list = map.get(key); if (list) list.push(value); else map.set(key, [value]); };
  for (const child of children) add(under, child.parent !== undefined && known.has(child.parent) ? child.parent : undefined, child);
  const visit = (parent: string | undefined, depth: number, hops: number) => {
    if (hops > 64) return;
    for (const child of under.get(parent) ?? []) {
      const topic = child.topic && resolve(child.topic), visible = !!topic;
      const status: TopicKid['status'] = child.state === 'working' || child.state === 'idle' ? 'works' : child.state === 'blocked' ? 'waits' : child.state === 'error' ? 'failed' : 'ended';
      if (topic && visible) add(result, topic, { id: child.id, name: child.kind === 'agent' ? '@' + child.name : child.name, depth, status, time: time(child), ...(status === 'works' && child.started !== undefined ? { clock: child.started } : {}) });
      visit(child.id, visible ? depth + 1 : depth, hops + 1);
    }
  };
  visit(undefined, 0, 0);
  return result;
}
