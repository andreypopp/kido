import type { ReactNode } from 'react';
export function Band(props: { tint: 'accent' | 'neutral' | 'none'; bar: 'accent' | 'warning' | 'error' | 'none'; width: 'measure' | 'pane'; children: ReactNode }): ReactNode {
  return <section className={`ko-band ko-band-tint-${props.tint} ko-band-bar-${props.bar} ko-band-width-${props.width}`}>{props.children}</section>;
}
