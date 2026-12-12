import type { ReactNode } from 'react';
export function ToggleWords<T extends string>(props: { words: readonly { value: T; label: string }[]; value: T; onChange(value: T): void }): ReactNode {
  return <span className="ko-toggle-words">{props.words.map(word => <button type="button" className="ko-toggle-word" key={word.value} aria-pressed={word.value === props.value} onClick={() => props.onChange(word.value)}>{word.label}</button>)}</span>;
}
