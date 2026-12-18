import type { ReactNode } from 'react';
export function Band(props: { tint: 'accent' | 'neutral' | 'none'; bar: 'accent' | 'neutral' | 'warning' | 'error' | 'none'; width: 'measure' | 'pane'; off?: boolean; children: ReactNode }): ReactNode {
  return <section className={`ko-band ko-band-tint-${props.tint} ko-band-bar-${props.bar} ko-band-width-${props.width}${props.off ? ' ko-band-off' : ''}`}><div className="ko-band-content">{props.children}</div></section>;
}
