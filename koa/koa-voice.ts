import { randomUUID } from 'node:crypto';
import { person } from '../webview/app/app.ts';
import { readerOf } from './person.ts';
import type { Voice, VoiceUpdate } from '../webview/app/app.ts';
import { isAttachmentPath } from './koa-attach.ts';
import type { Agent, ResolvedView, Tree } from './koa-agents.ts';
import type { Assistant } from './koa-records.ts';
import { submissionOf } from './koa-submit.ts';
import { namedByCommand, resolveTopic, topicRow } from './koa-topics.ts';
import { assistantText } from './koa-transcript.ts';
import type { AgentView } from './koa-view.ts';
import { jobEndText, newTopicId, parseRootSelection, type TopicId } from './records.ts';
import { cut, speech } from './speech.ts';
import { utf8Prefix } from './line.ts';
import { errorText } from './text.ts';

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
  send(agent: Agent, text: string, topic: TopicId | undefined, sendId: string, signal: AbortSignal): Promise<'started' | 'queued'>;
};
type Place = { session?: string; scope: { type: 'root'; topic?: TopicId } | { type: 'view'; id: string } };
type Target = { type: 'root'; topic?: TopicId } | ResolvedView;

function placeOf(location: string): Place {
  const query = new URL(location, 'http://koa').searchParams, view = query.get('view');
  const selection = parseRootSelection(query.get('topic'));
  return { session: query.get('session') ?? undefined, scope: view ? { type: 'view', id: view }
    : { type: 'root', ...(selection?.type === 'topic' && { topic: selection.topic }) } };
}

function topicLocation(location: string, topic: TopicId): string {
  const url = new URL(location, 'http://koa');
  url.searchParams.set('topic', topic); url.searchParams.delete('view'); url.searchParams.delete('at');
  return url.pathname + url.search;
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const line = (text: string, limit: number) => cut(oneLine(text), limit, '…');
const brief = (text: string) => {
  const value = oneLine(text);
  return Buffer.byteLength(value) <= MESSAGE_BYTES ? value : utf8Prefix(value, MESSAGE_BYTES - Buffer.byteLength('…')) + '…';
};
const firstLine = (text: string) => brief(text.trim().split('\n')[0]);
const activity = (view: AgentView) => view.state.dialogs.length ? 'waits for an answer in the page' : view.state.turn ? 'works' : 'is idle';
const queuedIn = (view: AgentView, topic: TopicId | undefined) => {
  const { steering, followUp } = view.own().queue;
  return [...steering, ...followUp].filter(prompt => prompt.topic === topic).length;
};
const nameOf = (view: AgentView, topic: TopicId) => line(!namedByCommand(view.topics, topic) && topicRow(view.topics, topic)?.name || 'New topic', NAME_LIMIT);

function progress(item: Assistant | undefined): string {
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
  const topicText = async (shown: TopicId, finish: Finish) => {
    const topic = resolveTopic(root.topics, shown), queued = queuedIn(root, topic);
    let text = `Topic "${nameOf(root, topic)}". The agent ${activity(root)}.`;
    if (queued) text += ` ${queued} ${queued === 1 ? 'prompt is' : 'prompts are'} queued.`;
    const rows = (await root.feed.recentTopicMessages(topic, 20)).reverse().map(message =>
      `\n${message.role === 'user' ? 'User' : 'Agent'}: ${finish(message.role === 'user' ? typed(message.text) : message.text)}`);
    return text + fitting(text, rows).toReversed().join('');
  };

  const inboxText = (reader: string | undefined) => {
    const counts = root.unreadCounts(reader);
    const head = `The Inbox of "${line(root.state.name, NAME_LIMIT)}". The agent ${activity(root)}.`;
    return head + fitting(head, root.recentTopics(10).map(({ id }) => {
      const unread = counts.get(id);
      return `\nTopic "${nameOf(root, id)}"${unread ? `, ${unread} unread` : ''}`;
    })).join('');
  };

  const subagentText = async ({ name, view, session, extension, stopping, started = 0 }: Agent, finish: Finish) => {
    if (stopping) throw Error('That view is gone');
    const { task: first, reply: last } = await view.feed.taskAndReply(started).catch(error => { if (view.life.type !== 'failed') throw error; return { task: undefined, reply: undefined }; });
    const task = first?.kind === 'user' ? typed(first.text) : first?.kind === 'agent' ? first.text.text : '';
    const failed = view.life.type === 'failed' || !session?.working && extension?.unanswered() === 'error';
    return [`Subagent "${line(name, NAME_LIMIT)}". It ${failed ? 'stopped on an error' : activity(view)}.`,
      ...(task.trim() ? [`Task: ${finish(task.trim().split('\n')[0])}`] : []),
      ...(last?.kind === 'assistant' ? [`Last reply: ${finish(assistantText(last, '\n\n'))}`] : [])].join('\n');
  };

  const describe = async (target: Target, finish: Finish, reader: string | undefined): Promise<string> => {
    switch (target.type) {
      case 'root': return target.topic ? topicText(target.topic, finish) : inboxText(reader);
      case 'agent': return subagentText(target.agent, finish);
      case 'job': {
        const { name, end } = target.job;
        return `Background job "${line(name, NAME_LIMIT)}". ${end ? `It ended: ${end.type === 'failed' ? 'failed' : jobEndText(end)}` : 'It runs'}.`;
      }
    }
  };

  async function* context(location: string, signal: AbortSignal): AsyncGenerator<string> {
    const place = placeOf(location), current = guard(place), reader = readerOf(person(signal));
    let target: Target | undefined, last: string | undefined, finished = new Map<string, string>();
    const pass = async () => {
      const lines = new Map<string, string>();
      const text = await describe(target ??= resolve(place), markdown => {
        const value = lines.get(markdown) ?? finished.get(markdown) ?? brief(speech(markdown));
        lines.set(markdown, value);
        return value;
      }, reader);
      finished = lines;
      return text;
    };
    while (!signal.aborted) {
      const { version } = changes;
      if (!options.stopping()) {
        const text = current() ? await pass() : lifeText();
        if (text !== last) { last = text; yield text; }
      }
      await changes.after(version, signal);
    }
  }

  function listen(agent: Agent, sendId: string) {
    const { view, session, extension } = agent, sent = new Set<string>();
    let note: string | undefined, due = Date.now() + options.noteMs;
    type Seen = { updates: VoiceUpdate[]; next: { type: 'wait'; ms: number } | { type: 'end' } | { type: 'fail'; message: string } };
    return async (): Promise<Seen> => {
      const updates: VoiceUpdate[] = [];
      const once = (id: string, update: () => VoiceUpdate) => {
        if (sent.has(id)) return;
        sent.add(id);
        updates.push(update());
      };
      const say = (text: string): Seen => ({ updates: [...updates, { type: 'say', text }], next: { type: 'end' } });
      const spoken = (id: string, markdown: string): VoiceUpdate =>
        ({ type: 'say', text: cut(speech(markdown), SAY_LIMIT, ' The rest is in the chat.') || 'The agent posted a message. It is in the chat.', id });
      const wait = (text?: string): Seen => {
        const now = Date.now();
        if (now >= due) {
          due = now + options.noteMs;
          if (text && text !== note) { note = text; updates.push({ type: 'note', text }); }
        }
        return { updates, next: { type: 'wait', ms: due - now } };
      };
      if (agent.stopping) throw Error('That view is gone');
      if (view.life.type === 'failed') throw Error(firstLine(view.life.message));
      if (!session || agent.session !== session) throw Error('The session changed');
      for (const { id } of view.state.dialogs) once(id, () => ({ type: 'say', text: 'The agent waits for your answer in the page.', id }));
      // Before the reads: what a settled run posted is in the feed.
      const { aborted } = view.state, { failure } = view, settled = !view.state.turn && !session.working && !view.compaction && !extension?.settling();
      const { steering, followUp } = view.own().queue;
      if ([...steering, ...followUp].some(({ id }) => id === sendId)) {
        if (settled && session.queued.some(({ id }) => id === sendId)) return say('The message waits in the queue.');
        return wait();
      }
      const later = await view.feed.after(sendId, sent);
      if (!later) {
        // Between the queue and its row an input is in neither.
        if (await submissionOf(session, sendId) === 'taken back') return say('The message was taken back.');
        return settled ? say('The message is no longer in the chat.') : wait();
      }
      const { topic, reply, model } = later;
      if (settled && reply) { const id = `${agent.id}:${reply.at}`; once(id, () => spoken(id, assistantText(reply, '\n\n'))); }
      for (const post of later.posts) once(post.call, () => post.topic === topic ? spoken(post.call, post.item ? assistantText(post.item, '\n\n') : '')
        : { type: 'note', text: `The agent posted in the topic "${nameOf(view, post.topic)}".`, id: `${post.call}:note` });
      const work = extension?.owedWork(topic);
      if (settled) {
        if (aborted) return say('The turn was stopped.');
        const error = model?.error || failure;
        if (error) return { updates, next: { type: 'fail', message: firstLine(error) } };
        // A prompt that still waits in the queue of a settled session does not start.
        if (!work) return { updates, next: { type: 'end' } };
      }
      return wait(view.state.turn ? progress(model) : work && `The agent waits for a ${work}.`);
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
    const disposition = await options.send(agent, text, topic, sendId, signal).catch(error => { throw Error(firstLine(errorText(error))); });
    if (topic && target.type === 'root' && !target.topic) yield { type: 'location', location: topicLocation(location, topic) };
    if (disposition === 'queued') yield { type: 'note', text: 'Queued behind the running step.' };
    while (!signal.aborted) {
      const { version } = changes;
      let wait: number | undefined;
      if (!options.stopping()) {
        if (root.life.type === 'failed') throw Error(options.unavailable());
        if (current()) {
          const { updates, next } = await observe();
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
