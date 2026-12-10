import type { ReactNode } from 'react';
export function PathRow(props: { crumbs: readonly { label: string; onClick?(): void }[]; onBack?(): void }): ReactNode {
  return <nav className="ko-path-row" aria-label="Path">{props.onBack && <button type="button" className="ko-path-back" aria-label="Back" onClick={props.onBack}>‹</button>}{props.crumbs.map((crumb, index) => <span className="ko-path-crumb" key={index}>{index > 0 && <span className="ko-path-divider" aria-hidden="true">›</span>}{crumb.onClick ? <button type="button" aria-current={index === props.crumbs.length - 1 ? 'page' : undefined} onClick={crumb.onClick}>{crumb.label}</button> : <span aria-current={index === props.crumbs.length - 1 ? 'page' : undefined}>{crumb.label}</span>}</span>)}</nav>;
}
