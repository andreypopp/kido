import type { CSSProperties, ReactNode } from 'react';
export function Meter(props: { part: number; tone: 'rest' | 'warning' }): ReactNode {
  const part = Number.isFinite(props.part) ? Math.max(0, Math.min(1, props.part)) : 0;
  return <span className={`ko-meter ko-meter-${props.tone}`} role="meter" aria-label="Context" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(part * 100)}><span className="ko-meter-part" style={{ '--ko-meter-part': part } as CSSProperties} /></span>;
}
