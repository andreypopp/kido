import { useLayoutEffect, useState, type ReactNode, type UIEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { Band } from '@ui/band.tsx';
import { ToggleWords } from '@ui/toggle-words.tsx';
import { TopicTitle } from '@ui/topic-title.tsx';
import { TopicsList } from '@ui/topics-list.tsx';
import type { TopicRow } from '@ui/topic-row.ts';
import { InboxThread } from './inbox-thread.tsx';
import { MessagePreview } from './message-preview.tsx';

type Edge = 'line' | 'short' | 'long' | 'shadow' | 'tone';
const now = Date.now();
const rows: TopicRow[] = [
  { type: 'listed', id: 'drag', name: 'Sidebar drag targets', colour: 0, archived: false, working: false, waiting: false, queued: false, unread: 0, at: now, kids: [] },
  { type: 'listed', id: 'release', name: 'Release 0.32', colour: 1, archived: false, working: false, waiting: false, queued: false, unread: 2, at: now, kids: [] },
];
const options: { edge: Edge; name: string; note: string }[] = [
  { edge: 'line', name: 'Today: the line', note: 'A 1px line, no shadow.' },
  { edge: 'short', name: 'A. Line and a short shade', note: 'The line, and 6px of shade that fades out under it.' },
  { edge: 'long', name: 'B. Line and a long soft shadow', note: 'The line, and 16px of shadow that falls off fast, as a layered shadow does.' },
  { edge: 'shadow', name: 'C. Soft shadow, no line', note: 'The 16px shadow alone.' },
  { edge: 'tone', name: 'D. Line and a darker surface', note: 'No shadow: the surface itself takes a 4% tone while content is behind it.' },
];
function Text(): ReactNode {
  return <>{[0, 1, 2].map(n => <div key={n}><Band tint="accent" bar="accent" width="measure"><div className="mock-message"><div className="ko-prose"><p>The spring-load on window rows fires too early when I drag fast across the list.</p></div><span className="ko-time">09:27</span></div></Band>
    <div className="mock-text"><div className="ko-prose"><p>The timer started on the first row that the pointer crossed and was not reset on the next one. It now starts again on each row, and a release before 600 ms cancels it.</p><p>The test drags across three rows in 200 ms and asserts that no window switches.</p></div></div></div>)}</>;
}
function Cell(props: { edge: Edge; surface: 'title' | 'thread' | 'narrow' }): ReactNode {
  const { edge } = props, [scrolled, setScrolled] = useState(-1);
  const onScroll = (event: UIEvent<HTMLElement>) => { const box = event.currentTarget, threads = [...box.querySelectorAll<HTMLElement>('.ko-thread')];
    setScrolled(threads.length ? threads.findLastIndex(thread => thread.offsetTop < box.scrollTop) : box.scrollTop > 0 ? 0 : -1); };
  const head = { className: 'ko-scroll-edge', 'data-edge': edge, 'data-scrolled': scrolled === 0 ? '' : undefined };
  if (props.surface === 'thread') return <div className="ko-ui mock-cell" onScroll={onScroll}><div className="mock-under">
    {[['Release 0.32', 1], ['Sidebar drag targets', 0]].map(([name, colour], index) => <InboxThread key={name} colour={colour as 0 | 1} name={name as string} unread={2} time="09:41" onOpen={() => {}} edge={edge} scrolled={scrolled === index}>
      <MessagePreview kind="user" time="09:12"><p>Cut 0.32 from main once CI is green. Check that the schemas did not change since 0.31.</p></MessagePreview>
      <MessagePreview kind="unread" time="09:38"><p>CI is green on <code>4be1c07</code>. The schemas changed (one new route), so Kido.app must go first.</p></MessagePreview>
      <MessagePreview kind="unread" time="09:40"><p>Kido.app 0.19 is tagged. I wait for its CI before I cut ko.</p></MessagePreview>
    </InboxThread>)}<div className="mock-end" /></div></div>;
  return <div className="ko-ui mock-cell" data-topic-colour="0" onScroll={onScroll}>
    <div {...head}>{props.surface === 'title' ? <TopicTitle row={rows[0]} onInbox={() => {}} />
      : <TopicsList rows={rows} current="drag" all="all" form="narrow" onShow={() => {}} onName={() => {}} onArchive={() => {}} onMerge={() => {}} onDrag={() => {}} onChild={() => {}} />}</div>
    <div className="mock-under"><Text /></div>
  </div>;
}
function Mockup(): ReactNode {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  useLayoutEffect(() => { const dark = location.hash === '#dark'; document.documentElement.toggleAttribute('data-browser-dark', dark); setTheme(dark ? 'dark' : 'light'); }, []);
  return <>
    <span className="mock-theme ko-ui"><ToggleWords<typeof theme> words={[{ value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }]} value={theme} onChange={value => {
      document.documentElement.toggleAttribute('data-browser-dark', value === 'dark'); history.replaceState(null, '', value === 'dark' ? '#dark' : location.pathname); setTheme(value); }} /></span>
    <div className="mock-grid"><span /><b>Topic title line</b><b>Inbox thread header</b><b>Narrow pinned line</b>
      {options.map(option => <div className="mock-option" key={option.name}><div className="mock-label"><b>{option.name}</b><span>{option.note}</span></div>
        <Cell edge={option.edge} surface="title" /><Cell edge={option.edge} surface="thread" /><Cell edge={option.edge} surface="narrow" /></div>)}</div>
  </>;
}
createRoot(document.querySelector('#mockup')!).render(<Mockup />);
