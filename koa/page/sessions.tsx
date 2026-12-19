import { useLayoutEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { PathRow } from '../../webview/ui/path-row.tsx';
import { List } from '../../webview/ui/list.tsx';
import { dateAttributes } from '../../webview/ui/date-label.ts';
import { TextButton } from '../../webview/ui/text-button.tsx';
import type { SessionScope } from '../koa-records.ts';
import type { Marked } from './session-match.ts';

export type Sessions = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'list'; rows: readonly { path: string; name: Marked; first: Marked; directory: Marked; count: number; time: string; modified: number; current: boolean }[]; marked: number; query: string; scope: SessionScope };
type Actions = { open(index: number): void; mark(index: number): void; retry(): void; close(): void };

function SessionPage({ model, root, actions }: { model: Sessions; root: string | undefined; actions: Actions }) {
  const scroll = useRef<HTMLDivElement>(null);
  const rows = model.kind === 'list' ? model.rows : undefined;
  const query = model.kind === 'list' ? model.query : undefined;
  const marked = model.kind === 'list' ? model.marked : undefined;
  useLayoutEffect(() => { if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; }, [rows, query]);
  useLayoutEffect(() => {
    const host = scroll.current, row = host?.querySelector('[aria-selected="true"]');
    if (!host || !row) return;
    const bounds = host.getBoundingClientRect(), selected = row.getBoundingClientRect();
    if (selected.top < bounds.top) host.scrollTop += selected.top - bounds.top;
    else if (selected.bottom > bounds.bottom) host.scrollTop += selected.bottom - bounds.bottom;
  }, [marked]);
  const match = (parts: Marked) => parts.map((part, index) => part.match ? <span className="ko-match" key={index}>{part.text}</span> : part.text);
  return <>
    {root !== undefined && <PathRow crumbs={[{ label: root, onClick: actions.close }, { label: 'Sessions' }]} onBack={actions.close} />}
    <div className="koa-sessions-scroll" ref={scroll} onMouseDown={event => event.preventDefault()}>
      <div className={'koa-sessions-bottom' + (model.kind === 'list' ? ' koa-sessions-scope-' + model.scope : '')}>
        {model.kind === 'loading' ? <span className="ko-dots" role="status" aria-label="Loading sessions"><span /><span /><span /></span> : model.kind === 'error' ? <><div className="ko-notice ko-notice-error"><span className="ko-notice-text">{model.message}</span></div><TextButton kind="rest" onClick={actions.retry}>Try again</TextButton></> : model.rows.length ? <List rows={model.rows} marked={model.marked} from="bottom" label="Sessions" onMark={actions.mark} onChoose={actions.open} row={row => <span className={'ko-columns koa-session-columns koa-session-scope-' + model.scope}>
          <span className="koa-session-name">{match(row.name)}{row.current && <span className="koa-session-current"> current</span>}</span>
          <span className="koa-session-first">{match(row.first)}</span>
          <span className="koa-session-directory"><bdi>{match(row.directory)}</bdi></span>
          <span className="koa-session-count">{row.count}</span>
          <time className="ko-time" {...dateAttributes(row.modified)}>{row.time}</time>
        </span>} /> : <div className="ko-empty">{model.query ? 'No sessions match' : 'no sessions in this folder'}</div>}
      </div>
    </div>
  </>;
}

export function mountSessions(host: HTMLElement, actions: Actions): (sessions: Sessions | undefined, root?: string) => void {
  const root = createRoot(host);
  return (sessions, name) => { host.hidden = !sessions; flushSync(() => root.render(sessions ? <SessionPage model={sessions} root={name} actions={actions} /> : null)); };
}
