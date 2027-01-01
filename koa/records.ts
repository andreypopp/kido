import type { components } from "../webview/ko-api.d.ts";
import { cleanLine } from "./line.ts";

declare const topicName: unique symbol;
export type TopicName = string & { readonly [topicName]: true };
const topicNamePattern = /^[^\u0000-\u001f\u007f-\u009f]{1,200}$/u;
const isTopicName = (value: string): value is TopicName => topicNamePattern.test(value);
export const normalizeTopicName = (value: string): string => value.replace(/[^\S\u0000-\u001f\u007f-\u009f]+/gu, ' ').replace(/^ | $/g, '');
export const parseTopicName = (value: unknown): TopicName | undefined => {
  const name = typeof value === 'string' ? normalizeTopicName(value) : undefined;
  return name !== undefined && isTopicName(name) ? name : undefined;
};
declare const topicId: unique symbol;
export type TopicId = string & { readonly [topicId]: true };
const isTopicId = (value: string): value is TopicId => /^[0-9a-f-]{8,36}$/.test(value);
export const parseTopicId = (value: unknown): TopicId | undefined => typeof value === 'string' && isTopicId(value) ? value : undefined;

export function newTopicId(): TopicId {
  const id = crypto.getRandomValues(new Uint32Array(1))[0].toString(16).padStart(8, '0');
  if (!isTopicId(id)) throw Error('Invalid minted topic id');
  return id;
}

export const topicTitle = (name = ''): string => cleanLine(name, 192) || 'New topic';
export const unreadLabel = (count: number): string | undefined => count > 99 ? '99+' : count ? String(count) : undefined;

export type RootSelection = { type: 'all' } | { type: 'topic'; topic: TopicId };
export const sameRootSelection = (a: RootSelection, b: RootSelection): boolean => a.type === 'all' ? b.type === 'all' : b.type === 'topic' && a.topic === b.topic;
export const parseRootSelection = (value: unknown): RootSelection | undefined => {
  if (value === 'all') return { type: 'all' };
  const topic = parseTopicId(value);
  return topic ? { type: 'topic', topic } : undefined;
};

export type Relation = components["schemas"]["Relation"];
const relations = new Set<string>(["parent", "child", "sibling", "descendant", "sibling_descendant"] satisfies Relation[]);
export const relationWords: Record<Relation, string> = { parent: 'parent', child: 'subagent', sibling: 'peer', descendant: 'subagent', sibling_descendant: 'peer' };
export const isRelation = (value: unknown): value is Relation => typeof value === "string" && relations.has(value);
export type AgentEnd = 'stopped' | 'koa restarted' | 'its session ended on an error';
export type AgentRef = { name: string; session?: string; pane?: string };
export type AgentOutcome = { ok: true } | { ok: false; failure: 'refused' | 'not_found' | 'ambiguous' | 'not_running' | 'gone' | 'error'; message: string };
const failures = new Set<string>(['refused', 'not_found', 'ambiguous', 'not_running', 'gone', 'error'] satisfies Extract<AgentOutcome, { ok: false }>['failure'][]);
export const isAgentFailure = (value: unknown): value is Extract<AgentOutcome, { ok: false }>['failure'] => typeof value === 'string' && failures.has(value);
export type Inbound = { form: 'message'; relation: Relation; runtime?: string } | { form: 'notice' } | { form: 'steer'; relation?: Relation } | { form: 'report'; relation?: Relation };
export type JobEnd = { type: 'exit'; code: number } | { type: 'signal'; signal: string } | { type: 'failed'; message: string } | { type: 'stopped' } | { type: 'timeout'; seconds: number };
export type JobPlace = { type: 'runtime'; name: string } | { type: 'mac' } | { type: 'machine' } | { type: 'remote'; host: string };
export type JobSnapshot = { name: string; command: string; service: boolean; startedAt: number; place: JobPlace; log: string };
export type JobRef = { id: string; name: string; service: boolean; log: string; command: string; startedAt: number; place: JobPlace };
export type AgentDetails = { topic?: TopicId; agent: AgentRef; body: string; inbound: Inbound };
export type MessageDetails = AgentDetails & { from?: string; work?: boolean; inbound: Extract<Inbound, { form: 'message' }> };
export type SteerDetails = AgentDetails & { from?: string; work?: boolean; inbound: Extract<Inbound, { form: 'steer' }> };
export type NoticeDetails = ((AgentDetails & { inbound: Extract<Inbound, { form: 'notice' | 'report' }> }) | { kind: 'job'; job: JobRef & { end: JobEnd }; tail: string }) & { from?: string; topic?: TopicId };
export type StreamDetails = { topic?: TopicId; from?: string; job: JobRef; batch: string; omitted: number; cut: boolean };
export function jobEndText(end: JobEnd): string {
  switch (end.type) {
    case 'exit': return `exit ${end.code}`;
    case 'signal': return `signal ${end.signal}`;
    case 'failed': return `failed: ${end.message}`;
    case 'stopped': return 'stopped';
    case 'timeout': return `timed out after ${end.seconds} s`;
  }
}

type Person = components["schemas"]["Person"];
export type InProcessMessage =
  | { kind: "user"; text: string; topic?: string; images?: components["schemas"]["PromptImage"][]; person?: Person }
  | { kind: "message" | "steer" | "interrupt"; text: string; agent: AgentRef; relation: Relation | undefined; runtime?: string; returnTo?: { session: string; pane: string }; person?: Person }
  | { kind: "notice"; text: string; agent: AgentRef }
  | { kind: "system"; text: string; child?: string };

