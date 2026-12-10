import { useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Band } from './band.tsx';
import { Chip } from './chip.tsx';
import { FootCells } from './foot-cells.tsx';
import { LineField } from './line-field.tsx';
import { Meter } from './meter.tsx';
import { Page } from './page.tsx';
import { PathRow } from './path-row.tsx';
import { TextButton } from './text-button.tsx';
import { ToggleWords } from './toggle-words.tsx';

export function mountFixture(host: HTMLElement, name: string): void {
  function Fixture(): ReactNode {
    const [active, setActive] = useState(false);
    const [value, setValue] = useState('answer');
    const [events, setEvents] = useState<string[]>([]);
    const action = (name: string) => setEvents(events => [...events, name]);
    let content: ReactNode;
    switch (name) {
      case 'text-button': content = <><TextButton kind="rest" disabled={active} onClick={() => action('rest')}>Rest</TextButton><TextButton kind="main" onClick={() => action('main')}>Main</TextButton><TextButton kind="danger" onClick={() => action('danger')}>Danger</TextButton><TextButton kind="rest" disabled onClick={() => action('off')}>Off</TextButton></>; break;
      case 'toggle-words': content = <ToggleWords words={[{ value: 'folder', label: 'Folder' }, { value: 'all', label: 'All' }]} value={active ? 'all' : 'folder'} onChange={action} />; break;
      case 'chip': content = <Chip icon="▫" name="image.png" detail="12 KB" tone={active ? 'error' : 'rest'} onOpen={() => action('open')} onRemove={() => action('remove')} />; break;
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
  createRoot(host).render(<Fixture />);
}
