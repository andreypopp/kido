import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { Overlay } from '../../webview/ui/overlay.tsx';

function Preview({ url, name, bytes, close }: { url: string; name: string; bytes: number | undefined; close(): void }) {
  const [size, setSize] = useState('');
  return <Overlay label="Image preview" onClose={close}><img src={url} alt={name} onClick={close} onLoad={event => { const image = event.currentTarget; setSize(image.naturalWidth && image.naturalHeight ? image.naturalWidth + '×' + image.naturalHeight : ''); }} /><div className="ko-overlay-caption" onClick={close}>{name.split(/[\\/]/).at(-1) || 'Image'}{size && ' · ' + size}{bytes !== undefined && ' · ' + bytes.toLocaleString('en-US') + ' B'}</div></Overlay>;
}
export function mountPreview(host: HTMLElement, url: string, name: string, close: () => void, bytes?: number): () => void {
  const root = createRoot(host);
  flushSync(() => root.render(<Preview url={url} name={name} bytes={bytes} close={close} />));
  return () => root.unmount();
}
