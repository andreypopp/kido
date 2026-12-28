import { listKey } from './list-key.ts';

type KidDot = 'works' | 'waits' | 'failed';
type KidStatus = KidDot | 'idle' | 'ended';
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
const urgency: Record<KidDot, number> = { failed: 0, waits: 1, works: 2 };
const KID_LIMIT = 6;
export const hasKidMark = (status: KidStatus): status is KidDot => status !== 'idle' && status !== 'ended';
export function kidFold(kids: readonly TopicKid[]): number {
  return Math.min(kids.length, Math.max(KID_LIMIT, kids.findLastIndex(kid => hasKidMark(kid.status)) + 1));
}
export function kidDots(kids: readonly TopicKid[]): { dots: KidDot[]; more: number } {
  const dots = kids.map(kid => kid.status).filter(hasKidMark).sort((a, b) => urgency[a] - urgency[b]);
  return { dots: dots.slice(0, KID_LIMIT), more: Math.max(0, dots.length - KID_LIMIT) };
}
type TopicMark = { type: 'waiting' } | { type: 'queued' } | { type: 'unread'; count: number } | { type: 'time'; text: string };
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayAndMonth = (date: Date) => date.getDate() + ' ' + months[date.getMonth()];
export const localDay = (at: number) => { const date = new Date(at); return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime(); };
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
type OrderTopic = { type: 'provisional'; id: string } | { type?: 'listed'; id: string; archived: boolean; at?: number };
type TopicSlot = { id: string; kind: 'provisional' | 'live' | 'archived'; day?: number; at?: number };
const newestFirst = (a: TopicSlot, b: TopicSlot) => a.at === undefined ? Number(b.at !== undefined) : b.at === undefined ? -1 : b.at - a.at;
function compareTopicDays(a: number, b: number, today: number): number {
  return Number(b === today) - Number(a === today) || b - a;
}
function joinTopicDays(held: readonly TopicSlot[], joining: readonly TopicSlot[], restored: (slot: TopicSlot) => boolean, today: number): TopicSlot[] {
  const ordered = [...held];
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
export function createTopicOrder(released?: () => void) {
  let ordered: readonly TopicSlot[] = [], liveIds: readonly string[] = [], shown: readonly OrderedTopic[] = [], previousDay: number | undefined;
  let folded: ReadonlySet<string> | undefined, open = false, attended = true;
  const holds = new Set<object>(), listeners = new Set<() => void>();
  const held = () => attended && holds.size > 0;
  const change = (apply: () => void) => { const before = held(); apply(); if (before && !held()) released?.(); };
  function take(topics: readonly OrderTopic[], now: Date) {
    const today = localDay(now.getTime()), rolled = previousDay !== undefined && previousDay !== today;
    previousDay = today;
    const prior = new Map(held() ? ordered.map(slot => [slot.id, slot]) : []);
    const restored = ({ id }: TopicSlot) => prior.get(id)?.kind === 'archived';
    const remaining = new Map<string, TopicSlot>();
    for (const topic of topics) {
      const { id } = topic, old = prior.get(id), at = topic.type === 'provisional' ? undefined : topic.at;
      const kind = topic.type === 'provisional' ? 'provisional' : topic.archived ? 'archived' : 'live';
      const day = kind === 'live' ? localDay(at ?? now.getTime()) : undefined, joins = kind === 'live' && old?.kind !== 'live';
      remaining.set(id, old && !rolled && day !== old.day && !joins ? { ...old, kind } : { id, kind, day, at });
    }
    const known = [...prior.values()].flatMap(old => {
      const slot = remaining.get(old.id);
      if (!slot || slot.kind === 'live' && restored(slot)) return [];
      remaining.delete(old.id);
      return [slot];
    });
    if (rolled) known.sort((a, b) => {
      if (a.kind === 'provisional' || b.kind === 'provisional') return Number(b.kind === 'provisional') - Number(a.kind === 'provisional');
      if (a.day === undefined || b.day === undefined) return Number(a.day === undefined) - Number(b.day === undefined);
      return compareTopicDays(a.day, b.day, today);
    });
    const added = [...remaining.values()], of = (kind: TopicSlot['kind']) => added.filter(slot => slot.kind === kind);
    const live = of('live').sort((a, b) => Number(b.day === today) - Number(a.day === today) || newestFirst(a, b));
    const end = known.findLastIndex(slot => slot.day !== undefined || slot.kind === 'provisional') + 1;
    ordered = [...of('provisional'), ...(held() ? joinTopicDays(known.slice(0, end), live, restored, today) : live),
      ...known.slice(end), ...of('archived').sort(newestFirst)];
    return ordered;
  }
  return {
    hold(owner: object, active: boolean) { change(() => { if (active) holds.add(owner); else holds.delete(owner); }); },
    attend(next: boolean) { change(() => { attended = next; }); },
    live(topics: readonly OrderTopic[], now: Date): readonly string[] {
      const next = take(topics, now).filter(slot => slot.kind === 'live').map(slot => slot.id);
      if (next.length !== liveIds.length || next.some((id, at) => id !== liveIds[at])) liveIds = next;
      return liveIds;
    },
    rows(rows: readonly TopicRow[], current?: string, marked?: string, editing?: string, now = new Date()) {
      const byId = new Map(rows.map(row => [row.id, row]));
      const ordered = take(rows, now).flatMap(({ id, day, at }): OrderedTopic[] => { const row = byId.get(id); return row ? [{ row, day, at }] : []; });
      const keep = held() ? folded : undefined;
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
