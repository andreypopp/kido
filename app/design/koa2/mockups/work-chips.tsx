import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Band } from '@ui/band.tsx';
import { FootCells } from '@ui/foot-cells.tsx';
import { Meter } from '@ui/meter.tsx';
import { ToggleWords } from '@ui/toggle-words.tsx';
import { TopicTitle } from '@ui/topic-title.tsx';
import type { TopicRow } from '@ui/topic-row.ts';
import { LatestChip, WorkChip, type Work, type WorkTopic } from './work-chip.tsx';

const drag: WorkTopic = { name: 'Sidebar drag targets', colour: 0 }, release: WorkTopic = { name: 'Release 0.32', colour: 1 };
const flake: WorkTopic = { name: 'Flaky e2e client_resume', colour: 2 }, docs: WorkTopic = { name: 'Docs for page panes', colour: 3 };
const row: TopicRow = { type: 'listed', id: 'drag', name: drag.name, colour: 0, archived: false, waiting: false, queued: false, unread: 0, at: Date.now(), kids: [] };
const foot = [
  { key: 'model', content: <>claude-opus-5-5 <span className="mock-faint">high</span></> },
  { key: 'context', content: <><Meter part={0.42} tone="rest" />84k / 200k 42%</> },
  { key: 'cwd', content: '~/Workspace/kido' },
];
const steps: [name: string, summary: string, time?: string, failed?: boolean][] = [
  ['thinking', 'The suite needs a build first', '3s'], ['bash', 'make build', '41s'], ['read', 'ko_e2e/src/stop.rs', '1s'],
  ['bash', 'make e2e E2E=stop_', '12s', true], ['edit', 'ko_server/src/stop.rs', '1s'], ['bash', 'make e2e E2E=stop_ --nocapture'], ['bash', 'make lint'], ['bash', 'make verify'],
];
function Dots(): ReactNode { return <span className="ko-dots" role="img" aria-label="working"><span /><span /><span /></span>; }

function Chat(): ReactNode {
  const turn = (ask: string, at: string, worked: string, reply: ReactNode) => <>
    <Band tint="accent" bar="accent" width="measure"><div className="mock-message"><div className="ko-prose"><p>{ask}</p></div><span className="ko-time">{at}</span></div></Band>
    <div className="mock-text"><div className="ko-run"><div className="ko-run-line"><span className="ko-run-mark">›</span><span className="ko-run-summary">Worked for {worked}</span></div></div><div className="ko-prose">{reply}</div></div>
  </>;
  return <>
    {turn('The spring-load on window rows fires too early when I drag fast across the list. Make it wait the full 600 ms on one row.', '09:27', '58s',
      <><p>The timer started on the first row that the pointer crossed and was not reset on the next one. It now starts again on each row, and a release before 600 ms cancels it.</p><p>The test drags across three rows in 200 ms and asserts that no window switches.</p></>)}
    {turn('Also check the floating sidebar.', '09:33', '1m 12s',
      <><p>The floating sidebar used the same timer, so the fix covers it. I added one case to the test: a drag that enters the floating card from the terminal and rests on a window row.</p><p>Three things remain as they were:</p><ul><li>A release on a window row cancels the drag.</li><li>The collapsed edge does not open during a drag.</li><li>The last pane of a window closes its window when it moves.</li></ul></>)}
    {turn('Does the release build still pass with it?', '09:41', '2m 40s',
      <><p>Yes. <code>make checks</code> passes on the unit, and the visual stage shows no difference in the views that the change does not touch.</p><p>The schemas did not change, so Kido.app does not need a release before ko.</p></>)}
    <Band tint="accent" bar="accent" width="measure"><div className="mock-message"><div className="ko-prose"><p>Then cut 0.32 and tell me before you push a tag.</p></div><span className="ko-time">09:52</span></div></Band>
    <div className="mock-tail" />
  </>;
}

type Frame = { name: string; note: string; width: number; height: number; start: 'end' | 'up'; work?: Work; time?: string; unread: number; open?: boolean };
function Pane(props: Frame): ReactNode {
  const scroll = useRef<HTMLDivElement>(null);
  const [edge, setEdge] = useState({ top: false, up: props.start === 'up' }), [open, setOpen] = useState(props.open ?? false);
  const read = () => { const box = scroll.current; if (box) setEdge({ top: box.scrollTop > 0, up: box.scrollHeight - box.scrollTop - box.clientHeight > 1 }); };
  useLayoutEffect(() => { const box = scroll.current; if (!box) return; box.scrollTop = box.scrollHeight - box.clientHeight - (props.start === 'up' ? 150 : 0); read(); }, []);
  const end = () => scroll.current?.scrollTo({ top: scroll.current.scrollHeight, behavior: 'smooth' });
  return <div className="mock-cell"><div className="mock-label"><b>{props.name}</b><span>{props.note}</span></div>
    <div className="ko-ui mock-pane" data-topic-colour="0" style={{ width: props.width, height: props.height }}>
      <div className={'mock-head' + (edge.top ? ' ko-topics-scrolled' : '')}><TopicTitle type="topic" agent="ko" row={row} onInbox={() => {}} /></div>
      <div className="mock-scroll" ref={scroll} onScroll={read}><Chat /></div>
      <div className="koa-dock mock-dock">
        <div className="koa-dock-edge ko-scroll-shadow" data-on={edge.up || undefined} />
        {props.work && open && <div className="ko-popup koa-chip-steps"><div className="ko-popup-content">{steps.map(([name, summary, time, failed]) =>
          <div className={'koa-work-step' + (failed ? ' failed' : '')} key={name + summary}><span className="koa-work-name">{name}</span><span className="koa-work-summary">{summary}</span>{time ? <span className="koa-work-time">{time}</span> : <Dots />}</div>)}</div></div>}
        <div className="koa-chips">
          {props.work && <WorkChip work={props.work} time={props.time ?? ''} expanded={open} onToggle={() => setOpen(!open)} />}
          {edge.up && <LatestChip unread={props.unread} onClick={end} />}
        </div>
        <Band tint="neutral" bar="accent" width="measure"><div className="mock-draft">{props.work ? 'Steer koa…' : 'Reply in ' + drag.name}</div><FootCells cells={props.width < 500 ? foot.slice(0, 2) : foot} /></Band>
      </div>
    </div></div>;
}
const frames: Frame[] = [
  { name: 'a. Working, at the end', note: 'The working chip alone: dots, the turn\'s topic in its colour, the time.', width: 760, height: 420, start: 'end', work: { type: 'turn', topics: [drag] }, time: '1m 2s', unread: 0 },
  { name: 'b. Working on two topics, scrolled up', note: 'Latest at the right, with the count of new messages. The chips float over the chat; the composer has the header\'s line and shadow, turned up.', width: 760, height: 420, start: 'up', work: { type: 'turn', topics: [drag, release] }, time: '1m 2s', unread: 3 },
  { name: 'c. Idle, scrolled up', note: 'Latest alone, still at the right.', width: 760, height: 420, start: 'up', unread: 0 },
  { name: 'd. The steps, open', note: 'A click on the working chip opens the steps as a popup over it.', width: 760, height: 420, start: 'end', work: { type: 'turn', topics: [drag] }, time: '1m 2s', unread: 0, open: true },
  { name: 'e. Narrow pane, four topics', note: 'Two names, cut when the room ends, then +N. The dots, the time and Latest keep their size.', width: 400, height: 420, start: 'up', work: { type: 'turn', topics: [flake, docs, drag, release] }, time: '12m 40s', unread: 12 },
  { name: 'f. Narrow pane, a compaction', note: 'No topic: a word in the topics\' place.', width: 400, height: 420, start: 'end', work: { type: 'compaction' }, time: '8s', unread: 0 },
  { name: 'g. Narrow pane, a turn with no topic', note: 'The dots and the time alone.', width: 400, height: 420, start: 'end', work: { type: 'turn', topics: [] }, time: '41s', unread: 0 },
];
function Mockup(): ReactNode {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  useLayoutEffect(() => { const dark = location.hash === '#dark'; document.documentElement.toggleAttribute('data-browser-dark', dark); setTheme(dark ? 'dark' : 'light'); }, []);
  const only = new URLSearchParams(location.search).get('only');
  return <>
    <span className="mock-theme ko-ui"><ToggleWords<typeof theme> words={[{ value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }]} value={theme} onChange={value => {
      document.documentElement.toggleAttribute('data-browser-dark', value === 'dark'); history.replaceState(null, '', value === 'dark' ? '#dark' : location.pathname + location.search); setTheme(value); }} /></span>
    <div className="mock-grid">{frames.filter(frame => !only || frame.name.startsWith(only)).map(frame => <Pane key={frame.name} {...frame} />)}</div>
  </>;
}
createRoot(document.querySelector('#mockup')!).render(<Mockup />);
