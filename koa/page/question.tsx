import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { listKey } from '../../webview/ui/list-key.ts';
import { List } from '../../webview/ui/list.tsx';
import { scrollRow } from '../../webview/ui/scroll-row.ts';
import { LineField } from '../../webview/ui/line-field.tsx';
import { TextButton } from '../../webview/ui/text-button.tsx';
import type { DialogAnswer } from '../koa-records.ts';

type Question = { id: string; title: string; detail?: string; expires?: number; queued?: { count: number; next: string }; whilePending: 'locked' | 'cancel'; submit?: string }
  & ({ method: 'select' | 'search'; options: readonly string[] } | { method: 'confirm' | 'close' } | { method: 'input'; placeholder: string } | { method: 'editor'; prefill: string }
    | { method: 'secret'; placeholder?: string } | { method: 'browser'; url: string; code?: string } | { method: 'paste'; url: string; placeholder?: string } | { method: 'wait' });
const NEXT = { select: 'Select', search: 'Select', confirm: 'Yes', close: 'Close', input: 'Submit', editor: 'Submit', secret: 'Save', paste: 'Submit' };
type Actions = { answer(id: string, value: DialogAnswer): Promise<boolean> };

function QuestionView({ question, actions }: { question: Question; actions: Actions }) {
  const [marked, setMarked] = useState(0);
  const [value, setValue] = useState(question.method === 'editor' ? question.prefill : '');
  const [pending, setPending] = useState(false);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(Date.now);
  const ref = useRef<HTMLFormElement>(null), codeRef = useRef<HTMLDivElement>(null);
  const sending = useRef(false);
  useLayoutEffect(() => { (ref.current?.querySelector<HTMLElement>('input,textarea') ?? ref.current)?.focus(); }, []);
  useEffect(() => {
    if (question.expires === undefined) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [question.expires]);
  const options = question.method === 'select' ? question.options : question.method === 'search' ? question.options.filter(option => option.toLowerCase().includes(value.toLowerCase())) : [];
  const mark = (index: number) => {
    flushSync(() => setMarked(index));
    const list = ref.current?.querySelector<HTMLElement>('.ko-list'), row = list?.querySelector<HTMLElement>('[aria-selected=true]');
    if (list && row) scrollRow(row, list);
  };
  const empty = question.method === 'search' ? !options.length : (question.method === 'secret' || question.method === 'paste') && !value.trim();
  const code = question.method === 'browser' ? question.code : undefined;
  const next = () => {
    if (question.method === 'wait') return;
    if (question.method !== 'browser') { if (!empty) void answer(false); }
    else if (code !== undefined) void copy(code);
  };
  const copy = async (code: string) => {
    // A page over plain http has no clipboard.
    try { await navigator.clipboard.writeText(code); setCopied(true); }
    catch { if (codeRef.current) window.getSelection()?.selectAllChildren(codeRef.current); }
  };
  const answer = async (cancelled: boolean) => {
    if (sending.current && (!cancelled || question.whilePending === 'locked')) return;
    sending.current = true; setPending(true);
    const result: DialogAnswer = cancelled ? { type: 'cancelled' } : question.method === 'confirm' || question.method === 'close' ? { type: 'confirmed', confirmed: true } : { type: 'value', value: question.method === 'select' || question.method === 'search' ? options[marked] ?? '' : value };
    if (!await actions.answer(question.id, result)) { sending.current = false; setPending(false); }
  };
  return <form ref={ref} className="koa-question" tabIndex={-1} onSubmit={event => { event.preventDefault(); next(); }} onKeyDownCapture={event => {
    if (event.metaKey || event.nativeEvent.isComposing || event.ctrlKey && event.key !== 'Enter') return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); void answer(true); }
    else if ((question.method === 'select' || question.method === 'search' && /^Arrow(Up|Down)$/.test(event.key)) && listKey(event.key, marked, options.length, 'top') !== undefined) { event.preventDefault(); event.stopPropagation(); mark(listKey(event.key, marked, options.length, 'top') ?? marked); }
    else if (question.method === 'select' && /^[1-9]$/.test(event.key)) { event.preventDefault(); mark(Math.min(options.length - 1, Number(event.key) - 1)); }
    else if (event.key === 'Enter' && (question.method !== 'editor' || event.ctrlKey) && !(event.target instanceof HTMLButtonElement || event.target instanceof HTMLAnchorElement)) { event.preventDefault(); event.stopPropagation(); next(); }
  }}>
    <div className="koa-question-head"><span>{question.title}</span>{question.expires !== undefined && <span className="koa-question-time">{Math.ceil(Math.max(0, question.expires - now) / 1000)}s</span>}</div>
    {question.detail && <div className="koa-question-detail">{question.detail}</div>}
    {question.method === 'search' && <LineField kind="exact" value={value} state="rest" label={question.title} placeholder="Search providers…" onChange={value => { setValue(value); mark(0); }} />}
    {(question.method === 'select' || question.method === 'search') && <div className="koa-question-options" style={question.method === 'search' ? { minHeight: `calc(${Math.min(8, question.options.length)} * var(--h-row))` } : undefined} onMouseDown={event => { if (question.method === 'search') event.preventDefault(); }} onDoubleClick={next}>
      <List rows={options.map((text, index) => ({ text, index }))} from="top" marked={marked} label={question.title} onMark={setMarked} onChoose={() => {}} row={row => <>{question.method === 'select' && <span className="ko-row-key">{row.index + 1}</span>}<span>{row.text}</span></>} />
      {!options.length && <div className="ko-row-group">no matches</div>}
    </div>}
    {question.method === 'input' && <LineField value={value} state="rest" label={question.title} placeholder={question.placeholder} onChange={setValue} />}
    {question.method === 'editor' && <LineField value={value} state="rest" label={question.title} lines={6} onChange={setValue} />}
    {(question.method === 'browser' || question.method === 'paste') && <>
      <a className="koa-question-link" href={question.url} target="_blank" rel="noopener noreferrer">{question.url}</a>
      {code === undefined ? <div className="koa-question-detail">If no browser opened, click the link.</div> : <div ref={codeRef} className="koa-question-code">{code}</div>}
    </>}
    {(question.method === 'secret' || question.method === 'paste') && <LineField kind={question.method === 'secret' ? 'secret' : 'exact'} value={value} state="rest" label={question.title} placeholder={question.placeholder} onChange={setValue} />}
    <div className="koa-question-actions"><TextButton kind="rest" disabled={pending && question.whilePending === 'locked'} onClick={() => { void answer(true); }}>{question.method === 'confirm' && !question.submit ? 'No' : 'Cancel'} <span className="koa-key">esc</span></TextButton>{question.method !== 'wait' && (question.method !== 'browser' || code !== undefined) && <TextButton kind="main" disabled={pending || empty} onClick={next}>{question.method === 'browser' ? copied ? 'Copied' : 'Copy code' : question.submit ?? NEXT[question.method]} <span className="koa-key">{question.method === 'editor' ? '⌃↩' : '↩'}</span></TextButton>}</div>
    {question.queued && <div className="koa-question-queued">+{question.queued.count} queued · {question.queued.next}</div>}
  </form>;
}

export function mountQuestion(host: HTMLElement, actions: Actions): (question: Question | undefined) => void {
  const root = createRoot(host);
  return question => flushSync(() => root.render(question ? <QuestionView key={question.id} question={question} actions={actions} /> : null));
}
