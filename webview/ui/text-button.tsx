import type { ReactNode } from 'react';
export function TextButton(props: { kind: 'rest' | 'main' | 'danger'; disabled?: boolean; onClick(): void; children: ReactNode }): ReactNode {
  return <button type="button" className={`ko-text-button ko-text-button-${props.kind}`} disabled={props.disabled} onClick={props.onClick}>{props.children}</button>;
}
