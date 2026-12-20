import { useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Band } from './band.tsx';
import { Popup, type Anchor } from './popup.tsx';
import { List } from './list.tsx';
import { Overlay } from './overlay.tsx';
import { Chip } from './chip.tsx';
import { Pill } from './pill.tsx';
import { FootCells } from './foot-cells.tsx';
import { LineField } from './line-field.tsx';
import { Meter } from './meter.tsx';
import { Page } from './page.tsx';
import { PathRow } from './path-row.tsx';
import { TextButton } from './text-button.tsx';
import { ToggleWords } from './toggle-words.tsx';
import { TopicsList } from './topics-list.tsx';
import type { TopicRow } from './topic-row.ts';

function MenuFixture(props: { action(name: string): void }): ReactNode {
  const [open, setOpen] = useState(true);
  const [opener, setOpener] = useState<HTMLButtonElement | null>(null);
  return <div style={{ position: 'relative', width: 400, height: 240 }}>
    <button type="button" ref={setOpener} style={{ position: 'absolute', left: 300, top: 100, width: 40, height: 20, padding: 0 }} onClick={() => { props.action('toggle'); setOpen(value => !value); }}>Open menu</button>
    {open && opener && <Popup anchor={{ left: 300, right: 340, top: 100, bottom: 120 }} label="Send" role="menu" align="end" opener={opener} closeOnEscape={false} onClose={() => { props.action('close'); setOpen(false); }}><div className="ko-row" role="menuitem">A row that is wider than the opener</div></Popup>}
  </div>;
}
function TopicsFixture(props: { action(name: string): void; extraArchives?: boolean }): ReactNode {
  const topic = (id: string, archived = false): TopicRow => ({ type: 'listed', id, name: 'Topic ' + id, colour: 0, archived, waiting: false, queued: false, unread: 0, at: 0, kids: [] });
  const [rows, setRows] = useState(() => [topic('a'), topic('b'), topic('c'), topic('d', true), ...(props.extraArchives ? ['e', 'f', 'g', 'h', 'i', 'j'].map(id => topic(id, true)) : [])]);
  const [current, setCurrent] = useState('a');
  const [shown, setShown] = useState(true);
  const [keep, setKeep] = useState(false);
  const [hold, setHold] = useState(false);
  return <>
    <button type="button" onClick={() => setKeep(true)}>Keep source</button>
    <button type="button" onClick={() => setHold(true)}>Hold order</button>
    <button type="button" onClick={() => setHold(false)}>Release order</button>
    {['a', 'b', 'c'].map(id => <button type="button" key={id} onClick={() => setRows(old => old.filter(row => row.id !== id))}>Remove {id}</button>)}
    {['m', 'n', 'c'].map(id => <button type="button" key={id} onClick={() => setRows(old => [...old, topic(id)])}>Add {id}</button>)}
    <button type="button" onClick={() => setRows(old => [...old].reverse())}>Reverse</button>
    <button type="button" onClick={() => setRows(old => old.map(row => row.id === 'c' ? { ...row, waiting: true } : row))}>Wait c</button>
    <button type="button" onClick={() => setShown(false)}>Unmount</button>
    {shown && <TopicsList now={new Date()} onChild={() => {}} hold={hold} rows={rows} current={current} all="all" form="wide" onShow={id => { props.action('show:' + id); setCurrent(id); }} onName={(id, name) => { props.action('name:' + id + ':' + name); setRows(old => old.map(row => row.id === id ? { ...row, name } : row)); }} onArchive={(id, archived) => { props.action('archive:' + id + ':' + archived); setRows(old => old.map(row => row.id === id ? { ...row, archived } : row)); }} onMerge={(from, into) => { props.action('merge:' + from + '>' + into); if (!keep) setRows(old => old.filter(row => row.id !== from)); }} onDrag={id => props.action('drag:' + id)} />}
  </>;
}

function GrowingContent(): ReactNode {
  const [grown, setGrown] = useState(false);
  return <div><button type="button" className="ko-row" onClick={() => setGrown(true)}>Grow child</button>{Array.from({ length: grown ? 7 : 1 }, (_, index) => <div className="ko-row" key={index}>Child {index}</div>)}</div>;
}

export function mountFixture(host: HTMLElement, name: string): () => void {
  function Fixture(): ReactNode {
    const [active, setActive] = useState(false);
    const [anchor, setAnchor] = useState<Anchor>({ left: 100, top: 100, bottom: 120 });
    const [value, setValue] = useState('answer');
    const [events, setEvents] = useState<string[]>([]);
    const [marked, setMarked] = useState(0);
    const [shown, setShown] = useState(false);
    const [count, setCount] = useState(5);
    const [hasMore, setHasMore] = useState(true);
    const action = (name: string) => setEvents(events => [...events, name]);
    let content: ReactNode;
    switch (name) {
      case 'topics-all': content = <TopicsFixture action={action} extraArchives />; break;
      case 'topics-keys': case 'topics-rename': case 'topics-hover': case 'topics-drag': case 'topics-hold': content = <TopicsFixture action={action} />; break;
      case 'multiline': content = <><button type="button" onClick={() => setValue('one\ntwo\nthree\nfour\nfive')}>External long</button><button type="button" onClick={() => setValue('one')}>External short</button><button type="button" onClick={() => setValue('word '.repeat(12))}>External wrap</button><div onKeyDown={event => { if (event.key === 'Enter') action('enter:' + event.defaultPrevented); }}><LineField lines={3} label="Message" value={value} state={active ? 'error' : 'rest'} onChange={value => { setValue(value); action('edit:' + value); }} /></div></>; break;
      case 'chip-node': content = <Chip icon="▫" name="image.png" detail={<><span className="ko-dot ko-dot-running" /> Active</>} tone="rest" onOpen={() => action('open')} onRemove={() => action('remove')} />; break;
      case 'row-key': content = <button type="button" className="ko-row" aria-selected={active}><span className="ko-row-key">1</span><span>Command</span></button>; break;
      case 'dot': content = <span className="ko-dot ko-dot-running" />; break;
      case 'popup-list': content = <Popup anchor={{ left: 100, top: 100, bottom: 120 }} label="Tall" onClose={() => {}}><List rows={Array.from({ length: 40 }, (_, index) => index)} marked={marked} from="top" label="Tall choices" onMark={setMarked} onChoose={index => action('choose:' + index)} row={index => 'Row ' + index} /></Popup>; break;
      case 'popup-growth': content = <Popup anchor={{ left: 100, top: 100, bottom: 120 }} label="Growing" onClose={() => {}}><GrowingContent /></Popup>; break;
      case 'popup-menu': content = <MenuFixture action={action} />; break;
      case 'popup-rule': content = <><input aria-label="Anchor" onChange={event => { const [left, top, bottom] = event.currentTarget.value.split(',').map(Number); setAnchor({ left, top, bottom }); }} /><Popup anchor={anchor} label="Rule" onClose={() => {}}><div className="ko-fixture-natural" /></Popup></>; break;
      case 'tooltip': content = <div style={{ position: 'relative', height: 0 }}><div className="ko-fixture-tooltip"><div className="ko-fixture-completions">{Array.from({ length: 12 }, (_, index) => <div key={index}>Completion {index}</div>)}</div></div><div className="ko-popup">Reference</div></div>; break;
      case 'quiet': content = <div className="ko-prose ko-prose-quiet"><p><a href="#quiet" onClick={event => event.preventDefault()}>Quiet link</a></p></div>; break;
      case 'group-top': case 'group-bottom': case 'group-scroll-top': case 'group-scroll-bottom': content = <div className={name.includes('scroll') ? 'ko-fixture-clip' : undefined}><List rows={Array.from({ length: name.includes('scroll') ? 60 : 6 }, (_, index) => index)} marked={marked} from={name.endsWith('bottom') ? 'bottom' : 'top'} label="Grouped" group={(_, index) => (index + (name.endsWith('bottom') ? 1 : 0)) % (name.includes('scroll') ? 10 : 2) === 0 ? String.fromCharCode(65 + Math.floor(index / (name.includes('scroll') ? 10 : 2))) : undefined} onMark={index => { setMarked(index); action('mark:' + index); }} onChoose={index => action('choose:' + index)} row={index => name.includes('scroll') ? 'Row ' + index : String.fromCharCode(65 + Math.floor(index / 2)) + index % 2} /></div>; break;
      case 'code-more': content = <div className="ko-prose"><pre><code>{'first line\nsecond line'}</code></pre>{active && <button type="button" className="ko-more" onClick={() => action('more')}>Show more</button>}</div>; break;
      case 'diff': content = <div className="ko-diff-lines"><div className="ko-diff-line ko-diff-add">+ added</div><div className="ko-diff-line ko-diff-del">- removed</div></div>; break;
      case 'path-adaptive': content = <><div className="ko-fixture-path-controls"><button type="button" onClick={() => setCount(2)}>Two crumbs</button><button type="button" onClick={() => setCount(3)}>Three crumbs</button><button type="button" onClick={() => setCount(5)}>Five crumbs</button><button type="button" onClick={() => setHasMore(value => !value)}>Toggle more</button><button type="button" onClick={() => setValue(value === 'answer' ? 'Renamed' : 'answer')}>Rename</button></div><PathRow crumbs={Array.from({ length: count }, (_, index) => ({ label: index === 0 ? 'First' : index === count - 1 ? 'Current' : (value === 'answer' ? 'Ancestor' : value) + index, onClick: () => action('crumb:' + index) }))} onMore={hasMore ? (cut, word) => { word.focus(); action('more:' + cut.map(crumb => crumb.label).join(',')); } : undefined} /></>; break;
      case 'band-direct': content = <Band tint="neutral" bar="accent" width="pane" off={active}>Direct text<button type="button" className="ko-band-row-remove" aria-label="Remove">×</button></Band>; break;
      case 'notice-clamp': content = <div className="ko-notice ko-notice-clamp"><span className="ko-notice-text">{'A long provider error with details. '.repeat(30)}</span></div>; break;
      case 'list-top': case 'list-bottom': case 'list-empty': content = <List rows={name === 'list-empty' ? [] : active ? ['Filtered'] : Array.from({ length: 40 }, (_, index) => 'Row ' + index)} marked={marked} from={name === 'list-bottom' ? 'bottom' : 'top'} label="Choices" onMark={index => { setMarked(index); action('mark:' + index); }} onChoose={index => action('choose:' + index)} row={(row, selected) => <><span className="ko-row-check">{selected ? '✓' : ''}</span><span>{row}</span></>} />; break;
      case 'overlay': case 'overlay-empty': content = <><button type="button" onClick={() => setShown(true)}>Open overlay</button>{shown && <Overlay label="Preview" onClose={() => { setShown(false); action('close'); }}>{name === 'overlay' ? <><button type="button" onClick={() => action('first')}>First</button><span>Content</span><button type="button" onClick={() => action('last')}>Last</button></> : <span>Content</span>}</Overlay>}</>; break;
      case 'cursor-row': content = <><button type="button" className="ko-row" aria-selected={active}><span className="ko-row-check">✓</span>Row</button><div className="ko-popup" style={{ position: 'relative', margin: 0 }}><button type="button" className="ko-row ko-row-fill" aria-selected={active}><span className="ko-row-check">✓</span>Popup row</button></div></>; break;
      case 'image': content = <button type="button" className="ko-image" aria-label="Image"><img width={40} height={24} alt="" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='24'/%3E" /></button>; break;
      case 'path-narrow': content = <PathRow onBack={() => action('back')} crumbs={[{ label: 'First long parent', onClick: () => action('parent') }, { label: 'Middle long directory', onClick: () => action('middle') }, { label: 'Last long name' }]} />; break;
      case 'text-button': content = <><TextButton kind="rest" disabled={active} onClick={() => action('rest')}>Rest</TextButton><TextButton kind="main" onClick={() => action('main')}>Main</TextButton><TextButton kind="danger" onClick={() => action('danger')}>Danger</TextButton><TextButton kind="rest" disabled onClick={() => action('off')}>Off</TextButton></>; break;
      case 'toggle-words': content = <ToggleWords words={[{ value: 'folder', label: 'Folder' }, { value: 'all', label: 'All' }]} value={active ? 'all' : 'folder'} onChange={action} />; break;
      case 'chip': content = <Chip icon="▫" name="image.png" detail="12 KB" tone={active ? 'error' : 'rest'} onOpen={() => action('open')} onRemove={() => action('remove')} />; break;
      case 'pill': content = <Pill label="Details" expanded={active} onClick={button => action(button.getAttribute('aria-label') ?? '')}><span>Details</span><span>1s</span></Pill>; break;
      case 'path-row': content = <PathRow crumbs={[{ label: 'Parent', onClick: () => action('parent') }, { label: 'Current', onClick: () => action('current') }]} />; break;
      case 'line-field': content = <LineField label="Answer" value={value} state={active ? 'error' : 'rest'} onChange={value => { setValue(value); action('edit:' + value); }} />; break;
      case 'foot-cells': content = <FootCells cells={[{ key: 'fixed', width: 80, content: active ? 'longer' : 'short' }, { key: 'other', width: 40, content: 'next' }, { key: 'last', content: 'last' }]} />; break;
      case 'meter': content = <Meter part={active ? 0.84 : 0.38} tone={active ? 'warning' : 'rest'} />; break;
      case 'band': content = <Band tint={active ? 'accent' : 'neutral'} bar={active ? 'error' : 'accent'} width="pane">A message</Band>; break;
      case 'page': content = <Page>Page content</Page>; break;
      case 'prose': content = <div className="ko-prose"><a href="#link" onClick={event => { event.preventDefault(); action('link'); }}>Link</a><a href="#mention" className="ko-mention" onClick={event => { event.preventDefault(); action('mention'); }}>Mention</a><a href="#path" className="ko-path" onClick={event => { event.preventDefault(); action('path'); }}>Path</a><button type="button" className="ko-option" aria-pressed={active} onClick={() => action('option')}>Option</button><button type="button" className="ko-more" onClick={() => action('more')}>Show more</button></div>; break;
      case 'run-line': content = <div className="ko-run ko-run-open"><div className="ko-run-steps"><div className="ko-run-line"><span className="ko-run-mark">›</span><span className="ko-run-summary">A very long summary that must shrink before the mark</span><span>1s</span></div></div></div>; break;
      default: throw Error('Unknown fixture ' + name);
    }
    return <><button type="button" className="ko-fixture-state" onClick={() => setActive(value => !value)}>Change state</button><span className="ko-fixture-before">Before</span><section className="ko-fixture-component" data-fixture={name}>{content}</section><span className="ko-fixture-after">After</span><output className="ko-fixture-events">{JSON.stringify(events)}</output></>;
  }
  const root = createRoot(host);
  root.render(<Fixture />);
  return () => root.unmount();
}
