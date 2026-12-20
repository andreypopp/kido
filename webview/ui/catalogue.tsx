import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Popup, type Anchor } from './popup.tsx';
import { List } from './list.tsx';
import { Overlay } from './overlay.tsx';
import { Band } from './band.tsx';
import { Chip } from './chip.tsx';
import { Pill } from './pill.tsx';
import { FootCells } from './foot-cells.tsx';
import { LineField } from './line-field.tsx';
import { Meter } from './meter.tsx';
import { FilledButton } from './filled-button.tsx';
import { KeysCard, type KeyGroup } from './keys-card.tsx';
import { TextButton } from './text-button.tsx';
import { ToggleWord } from './toggle-word.tsx';
import { ToggleWords } from './toggle-words.tsx';
import { PathRow, type Crumb } from './path-row.tsx';
import { TopicsList } from './topics-list.tsx';
import { createTopicOrder, type TopicRow, type TopicKid, type TopicCurrent } from './topic-row.ts';
import { dateAttributes } from './date-label.ts';

const day = new Date().setHours(14, 1, 0, 0), yesterday = new Date(day); yesterday.setDate(yesterday.getDate() - 1);
type ListedTopic = Extract<TopicRow, { type: 'listed' }>;
const topicRows: ListedTopic[] = [
  { type: 'listed', id: 'stop', name: 'Stop the server only without clients', colour: 0, archived: false, waiting: false, queued: false, unread: 0, at: day, kids: [] },
  { type: 'listed', id: 'docs', name: 'Protocol docs, section 4', colour: 1, archived: false, waiting: true, queued: false, unread: 0, at: day, kids: [] },
  { type: 'listed', id: 'release', name: 'Release 0.32', colour: 2, archived: false, waiting: false, queued: false, unread: 3, at: day, kids: [] },
  { type: 'listed', id: 'queue', name: undefined, colour: 3, archived: false, waiting: false, queued: true, unread: 0, at: day, kids: [] },
  { type: 'listed', id: 'flake', name: 'The e2e flake on Linux, with a long name that is cut', colour: 4, archived: false, waiting: false, queued: false, unread: 0, at: yesterday.getTime(), kids: [] },
  { type: 'listed', id: 'old', name: 'Sidebar numbers', colour: 5, archived: true, waiting: false, queued: false, unread: 0, at: day - 6 * 86400000, kids: [] },
];
const archiveRows: ListedTopic[] = ['Socket cleanup', 'Menu layout', 'Shell status', 'Window titles', 'Build notes', 'Test plan'].map((name, index) => ({
  type: 'listed', id: `archive-${index}`, name, colour: 5, archived: true, waiting: false, queued: false, unread: 0, at: day - (7 + index) * 86400000, kids: [],
}));
const keyGroups: KeyGroup[] = [
  { name: 'Move', rows: [{ chips: ['j', '↓'], label: 'Next row' }, { chips: ['k', '↑'], label: 'Previous row' }, { chips: ['J'], label: 'Next file' }, { chips: ['n'], label: 'Next change' }] },
  { name: 'Comment', rows: [{ chips: ['c'], label: 'Comment on the row' }, { chips: ['Shift', '↓'], label: 'Extend the range down' }, { chips: ['⌫', 'Delete'], label: 'Delete the comment' }] },
  { name: 'In the composer', rows: [{ chips: ['⌘', 'Return'], label: 'Save' }, { chips: ['Esc'], label: 'Cancel' }] },
  { name: 'View', rows: [{ chips: ['s'], label: 'Split or stacked' }, { chips: ['w'], label: 'Wrap long lines, with a long text that is cut at its end' }, { chips: ['?'], label: 'This list' }] },
  { name: 'Everywhere', rows: [{ chips: ['Esc'], label: 'Clear; back to the diff' }] },
];
const kid = (id: string, name: string, depth: number, status: TopicKid['status'], time: string): TopicKid => ({ id, name, depth, status, time });
const childRows: ListedTopic[] = [
  { type: 'listed', id: 'stop', name: 'Stop the server only without clients', colour: 0, archived: false, waiting: false, queued: false, unread: 0, at: day, kids: [kid('p', '@planner', 0, 'works', '4m12s'), kid('r', '@explore-router', 1, 'works', '2m03s'), kid('g', 'rg ServerStop', 2, 'works', '8s'), kid('t', '@explore-tests', 1, 'ended', '1m40s'), kid('l', 'make lint', 0, 'failed', '12s'), kid('v', '@reviewer', 0, 'waits', ''), kid('e', 'make e2e', 0, 'works', '1m05s'), kid('w', '@docs', 0, 'works', '40s')] },
  { type: 'listed', id: 'docs', name: 'Protocol docs, section 4', colour: 1, archived: false, waiting: false, queued: false, unread: 0, at: day, kids: [kid('d', '@docs', 0, 'ended', '2m40s'), kid('x', 'make lint', 0, 'failed', '12s')] },
  { type: 'listed', id: 'side', name: 'Sidebar polish', colour: 3, archived: false, waiting: false, queued: false, unread: 2, at: day, kids: [kid('s1', '@x', 0, 'failed', ''), kid('s2', '@y', 0, 'waits', ''), ...['1', '2', '3', '4', '5', '6', '7'].map(id => kid('r' + id, '@r' + id, 0, 'works', ''))] },
];
function TopicChildren(): ReactNode {
  const [current, setCurrent] = useState<TopicCurrent>('stop');
  return <section className="ko-catalogue-topics" data-component="topics-children"><div className="ko-catalogue-topics-wide"><TopicsList now={new Date(day)} rows={childRows} current={current} all="all" form="wide" onShow={setCurrent} onName={() => {}} onArchive={() => {}} onMerge={() => {}} onDrag={() => {}} onChild={child => setCurrent({ child, owner: childRows.find(row => row.kids.some(kid => kid.id === child))?.id })} /></div></section>;
}
function Topics(): ReactNode {
  const [order] = useState(createTopicOrder);
  const [rows, setRows] = useState(() => [...topicRows, ...archiveRows]);
  const [current, setCurrent] = useState('docs');
  const [anchor, setAnchor] = useState<Anchor>();
  const narrow = useRef<HTMLDivElement>(null), wide = useRef<HTMLDivElement>(null), chat = useRef<HTMLDivElement>(null);
  const [walking, setWalking] = useState(false);
  const open = anchor !== undefined;
  useLayoutEffect(() => {
    if (!open) return;
    const pane = narrow.current;
    pane?.querySelector<HTMLElement>('[role="dialog"] [role="listbox"]')?.focus({ preventScroll: true });
    return () => { if (pane?.ownerDocument.activeElement === pane?.ownerDocument.body) pane?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true }); };
  }, [open]);
  const list = (form: 'wide' | 'narrow') => <TopicsList now={new Date(day)} order={order} rows={rows} current={current} all="all" form={form} onShow={id => { setCurrent(id); setAnchor(undefined); chat.current?.focus({ preventScroll: true }); }} onName={(id, name) => setRows(old => old.map(row => row.id === id ? { ...row, name } : row))} onArchive={(id, archived) => setRows(old => old.map(row => row.id === id ? { ...row, archived } : row))} onMerge={(from, into) => { setRows(old => old.filter(row => row.id !== from)); setCurrent(old => old === from ? into : old); }} onDrag={() => {}} onChild={() => {}} onOpen={word => {
    const pane = word.offsetParent?.getBoundingClientRect(), name = word.firstElementChild?.getBoundingClientRect();
    if (pane && name) setAnchor(old => old ? undefined : { left: name.left - pane.left, top: name.top - pane.top, bottom: name.bottom - pane.top });
  }} />;
  const colour = rows.find(row => row.id === current)?.colour ?? 'new';
  return <section className="ko-catalogue-topics" data-component="topics-list" onFocus={event => setWalking(event.target.getAttribute('role') === 'listbox')}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setWalking(false); }} onKeyDown={event => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
      if (event.target === chat.current && event.key === 'Tab') {
        event.preventDefault(); wide.current?.querySelector<HTMLElement>('[role=listbox]')?.focus({ preventScroll: true });
      } else if (event.target instanceof HTMLElement && event.target.getAttribute('role') === 'listbox' && (event.key === 'Tab' || event.key === 'Escape')) {
        event.preventDefault(); setAnchor(undefined); chat.current?.focus({ preventScroll: true });
      }
    }}>
    <div ref={wide} className="ko-catalogue-topics-wide">{list('wide')}</div>
    <div ref={narrow} className="ko-catalogue-topics-narrow">{list('narrow')}{anchor && <Popup anchor={anchor} label="Topics" kind="topics" onClose={() => setAnchor(undefined)}><div className="ko-catalogue-topics-wide">{list('wide')}</div></Popup>}</div>
    <div data-topic-colour={colour}><Band tint="accent" bar="accent" width="measure">A user message in the topic on the screen.</Band><div ref={chat} tabIndex={0}><Band tint="neutral" bar={walking ? 'none' : 'accent'} width="measure">The composer in that topic.</Band></div></div>
  </section>;
}
function InboxWidget(): ReactNode {
  const [current, setCurrent] = useState('all');
  const rows = topicRows.map(row => ({ ...row, unread: row.id === 'stop' ? 2 : row.archived ? 9 : row.unread }));
  return <section className="ko-catalogue-topics" data-component="all-topics">{(['wide', 'narrow'] as const).map(form => <div key={form} className="ko-catalogue-topics-wide"><TopicsList now={new Date(day)} rows={rows} current={current} all="all" form={form} onShow={setCurrent} onName={() => {}} onArchive={() => {}} onMerge={() => {}} onDrag={() => {}} onChild={() => {}} /></div>)}</section>;
}
function Theme(): ReactNode {
  const ref = useRef<HTMLSpanElement>(null);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  useLayoutEffect(() => {
    const owner = ref.current?.ownerDocument, view = owner?.defaultView;
    if (!owner || !view) return;
    const root = owner.documentElement;
    if (view.location.hash === '#dark') root.setAttribute('data-browser-dark', '');
    const read = () => setTheme(root.hasAttribute('data-browser-dark') ? 'dark' : 'light');
    read();
    const observer = new view.MutationObserver(read);
    observer.observe(root, { attributes: true, attributeFilter: ['data-browser-dark'] });
    return () => observer.disconnect();
  }, []);
  return <span ref={ref} className="ko-catalogue-theme"><ToggleWords<typeof theme> words={[{ value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }]} value={theme} onChange={value => {
    const owner = ref.current?.ownerDocument;
    if (!owner) return;
    owner.documentElement.toggleAttribute('data-browser-dark', value === 'dark');
    owner.defaultView?.history.replaceState(null, '', value === 'dark' ? '#dark' : owner.defaultView.location.pathname);
  }} /></span>;
}
function Parts(): ReactNode {
  const [detail, setDetail] = useState<HTMLButtonElement>();
  const [scope, setScope] = useState<'folder' | 'all'>('folder');
  const [marked, setMarked] = useState(0);
  const [shown, setShown] = useState(false);
  const [option, setOption] = useState(1);
  const [long, setLong] = useState('The flag is --force.\nIt goes into the usage text.\nA third line.');
  const [model, setModel] = useState(1);
  const models = [{ provider: 'claude-bridge', name: 'claude-fable-5-2', used: true }, { provider: 'claude-bridge', name: 'claude-opus-5-5', used: false }, { provider: 'openai-codex', name: 'gpt-6.1-sol', used: false }];
  const [more, setMore] = useState<{ cut: readonly Crumb[]; word: HTMLElement; anchor: Anchor }>();
  const [moreMarked, setMoreMarked] = useState(0);
  const [chosenAncestor, setChosenAncestor] = useState('');
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const view = more?.word.ownerDocument.defaultView;
    if (!more || !view) return;
    const frame = view.requestAnimationFrame(() => menu.current?.querySelector<HTMLElement>('[role="listbox"]')?.focus({ preventScroll: true }));
    return () => { view.cancelAnimationFrame(frame); if (more.word.isConnected) more.word.focus({ preventScroll: true }); };
  }, [more]);
  const ancestors = ['@kido-main', '@release-manager', '@reviewer-of-the-stop-path', 'e2e'].map(label => ({ label, onClick: () => setChosenAncestor(label) }));
  const sessions = [{ name: ' the server only without clients', first: 'Make ko kill-server refuse while clients are attached.', time: '14:01', at: day }, { name: ' Server in the palette', first: 'Design Cmd-P session switching.', time: 'Dec 7', at: +new Date(2026, 11, 7) }, { name: ' the review', first: 'Send closes the floating tree.', time: 'Dec 6', at: +new Date(2026, 11, 6) }];
  const [answer, setAnswer] = useState('--force');
  const [bar, setBar] = useState<'accent' | 'warning' | 'error' | 'none'>('accent');
  const foot = [
    { key: 'model', content: <>claude-fable-5-2 <span className="ko-catalogue-faint">high</span></> },
    { key: 'context', content: <><Meter part={0.38} tone="rest" />38%</> },
    { key: 'cwd', content: '~/Workspace/kido' },
  ];
  return <>
    <h2>Band</h2>
    <section data-component="band">
      <Band tint="accent" bar="accent" width="measure">Make ko kill-server refuse while clients are attached.</Band>
      <p className="ko-catalogue-prose">The reply is text on the page, at the text edge.</p>
      <Band tint="neutral" bar={bar} width="measure">
        <div className="ko-band-row"><span className="ko-band-row-text">Also print the count of clients in the refusal.<span className="ko-band-row-count"> · 2 files</span></span><span className="ko-band-row-label">steer</span><button type="button" className="ko-band-row-remove" aria-label="Remove">×</button></div>
        <div>Run the e2e test alone first</div>
        <FootCells cells={foot} />
      </Band>
      <Band tint="neutral" bar="none" width="measure" off><div>Run the e2e test alone first, then send the diff</div><FootCells cells={foot} /></Band>
      <div className="ko-catalogue-text"><div className="ko-notice ko-notice-error ko-notice-clamp" title="The whole text"><span className="ko-notice-text">The provider answered 529 (overloaded). koa tries again in 8s. The provider answered 529 (overloaded). koa tries again in 16s. The provider answered 529 (overloaded). koa tries again in 32s. The provider answered 529 (overloaded). koa tries again in 64s. The provider answered 529 (overloaded). koa stops here and waits for the user to send the message again, or to choose another model in the foot.</span></div></div>
      <ToggleWords<typeof bar> words={[{ value: 'accent', label: 'focus' }, { value: 'warning', label: 'question' }, { value: 'error', label: 'exit' }, { value: 'none', label: 'no focus' }]} value={bar} onChange={setBar} />
    </section>
    <h2>A turn</h2>
    <section className="ko-catalogue-turn" data-component="turn">
      <Band tint="accent" bar="accent" width="measure"><div className="ko-catalogue-message"><div className="ko-prose"><p>Make <code>ko kill-server</code> refuse while clients are attached.</p></div><time className="ko-time" {...dateAttributes(day)}>14:01</time></div></Band>
      <div className="ko-catalogue-text">
        <div className="ko-notice ko-notice-warning"><span className="ko-notice-text">The context is at 84%.</span><time className="ko-time" {...dateAttributes(day - 120000)}>13:59</time></div>
        <div className="ko-notice ko-notice-error"><span className="ko-notice-text">The provider answered 529 (overloaded).</span><time className="ko-time" {...dateAttributes(day - 120000)}>13:59</time></div>
        <div className="ko-run ko-run-open">
          <div className="ko-run-line"><span className="ko-run-mark">›</span><span className="ko-run-summary">Worked for 58s</span><time className="ko-time" {...dateAttributes(day)}>14:01</time></div>
          <div className="ko-run-steps">
            <div className="ko-run"><div className="ko-run-line"><span className="ko-run-mark">›</span><span className="ko-run-summary"><span className="ko-run-name">read</span> <span className="ko-run-path">ko_server/src/router.rs</span></span><span className="ko-time">0.1s</span></div></div>
            <div className="ko-run ko-run-open"><div className="ko-run-line"><span className="ko-run-mark">›</span><span className="ko-run-summary"><span className="ko-run-name">edit</span> <span className="ko-run-path">ko_server/src/router.rs</span></span><span className="ko-time">0.2s</span></div>
              <div className="ko-run-body ko-diff-lines"><div className="ko-diff-head">ko_server/src/router.rs</div><div className="ko-diff-line ko-diff-del">-    Request::ServerStop =&gt; stop(state),</div><div className="ko-diff-line ko-diff-add">+    Request::ServerStop {'{'} force {'}'} =&gt; stop::begin(state, force),</div></div></div>
            <div className="ko-run"><div className="ko-run-line"><span className="ko-run-mark">›</span><span className="ko-run-summary"><span className="ko-run-name ko-run-error">bash</span> <span className="ko-run-command">make lint</span></span><span className="ko-time">31s</span></div></div>
          </div>
        </div>
        <div className="ko-run ko-run-open"><div className="ko-run-line"><span className="ko-run-mark ko-run-mark-bang">!</span><span className="ko-run-summary"><span className="ko-run-command">git status --short</span> <span className="ko-dots"><span /><span /><span /></span></span><span className="ko-time">2s</span></div><div className="ko-run-steps"><pre className="ko-run-output"> M ko/src/main.rs{'\n'}?? ko_server/src/stop.rs</pre></div></div>
        <div className="ko-prose">
          <p>The stop now waits for the clients. <code>stop::begin</code> refuses while a client is attached. See <a href="#turn">docs/protocol.md</a>, and ask <a className="ko-mention" href="#turn">@reviewer</a> about <a className="ko-path" href="#turn">ko_server/src/stop.rs</a>.</p>
          <pre><code>{'pub(crate) fn begin(state: &mut State, force: bool) -> Reply {\n    Reply::ok()\n}'}</code></pre>
          <button type="button" className="ko-more">Show 42 more lines</button>
          <table><thead><tr><th>File</th><th>Change</th></tr></thead><tbody><tr><td><code>stop.rs</code></td><td>new: the refusal</td></tr><tr><td><code>router.rs</code></td><td>the arm passes force</td></tr></tbody></table>
          <blockquote>The e2e test fails before the change.</blockquote>
          <p>Which name for the flag: <button type="button" className="ko-option" aria-pressed="true">--force</button>, <button type="button" className="ko-option">--now</button>? <span className="ko-option-set"><button type="button" className="ko-option">Other</button></span></p>
        </div>
        <div className="ko-prose ko-prose-quiet"><p>The router should not hold the stop logic. One function in <code>stop.rs</code> decides; see <a href="#turn">the plan</a> and <code className="ko-path ko-path-open">ko_server/src/stop.rs</code>.</p><ul><li>the count comes from the state;</li><li>the flag comes from the request.</li></ul></div>
        <div className="ko-facts"><span><span className="ko-fact-key">from</span>@kido-main</span><span><span className="ko-fact-key">started</span><time {...dateAttributes(day + 120000)}>14:03</time></span><span><span className="ko-fact-key">log</span><a className="ko-path" href="#turn">/tmp/koa-jobs/e2e.log</a></span></div>
      </div>
    </section>
    <h2>Topics</h2>
    <Topics />
    <h2>Inbox</h2>
    <InboxWidget />
    <h2>Topics with subagents and jobs</h2>
    <TopicChildren />
    <h2>PathRow</h2>
    <section className="ko-catalogue-turn" data-component="path-row"><PathRow onBack={() => {}} crumbs={[{ label: '@kido-main', onClick: () => {} }, { label: '@reviewer' }]} /><div className="ko-catalogue-narrow"><PathRow crumbs={ancestors} onMore={(cut, word) => {
      const pane = word.closest<HTMLElement>('.ko-catalogue');
      if (!pane) return;
      const bounds = pane.getBoundingClientRect(), anchor = word.getBoundingClientRect();
      setMoreMarked(0);
      setMore({ cut, word, anchor: { left: anchor.left - bounds.left, top: anchor.top - bounds.top, bottom: anchor.bottom - bounds.top } });
    }} /></div><output aria-label="Chosen ancestor">{chosenAncestor}</output></section>
    {more && <div ref={menu}><Popup anchor={more.anchor} label="Ancestors" onClose={() => setMore(undefined)}><List rows={more.cut} marked={moreMarked} from="top" label="Ancestors" onMark={setMoreMarked} onChoose={index => { more.cut[index]?.onClick?.(); setMore(undefined); }} row={crumb => crumb.label} /></Popup></div>}
    <h2>Surface</h2>
    <div className="ko-surface ko-catalogue-surface" data-component="surface">The popup's edge and shadow, with no placement: kodiff's floating tree and keys card.</div>
    <h2>Popup rows</h2>
    <section className="ko-catalogue-rows" data-component="popup-rows">
      <div className="ko-catalogue-static" role="listbox" aria-label="Models">
        <div className="ko-row-group">claude-bridge</div>
        <div className="ko-row ko-row-fill" role="option" aria-selected="false"><span className="ko-row-check">✓</span><span className="ko-row-name">claude-fable-5-2</span><span className="ko-row-tag">in use</span></div>
        <div className="ko-row ko-row-fill" role="option" aria-selected="true"><span className="ko-row-check" /><span className="ko-row-name">claude-<span className="ko-match">opus</span>-5-5</span><span className="ko-row-info">the marked row</span></div>
        <div className="ko-row ko-row-fill" role="option" aria-selected="false"><span className="ko-row-check" /><span className="ko-dots"><span /><span /><span /></span></div>
        <div className="ko-row ko-row-fill ko-row-rule" role="option" aria-selected="false"><span className="ko-row-check" /><span className="ko-row-name">A row after a rule</span></div>
      </div>
    </section>
    <h2>List with group labels</h2>
    <section className="ko-catalogue-static" data-component="list-groups">
      <List rows={models} marked={model} from="top" label="Models" onMark={setModel} onChoose={setModel} group={(row, index) => index === 0 || models[index - 1]?.provider !== row.provider ? row.provider : undefined} row={row => <><span className="ko-row-check">{row.used ? '✓' : ''}</span><span className="ko-row-name">{row.name}</span></>} />
    </section>
    <h2>List, from the bottom</h2>
    <section className="ko-catalogue-list" data-component="list">
      <List rows={sessions} marked={marked} from="bottom" label="Sessions" onMark={setMarked} onChoose={setMarked} row={row => <span className="ko-columns ko-catalogue-columns"><span><span className="ko-match">Stop</span>{row.name}</span><span className="ko-catalogue-queued">{row.first}</span><time className="ko-time" {...dateAttributes(row.at)}>{row.time}</time></span>} />
      <div className="ko-empty">No sessions match</div>
      <button type="button" className="ko-text-button ko-load-row">Load earlier messages</button>
    </section>
    <h2>Image and Overlay</h2>
    <section className="ko-catalogue-pane" data-component="overlay">
      <button type="button" className="ko-image ko-image-loading ko-catalogue-image" aria-label="Open files-light.png" onClick={() => setShown(true)} />
      <span className="ko-image-gone">shot-3.png · removed</span>
      {shown && <Overlay label="files-light.png" onClose={() => setShown(false)}><span className="ko-image ko-image-loading ko-catalogue-big" /><span className="ko-overlay-caption">files-light.png · 1140 × 1000 · 212 KB</span></Overlay>}
    </section>
    <h2>A foot: bare LineField with a hint, checkbox, notice line, ToggleWord, FilledButton</h2>
    <div className="ko-catalogue-foot" data-component="filled-button">
      <LineField value="" state="rest" label="Filter files" placeholder="Filter files" rest="none" hint="/" onChange={() => {}} />
      <div className="ko-catalogue-foot-row"><label className="ko-catalogue-check"><input type="checkbox" className="ko-checkbox" defaultChecked />Viewed</label><label className="ko-catalogue-check"><input type="checkbox" className="ko-checkbox" />Viewed</label></div>
      <div className="ko-notice ko-notice-line"><span className="ko-notice-text">Deleted the comment on ko_server/src/router.rs, lines 115 to 117</span><button type="button" className="ko-text-button ko-text-button-rest">Undo</button></div>
      <div className="ko-catalogue-foot-row"><ToggleWord on mark="underline" onChange={() => {}}>Comments 4</ToggleWord><ToggleWord on={false} onChange={() => {}}>Wrap</ToggleWord><ToggleWord on={false} disabled mark="underline" onChange={() => {}}>Comments</ToggleWord></div>
      <FilledButton onClick={() => {}} arrow={{ label: 'Send menu', expanded: false, onClick: () => {} }}>Send to @kido-main</FilledButton>
      <FilledButton disabled onClick={() => {}} arrow={{ label: 'Send menu', expanded: false, onClick: () => {} }}>No agent in the session</FilledButton>
      <FilledButton onClick={() => {}}>Send</FilledButton>
    </div>
    <h2>KeysCard, on a surface</h2>
    <div className="ko-surface ko-catalogue-keys" data-component="keys-card"><KeysCard title="Keys" groups={keyGroups} onClose={() => {}} /></div>
    <div className="ko-surface ko-catalogue-keys ko-catalogue-keys-narrow"><KeysCard title="Keys" groups={keyGroups.slice(0, 2)} onClose={() => {}} /></div>
    <h2>TextButton</h2>
    <section className="ko-catalogue-row" data-component="text-button">
      <TextButton kind="rest" onClick={() => {}}>Cancel</TextButton>
      <TextButton kind="main" onClick={() => {}}>Select</TextButton>
      <TextButton kind="danger" onClick={() => {}}>Stop</TextButton>
      <TextButton kind="rest" disabled onClick={() => {}}>Off</TextButton>
    </section>
    <h2>ToggleWords</h2>
    <section className="ko-catalogue-row" data-component="toggle-words">
      <ToggleWords<typeof scope> words={[{ value: 'folder', label: 'this folder' }, { value: 'all', label: 'all' }]} value={scope} onChange={setScope} />
    </section>
    <h2>FootCells and Meter</h2>
    <section data-component="foot-cells">
      <FootCells cells={foot} />
      <FootCells cells={[{ key: 'model', content: 'gpt-6.1-sol' }, { key: 'context', content: <><Meter part={0.84} tone="warning" />84%</> }, { key: 'cwd', content: '~/Workspace/kido-kodiff' }]} />
    </section>
    <h2>Chip</h2>
    <section className="ko-catalogue-row" data-component="chip">
      <Chip icon="▫" name="files-light.png" detail="212 KB" tone="rest" onOpen={() => {}} onRemove={() => {}} />
      <Chip icon="▫" name="NOTES.md" detail="31 KB" tone="rest" onRemove={() => {}} />
      <Chip icon="▫" name="core.dump" detail="too large" tone="error" onRemove={() => {}} />
      <Chip icon="▫" name="trace.zip" detail={<span className="ko-dots"><span /><span /><span /></span>} tone="rest" onRemove={() => {}} />
    </section>
    <h2>Pill</h2>
    <section className="ko-catalogue-row" data-component="pill">
      <Pill label="Latest" onClick={() => {}}>↓ Latest</Pill>
      <div className="ko-catalogue-above">
        <Pill label="Details" expanded={!!detail} onClick={button => setDetail(detail ? undefined : button)}>Details</Pill>
        {detail && <Popup anchor="above" label="Details" opener={detail} onClose={() => setDetail(undefined)}>Activity</Popup>}
      </div>
    </section>
    <h2>LineField</h2>
    <section className="ko-catalogue-fields" data-component="line-field">
      <LineField value={answer} state="rest" label="Flag" onChange={setAnswer} />
      <LineField value="" state="rest" placeholder="Filter files" label="Filter" onChange={() => {}} />
      <LineField value="kill clients" state="error" label="Flag" onChange={() => {}} />
      <LineField value={long} state="rest" label="Answer" lines={6} onChange={setLong} />
    </section>
    <h2>A question's options, and the job's dot</h2>
    <section className="ko-catalogue-list" data-component="question">
      <List rows={[{ key: '1', label: 'Yes' }, { key: '2', label: 'Yes, and do not ask again' }, { key: '3', label: 'No' }]} marked={option} from="top" label="Options" onMark={setOption} onChoose={setOption} row={row => <><span className="ko-row-key">{row.key}</span>{row.label}</>} />
      <div className="ko-catalogue-row"><span className="ko-dot ko-dot-running" /><span className="ko-dot ko-dot-error" /><span className="ko-dot" /></div>
    </section>
  </>;
}
export function mountCatalogue(host: HTMLElement, empty = false): () => void {
  function Catalogue(): ReactNode {
    const [open, setOpen] = useState(false);
    const [marked, setMarked] = useState(0);
    const [anchor, setAnchor] = useState({ left: 80, top: 180, bottom: 202 });
    const [tall, setTall] = useState(false);
    return <><Theme /><h1>Webview UI</h1><p>Popup · rounded, anchored, keyboard first</p><div className="ko-catalogue-controls" onPointerDown={event => event.stopPropagation()}>
      <button type="button" onClick={() => setOpen(value => !value)}>Toggle popup</button>
      <button type="button" onClick={() => setMarked(value => 1 - value)}>Mark next</button>
      <button type="button" onClick={() => setAnchor({ left: 80, top: 4, bottom: 26 })}>Anchor top</button>
      <button type="button" onClick={() => setAnchor({ left: 80, top: 180, bottom: 202 })}>Anchor middle</button>
      <button type="button" onClick={() => setTall(value => !value)}>Tall list</button>
      <button type="button" onClick={() => setAnchor({ left: 638, top: 180, bottom: 202 })}>Anchor right</button>
    </div><section className="ko-catalogue-pane" aria-label="Popup example" data-component="popup">
      <span className="ko-catalogue-anchor" style={{ left: anchor.left, top: anchor.top }}>anchor</span>
      {open && <Popup anchor={anchor} label="Actions" onClose={() => setOpen(false)}><div role="listbox" aria-label="Actions">{[...['Open file', 'Copy path'], ...(tall ? Array.from({ length: 14 }, (_, index) => `Row ${index + 3}`) : [])].map((name, index) => <button type="button" role="option" aria-selected={marked === index} className="ko-row" key={name} onClick={() => setMarked(index)} onKeyDown={event => { if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setMarked(marked === 0 ? 1 : 0); } }}>{name}</button>)}</div></Popup>}
      <span className="ko-catalogue-neighbour">Neighbour stays in place</span>
    </section><Parts /></>;
  }
  const root = createRoot(host);
  if (empty) return () => root.unmount();
  root.render(<Catalogue />);
  const secondHost = host.ownerDocument.createElement('section');
  secondHost.className = 'ko-catalogue-second';
  host.after(secondHost);
  const second = createRoot(secondHost);
  second.render(<p>Independent React root</p>);
  return () => { root.unmount(); second.unmount(); secondHost.remove(); };
}
