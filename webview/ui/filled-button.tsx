import type { ReactNode } from 'react';

export function FilledButton(props: { disabled?: boolean; onClick(): void; arrow?: { label: string; expanded: boolean; disabled?: boolean; onClick(): void }; children: ReactNode }): ReactNode {
  return <span className="ko-filled">
    <button type="button" className="ko-filled-main" disabled={props.disabled} onClick={props.onClick}>{props.children}</button>
    {props.arrow && <button type="button" className="ko-filled-arrow" aria-label={props.arrow.label} aria-haspopup="menu" aria-expanded={props.arrow.expanded} disabled={props.arrow.disabled} onClick={props.arrow.onClick} />}
  </span>;
}
