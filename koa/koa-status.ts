import { spawnSync } from "node:child_process";
import type { components } from "../webview/ko-api.d.ts";
import type { Agent } from "./koa-agents.ts";
import type { BackgroundJob } from "./koa-jobs.ts";
import { resolveTopic, topicRow, type Topics } from "./koa-topics.ts";
import { parseTopicId, topicTitle, unreadLabel, type TopicId } from "./records.ts";
import { newestActivityFirst } from "./koa-records.ts";
import { apiArgs, apiCall, type Reply } from "./runtime-exec.ts";
import { cleanLine } from "./line.ts";
import { errorText } from "./text.ts";

type Api = components["schemas"];
type Replacement = Extract<Api["StatusReport"], { type: "replace_subtrees" }>;
const rootOf = (agent: Agent): Agent => agent.parent ? rootOf(agent.parent) : agent;
function statusKey(id: string): string {
  const hex = id.replaceAll("-", "");
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw Error("invalid status identity");
  return Buffer.from(hex, "hex").toString("base64url");
}
export function addressOf(topics: Topics, id: TopicId): string | undefined {
  if (!topicRow(topics, id)) return;
  const hex = id.replaceAll("-", "");
  const key = /^[0-9a-f]{32}$/i.test(hex) ? `u${statusKey(id)}` : id.length <= 32 ? id : undefined;
  if (key !== undefined) return `topic/${key}`;
}
function childTopic(agent: Agent, job?: BackgroundJob): TopicId | undefined {
  const root = rootOf(agent);
  let top = agent;
  while (top.parent && top.parent !== root) top = top.parent;
  const topic = top.parent ? root.extension?.childTopic(top.id) : parseTopicId(job?.topic);
  return topic && resolveTopic(root.view.topics, topic);
}
function prefix(agent: Agent, job?: BackgroundJob): string {
  const topic = childTopic(agent, job), topics = rootOf(agent).view.topics;
  return topic && !topicRow(topics, topic)?.archived ? addressOf(topics, topic) ?? "z" : "z";
}
export function agentPath(agent: Agent): string {
  if (!agent.parent) return "";
  return `${agent.parent.parent ? agentPath(agent.parent) : prefix(agent)}/a/${statusKey(agent.id)}`;
}
export const jobRecord = (agent: Agent, job: BackgroundJob): string => `${agent.parent ? agentPath(agent) : prefix(agent, job)}/j/${job.id}`;

type Entry = { owner: Agent; record: Api["StatusRecord"]; topic?: TopicId } & (
  { kind: "topic"; topic: TopicId } | ({ group: string; parent?: string } & ({ kind: "agent"; agent: Agent } | { kind: "job"; job: BackgroundJob }))
);
type LiveWork = { topic?: TopicId; top?: Agent } & ({ kind: 'agent'; agent: Agent; owner: Agent } | { kind: 'job'; job: BackgroundJob; owner: Agent });
export function* liveWork(agent: Agent, top?: Agent): Generator<LiveWork> {
  if (agent.stopping) return;
  if (agent.parent) {
    top ??= agent;
    yield { kind: 'agent', agent, owner: agent.parent, top, topic: childTopic(agent) };
  }
  for (const job of agent.host.jobs.jobs.values()) if (job.end === undefined) yield { kind: 'job', job, owner: agent, top, topic: childTopic(agent, job) };
  for (const child of agent.children) yield* liveWork(child, top);
}
export function* workTopics(root: Agent): Generator<TopicId> {
  for (const { topic } of liveWork(root)) if (topic) yield topic;
}

export function liveRecords(root: Agent) {
  const selection = root.host.browser ? {} : { selectable: true };
  const children: Exclude<Entry, { kind: 'topic' }>[] = [];
  for (const work of liveWork(root)) {
    const { owner, topic, top } = work;
    if (work.kind === 'agent') {
      const { agent } = work;
      const dialog = agent.view.state.dialogs[0]?.title;
      const failed = agent.view.life.type === 'failed' ? agent.view.life.message : undefined;
      const title = cleanLine(agent.name, 192), msg = cleanLine(dialog ?? failed ?? agent.view.root.message, 2048), id = agentPath(agent);
      children.push({ kind: 'agent', agent, owner, topic, group: top ? agentPath(top) : id, ...(owner.parent ? { parent: agentPath(owner) } : {}), record: { id, title, ...selection, closeable: true, promptable: true, ...(msg && msg !== title ? { msg } : {}), ...(dialog ? { state: 'blocked', kind: 'question' } : { state: agent.view.life.type === 'failed' ? 'error' : agent.view.root.value }) } });
    } else {
      const { job } = work;
      const title = cleanLine(job.name, 192), msg = cleanLine(job.command, 2048), id = jobRecord(owner, job);
      children.push({ kind: 'job', job, owner, topic, group: top ? agentPath(top) : id, ...(owner.parent ? { parent: agentPath(owner) } : {}), record: { id, state: job.service ? 'idle' : 'working', ...(title ? { title } : {}), ...(msg && msg !== title ? { msg } : {}), ...(owner.host.jobs.selectable ? { ...selection, closeable: true } : {}) } });
    }
  }
  const snapshot = root.view.topicsState(), counts = root.view.unreadCounts();
  const readers = root.view.readers.map(reader => ({ reader, counts: root.view.unreadCounts(reader), total: 0 }));
  const labelled = (label: (reader: typeof readers[number]) => string | undefined) => readers.length ? { labels: Object.fromEntries(readers.map(one => [one.reader, label(one) ?? null])) } : {};
  const topics = new Map<TopicId, Extract<Entry, { kind: "topic" }>>();
  let total = 0;
  for (const topic of [...snapshot.topics].sort((a, b) => newestActivityFirst(a.at, b.at))) {
    const address = addressOf(root.view.topics, topic.id);
    if (!address || topic.archived) continue;
    const unread = counts.get(topic.id) ?? 0;
    total += unread;
    for (const one of readers) one.total += one.counts.get(topic.id) ?? 0;
    const label = unreadLabel(unread);
    topics.set(topic.id, { kind: "topic", owner: root, topic: topic.id, record: { id: address, state: "idle", title: topicTitle(topic.name), colour: topic.colour, ...selection, ...(label ? { label } : {}), ...labelled(one => unreadLabel(one.counts.get(topic.id) ?? 0)) } });
  }
  return { children, topics, snapshot, totalLabel: unreadLabel(total), ...labelled(one => unreadLabel(one.total)) };
}

function recordBytes(record: Api["StatusRecord"] | Api["ProgramRecord"]): number {
  const value = { ...record, started: undefined, closeable: record.closeable || undefined, promptable: record.promptable || undefined };
  return Buffer.byteLength(JSON.stringify(value)) + (record.id ? Buffer.byteLength(',"started":18446744073709551615') : 0);
}

const replacement = (records: Replacement["records"]): Replacement => ({ type: "replace_subtrees", roots: ["topic", "z"], records });

export function deriveRecords(root: Agent | undefined, budget: number, byteBudget = Infinity): Replacement {
  if (!root) return replacement([]);
  const { topics, children, labels } = liveRecords(root), records = new Map<string, Entry>();
  // A pane's listing does not give back the labels of the root's record, and ko counts them.
  let bytes = labels ? Buffer.byteLength(`,"labels":${JSON.stringify(labels)}`) : 0;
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
  return replacement([...records.values()].sort((a, b) => rank(a) - rank(b) || (a.record.id < b.record.id ? -1 : a.record.id > b.record.id ? 1 : 0)).map(entry => entry.record));
}

type Publication =
  | { type: "idle" }
  | { type: "sending" }
  | { type: "retry"; timer: NodeJS.Timeout }
  | { type: "failed"; revision: number }
  | { type: "closed" };

export function createPublisher(options: {
  env: NodeJS.ProcessEnv;
  cwd: string;
  active: boolean;
  pane: string;
  derive(budget: number, bytes: number): Replacement;
  changed?(): void;
  transport?(method: string, path: string, body?: Replacement, timeoutMs?: number): Promise<Reply>;
  retry?(ms: number): Promise<void>;
  log?(message: string): void;
}) {
  const transport = options.transport ?? ((method, path, body, timeoutMs) => apiCall(options, method, path, body, timeoutMs));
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
    if (closed()) return;
    options.changed?.();
    if (!options.active) return;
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
      const body = replacement([]);
      const result = spawnSync(ko, apiArgs("POST", `/panes/${options.pane}/status`, body), { env: options.env, cwd: options.cwd, timeout: 1000, input: JSON.stringify(body), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
      if (result.error || result.status !== 0) log(`status exit cleanup failed: ${result.error ? errorText(result.error) : result.stderr.trim()}`);
    },
  };
}
