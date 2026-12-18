type KidStatus = 'works' | 'waits' | 'failed' | 'ended';
export type TopicKid = { id: string; name: string; depth: number; status: KidStatus; time: string; clock?: number };
export type TopicCurrent = string | { child: string; owner?: string };
export type TopicRow = { type: 'provisional'; id: string } | { type: 'listed'; id: string; name: string | undefined; colour: 0 | 1 | 2 | 3 | 4 | 5; archived: boolean; working: boolean; waiting: boolean; queued: boolean; unread: number; at?: number; kids: readonly TopicKid[] };
const urgency: Record<KidStatus, number> = { failed: 0, waits: 1, works: 2, ended: 3 };
const KID_LIMIT = 6;
export function kidFold(kids: readonly TopicKid[]): number {
  return Math.min(kids.length, Math.max(KID_LIMIT, kids.findLastIndex(kid => kid.status !== 'ended') + 1));
}
export function kidDots(kids: readonly TopicKid[]): { dots: KidStatus[]; more: number } {
  const live = kids.filter(kid => kid.status !== 'ended').map(kid => kid.status).sort((a, b) => urgency[a] - urgency[b]);
  return { dots: live.slice(0, KID_LIMIT), more: Math.max(0, live.length - KID_LIMIT) };
}
export type TopicMark = { type: 'working' } | { type: 'waiting' } | { type: 'queued' } | { type: 'unread'; count: number } | { type: 'time'; text: string };
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function topicMark(row: TopicRow, now: Date): TopicMark | undefined {
  if (row.type === 'provisional') return;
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
  const places = new Map(held?.map((id, index) => [id, index]));
  const known: TopicRow[] = [], provisional: TopicRow[] = [], active: TopicRow[] = [], archived: TopicRow[] = [];
  for (const row of rows) {
    if (places.has(row.id)) known.push(row);
    else if (held && row.type === 'provisional') provisional.push(row);
    else if (row.type === 'listed' && row.archived) archived.push(row);
    else active.push(row);
  }
  known.sort((a, b) => (places.get(a.id) ?? 0) - (places.get(b.id) ?? 0));
  const end = known.findLastIndex(row => row.type === 'provisional' || !row.archived) + 1;
  return [...provisional, ...known.slice(0, end), ...active, ...known.slice(end), ...archived];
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
      const hidden = ordered.filter(row => row.type === 'listed' && row.archived).slice(held ? 0 : 5).filter(row =>
        row.type === 'listed' && !held?.has(row.id) && row.id !== current && row.id !== marked && row.id !== editing && row.unread === 0);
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
  while (at > 0) {
    const row = rows[at - 1]!;
    if (row.type !== 'listed' || !row.archived) break;
    at -= 1;
  }
  return at === rows.length ? -1 : at;
}
