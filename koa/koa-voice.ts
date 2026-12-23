import { randomUUID } from 'node:crypto';
import type { Voice, VoiceUpdate } from '../webview/app/app.ts';
import { isAttachmentPath } from './koa-attach.ts';
import { emittingSettled, type Agent, type ResolvedView, type Tree } from './koa-agents.ts';
import type { Assistant, Item } from './koa-records.ts';
import { isChildRecord } from './koa-status.ts';
import { messageTopic, namedByCommand, postMessage, resolveTopic, topicRow } from './koa-topics.ts';
import { assistantText } from './koa-transcript.ts';
import type { AgentView } from './koa-view.ts';
import { jobEndText, newTopicId, parseRootSelection, type TopicId } from './records.ts';
import { countedMessage } from './runs.ts';
import { cut, speech } from './speech.ts';
import { errorText, utf8Prefix } from './text.ts';

const SAY_LIMIT = 600, NAME_LIMIT = 60, MESSAGE_BYTES = 250, CONTEXT_BYTES = 800;

export function changeSignal() {
  let version = 0;
  const waiters = new Set<() => void>();
  return {
    get version() { return version; },
    fire() {
      version++;
      for (const wake of [...waiters]) wake();
    },
    after(seen: number, signal: AbortSignal, ms?: number): Promise<void> {
      if (signal.aborted || version !== seen) return Promise.resolve();
      return new Promise(resolve => {
        const done = () => { clearTimeout(timer); waiters.delete(done); signal.removeEventListener('abort', done); resolve(); };
        const timer = ms === undefined ? undefined : setTimeout(done, ms);
        waiters.add(done); signal.addEventListener('abort', done, { once: true });
      });
    },
  };
}

type Options = {
  root: AgentView;
  tree(): Tree;
  changes: ReturnType<typeof changeSignal>;
  noteMs: number;
  stopping(): boolean;
  unavailable(): string;
  skill(text: string): { name: string; userMessage?: string } | null;
  send(agent: Agent, text: string, topic: TopicId | undefined, sendId: string): Promise<'started' | 'queued' | 'handled'>;
};
type Place = { session?: string; scope: { type: 'root'; topic?: TopicId } | { type: 'record'; id: string } };
type Target = { type: 'root'; topic?: TopicId } | ResolvedView;

function placeOf(location: string): Place {
  const query = new URL(location, 'http://koa').searchParams, record = query.get('record') ?? '';
  const selection = parseRootSelection(query.get('topic'));
  return { session: query.get('session') ?? undefined, scope: isChildRecord(record) ? { type: 'record', id: record }
    : { type: 'root', ...(selection?.type === 'topic' && { topic: selection.topic }) } };
}

function topicLocation(location: string, topic: TopicId): string {
  const url = new URL(location, 'http://koa');
  url.searchParams.set('topic', topic); url.searchParams.delete('record'); url.searchParams.delete('at');
  return url.pathname + url.search;
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const line = (text: string, limit: number) => cut(oneLine(text), limit, '…');
const brief = (text: string) => {
  const value = oneLine(text);
  return Buffer.byteLength(value) <= MESSAGE_BYTES ? value : utf8Prefix(value, MESSAGE_BYTES - Buffer.byteLength('…')) + '…';
};
const firstLine = (text: string) => brief(text.trim().split('\n')[0]);
const reply = (items: readonly Item[]) => items.findLast((item): item is Assistant => item.kind === 'assistant' && !!countedMessage(item));
const modelMessage = (items: readonly Item[]) => items.findLast((item): item is Assistant => item.kind === 'assistant' && !item.post);
const activity = (view: AgentView) => view.state.dialogs.length ? 'waits for an answer in the page' : view.state.turn ? 'works' : 'is idle';
const queuedIn = (view: AgentView, topic: TopicId | undefined) => {
  const { steering, followUp } = view.prompts.view();
  return [...steering, ...followUp].filter(prompt => prompt.topic === topic).length;
};
const nameOf = (view: AgentView, topic: TopicId) => line(!namedByCommand(view.topics, topic) && topicRow(view.topics, topic)?.name || 'New topic', NAME_LIMIT);

function progress(items: readonly Item[]): string {
  const item = modelMessage(items);
  const tool = item?.blocks.findLast(block => block.type === 'tool' && block.state.type === 'running');
  if (tool?.type === 'tool') return `The agent runs ${line(tool.name, NAME_LIMIT)}.`;
  const block = item?.lifecycle === 'streaming' ? item.blocks.at(-1) : undefined;
  return block && block.type !== 'thinking' ? 'The agent writes.' : 'The agent thinks.';
}

export function createVoice(options: Options): Voice {
  const { root, changes } = options;

  const guard = ({ session }: Place) => {
    let id: string | undefined;
    return () => {
      if (!root.running()) return false;
      if (session !== undefined && session !== root.state.sessionFile || id !== undefined && id !== root.state.sessionId) throw Error('The session changed');
      id = root.state.sessionId;
      return true;
    };
  };

  const resolve = ({ scope }: Place): Target => {
    if (scope.type === 'root') return scope;
    const target = options.tree().resolveView(scope.id);
    if (!target) throw Error('That view is gone');
    return target;
  };

  const lifeText = () => {
    switch (root.life.type) {
      case 'starting': return 'koa starts.';
      case 'picking': return 'The user selects a session.';
      case 'switching': return 'koa opens a session.';
      case 'reloading': case 'ready': return 'koa reloads.';
      case 'failed': return 'The agent did not start.';
    }
  };

  const typed = (text: string) => {
    const lines = text.split('\n');
    while (isAttachmentPath(lines.at(-1) ?? '')) lines.pop();
    const source = lines.join('\n'), skill = options.skill(source);
    return skill ? [`/skill:${skill.name}`, skill.userMessage].filter(Boolean).join(' ') : source;
  };

  /** The first rows that fit beside the head: the voice model takes a limited number of bytes. */
  const fitting = (head: string, rows: readonly string[]) => {
    let left = CONTEXT_BYTES - Buffer.byteLength(head);
    const end = rows.findIndex(row => (left -= Buffer.byteLength(row)) < 0);
    return end < 0 ? rows : rows.slice(0, end);
  };

  type Finish = (markdown: string) => string;
  const topicText = (shown: TopicId, finish: Finish) => {
    const topic = resolveTopic(root.topics, shown), queued = queuedIn(root, topic);
    let text = `Topic "${nameOf(root, topic)}". The agent ${activity(root)}.`;
    if (queued) text += ` ${queued} ${queued === 1 ? 'prompt is' : 'prompts are'} queued.`;
    const rows = root.feed.recentTopicMessages(topic, 20).reverse().map(message =>
      `\n${message.role === 'user' ? 'User' : 'Agent'}: ${finish(message.role === 'user' ? typed(message.text) : message.text)}`);
    return text + fitting(text, rows).toReversed().join('');
  };

  const inboxText = () => {
    const counts = root.unreadCounts();
    const head = `The Inbox of "${line(root.state.name, NAME_LIMIT)}". The agent ${activity(root)}.`;
    return head + fitting(head, root.recentTopics(10).map(({ id }) => {
      const unread = counts.get(id);
      return `\nTopic "${nameOf(root, id)}"${unread ? `, ${unread} unread` : ''}`;
    })).join('');
  };

  const subagentText = ({ name, view, stopping, runtime }: Agent, finish: Finish) => {
    if (stopping) throw Error('That view is gone');
    const header = runtime?.session.sessionManager.getHeader(), since = header ? Date.parse(header.timestamp) : 0;
    const items = view.feed.items().filter(item => item.at >= since), first = items.find(item => item.kind === 'user' || item.kind === 'agent'), last = reply(items);
    const task = first?.kind === 'user' ? typed(first.text) : first?.kind === 'agent' ? first.text.text : '';
    const failed = view.life.type === 'failed' || view.root.value === 'error';
    return [`Subagent "${line(name, NAME_LIMIT)}". It ${failed ? 'stopped on an error' : activity(view)}.`,
      ...(task.trim() ? [`Task: ${finish(task.trim().split('\n')[0])}`] : []),
      ...(last ? [`Last reply: ${finish(assistantText(last, '\n\n'))}`] : [])].join('\n');
  };

  const describe = (target: Target, finish: Finish): string => {
    switch (target.type) {
      case 'root': return target.topic ? topicText(target.topic, finish) : inboxText();
      case 'agent': return subagentText(target.agent, finish);
      case 'job': {
        const { mode, state } = target.job;
        return `Background job "${line(mode.name, NAME_LIMIT)}". ${state.type === 'running' ? 'It runs' : `It ended: ${state.end.type === 'failed' ? 'failed' : jobEndText(state.end)}`}.`;
      }
    }
  };

  async function* context(location: string, signal: AbortSignal): AsyncGenerator<string> {
    const place = placeOf(location), current = guard(place);
    let target: Target | undefined, last: string | undefined, finished = new Map<string, string>();
    const pass = () => {
      const lines = new Map<string, string>();
      const text = describe(target ??= resolve(place), markdown => {
        const value = lines.get(markdown) ?? finished.get(markdown) ?? brief(speech(markdown));
        lines.set(markdown, value);
        return value;
      });
      finished = lines;
      return text;
    };
    while (!signal.aborted) {
      const { version } = changes;
      if (!options.stopping()) {
        const text = current() ? pass() : lifeText();
        if (text !== last) { last = text; yield text; }
      }
      await changes.after(version, signal);
    }
  }

  function listen(agent: Agent, sendId: string) {
    const { view } = agent, sent = new Set<string>();
    let message: { at: number; index: number } | undefined, note: string | undefined, due = Date.now() + options.noteMs;
    type Seen = { updates: VoiceUpdate[]; next: { type: 'wait'; ms?: number } | { type: 'end' } | { type: 'fail'; message: string } };
    return (): Seen => {
      const updates: VoiceUpdate[] = [], items = view.feed.items();
      const once = (id: string, update: () => VoiceUpdate) => {
        if (sent.has(id)) return;
        sent.add(id);
        updates.push(update());
      };
      const say = (text: string): Seen => ({ updates: [...updates, { type: 'say', text }], next: { type: 'end' } });
      const spoken = (id: string, markdown: string): VoiceUpdate =>
        ({ type: 'say', text: cut(speech(markdown), SAY_LIMIT, ' The rest is in the chat.') || 'The agent posted a message. It is in the chat.', id });
      if (agent.stopping) throw Error('That view is gone');
      for (const { id } of view.state.dialogs) once(id, () => ({ type: 'say', text: 'The agent waits for your answer in the page.', id }));
      if (!message) {
        if (view.prompts.holds(sendId)) return { updates, next: { type: 'wait' } };
        const item = items.findLast(item => item.kind === 'user' && item.sendId === sendId);
        if (item?.kind !== 'user') return say('The message was taken back.');
        message = { at: item.at, index: item.index };
      }
      const { at, index } = message;
      const seq = items.findLastIndex(item => item.kind === 'user' && item.at === at && item.index === index);
      if (seq < 0) return say('The message is no longer in the chat.');
      const later = items.slice(seq + 1), topic = agent.parent ? undefined : messageTopic(view.topics, { type: 'user', at, index });
      const settled = !view.state.turn && !agent.session.isStreaming && !view.compaction && !agent.host.delivering && !emittingSettled(agent.session);
      if (agent.parent) {
        const last = settled ? reply(later) : undefined;
        if (last) { const id = `${agent.id}:${last.at}`; once(id, () => spoken(id, assistantText(last, '\n\n'))); }
      } else for (const item of later) {
        const call = item.kind === 'assistant' ? item.post?.call : undefined, post = call && postMessage(view.topics, call);
        if (item.kind !== 'assistant' || !call || !post) continue;
        once(call, () => post.topic === topic ? spoken(call, post.message ?? assistantText(item, '\n\n'))
          : { type: 'note', text: `The agent posted in the topic "${nameOf(view, post.topic)}".`, id: `${call}:note` });
      }
      const work = agent.extension?.owedWork(topic);
      if (settled) {
        if (view.state.aborted) return say('The turn was stopped.');
        const error = modelMessage(later)?.error;
        if (error) return { updates, next: { type: 'fail', message: firstLine(error) } };
        if (!work && !queuedIn(view, topic)) return { updates, next: { type: 'end' } };
      }
      const now = Date.now();
      if (now >= due) {
        due = now + options.noteMs;
        const text = view.state.turn ? progress(items) : work && `The agent waits for a ${work}.`;
        if (text && text !== note) { note = text; updates.push({ type: 'note', text }); }
      }
      return { updates, next: { type: 'wait', ms: due - now } };
    };
  }

  async function* request(location: string, text: string, signal: AbortSignal): AsyncGenerator<VoiceUpdate> {
    const place = placeOf(location), current = guard(place);
    if (!current()) throw Error(options.unavailable());
    const target = resolve(place);
    if (target.type === 'job') throw Error('A job takes no request.');
    const agent = target.type === 'root' ? options.tree().root : target.agent;
    const topic = target.type === 'root' ? target.topic ?? newTopicId() : undefined, sendId = randomUUID();
    const observe = listen(agent, sendId);
    const disposition = await options.send(agent, text, topic, sendId).catch(error => { throw Error(firstLine(errorText(error))); });
    if (disposition === 'handled') return;
    if (topic && target.type === 'root' && !target.topic) yield { type: 'location', location: topicLocation(location, topic) };
    if (disposition === 'queued') yield { type: 'note', text: 'Queued behind the running step.' };
    while (!signal.aborted) {
      const { version } = changes;
      let wait: number | undefined;
      if (!options.stopping()) {
        if (root.life.type === 'failed') throw Error(options.unavailable());
        if (current()) {
          const { updates, next } = observe();
          yield* updates;
          if (next.type === 'fail') throw Error(next.message);
          if (next.type === 'end') return;
          wait = next.ms;
        }
      }
      await changes.after(version, signal, wait);
    }
  }

  return { context, request };
}
