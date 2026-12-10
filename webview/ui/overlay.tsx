import { useLayoutEffect, useRef, type ReactNode } from 'react';
export function Overlay(props: { label: string; onClose(): void; children: ReactNode }): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(props.onClose);
  close.current = props.onClose;
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const owner = node.ownerDocument, view = owner.defaultView;
    if (!view) return;
    const previous = owner.activeElement;
    const focusable = () => [...node.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex], [contenteditable="true"], summary')].filter(element => element.tabIndex >= 0 && !element.matches(':disabled') && element.getClientRects().length > 0 && view.getComputedStyle(element).visibility !== 'hidden');
    (focusable()[0] ?? node).focus({ preventScroll: true });
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); close.current(); }
      if (event.key === 'Tab') {
        event.preventDefault();
        const elements = focusable();
        const index = elements.findIndex(element => element === owner.activeElement);
        const next = index < 0 ? event.shiftKey ? elements.length - 1 : 0 : (index + (event.shiftKey ? elements.length - 1 : 1)) % elements.length;
        (elements[next] ?? node).focus({ preventScroll: true });
      }
    };
    owner.addEventListener('keydown', key);
    return () => {
      owner.removeEventListener('keydown', key);
      if (previous instanceof view.HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return <div ref={ref} className="ko-overlay" role="dialog" tabIndex={-1} aria-modal="true" aria-label={props.label} onClick={event => { if (event.target === event.currentTarget) props.onClose(); }}>{props.children}</div>;
}
