import type { ReactNode } from 'react';
export function LineField(props: { value: string; state: 'rest' | 'error'; placeholder?: string; label: string; onChange(value: string): void }): ReactNode {
  return <input className="ko-line-field" type="text" aria-label={props.label} aria-invalid={props.state === 'error'} value={props.value} placeholder={props.placeholder} onChange={event => props.onChange(event.currentTarget.value)} />;
}
