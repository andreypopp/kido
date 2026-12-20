import { createPortal } from "react-dom";
import { dateAttributes, messageTime } from "../../webview/ui/date-label.ts";
import { Popup, type Anchor } from "../../webview/ui/popup.tsx";
import { FilledButton } from "../../webview/ui/filled-button.tsx";
import { ToggleWord } from "../../webview/ui/toggle-word.tsx";
import { ToggleWords } from "../../webview/ui/toggle-words.tsx";
import { TextButton } from "../../webview/ui/text-button.tsx";
import type { Review } from "../review.ts";

export type ToastMessage = { text: string; action?: { label: string; run(): void } };

export function Toast({ message }: { message: ToastMessage }) {
  return <div id="toast" className="ko-notice ko-notice-clamp" title={message.text} role="status" aria-live="polite">
    {message.text && <span className="ko-notice-text">{message.text}</span>}
    {message.action && <TextButton kind="rest" label={message.action.label} onClick={message.action.run}>{message.action.label}</TextButton>}
  </div>;
}

export function Foot(props: {
  count: number; comments: boolean; layout: Review["layout"]; wrap: boolean;
  sendLabel: string; sendDisabled: boolean; composer: boolean;
  summary?: { count: number; title: string; at: number }; toast?: ToastMessage;
  menu?: { container: HTMLElement; anchor: Anchor; opener: HTMLElement; marked: number; rows: { label: string; group?: string; state?: import("../records.ts").AgentRow["state"]; chosen?: boolean; rule?: boolean }[]; close(): void; select(index: number): void };
  onComments(): void; onLayout(layout: Review["layout"]): void; onWrap(): void;
  onSend(): void; onMenu(): void;
}) {
  return <>
    <div id="review-controls">
      <span id="comments-button"><ToggleWord on={props.comments} disabled={!props.count} mark="underline" onChange={props.onComments}>Comments{props.count ? ` ${props.count}` : ""}</ToggleWord></span>
      <span id="layout"><ToggleWords words={[{ value: "split", label: "Split" }, { value: "stacked", label: "Stacked" }]} value={props.layout} onChange={props.onLayout} /></span>
      <span id="wrap"><ToggleWord on={props.wrap} onChange={props.onWrap}>Wrap</ToggleWord></span>
      <div id="send-controls">
        <div id="sent-summary" hidden={!props.summary}>{props.summary && <>{props.summary.count} sent to @{props.summary.title.replace(/^@/, "")} <time className="ko-time" {...dateAttributes(props.summary.at)}>{messageTime(props.summary.at)}</time></>}</div><span id="send-button" hidden={!!props.summary}><FilledButton disabled={props.sendDisabled} onClick={props.onSend} arrow={{ label: "Choose an agent", expanded: props.menu !== undefined, disabled: props.composer, onClick: props.onMenu }}>{props.sendLabel}</FilledButton></span>
      </div>
    </div>
    {props.toast && <Toast message={props.toast} />}
    {props.menu && createPortal(<Popup anchor={props.menu.anchor} label="Send" role="menu" align="end" opener={props.menu.opener} closeOnEscape={false} onClose={props.menu.close}>
      {props.menu.rows.map((row, index) => {
        const state = row.state?.type;
        const label = state === "running" ? "working" : "waiting";
        return <div key={index}>
        {row.group && <div className="ko-row-group">{row.group}</div>}
        <button className={`ko-row${row.chosen ? " chosen" : ""}${row.rule ? " ko-row-rule" : ""}`} role="menuitem" aria-selected={index === props.menu?.marked} onClick={() => props.menu?.select(index)}>{row.label}
          {(state === "running" || state === "waiting") && <span className={`ko-dot ko-dot-${state}`} role="img" aria-label={label} title={label} />}
        </button>
      </div>; })}
    </Popup>, props.menu.container)}
  </>;
}
