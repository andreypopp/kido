import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { Chip } from '../../webview/ui/chip.tsx';

export function mountChips(host: HTMLElement): (chips: readonly { key: number; icon: 'file' | { image: string }; name: string; detail: string; pending: boolean; tone: 'rest' | 'error'; open?(target: HTMLElement): void; remove(): void }[], notice: string) => void {
  const root = createRoot(host);
  return (chips, notice) => flushSync(() => root.render(<>{chips.map(chip => { let target: HTMLSpanElement | null = null; return <span ref={node => { target = node; }} key={chip.key} className={chip.pending ? 'koa-chip-uploading' : undefined}><Chip icon={chip.icon === 'file' ? <svg className="koa-file-icon" viewBox="0 0 13 16"><path d="M2 1h6l3 3v11H2zM8 1v3h3" /></svg> : <img src={chip.icon.image} alt="" />} name={chip.name} detail={chip.pending ? <span className="ko-dots"><span /><span /><span /></span> : chip.detail} tone={chip.tone} onOpen={chip.open ? () => { if (target) chip.open?.(target); } : undefined} onRemove={chip.remove} /></span>; })}{notice && <span className="attach-notice">{notice}</span>}</>));
}
