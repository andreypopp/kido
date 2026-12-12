import type { ReactNode } from 'react';

export type KeyRow = { chips: readonly string[]; label: string };
export type KeyGroup = { name: string; rows: readonly KeyRow[] };

export function KeysCard(props: { title: string; groups: readonly KeyGroup[]; onClose(): void }): ReactNode {
  return <div className="ko-keys">
    <h2 className="ko-keys-title">{props.title}<button type="button" className="ko-keys-close" aria-label="Close" onClick={props.onClose}>✕</button></h2>
    <div className="ko-keys-groups">{props.groups.map(group => <section className="ko-keys-group" key={group.name} data-key-group={group.name}>
      <h3 className="ko-keys-name">{group.name}</h3>
      <dl className="ko-keys-rows">{group.rows.map((row, index) => [
        <dt className="ko-keys-chips" key={'k' + index}>{row.chips.map((chip, at) => <kbd className="ko-key" key={at}>{chip}</kbd>)}</dt>,
        <dd className="ko-keys-label" key={'l' + index}>{row.label}</dd>,
      ])}</dl>
    </section>)}</div>
  </div>;
}
