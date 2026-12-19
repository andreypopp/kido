import type { ReactNode } from 'react';
export function InboxThread(props: { colour: 0 | 1 | 2 | 3 | 4 | 5 | 'new'; name: string; unread: number; time: string; onOpen(): void; scrolled?: boolean; edge?: 'line' | 'short' | 'long' | 'shadow' | 'tone'; children: ReactNode }): ReactNode {
  return <section className="ko-thread" data-topic-colour={props.colour} onClick={props.onOpen}>
    <div className={props.edge ? "ko-thread-title ko-scroll-edge" : "ko-thread-title"} data-edge={props.edge} data-scrolled={props.scrolled ? "" : undefined}><button type="button" className="ko-thread-name">{props.name}</button>{props.unread > 0 && <span className="ko-thread-count">{props.unread}</span>}<time className="ko-thread-time">{props.time}</time></div>
    {props.children}
  </section>;
}
