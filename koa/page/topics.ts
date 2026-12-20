import type { Topic, TopicChild } from '../koa-records.ts';
import { compareTopicDays, joinTopicDays, localDay, topicActivityOrder, type TopicKid } from '../../webview/ui/topic-row.ts';
import { sameRootSelection, type RootSelection, type TopicId } from '../records.ts';

const all: RootSelection = { type: 'all' };
type Provisional = { type: 'provisional'; topic: TopicId };
type Selection = RootSelection | Provisional;
type Change = { selection?: { from: RootSelection; to: RootSelection }; moves: { from: TopicId; to: TopicId | undefined }[] };
const rootSelection = (selection: Selection): RootSelection => selection.type === 'provisional' ? { type: 'topic', topic: selection.topic } : selection;
export function resolveSelection(selection: RootSelection, topics: readonly Topic[], merged: readonly [TopicId, TopicId][]): RootSelection {
  if (selection.type === 'all') return all;
  const topic = merged.find(([from]) => from === selection.topic)?.[1] ?? selection.topic;
  return topics.some(row => row.id === topic) ? { type: 'topic', topic } : all;
}

export function createTopics(deps: { changed(): void }) {
  let session: string | undefined;
  const sessions = new Map<string | undefined, { shown: Selection; known: Map<TopicId, Topic>; aliases: Map<TopicId, TopicId> }>();
  const shownIn = (id: string | undefined) => rootSelection(sessions.get(id)?.shown ?? all);
  const shown = () => shownIn(session);
  let visit: { day: number; live: { id: TopicId; day: number; at?: number }[]; archived: Set<TopicId> } | undefined;
  return {
    shown, shownIn,
    state(id: string | undefined, topics: readonly Topic[], merged: readonly [TopicId, TopicId][]): Change {
      const from = shown(), sameSession = sessions.has(session) && session === id, before = sessions.get(id);
      const known = new Map(topics.map(topic => [topic.id, topic])), aliases = new Map(merged), selection = before?.shown ?? all;
      const target = selection.type === 'provisional' && !known.has(selection.topic) && !aliases.has(selection.topic) ? selection : resolveSelection(rootSelection(selection), topics, merged);
      const moves = [...before?.known.keys() ?? []].filter(topic => !known.has(topic)).map(topic => ({ from: topic, to: aliases.get(topic) }));
      if (selection.type === 'provisional' && !known.has(selection.topic) && aliases.has(selection.topic)) moves.push({ from: selection.topic, to: aliases.get(selection.topic) });
      if (session !== id || target.type !== 'all') visit = undefined;
      session = id; sessions.set(id, { shown: target, known, aliases });
      const to = shown(), changed = !sameRootSelection(from, to);
      if (changed) deps.changed();
      return { ...(sameSession && changed ? { selection: { from, to } } : {}), moves };
    },
    inbox(rows: readonly Topic[], now = new Date()): TopicId[] {
      const previous = visit, today = localDay(now.getTime()), rolled = previous !== undefined && previous.day !== today;
      const remaining = new Map(rows.filter(row => !row.archived).map(row => [row.id, row]));
      const held = (previous?.live ?? []).flatMap(entry => {
        const row = remaining.get(entry.id);
        if (!row) return [];
        remaining.delete(entry.id);
        const day = row.at === undefined ? today : localDay(row.at);
        return [rolled || day === entry.day ? { id: entry.id, day, at: row.at } : entry];
      });
      if (rolled) held.sort((a, b) => compareTopicDays(a.day, b.day, today));
      const added = topicActivityOrder([...remaining.values()], row => row.at, now)
        .map(row => ({ id: row.id, day: row.at === undefined ? today : localDay(row.at), at: row.at }));
      const live = previous ? joinTopicDays(held, added, entry => previous.archived.has(entry.id), now) : added;
      visit = { day: today, live, archived: new Set(rows.filter(row => row.archived).map(row => row.id)) };
      return live.map(entry => entry.id);
    },
    leaveInbox() { visit = undefined; },
    provisional(topic: TopicId) { const current = sessions.get(session)?.shown; return current?.type === 'provisional' && current.topic === topic; },
    show(selection: Selection): Change {
      const current = sessions.get(session), from = shown(), to = rootSelection(selection);
      if (!current || sameRootSelection(from, to) || selection.type === 'topic' && !current.known.has(selection.topic)) return { moves: [] };
      const moves = current.shown.type === 'provisional' ? [{ from: current.shown.topic, to: undefined }] : [];
      if (to.type !== 'all') visit = undefined;
      current.shown = selection; deps.changed();
      return { selection: { from, to }, moves };
    },
    aliases: (id: string | undefined): ReadonlyMap<TopicId, TopicId> => sessions.get(id)?.aliases ?? new Map(),
    resolveTopic(id: string | undefined, topic: TopicId): TopicId | undefined {
      const current = sessions.get(id), target = current?.aliases.get(topic) ?? topic;
      return current && (current.known.has(target) || current.shown.type === 'provisional' && current.shown.topic === target) ? target : undefined;
    },
    memory: (): [string, RootSelection][] => [...sessions].flatMap<[string, RootSelection]>(([id, value]) => id === undefined ? [] : [[id, rootSelection(value.shown)]]),
  };
}

export function topicKids(children: readonly TopicChild[], resolve: (topic: TopicId) => TopicId, time: (start: number) => string): Map<TopicId, TopicKid[]> {
  const known = new Set(children.map(child => child.id)), under = new Map<string | undefined, TopicChild[]>(), result = new Map<TopicId, TopicKid[]>();
  const add = <K, V>(map: Map<K, V[]>, key: K, value: V) => { const list = map.get(key); if (list) list.push(value); else map.set(key, [value]); };
  for (const child of children) add(under, child.parent !== undefined && known.has(child.parent) ? child.parent : undefined, child);
  type Branch = { child: TopicChild; status: TopicKid['status']; descendants: Branch[]; live: boolean };
  const ordered = (parent: string | undefined, hops: number): Branch[] => {
    if (hops > 64) return [];
    return (under.get(parent) ?? []).map(child => {
      const status: TopicKid['status'] = child.state === 'working' || child.state === 'idle' ? 'works' : child.state === 'blocked' ? 'waits' : child.state === 'error' ? 'failed' : 'ended';
      const descendants = ordered(child.id, hops + 1);
      return { child, status, descendants, live: status !== 'ended' || descendants.some(branch => branch.live) };
    }).sort((a, b) => Number(b.live) - Number(a.live));
  };
  const visit = (branches: Branch[], depth: number) => {
    for (const { child, status, descendants } of branches) {
      const topic = child.topic && resolve(child.topic);
      const clock = status === 'works' ? child.started : undefined;
      if (topic) add(result, topic, { id: child.view, name: child.kind === 'agent' ? '@' + child.name : child.name, depth, status, time: clock === undefined ? '' : time(clock), ...(clock === undefined ? {} : { clock }) });
      visit(descendants, depth + 1);
    }
  };
  visit(ordered(undefined, 0), 0);
  return result;
}
