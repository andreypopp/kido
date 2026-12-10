export type From = 'top' | 'bottom';
export function listKey(key: string, marked: number, count: number, from: From): number | undefined {
  if (count === 0) return undefined;
  const up = from === 'top' ? -1 : 1;
  const step = key === 'ArrowUp' ? up : key === 'ArrowDown' ? -up : undefined;
  if (step !== undefined) return Math.max(0, Math.min(count - 1, marked + step));
  if (key === 'Home') return from === 'top' ? 0 : count - 1;
  if (key === 'End') return from === 'top' ? count - 1 : 0;
  return undefined;
}
