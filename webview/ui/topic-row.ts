type KidStatus = 'works' | 'waits' | 'failed' | 'ended';
export type TopicKid = { id: string; name: string; depth: number; status: KidStatus; time: string; clock?: number };
export type TopicCurrent = string | { child: string; owner?: string };
export type TopicRow = { id: string; name: string | undefined; colour: 0 | 1 | 2 | 3 | 4 | 5 | 'new'; archived: boolean; working: boolean; waiting: boolean; queued: boolean; unread: number; at?: number; kids: readonly TopicKid[] };
const urgency: Record<KidStatus, number> = { failed: 0, waits: 1, works: 2, ended: 3 };
export const KID_LIMIT = 6;
export function kidDots(kids: readonly TopicKid[]): { dots: KidStatus[]; more: number } {
  const live = kids.filter(kid => kid.status !== 'ended').map(kid => kid.status).sort((a, b) => urgency[a] - urgency[b]);
  return { dots: live.slice(0, KID_LIMIT), more: Math.max(0, live.length - KID_LIMIT) };
}
export type TopicMark = { type: 'working' } | { type: 'waiting' } | { type: 'queued' } | { type: 'unread'; count: number } | { type: 'time'; text: string };
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function topicMark(row: TopicRow, now: Date): TopicMark | undefined {
  if (row.waiting) return { type: 'waiting' };
  if (row.working) return { type: 'working' };
  if (row.queued) return { type: 'queued' };
  if (row.unread > 0) return { type: 'unread', count: row.unread };
  if (row.at === undefined) return;
  const at = new Date(row.at);
  const today = at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate();
  return { type: 'time', text: today ? String(at.getHours()).padStart(2, '0') + ':' + String(at.getMinutes()).padStart(2, '0') : months[at.getMonth()] + ' ' + at.getDate() };
}
export function topicOrder(rows: readonly TopicRow[], held: readonly string[] | undefined): TopicRow[] {
  if (!held) return [...rows.filter(row => !row.archived), ...rows.filter(row => row.archived)];
  const places = new Map(held.map((id, index) => [id, index]));
  const known = rows.filter(row => places.has(row.id)).sort((a, b) => (places.get(a.id) ?? 0) - (places.get(b.id) ?? 0));
  const end = known.findLastIndex(row => !row.archived) + 1;
  const added = rows.filter(row => !places.has(row.id));
  return [...added.filter(row => row.colour === 'new'), ...known.slice(0, end), ...added.filter(row => row.colour !== 'new' && !row.archived), ...known.slice(end), ...added.filter(row => row.archived)];
}
export function createTopicOrder() {
  let ids: readonly string[] | undefined;
  let folded: ReadonlySet<string> | undefined, shown: readonly TopicRow[] = [];
  let open = false;
  const holds = new Set<object>(), listeners = new Set<() => void>();
  return {
    hold(owner: object, active: boolean) { if (active) holds.add(owner); else holds.delete(owner); },
    rows(rows: readonly TopicRow[], current?: string, marked?: string, editing?: string) {
      const ordered = topicOrder(rows, holds.size ? ids : undefined);
      ids = ordered.map(row => row.id);
      const held = holds.size ? folded : undefined;
      const hidden = ordered.filter(row => row.archived).slice(held ? 0 : 5).filter(row =>
        !held?.has(row.id) && row.id !== current && row.id !== marked && row.id !== editing && row.unread === 0);
      const excluded = new Set(hidden.length >= 2 ? hidden.map(row => row.id) : []);
      const foldedRows = excluded.size ? ordered.filter(row => !excluded.has(row.id)) : ordered;
      if (!held) folded = new Set(foldedRows.map(row => row.id));
      shown = open ? ordered : foldedRows;
      return { shown, hidden: excluded.size ? hidden : [] };
    },
    ids: () => shown.map(row => row.id),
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
  while (at > 0 && rows[at - 1]!.archived) at -= 1;
  return at === rows.length ? -1 : at;
}
