import { useEffect, useRef, useState } from 'react';
import { TextButton } from '../../ui/text-button.tsx';
import type { Opened } from '../dashboard-types.ts';
import type {} from '../frame.ts';
import { frameStreams } from './streams.ts';

type FrameWindow = Window & typeof globalThis & { __koKeepsControlD?: boolean };
type Themed = { ko?: { theme?: Record<string, string>; cell?: object } };

function copyTheme(frame: HTMLIFrameElement) {
  const from = document.documentElement;
  const window_ = frame.contentWindow as FrameWindow;
  const to = window_.document.documentElement;
  for (const name of from.style) if (name.startsWith('--ko-')) to.style.setProperty(name, from.style.getPropertyValue(name));
  to.toggleAttribute('data-browser-dark', from.hasAttribute('data-browser-dark'));
  const { theme, cell } = (window as unknown as Themed).ko ?? {};
  if (theme) Object.assign((window_ as unknown as Themed).ko ??= {}, { theme, cell });
}

/** The area of an app: `null` while another one shows, and `user` says that the reader chose it here. */
type Shown = { user: boolean } | null;

/** The document of a launch, in its own iframe. The app calls `reload` of its frame instead of `location.reload`. */
function Frame({ launch, shown, fail }: { launch: string; shown: Shown; fail(reason: string): void }) {
  const host = useRef<HTMLDivElement>(null);
  const now = useRef(shown);
  now.current = shown;
  /** The element of the app which had the focus last; `inert` takes it away. */
  const held = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!shown?.user) return;
    const frame = host.current!.querySelector('iframe');
    frame?.contentWindow!.focus();
    if (held.current?.isConnected) held.current.focus();
  }, [shown]);
  useEffect(() => {
    const base = `/@app/${launch}`;
    const life = new AbortController();
    let frame: HTMLIFrameElement | undefined;
    let streams: ReturnType<typeof frameStreams> | undefined;
    let loading = false, again = false;
    function remove() {
      streams?.close();
      frame?.remove();
      frame = undefined;
    }
    async function load() {
      if (loading) { again = true; return; }
      loading = true;
      do {
        again = false;
        let text: string;
        let ok = false;
        try {
          const response = await fetch(`${base}/`, { signal: life.signal });
          ok = response.ok;
          text = await response.text();
        } catch {
          text = 'The app does not answer.';
        }
        if (life.signal.aborted) return;
        const focused = frame ? document.activeElement === frame : now.current?.user;
        remove();
        if (!ok) { fail(text); break; }
        frame = document.createElement('iframe');
        frame.title = 'App';
        host.current!.append(frame);
        const window_ = frame.contentWindow as FrameWindow;
        window_.document.open();
        window_.__koappFrame = { base, reload: () => { void load(); } };
        window_.__koKeepsControlD = true;
        streams = frameStreams(window_, base);
        window_.EventSource = streams.EventSource;
        window_.addEventListener('focusin', event => { held.current = event.target as HTMLElement; });
        window_.document.write(text);
        window_.document.close();
        copyTheme(frame);
        if (focused && now.current) frame.contentWindow!.focus();
      } while (again);
      loading = false;
    }
    const observer = new MutationObserver(() => { if (frame) copyTheme(frame); });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'data-browser-dark'] });
    // Kido.app sends the event to the main frame only.
    const themed = () => {
      if (!frame) return;
      copyTheme(frame);
      const window_ = frame.contentWindow as FrameWindow;
      window_.dispatchEvent(new window_.Event('ko-theme'));
    };
    window.addEventListener('ko-theme', themed);
    void load();
    return () => { life.abort(); observer.disconnect(); window.removeEventListener('ko-theme', themed); remove(); };
  }, [launch]);
  return <div className="frame" ref={host} />;
}

/** As the symbol `pip.exit`, at the size of the app's title. */
const UndockIcon = () => <svg aria-hidden="true" viewBox="0 0 19 15.5" fill="none" stroke="currentColor" strokeWidth="2.07" strokeLinecap="round" strokeLinejoin="round">
  <path d="M16.35 6V3.25a2.6 2.6 0 0 0-2.6-2.6H3.25a2.6 2.6 0 0 0-2.6 2.6v6.5a2.6 2.6 0 0 0 2.6 2.6H7.6" />
  <rect x="9.4" y="7.8" width="9.6" height="7.7" rx="2.1" fill="currentColor" stroke="none" />
  <path d="M7.3 6.6 4 3.9M3.3 6.3V3.4h3" />
</svg>;

export function AppArea({ project, name, shown, open, gone, home, undock }: {
  project: string; name: string; shown: Shown; open(signal: AbortSignal): Promise<Opened>; gone(): void; home(): void; undock(): void;
}) {
  const [launch, setLaunch] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [slow, setSlow] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const life = new AbortController();
    const late = setTimeout(() => setSlow(true), 300);
    setLaunch(undefined);
    setFailure(undefined);
    setSlow(false);
    open(life.signal).then(opened => {
      if (life.signal.aborted) return;
      if ('frame' in opened) setLaunch(opened.frame);
      else gone();
    }, error => {
      if (!life.signal.aborted) setFailure(error instanceof Error ? error.message : String(error));
    });
    return () => { life.abort(); clearTimeout(late); };
  }, [attempt]);
  return <div className="app-area" ref={area => { if (area) area.inert = !shown; }}>
    <header>
      <button type="button" className="home-link" aria-label={`${project}, home`} onClick={home}><span className="long">{project}</span><span className="short">‹</span></button>
      <span className="sep" aria-hidden="true">›</span>
      <h2>{name}</h2>
      <button type="button" className="undock" aria-label={`Undock ${name}`} title="Undock" onClick={undock}><UndockIcon /></button>
    </header>
    {failure !== undefined ? <div className="under reason" role="alert">{failure} <TextButton kind="main" onClick={() => setAttempt(attempt + 1)}>Start again</TextButton></div>
      : launch !== undefined ? <Frame launch={launch} shown={shown} fail={setFailure} />
      : slow && <div className="under secondary" role="status">Starting…</div>}
  </div>;
}
