import { spawnSync } from "node:child_process";
import type { components } from "../webview/ko-api.d.ts";
import type { Agent, Selection } from "./koa-agents.ts";
import type { BackgroundJob } from "./koa-agent.ts";
import { allTopics, resolveTopic, topicAt, topicListing, topicPosition } from "./koa-topics.ts";
import type { TopicId } from "./records.ts";
import { newestActivityFirst } from "./koa-records.ts";
import { apiArgs, apiCall, type Reply } from "./runtime-exec.ts";
import { cleanLine, errorText, utf8Prefix } from "./text.ts";

type Api = components["schemas"];
type Replacement = Extract<Api["StatusReport"], { type: "replace_subtrees" }>;
const rootOf = (agent: Agent): Agent => agent.parent ? rootOf(agent.parent) : agent;
function statusKey(id: string): string {
  const hex = id.replaceAll("-", "");
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw Error("invalid status identity");
  return Buffer.from(hex, "hex").toString("base64url");
}
function topicAddress(id: TopicId, index: number): string | undefined {
  const hex = id.replaceAll("-", "");
  const key = /^[0-9a-f]{32}$/i.test(hex) ? `u${statusKey(id)}` : id.length <= 23 ? id : undefined;
  if (key !== undefined) return `topic/${index.toString(16).padStart(8, "0")}-${key}`;
}
function topicAddresses(root: Agent) {
  const addresses = new Map<TopicId, string>();
  for (const topic of allTopics(root.view.topics)) {
    const index = topicPosition(root.view.topics, topic.id);
    const address = topic.archived || index === undefined ? undefined : topicAddress(topic.id, index);
    if (address) addresses.set(topic.id, address);
  }
  return addresses;
}
export function lookupTopicAddress(root: Agent, selection: Selection, address: string): { type: 'other' } | { type: 'topic'; id?: TopicId } {
  if (!/^topic\/[^/]*$/.test(address)) return { type: 'other' };
  const parsed = /^topic\/([0-9a-f]{8})-/.exec(address);
  const position = parsed && Number.parseInt(parsed[1], 16), topics = root.view.topics;
  const id = position === null ? undefined : topicAt(topics, position);
  if (!id || position === null || topicAddress(id, position) !== address) return { type: 'topic' };
  if (topicListing(topics, id) === 'live' || selection.type === 'root' && selection.root.type === 'topic' && selection.root.topic === id || root.view.keepsTopic(id)) return { type: 'topic', id };
  if (root.stopping) return { type: 'topic' };
  if (root.children.some(child => !child.stopping && childTopic(child) === id)) return { type: 'topic', id };
  for (const job of root.host.jobs.registry.jobs.values()) if (job.mode.type === 'job' && job.state.type === 'running' && childTopic(root, { ...job, mode: job.mode }) === id) return { type: 'topic', id };
  return { type: 'topic' };
}
type Addresses = ReturnType<typeof topicAddresses>;
function childTopic(agent: Agent, job?: BackgroundJob): TopicId | undefined {
  const root = rootOf(agent);
  let top = agent;
  while (top.parent && top.parent !== root) top = top.parent;
  const topic = top.parent ? root.extension?.childTopic(top.id) : job?.topic;
  return topic && resolveTopic(root.view.topics, topic);
}
function prefix(agent: Agent, addresses: Addresses, job?: BackgroundJob): string {
  const topic = childTopic(agent, job);
  return topic ? addresses.get(topic) ?? "z" : "z";
}
export function agentPath(agent: Agent, addresses = topicAddresses(rootOf(agent))): string {
  if (!agent.parent) return "";
  return `${agent.parent.parent ? agentPath(agent.parent, addresses) : prefix(agent, addresses)}/a/${statusKey(agent.id)}`;
}
export const jobRecord = (agent: Agent, job: BackgroundJob, addresses = topicAddresses(rootOf(agent))): string => `${agent.parent ? agentPath(agent, addresses) : prefix(agent, addresses, job)}/j/${job.id}`;

type Entry = { owner: Agent; record: Api["StatusRecord"]; topic?: TopicId } & (
  { kind: "topic"; topic: TopicId } | ({ group: string; parent?: string } & ({ kind: "agent"; agent: Agent } | { kind: "job"; job: BackgroundJob }))
);
export function liveRecords(root: Agent, selection: Selection) {
  const children: Exclude<Entry, { kind: "topic" }>[] = [], addresses = topicAddresses(root);
  const walk = (agent: Agent, group?: string): void => {
    if (agent.stopping) return;
    const path = agentPath(agent, addresses), top = group ?? path;
    if (agent.parent) {
      const dialog = agent.view.state.dialogs[0]?.title;
      const failed = agent.view.life.type === "failed" ? agent.view.life.message : undefined;
      const title = cleanLine(agent.name, 192), msg = cleanLine(dialog ?? failed ?? agent.view.root.message, 2048);
      children.push({ kind: "agent", agent, owner: agent.parent, group: top, ...(agent.parent.parent ? { parent: agentPath(agent.parent, addresses) } : {}), topic: childTopic(agent), record: { id: path, title, selection: selection.type === "agent" && selection.agent === agent ? "selected" : "offered", closeable: true, promptable: true, ...(msg && msg !== title ? { msg } : {}), ...(dialog ? { state: "blocked", kind: "question" } : { state: agent.view.life.type === "failed" ? "error" : agent.view.root.value }) } });
    }
    for (const job of agent.host.jobs.registry.jobs.values()) {
      const mode = job.mode;
      if (mode.type !== "job" || job.state.type !== "running") continue;
      const title = cleanLine(mode.name, 192), msg = cleanLine(job.command, 2048), running = { ...job, mode }, id = jobRecord(agent, running, addresses);
      children.push({ kind: "job", job: running, owner: agent, group: agent.parent ? top : id, ...(agent.parent ? { parent: path } : {}), topic: childTopic(agent, running), record: { id, state: mode.origin.type === "async_bash" && mode.origin.service ? "idle" : "working", ...(title ? { title } : {}), ...(msg && msg !== title ? { msg } : {}), ...(agent.host.jobs.selectable ? { selection: selection.type === "job" && selection.job === job ? "selected" as const : "offered" as const, closeable: true } : {}) } });
    }
    for (const child of agent.children) walk(child, agent.parent ? top : undefined);
  };
  walk(root);
  const selectedTopic = selection.type === "root" && selection.root.type === "topic" ? selection.root.topic : undefined;
  const keep = new Set(children.flatMap(child => child.topic ? [child.topic] : []));
  if (selectedTopic) keep.add(selectedTopic);
  const snapshot = root.view.topicsState(keep), counts = new Map<TopicId, number>();
  for (const [id, count] of root.view.unreadCounts()) {
    const topic = resolveTopic(root.view.topics, id);
    counts.set(topic, (counts.get(topic) ?? 0) + count);
  }
  const topics = new Map<TopicId, Extract<Entry, { kind: "topic" }>>();
  for (const topic of [...snapshot.topics].sort((a, b) => newestActivityFirst(a.at, b.at))) {
    const address = addresses.get(topic.id);
    if (!address) continue;
    const selected = selectedTopic === topic.id, unread = counts.get(topic.id) ?? 0;
    topics.set(topic.id, { kind: "topic", owner: root, topic: topic.id, record: { id: address, state: "idle", title: utf8Prefix(topic.name ?? "New topic", 192), colour: topic.colour, selection: selected ? "selected" : "offered", ...(!selected && unread ? { label: unread > 99 ? "99+" : String(unread) } : {}) } });
  }
  return { children, topics, snapshot, keep };
}

function recordBytes(record: Api["StatusRecord"] | Api["ProgramRecord"]): number {
  const value = { ...record, started: undefined, closeable: record.closeable || undefined, promptable: record.promptable || undefined };
  return Buffer.byteLength(JSON.stringify(value)) + (record.id ? Buffer.byteLength(',"started":18446744073709551615') : 0);
}

export function deriveRecords(root: Agent, selection: Selection, budget: number, byteBudget = Infinity): Replacement {
  const { topics, children } = liveRecords(root, selection), records = new Map<string, Entry>();
  let bytes = 0;
  const admit = (group: Entry[]) => {
    const additions = group.filter(entry => !records.has(entry.record.id));
    const cost = additions.reduce((sum, entry) => sum + recordBytes(entry.record) + 1, 0);
    if (records.size + additions.length > Math.max(0, Math.floor(budget)) || bytes + cost > byteBudget) return;
    for (const entry of additions) records.set(entry.record.id, entry);
    bytes += cost;
  };
  const occupied = new Set<TopicId>();
  const groups = new Map<string, { topic?: TopicId; entries: Entry[] }>();
  for (const entry of children) {
    const group = groups.get(entry.group);
    if (group) group.entries.push(entry);
    else groups.set(entry.group, { topic: entry.topic, entries: [entry] });
  }
  for (const group of groups.values()) {
    const topic = group.topic && topics.get(group.topic);
    if (topic) { occupied.add(topic.topic); group.entries.unshift(topic); }
    admit(group.entries);
  }
  for (const [id, topic] of topics) if (!occupied.has(id)) admit([topic]);
  const ranks = new Map([...topics.keys()].map((topic, index) => [topic, index]));
  const rank = (entry: Entry) => (entry.topic ? ranks.get(entry.topic) : undefined) ?? ranks.size;
  return { type: "replace_subtrees", roots: ["topic", "z"], records: [...records.values()].sort((a, b) => rank(a) - rank(b) || (a.record.id < b.record.id ? -1 : a.record.id > b.record.id ? 1 : 0)).map(entry => entry.record) };
}

type Publication =
  | { type: "idle" }
  | { type: "sending" }
  | { type: "retry"; timer: NodeJS.Timeout }
  | { type: "failed"; revision: number }
  | { type: "closed" };

export function createPublisher(options: {
  active: boolean;
  pane: string;
  derive(budget: number, bytes: number): Replacement;
  transport?(method: string, path: string, body?: Replacement, timeoutMs?: number): Promise<Reply>;
  retry?(ms: number): Promise<void>;
  log?(message: string): void;
}) {
  const transport = options.transport ?? apiCall;
  const log = options.log ?? (message => { process.stderr.write(`koa: ${message}\n`); });
  let state: Publication = { type: "idle" };
  let revision = 0, acknowledged = 0;
  let last: string | undefined;
  let forced = 0, scheduled = false, running = false;
  let limits: { records: number; bytes: number } | undefined;
  let budget: { records: number; bytes: number } | undefined;
  let wake: (() => void) | undefined;
  const waiters: ((success: boolean) => void)[] = [];
  const settle = (success: boolean) => { for (const resolve of waiters.splice(0)) resolve(success); };
  const closed = () => state.type === "closed";
  const request = async (method: string, path: string, body?: Replacement): Promise<string> => {
    const reply = await transport(method, path, body, 1000);
    if ("error" in reply) throw new Error(reply.error);
    if (reply.status !== 200) throw new Error(`HTTP ${reply.status}: ${reply.body}`);
    return reply.body;
  };
  const run = async (): Promise<void> => {
    scheduled = false;
    if (running || closed() || !options.active) return;
    running = true;
    try {
      while (!closed() && acknowledged < revision) {
        const current = revision;
        let success = false;
        for (let attempt = 1; attempt <= 3 && !closed(); attempt++) {
          state = { type: "sending" };
          try {
            if (budget !== undefined && forced <= acknowledged && last !== undefined && JSON.stringify(options.derive(budget.records, budget.bytes)) === last) {
              acknowledged = current; success = true;
              break;
            }
            if (limits === undefined) {
              const version: Api["ServerVersion"] = JSON.parse(await request("GET", "/version"));
              if (!Number.isSafeInteger(version.status_record_limit) || version.status_record_limit < 1) throw new Error("invalid status record limit");
              if (!Number.isSafeInteger(version.status_record_byte_limit) || version.status_record_byte_limit < 2) throw new Error("invalid status record byte limit");
              limits = { records: version.status_record_limit, bytes: version.status_record_byte_limit };
            }
            if (closed()) break;
            const pane: Api["Listing"] = JSON.parse(await request("GET", `/panes/${options.pane}`));
            if (closed()) break;
            if (current !== revision) break;
            const outside = (pane.status?.program_status.records ?? []).filter(record => !["topic", "z"].some(root => record.id === root || record.id.startsWith(`${root}/`)));
            if (!outside.some(record => record.id === "")) outside.push({ id: "", state: "idle", app: "koa" });
            budget = { records: Math.max(0, limits.records - outside.length), bytes: Math.max(0, limits.bytes - 1 - outside.reduce((sum, record) => sum + recordBytes(record) + 1, 0)) };
            const body = options.derive(budget.records, budget.bytes);
            const canonical = JSON.stringify(body);
            if (forced > acknowledged || last !== canonical) {
              last = undefined;
              await request("POST", `/panes/${options.pane}/status`, body);
            }
            if (closed()) break;
            last = canonical; acknowledged = current; success = true;
            break;
          } catch (error) {
            if (closed()) break;
            log(`status revision ${current} attempt ${attempt}: ${errorText(error)}`);
            if (current !== revision) break;
            if (attempt === 3) break;
            await new Promise<void>(resolve => {
              const done = () => { if (state.type === "retry" && state.timer === timer) clearTimeout(timer); if (wake === done) wake = undefined; resolve(); };
              const timer = setTimeout(done, options.retry ? 2147483647 : attempt === 1 ? 100 : 500);
              state = { type: "retry", timer };
              wake = done;
              if (options.retry) void options.retry(attempt === 1 ? 100 : 500).then(done, done);
            });
            if (current !== revision) break;
          }
        }
        if (closed()) break;
        if (current !== revision) continue;
        if (!success) {
          state = { type: "failed", revision: current };
          log(`status revision ${current} abandoned after 3 attempts`);
          settle(false); return;
        }
      }
      if (!closed()) state = { type: "idle" };
      settle(true);
    } finally { running = false; }
  };
  const changed = (force = false): void => {
    if (closed() || !options.active) return;
    revision++; if (force) forced = revision;
    wake?.();
    if (!running && !scheduled) { scheduled = true; queueMicrotask(() => { void run(); }); }
  };
  const close = (): void => {
    if (state.type === "retry") clearTimeout(state.timer);
    state = { type: "closed" }; wake?.(); settle(true);
  };
  return {
    active: options.active,
    changed,
    drain(): Promise<boolean> {
      if (!options.active || closed() || acknowledged === revision) return Promise.resolve(true);
      if (state.type === "failed" && state.revision === revision) return Promise.resolve(false);
      return new Promise(resolve => waiters.push(resolve));
    },
    close,
    exit(ko: string): void {
      if (closed()) return;
      close();
      if (!options.active) return;
      const body: Replacement = { type: "replace_subtrees", roots: ["topic", "z"], records: [] };
      const result = spawnSync(ko, apiArgs("POST", `/panes/${options.pane}/status`, body), { timeout: 1000, input: JSON.stringify(body), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
      if (result.error || result.status !== 0) log(`status exit cleanup failed: ${result.error ? errorText(result.error) : result.stderr.trim()}`);
    },
  };
}
