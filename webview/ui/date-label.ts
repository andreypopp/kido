const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'full' });
const fullInstant = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'short' });

export function dateAttributes(at: number, precision: 'instant' | 'day' = 'instant'): { dateTime?: string; title?: string } {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return {};
  if (precision === 'instant') return { dateTime: date.toISOString(), title: fullInstant.format(date) };
  const dateTime = [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part, index) => String(part).padStart(index === 0 ? 4 : 2, '0')).join('-');
  return { dateTime, title: fullDate.format(date) };
}
