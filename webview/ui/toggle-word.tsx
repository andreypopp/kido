import type { ReactNode } from 'react';

export function ToggleWord(props: { on: boolean; disabled?: boolean; mark?: 'none' | 'underline'; onChange(on: boolean): void; children: ReactNode }): ReactNode {
  return <button type="button" className={`ko-toggle-word${props.mark === 'underline' ? ' ko-toggle-word-marked' : ''}`} aria-pressed={props.on} disabled={props.disabled} onClick={() => props.onChange(!props.on)}>{props.children}</button>;
}
