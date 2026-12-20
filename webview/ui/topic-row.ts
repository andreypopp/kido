import { listKey } from './list-key.ts';

type KidStatus = 'works' | 'waits' | 'failed' | 'ended';
export type TopicKid = { id: string; name: string; depth: number; status: KidStatus; time: string; clock?: number };
export type TopicCurrent = string | { child: string; owner?: string };
export type TopicRow = { type: 'provisional'; id: string } | { type: 'listed'; id: string; name: string | undefined; colour: 0 | 1 | 2 | 3 | 4 | 5; archived: boolean; waiting: boolean; queued: boolean; unread: number; at?: number; kids: readonly TopicKid[] };
export const archiveControl = Symbol();
export type TopicStop = string | typeof archiveControl;
export function initialTopicMark(current: TopicCurrent, stops: readonly TopicStop[]): TopicStop | undefined {
  const shown = typeof current === 'string' ? current : current.owner;
  return shown !== undefined && stops.includes(shown) ? shown : stops[0];
}
export function nextTopicMark(stops: readonly TopicStop[], marked: TopicStop | undefined, key: string): TopicStop | undefined {
  const at = marked === undefined ? 0 : stops.indexOf(marked);
  if (key === 'Delete' || key === 'Backspace') return stops[at + 1] ?? stops[at - 1];
  const next = listKey(key, at, stops.length, 'top');
  return next === undefined ? undefined : stops[next];
}
const urgency: Record<KidStatus, number> = { failed: 0, waits: 1, works: 2, ended: 3 };
const KID_LIMIT = 6;
export function kidFold(kids: readonly TopicKid[]): number {
  return Math.min(kids.length, Math.max(KID_LIMIT, kids.findLastIndex(kid => kid.status !== 'ended') + 1));
}
export function kidDots(kids: readonly TopicKid[]): { dots: KidStatus[]; more: number } {
  const live = kids.filter(kid => kid.status !== 'ended').map(kid => kid.status).sort((a, b) => urgency[a] - urgency[b]);
  return { dots: live.slice(0, KID_LIMIT), more: Math.max(0, live.length - KID_LIMIT) };
}
type TopicMark = { type: 'waiting' } | { type: 'queued' } | { type: 'unread'; count: number } | { type: 'time'; text: string };
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayAndMonth = (date: Date) => date.getDate() + ' ' + months[date.getMonth()];
export const localDay = (at: number) => { const date = new Date(at); return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime(); };
export function topicActivityOrder<T>(rows: readonly T[], timestamp: (row: T) => number | undefined, now = new Date()): T[] {
  const today = localDay(now.getTime());
  return rows.map(row => ({ row, at: timestamp(row) })).sort((a, b) => {
    const day = Number(localDay(b.at ?? today) === today) - Number(localDay(a.at ?? today) === today);
    return day || (a.at === undefined ? Number(b.at !== undefined) : b.at === undefined ? -1 : b.at - a.at);
  }).map(({ row }) => row);
}
const topicDay = (row: TopicRow, now: Date) => row.type === 'listed' && !row.archived ? localDay(row.at ?? now.getTime()) : undefined;
export function dateLabel(at: number | undefined, now: Date): string | undefined {
  if (at === undefined) return;
  const day = localDay(at);
  if (day === localDay(now.getTime())) return;
  if (day === new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime()) return 'Yesterday';
  return dayAndMonth(new Date(day));
}
export const canArchive = (row: TopicRow): row is Extract<TopicRow, { type: 'listed' }> => row.type === 'listed';
export function topicMark(row: TopicRow, now: Date): TopicMark | undefined {
  if (row.type === 'provisional') return;
  if (row.waiting) return { type: 'waiting' };
  if (row.queued) return { type: 'queued' };
  if (row.unread > 0) return { type: 'unread', count: row.unread };
  if (row.at === undefined) return;
  const at = new Date(row.at);
  const today = at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate();
  return { type: 'time', text: today || !row.archived ? String(at.getHours()).padStart(2, '0') + ':' + String(at.getMinutes()).padStart(2, '0') : dayAndMonth(at) };
}
export function compareTopicDays(a: number, b: number, today: number): number {
  return Number(b === today) - Number(a === today) || b - a;
}
export function joinTopicDays<T extends { day?: number; at?: number }>(held: readonly T[], joining: readonly T[], restored: (entry: T) => boolean, now: Date): T[] {
  const ordered = [...held], today = localDay(now.getTime());
  for (const entry of [...joining.filter(restored), ...joining.filter(entry => !restored(entry))]) {
    const { day, at } = entry;
    if (day === undefined) continue;
    const last = ordered.findLastIndex(other => other.day === day);
    let index = last + 1;
    if (last < 0) {
      index = ordered.findIndex(other => other.day !== undefined && compareTopicDays(day, other.day, today) < 0);
      if (index < 0) index = ordered.length;
    } else if (restored(entry) && at !== undefined) {
      const older = ordered.findIndex(other => other.day === day && (other.at === undefined || other.at < at));
      if (older >= 0) index = older;
    }
    ordered.splice(index, 0, entry);
  }
  return ordered;
}
type OrderedTopic = { row: TopicRow; day?: number; at?: number };
export function createTopicOrder() {
  let ordered: readonly OrderedTopic[] = [], shown: readonly OrderedTopic[] = [], previousDay: number | undefined;
  let folded: ReadonlySet<string> | undefined, open = false;
  const holds = new Set<object>(), listeners = new Set<() => void>();
  return {
    hold(owner: object, active: boolean) { if (active) holds.add(owner); else holds.delete(owner); },
    rows(rows: readonly TopicRow[], current?: string, marked?: string, editing?: string, now = new Date(), liveOrder?: readonly string[]) {
      const held = holds.size > 0 || liveOrder !== undefined;
      const today = localDay(now.getTime()), rolled = previousDay !== undefined && previousDay !== today;
      previousDay = today;
      const prior = held ? new Map(ordered.map(entry => [entry.row.id, entry])) : undefined;
      const restored = (id: string) => {
        const old = prior?.get(id)?.row;
        return old?.type === 'listed' && old.archived;
      };
      const entries = new Map<string, OrderedTopic>();
      for (const row of rows) {
        const day = topicDay(row, now), old = prior?.get(row.id), at = row.type === 'listed' ? row.at : undefined;
        const joins = day !== undefined && (old?.row.type === 'provisional' || restored(row.id));
        entries.set(row.id, old && !rolled && day !== old.day && !joins ? { ...old, row } : { row, day, at });
      }
      const remaining = new Map(entries);
      const known = (liveOrder ?? (held ? ordered.map(entry => entry.row.id) : [])).flatMap(id => {
        const entry = remaining.get(id);
        if (!entry || liveOrder === undefined && entry.day !== undefined && entry.row.type === 'listed' && !entry.row.archived && restored(id)) return [];
        remaining.delete(id);
        return [entry];
      });
      if (rolled) known.sort((a, b) => {
        if (a.row.type === 'provisional' || b.row.type === 'provisional') return Number(b.row.type === 'provisional') - Number(a.row.type === 'provisional');
        if (a.day === undefined || b.day === undefined) return Number(a.day === undefined) - Number(b.day === undefined);
        return compareTopicDays(a.day, b.day, today);
      });
      const added = [...remaining.values()];
      const live = topicActivityOrder(added.filter(({ row }) => row.type === 'listed' && !row.archived), entry => entry.at, now);
      const end = known.findLastIndex(entry => entry.day !== undefined || entry.row.type === 'provisional') + 1;
      ordered = [...added.filter(({ row }) => row.type === 'provisional'),
        ...(held ? joinTopicDays(known.slice(0, end), live, entry => restored(entry.row.id), now) : live),
        ...known.slice(end), ...added.filter(({ row }) => row.type === 'listed' && row.archived)];
      const keep = holds.size ? folded : undefined;
      const hidden = ordered.filter(({ row }) => row.type === 'listed' && row.archived).slice(keep ? 0 : 5).filter(({ row }) =>
        row.type === 'listed' && !keep?.has(row.id) && row.id !== current && row.id !== marked && row.id !== editing && row.unread === 0);
      const excluded = new Set(hidden.length >= 2 ? hidden.map(entry => entry.row.id) : []);
      const foldedRows = excluded.size ? ordered.filter(entry => !excluded.has(entry.row.id)) : ordered;
      if (!keep) folded = new Set(foldedRows.map(entry => entry.row.id));
      shown = open ? ordered : foldedRows;
      const archive = topicLabel(shown.map(entry => entry.row)), groups: { day?: number; title?: string; members: OrderedTopic[] }[] = [];
      for (const entry of shown.slice(0, archive < 0 ? shown.length : archive)) {
        const previous = groups.at(-1);
        if (previous && previous.day === entry.day) previous.members.push(entry);
        else groups.push({ day: entry.day, title: dateLabel(entry.day, now), members: [entry] });
      }
      return { shown, hidden: excluded.size ? hidden : [], groups, archive };
    },
    ids: () => shown.map(entry => entry.row.id),
    archiveOpen: () => open,
    setArchiveOpen(next: boolean) {
      if (open === next) return;
      open = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
export function topicLabel(rows: readonly TopicRow[]): number {
  let at = rows.length;
  while (at > 0) {
    const row = rows[at - 1]!;
    if (row.type !== 'listed' || !row.archived) break;
    at -= 1;
  }
  return at === rows.length ? -1 : at;
}
