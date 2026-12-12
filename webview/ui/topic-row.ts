export type TopicRow = { id: string; name: string | undefined; colour: 0 | 1 | 2 | 3 | 4 | 5; archived: boolean; working: boolean; waiting: boolean; queued: boolean; unread: number; at: number };
export type TopicMark = { type: 'working' } | { type: 'waiting' } | { type: 'queued' } | { type: 'unread'; count: number } | { type: 'time'; text: string };
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function topicMark(row: TopicRow, now: Date): TopicMark {
  if (row.waiting) return { type: 'waiting' };
  if (row.working) return { type: 'working' };
  if (row.queued) return { type: 'queued' };
  if (row.unread > 0) return { type: 'unread', count: row.unread };
  const at = new Date(row.at);
  const today = at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate();
  return { type: 'time', text: today ? String(at.getHours()).padStart(2, '0') + ':' + String(at.getMinutes()).padStart(2, '0') : months[at.getMonth()] + ' ' + at.getDate() };
}
export function topicOrder(rows: readonly TopicRow[], held: readonly string[] | undefined): TopicRow[] {
  if (!held) return [...rows.filter(row => !row.archived), ...rows.filter(row => row.archived)];
  const place = (row: TopicRow) => held.indexOf(row.id);
  return [...rows.filter(row => place(row) < 0), ...rows.filter(row => place(row) >= 0).sort((a, b) => place(a) - place(b))];
}
export function topicLabel(rows: readonly TopicRow[]): number {
  let at = rows.length;
  while (at > 0 && rows[at - 1]!.archived) at -= 1;
  return at === rows.length ? -1 : at;
}
