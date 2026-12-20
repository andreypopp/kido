import type { ReactNode } from 'react';

export function Pill(props: { className?: string; label: string; expanded?: boolean; onClick(button: HTMLButtonElement): void; children: ReactNode }): ReactNode {
  return <button type="button" className={props.className ? 'ko-pill ' + props.className : 'ko-pill'} tabIndex={-1} aria-label={props.label}
    aria-expanded={props.expanded} onMouseDown={event => event.preventDefault()} onClick={event => props.onClick(event.currentTarget)}>{props.children}</button>;
}
