import type { Ref } from "react";
import { TextButton } from "../../webview/ui/text-button.tsx";
import { LineField } from "../../webview/ui/line-field.tsx";
import type { Source } from "../records.ts";
import { directoryLabel } from "./text.ts";

export function Head(props: {
  source: Source; files: number; additions: number; deletions: number; viewed: number;
  hidden: boolean; forced: boolean; filter: string; inputRef: Ref<HTMLInputElement>;
  onFilter(value: string): void; onColumn(): void;
}) {
  const source = props.source;
  return <>
    <div className="source-block">
      <div className="source-line"><div className="source">{source.type === "stdin" ? "patch from stdin" : source.label}</div><span id="column-toggle" hidden={props.forced}><TextButton kind="rest" label={props.hidden ? "Show the tree column" : "Hide the tree column"} onClick={props.onColumn}>{props.hidden ? "⇥" : "⇤"}</TextButton></span></div>
      <div id="totals" className="secondary"><span className="dir" title={source.type === "git" ? source.directory : undefined}><bdi>{source.type === "git" ? directoryLabel(source.directory, source.home) : ""}</bdi></span><span className="sum">{source.type === "git" ? "\u00a0· " : ""}{props.files} files <span className="add">+{props.additions}</span>{" "}<span className="del">−{props.deletions}</span>{source.type === "git" && source.untrackedLeftOut ? ` · ${source.untrackedLeftOut} untracked files left out` : ""}{props.viewed ? ` · ${props.viewed} viewed` : ""}</span></div>
    </div>
    <div className="filter"><LineField value={props.filter} state="rest" rest="none" label="Filter files" placeholder="Filter files" hint="/" inputRef={props.inputRef} onChange={props.onFilter} /></div>
  </>;
}

export function TreeButton(props: { files: number; unsent: number; disabled: boolean; expanded: boolean; buttonRef: Ref<HTMLButtonElement>; onClick(): void }) {
  return <button id="tree-button" aria-label="Open the tree" aria-expanded={props.expanded} disabled={props.disabled} ref={props.buttonRef} onClick={props.onClick}><span className="tree-glyph" aria-hidden="true" /><span>{props.files}</span><span id="unsent-count">{props.unsent || ""}</span></button>;
}
