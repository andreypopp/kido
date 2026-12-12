import type { ReactNode } from 'react';
export function TextButton(props: { kind: 'rest' | 'main' | 'danger'; disabled?: boolean; label?: string; onClick(): void; children: ReactNode }): ReactNode {
  return <button type="button" className={`ko-text-button ko-text-button-${props.kind}`} disabled={props.disabled} aria-label={props.label} onClick={props.onClick}>{props.children}</button>;
}
