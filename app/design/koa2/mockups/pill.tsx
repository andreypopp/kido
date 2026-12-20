import type { ReactNode } from 'react';
// Proposed for webview/ui: a small surface that floats over content and acts as one button.
export function Pill(props: { kind: string; label: string; expanded?: boolean; onClick(): void; children: ReactNode }): ReactNode {
  return <button type="button" className={'ko-pill koa-chip-' + props.kind} tabIndex={-1} aria-label={props.label} aria-expanded={props.expanded}
    onMouseDown={event => event.preventDefault()} onClick={props.onClick}>{props.children}</button>;
}
