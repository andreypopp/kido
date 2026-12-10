import { useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Popup } from './popup.tsx';
export function mountCatalogue(host: HTMLElement, empty = false): () => void {
  function Catalogue(): ReactNode {
    const [open, setOpen] = useState(false);
    const [marked, setMarked] = useState(0);
    const [anchor, setAnchor] = useState({ left: 80, top: 180, bottom: 202 });
    return <><h1>Webview UI</h1><p>Popup · square, anchored, keyboard first</p><div className="ko-catalogue-controls" onPointerDown={event => event.stopPropagation()}>
      <button type="button" onClick={() => setOpen(value => !value)}>Toggle popup</button>
      <button type="button" onClick={() => setMarked(value => 1 - value)}>Mark next</button>
      <button type="button" onClick={() => setAnchor({ left: 80, top: 4, bottom: 26 })}>Anchor top</button>
      <button type="button" onClick={() => setAnchor({ left: 80, top: 180, bottom: 202 })}>Anchor middle</button>
      <button type="button" onClick={() => setAnchor({ left: 638, top: 180, bottom: 202 })}>Anchor right</button>
    </div><section className="ko-catalogue-pane" aria-label="Popup example" data-component="popup">
      <span className="ko-catalogue-anchor" style={{ left: anchor.left, top: anchor.top }}>anchor</span>
      {open && <Popup anchor={anchor} label="Actions" onClose={() => setOpen(false)}><div role="listbox" aria-label="Actions">{['Open file', 'Copy path'].map((name, index) => <button type="button" role="option" aria-selected={marked === index} className="ko-row" key={name} onClick={() => setMarked(index)} onKeyDown={event => { if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setMarked(1 - marked); } }}>{name}</button>)}</div></Popup>}
      <span className="ko-catalogue-neighbour">Neighbour stays in place</span>
    </section></>;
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
