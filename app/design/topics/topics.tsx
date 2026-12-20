import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Band } from '../../../../kido-webview-ui/webview/ui/band.tsx';
import { FootCells } from '../../../../kido-webview-ui/webview/ui/foot-cells.tsx';
import { LineField } from '../../../../kido-webview-ui/webview/ui/line-field.tsx';
import { Meter } from '../../../../kido-webview-ui/webview/ui/meter.tsx';
import { Popup } from '../../../../kido-webview-ui/webview/ui/popup.tsx';

type Turn = { id: string; user: string; time: string; run: string; reply: string[] };
const hues = [0, 300, 50, 215, 90, 150];
const tone = (index: number) => ({ '--kt-c': `oklch(from var(--ko-color-4) l c calc(h + ${hues[index % hues.length]}))` }) as CSSProperties;
type Topic = { id: string; order: number; name: string; state: 'idle' | 'working' | 'waiting'; unread: number; queued: number; archived: boolean; time: string; turns: Turn[] };
type Screen = { title: string; text: string; narrow?: boolean; current: string; rename?: string; drag?: { from: string; topic?: string; turn?: string }; open?: boolean; queue?: string[]; draft?: string; patch?(topics: Topic[]): Topic[] };

const turn = (id: string, user: string, time: string, run: string, ...reply: string[]): Turn => ({ id, user, time, run, reply });
const base: Topic[] = [
  { id: 'stop', order: 0, name: 'Stop the server only without clients', state: 'working', unread: 0, queued: 0, archived: false, time: '14:09', turns: [
    turn('s1', 'Make ko kill-server refuse while clients are attached, with a --force flag.', '14:01', 'Worked for 58s', 'The stop now waits for the clients. stop::begin refuses while a client is attached, unless the request has force.'),
    turn('s2', 'Show me that failure.', '14:09', '', ''),
  ] },
  { id: 'docs', order: 1, name: 'Protocol docs, section 4', state: 'idle', unread: 1, queued: 0, archived: false, time: '13:52', turns: [
    turn('d1', 'Update docs/protocol.md, section 4, for the refusal.', '13:50', 'Worked for 41s', 'Section 4 has the refusal and the flag. Should the example show the count of clients?'),
  ] },
  { id: 'release', order: 2, name: 'Release 0.32', state: 'idle', unread: 3, queued: 0, archived: false, time: '13:20', turns: [
    turn('r1', 'Prepare the release notes for 0.32.', '13:12', 'Worked for 2m 10s', 'The notes are in the release draft. Two items need your choice.'),
  ] },
  { id: 'flake', order: 3, name: 'The e2e flake on Linux', state: 'idle', unread: 0, queued: 0, archived: false, time: 'Dec 10', turns: [
    turn('f1', 'Why does client_reconnect_keeps_scroll fail only on Linux?', 'Dec 10', 'Worked for 4m 02s', 'The test reads the screen before the resize arrives. It must wait for the frame.'),
  ] },
  { id: 'old', order: 4, name: 'Sidebar numbers', state: 'idle', unread: 0, queued: 0, archived: true, time: 'Dec 5', turns: [
    turn('o1', 'Make the window numbers one digit wide.', 'Dec 5', 'Worked for 30s', 'Done: the column is 7 pt wide.'),
  ] },
];

const screens: Record<string, Screen> = {
  main: { title: '1. A topic, and the widget', text: 'The chat shows one topic. The widget at the right lists the topics: the one on the screen has the accent bar; a working topic has the dots, a topic that waits for you the orange dot, a topic with new replies its count; else its last time. Archived topics are at the end, paler.', current: 'stop' },
  fresh: { title: '2. "+ new topic"', text: 'The first row. With it chosen the chat is empty and the composer waits for the first message.', current: 'new' },
  unnamed: { title: '3. A new topic before its name', text: 'After the first message the row says "New topic" until the small model names it. The row keeps its place when the name comes.', current: 'n1', patch: topics => [{ id: 'n1', order: 5, name: 'New topic', state: 'working', unread: 0, queued: 0, archived: false, time: '14:12', turns: [turn('n1t', 'Can the sidebar show a job\'s log in a float?', '14:12', '', '')] }, ...topics.map(topic => topic.id === 'stop' ? { ...topic, state: 'idle' as const } : topic)] },
  rename: { title: '4. Rename', text: 'A double click on a name edits it in place: a line under the text, no box. Return keeps it, Escape leaves it.', current: 'stop', rename: 'release' },
  merge: { title: '5. Merge by a drag', text: 'A topic dragged onto another topic: the target has the cursor\'s lines. On the drop the dragged topic\'s turns go into the target, in the order of their times, and the dragged row goes away.', current: 'stop', drag: { from: 'flake', topic: 'release' } },
  move: { title: '6. A topic onto a message', text: 'A topic dragged onto a user message moves that turn to the topic. The message has the cursor\'s lines while it is the target.', current: 'stop', drag: { from: 'docs', turn: 's1' } },
  session: { title: '7. Session-wide rows', text: 'A reload, a compaction, a provider\'s error and pi\'s exit show in every topic, at their time.', current: 'docs' },
  waiting: { title: '8. A message that waits for another topic\'s turn', text: 'The turn in "Stop the server…" has a question open, so that topic has the orange dot and no working dots. A message sent here, in another topic, is not a steer: it waits in the band, with the name of the topic that it waits for, and starts its own turn after that turn. The row of this topic says "queued".', current: 'release', queue: ['Use the short form of the notes.'], patch: topics => topics.map(topic => topic.id === 'release' ? { ...topic, unread: 0, queued: 1 } : topic.state === 'working' ? { ...topic, state: 'waiting' } : topic) },
  narrow: { title: '9. The narrow form', text: 'Under 960 design px of pane width there is no room for the widget. One row at the top has the topic\'s name, and at its right the other topics\' marks together: a count of new replies, the orange dot when one waits. A click opens the list.', current: 'stop', narrow: true },
  narrowOpen: { title: '10. The narrow form, open', text: 'The list is the library\'s popup under the row. The rows are the widget\'s rows.', current: 'stop', narrow: true, open: true },
};

function Mark(props: { topic: Topic }): ReactNode {
  const { topic } = props;
  if (topic.state === 'working') return <span className="ko-dots"><span /><span /><span /></span>;
  if (topic.state === 'waiting') return <span className="ko-dot kt-dot-waiting" />;
  if (topic.queued) return <>queued</>;
  if (topic.unread) return <span className="ko-count">{topic.unread}</span>;
  return <>{topic.time}</>;
}

function Rows(props: { topics: Topic[]; current: string; rename?: string; over?: string; onPick(id: string): void; onRename(id: string | undefined, name?: string): void; onArchive(id: string): void; onDrag(id: string | undefined): void; onOver(id: string | undefined): void; onDrop(id: string): void }): ReactNode {
  const row = (topic: Topic) => <div className={`ko-row kt-topic${topic.id === props.current ? ' kt-topic-current' : ''}${topic.archived ? ' kt-topic-archived' : ''}`} key={topic.id} style={tone(topic.order)} role="option" aria-selected={props.over === topic.id} draggable onClick={() => props.onPick(topic.id)} onDoubleClick={() => props.onRename(topic.id)} onDragStart={() => props.onDrag(topic.id)} onDragEnd={() => props.onDrag(undefined)} onDragOver={event => { event.preventDefault(); props.onOver(topic.id); }} onDragLeave={() => props.onOver(undefined)} onDrop={() => props.onDrop(topic.id)}>
    {props.rename === topic.id ? <span className="kt-topic-name kt-topic-edit" onClick={event => event.stopPropagation()} onKeyDown={event => { if (event.key === 'Enter' || event.key === 'Escape') props.onRename(undefined); }}><LineField value={topic.name} state="rest" label="Topic name" onChange={name => props.onRename(topic.id, name)} /></span> : <span className="kt-topic-name">{topic.name}</span>}
    <span className="kt-mark"><span className="kt-mark-rest"><Mark topic={topic} /></span><button type="button" className="kt-mark-act" aria-label={topic.archived ? 'Restore' : 'Archive'} onClick={event => { event.stopPropagation(); props.onArchive(topic.id); }}>{topic.archived ? '↺' : '×'}</button></span>
  </div>;
  const live = props.topics.filter(topic => !topic.archived), archived = props.topics.filter(topic => topic.archived);
  return <div role="listbox" aria-label="Topics">
    <div className={`ko-row kt-topic kt-topic-new${props.current === 'new' ? ' kt-topic-current' : ''}`} role="option" aria-selected="false" onClick={() => props.onPick('new')}><span className="kt-topic-name">+ new topic</span></div>
    {live.map(row)}
    {archived.length > 0 && <div className="kt-archived-label">archived</div>}
    {archived.map(row)}
  </div>;
}

function App(): ReactNode {
  const read = () => { const params = new URLSearchParams(location.hash.slice(1)); return { key: params.get('s') ?? 'main', dark: params.has('dark') }; };
  const [{ key, dark }, setView] = useState(read);
  const screen = screens[key] ?? screens.main!;
  const [topics, setTopics] = useState(() => screen.patch ? screen.patch(base) : base);
  const [current, setCurrent] = useState(screen.current);
  const [rename, setRename] = useState(screen.rename);
  const [drag, setDrag] = useState(screen.drag?.from);
  const [over, setOver] = useState(screen.drag?.topic);
  const [turnOver, setTurnOver] = useState(screen.drag?.turn);
  const [open, setOpen] = useState(screen.open ?? false);
  const colour = new URLSearchParams(location.hash.slice(1)).get('c') ?? 'both';
  const head = new URLSearchParams(location.hash.slice(1)).get('t') ?? 'title';
  const size = new URLSearchParams(location.hash.slice(1)).get('z') ?? '15';
  const surface = new URLSearchParams(location.hash.slice(1)).get('h') ?? 'line';
  const scrolled = new URLSearchParams(location.hash.slice(1)).has('sc');
  useEffect(() => { if (scrolled) document.querySelector('.kt-scroll')!.scrollTop = 58; }, []);
  useEffect(() => { document.documentElement.toggleAttribute('data-browser-dark', dark); }, [dark]);
  const go = (next: string, nextDark = dark) => { history.replaceState(null, '', '#s=' + next + (colour === 'both' ? '' : '&c=' + colour) + (head === 'title' ? '' : '&t=' + head) + (size === '15' ? '' : '&z=' + size) + (surface === 'line' ? '' : '&h=' + surface) + (scrolled ? '&sc' : '') + (nextDark ? '&dark' : '')); location.reload(); };
  const topic = topics.find(item => item.id === current);
  const working = topics.find(item => item.state !== 'idle');
  const others = topics.filter(item => item.id !== current && !item.archived);
  const drop = (target: string) => { if (drag && drag !== target) setTopics(list => { const from = list.find(item => item.id === drag); return list.filter(item => item.id !== drag).map(item => item.id === target && from ? { ...item, turns: [...item.turns, ...from.turns] } : item); }); setDrag(undefined); setOver(undefined); };
  const move = (turnId: string) => { if (drag) setTopics(list => { const moved = list.flatMap(item => item.turns).find(item => item.id === turnId); return list.map(item => ({ ...item, turns: item.id === drag && moved ? [...item.turns, moved] : item.turns.filter(entry => entry.id !== turnId) })); }); setDrag(undefined); setTurnOver(undefined); };
  const rows = <Rows topics={topics} current={current} rename={rename} over={over} onPick={id => { setCurrent(id); setOpen(false); }} onRename={(id, name) => { setRename(id); if (id && name !== undefined) setTopics(list => list.map(item => item.id === id ? { ...item, name } : item)); }} onArchive={id => setTopics(list => list.map(item => item.id === id ? { ...item, archived: !item.archived } : item))} onDrag={setDrag} onOver={setOver} onDrop={drop} />;
  const foot = [{ key: 'model', content: <>claude-opus-5-5 <span className="kt-faint">· high</span></> }, { key: 'context', content: <><Meter part={0.42} tone="rest" />42%</> }, { key: 'cwd', content: '~/Workspace/kido' }];
  return <>
    <div className="kt-bar"><b>koa topics</b><label>Screen <select value={key} onChange={event => go(event.target.value)}>{Object.entries(screens).map(([id, item]) => <option value={id} key={id}>{item.title}</option>)}</select></label><label>Colour <select value={colour} onChange={event => { history.replaceState(null, '', '#s=' + key + (event.target.value === 'both' ? '' : '&c=' + event.target.value) + (dark ? '&dark' : '')); location.reload(); }}><option value="both">D. A bar and the name in the colour; the chat takes the colour</option><option value="bar">A. A bar on each row; the chat takes the colour</option><option value="name">B. The names in their colours; the chat takes the colour</option><option value="widget">C. A bar on each row; the chat stays in the accent</option><option value="none">None (before)</option></select></label><label>Narrow head <select value={head} onChange={event => { history.replaceState(null, '', '#s=' + key + '&t=' + event.target.value + (dark ? '&dark' : '')); location.reload(); }}><option value="line">Line (as built)</option><option value="title">T1. Title in the topic's colour</option><option value="plain">T2. Title in the main colour</option><option value="flow">T3. Title that scrolls away, no bar</option></select></label><label>Title surface <select value={surface} onChange={event => { history.replaceState(null, '', '#s=' + key + '&h=' + event.target.value + (scrolled ? '&sc' : '') + (dark ? '&dark' : '')); location.reload(); }}><option value="flat">None (as built)</option><option value="band">S1. Band, as the composer</option><option value="tint">S2. Band in the topic's tint</option><option value="line">S3. No fill, a line under it when scrolled (chosen)</option></select></label><label><input type="checkbox" checked={scrolled} onChange={event => { history.replaceState(null, '', '#s=' + key + '&h=' + surface + (event.target.checked ? '&sc' : '') + (dark ? '&dark' : '')); location.reload(); }} /> Scrolled</label><label>Size <select value={size} onChange={event => { history.replaceState(null, '', '#s=' + key + '&t=' + head + '&z=' + event.target.value + (dark ? '&dark' : '')); location.reload(); }}><option value="17">17 (as built)</option><option value="15">15</option><option value="14">14</option><option value="13">13</option></select></label><label><input type="checkbox" checked={dark} onChange={event => go(key, event.target.checked)} /> Dark</label><span>Made of webview/ui. Click a topic, double-click a name, drag a row onto a row or onto a message.</span></div>
    <p className="kt-cap"><b>{screen.title}.</b> {screen.text}</p>
    <div className={`kt-pane kt-colour-${colour}${screen.narrow ? ' kt-pane-narrow' : ''} kt-head-${head} kt-size-${size} kt-surface-${surface}${scrolled ? ' kt-sc' : ''}`} style={topic ? tone(topic.order) : { '--kt-c': 'var(--secondary)' } as CSSProperties}>
      <div className="kt-scroll">
        {(screen.narrow || (head !== 'line' && topic)) && <div className="kt-line"><button type="button" className="kt-line-name" onClick={() => setOpen(value => !value)}>{topic?.name ?? '+ new topic'}</button><span className="kt-line-rest" hidden={!screen.narrow}>{others.some(item => item.state === 'waiting') && <span className="ko-dot kt-dot-waiting" />}{others.reduce((sum, item) => sum + item.unread, 0) > 0 && <span className="ko-count">{others.reduce((sum, item) => sum + item.unread, 0)}</span>}<span className="kt-faint">{others.length} more</span></span></div>}
        {topic && key === 'session' && <div className="kt-text kt-reply"><div className="ko-notice"><span className="ko-notice-text">Reloaded</span><span className="ko-time">13:40</span></div><div className="ko-run"><div className="ko-run-line"><span className="ko-run-mark">›</span><span className="ko-run-summary">compacted · The stop path, the docs and the release notes.</span><span className="ko-time">13:45</span></div></div></div>}
        {topic?.turns.map(item => <div className={`kt-turn${turnOver === item.id ? ' kt-turn-target' : ''}`} key={item.id} onDragOver={event => { event.preventDefault(); setTurnOver(item.id); }} onDragLeave={() => setTurnOver(undefined)} onDrop={() => move(item.id)}>
          <Band tint="accent" bar="accent" width="measure"><div className="kt-message"><div className="ko-prose"><p>{item.user}</p></div><span className="ko-time">{item.time}</span></div></Band>
          <div className="kt-text kt-reply">{item.run ? <div className="ko-run"><div className="ko-run-line"><span className="ko-run-mark">›</span><span className="ko-run-summary">{item.run}</span></div></div> : <div className="ko-run"><div className="ko-run-line"><span className="ko-run-mark">›</span><span className="ko-run-summary"><span className="ko-dots"><span /><span /><span /></span> 12s</span></div></div>}{item.reply.filter(Boolean).map(text => <div className="ko-prose" key={text}><p>{text}</p></div>)}</div>
        </div>)}
        {topic && key === 'session' && <div className="kt-text kt-reply"><div className="ko-notice ko-notice-error"><span className="ko-notice-text">The provider answered 529 (overloaded). koa tries again in 8s.</span><span className="ko-time">13:53</span></div></div>}
      </div>
      {!screen.narrow && <aside className="kt-topics">{rows}{screen.drag && <div className="kt-ghost" style={{ top: screen.drag.topic ? '88px' : '40px', left: screen.drag.topic ? '36px' : '-260px' }}>{topics.find(item => item.id === screen.drag?.from)?.name}</div>}</aside>}
      {screen.narrow && open && <Popup anchor={{ left: 24, top: 0, bottom: 26 }} label="Topics" onClose={() => setOpen(false)}><div className="kt-popup-list">{rows}</div></Popup>}
      <div className={`kt-dock${topic ? '' : ' kt-dock-centre'}`}><Band tint="neutral" bar="accent" width="measure">
        {(screen.queue ?? []).map(text => <div className="ko-band-row" key={text}><span className="ko-band-row-text">{text}</span><span className="ko-band-row-label">waits for {working?.name ?? 'the turn'}</span><button type="button" className="ko-band-row-remove" aria-label="Remove">×</button></div>)}
        <div className="kt-draft">{screen.draft ?? <span className="kt-faint">Message koa…</span>}</div>
        <FootCells cells={foot} />
      </Band></div>
    </div>
  </>;
}

createRoot(document.querySelector('#root')!).render(<App />);
