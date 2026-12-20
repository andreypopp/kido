import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Band } from '@ui/band.tsx';
import { Chip } from '@ui/chip.tsx';
import { FootCells } from '@ui/foot-cells.tsx';
import { Meter } from '@ui/meter.tsx';
import { ToggleWords } from '@ui/toggle-words.tsx';
import { TopicTitle } from '@ui/topic-title.tsx';
import { TopicsList } from '@ui/topics-list.tsx';
import type { TopicCurrent, TopicKid, TopicRow } from '@ui/topic-row.ts';
import { InboxThread } from './inbox-thread.tsx';
import { MessagePreview } from './message-preview.tsx';
import { ReplyField } from './reply-field.tsx';

type Listed = Extract<TopicRow, { type: 'listed' }>;
const now = new Date().setHours(9, 41, 0, 0), dayMs = 86400000;
const kid = (id: string, name: string, depth: number, status: TopicKid['status'], time: string): TopicKid => ({ id, name, depth, status, time });
const topic = (id: string, name: string, colour: Listed['colour'], at: number, more: Partial<Listed> = {}): Listed =>
  ({ type: 'listed', id, name, colour, archived: false, working: false, waiting: false, queued: false, unread: 0, at, kids: [], ...more });
const rows: Listed[] = [
  topic('release', 'Release 0.32', 1, now, { unread: 2 }),
  topic('drag', 'Sidebar drag targets', 0, now - 11 * 60000, { working: true, kids: [kid('i', '@drag-impl', 0, 'works', '3m12s'), kid('c', 'make checks', 1, 'works', '40s'), kid('r', '@drag-review', 0, 'ended', '2m')] }),
  topic('flake', 'Flaky e2e client_resume', 2, now - 46 * 60000, { unread: 1 }),
  topic('docs', 'Docs for page panes', 3, now - dayMs + 8 * 3600000),
  topic('rail', 'Topic rail colours', 1, now - dayMs + 90 * 60000),
  topic('picker', 'Startup session picker', 0, now - 2 * dayMs),
  topic('old', 'Release 0.31', 1, now - 9 * dayMs, { archived: true }),
];
const unfiled = [kid('u', '@scratch', 0, 'works', '1m')];
const foot = [
  { key: 'model', content: <>claude-opus-5-5 <span className="mock-faint">high</span></> },
  { key: 'context', content: <><Meter part={0.42} tone="rest" />84k / 200k 42%</> },
  { key: 'cwd', content: '~/Workspace/kido' },
];
const file = <svg viewBox="0 0 13 16" width="13" height="16" fill="none" stroke="currentColor"><path d="M1.5 1.5h6l4 4v9h-10z" /></svg>;

function Composer(): ReactNode {
  return <div className="ko-inbox-composer"><Band tint="neutral" bar="accent" width="measure"><div className="ko-inbox-composer-text">New topic</div><FootCells cells={foot} /></Band></div>;
}
function Threads(props: { onOpen(id: string): void }): ReactNode {
  const open = (id: string) => () => props.onOpen(id);
  return <>
    <InboxThread colour={1} name="Release 0.32" unread={2} time="09:41" onOpen={open('release')}>
      <MessagePreview kind="user" time="09:12"><p>Cut 0.32 from main once CI is green. Check that the schemas did not change since 0.31; if they did, Kido.app goes first. Then ko, then koa, and kow last, as the release prompt says. Tell me before you push any tag so I can look at the notes. Do not run brew upgrade on this Mac, and keep the dated branch of the Ghostty stack until the release is out.</p></MessagePreview>
      <MessagePreview kind="unread" time="09:38"><p>CI is green on <code>4be1c07</code>. The schemas changed (one new route), so Kido.app must go first.</p></MessagePreview>
      <MessagePreview kind="unread" time="09:41"><p>The release notes are ready. Nothing is tagged yet. What changed:</p><ul><li>Refusal: the message names each attached client.</li><li>Force flag: skips the check and is logged.</li><li>Sweep: does not run while the request waits.</li><li>Docs: the lifetime rule now names the refusal.</li><li>Tests: two e2e cases on one server.</li><li>Exit codes: 1 for a refusal, 124 for usage.</li></ul><p>Do you want me to tag Kido.app 0.32 now? <a className="ko-option">Yes</a> <a className="ko-option">No</a></p></MessagePreview>
      <ReplyField />
    </InboxThread>
    <InboxThread colour={0} name="Sidebar drag targets" unread={0} time="09:30" onOpen={open('drag')}>
      <MessagePreview kind="user" time="09:27"><p>The spring-load on window rows fires too early when I drag fast across the list. Make it wait the full 600 ms on one row.</p></MessagePreview>
      <MessagePreview kind="waiting" time="follow-up"><p>Also check the floating sidebar.</p></MessagePreview>
      <ReplyField focused chips={<><Chip icon={file} name="drag.mov" detail="2.1 MB" tone="rest" onRemove={() => {}} /><Chip icon={file} name="shot.png" detail="88 kB" tone="rest" onRemove={() => {}} /></>}>Here is how it looks</ReplyField>
    </InboxThread>
    <InboxThread colour={2} name="Flaky e2e client_resume" unread={1} time="08:55" onOpen={open('flake')}>
      <MessagePreview kind="user" time="08:40"><p>client_resume failed on the Linux runner again. Find the cause from the log, do not loop it.</p></MessagePreview>
      <MessagePreview kind="unread" time="08:55"><p>The test discards the bytes after the welcome frame. Run these to check the fix:</p><pre><code>{"make cargo ARGS='test -p ko_e2e client_resume'\nmake e2e E2E=client_attach\nmake e2e E2E=client_reconnect\nmake lint\nmake schemas\nmake checks"}</code></pre></MessagePreview>
      <ReplyField />
    </InboxThread>
    <InboxThread colour={3} name="Docs for page panes" unread={0} time="Yesterday" onOpen={open('docs')}>
      <MessagePreview kind="user" time="Yesterday"><p>Move the page pane rules out of the plan into docs/design-webview.md and delete the plan.</p></MessagePreview>
      <MessagePreview kind="read" time="Yesterday"><p>Done. The section "Page panes" now holds the lifetime rules, the supervisor and the escalation margin; the plan file is deleted and scripts/lint.sh docs passes. Nothing else referred to the plan. I also removed the two sentences in docs/design.md that repeated the rule, and I checked each statement against the code before I kept it in the new section.</p></MessagePreview>
      <ReplyField />
    </InboxThread>
  </>;
}
function Widget(props: { current: TopicCurrent; form: 'wide' | 'narrow'; onShow(id: string): void }): ReactNode {
  return <TopicsList rows={rows} current={props.current} unfiled={unfiled} all="all" form={props.form} onShow={props.onShow} onName={() => {}} onArchive={() => {}} onMerge={() => {}} onDrag={() => {}} onChild={() => {}} />;
}
function Wide(): ReactNode {
  const [current, setCurrent] = useState(() => new URLSearchParams(location.search).get('show') ?? 'all');
  const shown = rows.find(row => row.id === current);
  return <div className="ko-ui mock-pane mock-wide">
    {shown ? <div className="mock-scroll mock-topic" data-topic-colour={shown.colour}>
      <div className="mock-title"><TopicTitle row={shown} onInbox={() => setCurrent('all')} /></div>
      <Band tint="accent" bar="accent" width="measure"><div className="mock-message"><div className="ko-prose"><p>The spring-load on window rows fires too early when I drag fast across the list. Make it wait the full 600 ms on one row.</p></div><span className="ko-time">09:27</span></div></Band>
      <div className="mock-text"><div className="mock-message"><div className="ko-prose"><p>The timer started on the first row that the pointer crossed and was not reset on the next one. It now starts again on each row.</p></div><span className="ko-time">09:30</span></div></div>
    </div> : <div className="mock-scroll"><Composer /><Threads onOpen={setCurrent} /></div>}
    <div className="mock-widget"><Widget current={current} form="wide" onShow={setCurrent} /></div>
  </div>;
}
function Narrow(): ReactNode {
  return <div className="ko-ui mock-pane mock-narrow"><div className="mock-line"><Widget current="all" form="narrow" onShow={() => {}} /></div><div className="mock-scroll"><Composer /><Threads onOpen={() => {}} /></div></div>;
}
function Theme(): ReactNode {
  const ref = useRef<HTMLSpanElement>(null);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  useLayoutEffect(() => {
    const dark = location.hash === '#dark';
    document.documentElement.toggleAttribute('data-browser-dark', dark);
    setTheme(dark ? 'dark' : 'light');
  }, []);
  return <span ref={ref} className="mock-theme ko-ui"><ToggleWords<typeof theme> words={[{ value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }]} value={theme} onChange={value => {
    document.documentElement.toggleAttribute('data-browser-dark', value === 'dark');
    history.replaceState(null, '', value === 'dark' ? '#dark' : location.pathname + location.search);
    setTheme(value);
  }} /></span>;
}
function Mockup(): ReactNode {
  const only = new URLSearchParams(location.search).get('only');
  return <>
    <Theme />
    {only !== 'narrow' && <><h1 className="mock-caption">Inbox, wide pane. Click a thread or a widget row to see the topic view; "Inbox" returns.</h1><Wide /></>}
    {only !== 'wide' && <><h1 className="mock-caption">Inbox, narrow pane.</h1><Narrow /></>}
  </>;
}
createRoot(document.querySelector('#mockup')!).render(<Mockup />);
