import { mountPreview } from './preview-view.tsx';

declare global {
  interface Window { ko?: { initialRecord?: string; preview?: (url: string, rect: DOMRect) => void; focus?: (pane: string) => void; reportRecord?: () => void }; }
}

let lightbox: { view: HTMLDivElement; unmount(): void; target: HTMLElement; onChange: () => void } | undefined;
export function closeLightbox(): boolean {
  if (!lightbox) return false;
  const { view, unmount, target, onChange } = lightbox; lightbox = undefined; unmount(); view.remove(); if (target.isConnected) target.focus(); else window.composer.focus(); onChange(); return true;
}
export function previewKey(event: KeyboardEvent): boolean {
  if (!lightbox) return false;
  if (!event.metaKey && !event.ctrlKey) {
    event.preventDefault(); event.stopPropagation();
    if (event.key === 'Escape') closeLightbox();
  }
  return true;
}
export function preview(url: string, target: HTMLElement, kind: 'image' | 'file', onChange: () => void, name = 'Image', bytes?: number) {
  if (window.ko?.preview) { window.ko.preview(url, target.getBoundingClientRect()); return; }
  if (kind === 'file') { window.open(url, '_blank', 'noopener'); return; }
  closeLightbox();
  const view = document.createElement('div'); view.className = 'lightbox koa-preview';
  document.body.append(view);
  const unmount = mountPreview(view, url, name, () => { closeLightbox(); }, bytes);
  lightbox = { view, unmount, target, onChange };
  onChange();
}
