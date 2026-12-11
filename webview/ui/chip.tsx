import type { ReactNode } from 'react';
export function Chip(props: { icon: ReactNode; name: string; detail: ReactNode; tone: 'rest' | 'error'; onOpen?(): void; onRemove(): void }): ReactNode {
  return <span className={`ko-chip ko-chip-${props.tone}`}><span className="ko-chip-icon" aria-hidden="true">{props.icon}</span>{props.onOpen ? <button type="button" className="ko-chip-name" onClick={props.onOpen}>{props.name}</button> : <span className="ko-chip-name">{props.name}</span>}<span className="ko-chip-detail">{props.detail}</span><button type="button" className="ko-chip-remove" aria-label={`Remove ${props.name}`} onClick={props.onRemove}>×</button></span>;
}
