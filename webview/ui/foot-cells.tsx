import type { CSSProperties, ReactNode } from 'react';
export function FootCells(props: { cells: readonly { key: string; width?: number; content: ReactNode }[] }): ReactNode {
  return <div className="ko-foot-cells">{props.cells.map(cell => <span className="ko-foot-cell" key={cell.key} style={cell.width === undefined ? undefined : { '--ko-cell-width': cell.width } as CSSProperties}>{cell.content}</span>)}</div>;
}
