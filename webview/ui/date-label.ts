const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'full' });
const fullInstant = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'short' });

export function messageTime(at: number, today = new Date()): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (date.toDateString() === today.toDateString()) return time;
  const day = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return date.getFullYear() === today.getFullYear() ? `${day} ${time}` : `${date.getFullYear()} ${day} ${time}`;
}

export function dateAttributes(at: number, precision: 'instant' | 'day' = 'instant'): { dateTime?: string; title?: string } {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return {};
  if (precision === 'instant') return { dateTime: date.toISOString(), title: fullInstant.format(date) };
  const dateTime = [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part, index) => String(part).padStart(index === 0 ? 4 : 2, '0')).join('-');
  return { dateTime, title: fullDate.format(date) };
}
