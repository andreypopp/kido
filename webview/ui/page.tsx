import type { ReactNode } from 'react';
export function Page(props: { children: ReactNode }): ReactNode {
  return <main className="ko-ui ko-page">{props.children}</main>;
}
