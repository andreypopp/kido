import type { ReactNode } from 'react';
export function ReplyField(props: { focused?: boolean; chips?: ReactNode; children?: ReactNode }): ReactNode {
  return <div className={`ko-reply ko-thread-reply${props.focused ? ' ko-reply-focused' : ''}`} onClick={event => event.stopPropagation()}>
    <div className="ko-reply-content">{props.chips && <div className="ko-reply-chips">{props.chips}</div>}
      {props.children ? <div className="ko-reply-text">{props.children}</div> : <div className="ko-reply-text ko-reply-empty">Reply</div>}</div>
  </div>;
}
