import { randomUUID } from 'node:crypto';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import type { Attachment, QueuedPrompt, State } from './koa-records.ts';
import type { TopicId } from './records.ts';
import { decodePrompt } from './prompt.ts';

type PiMessage = AgentSession['messages'][number];
type Mode = 'steer' | 'followUp';
type Sent = { id: string; at: number; text: string; attachments: Attachment[]; warning?: string; topic?: TopicId; spoken?: true };
type Queued = { sent: Sent; mode: Mode };

export function prompts(topicOf: (topic: TopicId) => TopicId) {
  const queued = new Map<PiMessage, Queued>(), started: { sent: Sent; resend: boolean }[] = [];
  let published: Queued[] | undefined, delivering: (Sent & { sendId?: string }) | undefined;
  const record = (sent: Sent): QueuedPrompt => ({ id: sent.id, ...decodePrompt(sent.text, sent.attachments), attachments: sent.attachments,
    ...(sent.topic ? { topic: topicOf(sent.topic) } : {}), ...(sent.spoken && { spoken: sent.spoken }) });
  const list = (entries: Iterable<Queued>) => {
    const steering: QueuedPrompt[] = [], followUp: QueuedPrompt[] = [];
    for (const { sent, mode } of entries) (mode === 'steer' ? steering : followUp).push(record(sent));
    return { steering, followUp };
  };
  return {
    add(text: string, attachments: Attachment[], warning?: string, topic?: TopicId, id: string = randomUUID(), spoken?: true): Sent {
      return { id, at: Date.now(), text, attachments, warning, topic, ...(spoken && { spoken }) };
    },
    queued(sent: Sent, mode: Mode, message: PiMessage) { queued.set(message, { sent, mode }); },
    started(sent: Sent, resend = false) { started.push({ sent, resend }); },
    start(message: PiMessage, wasQueued = false) {
      const waiting = queued.get(message), entry = waiting || wasQueued ? undefined : started.shift();
      const sent = waiting?.sent ?? entry?.sent;
      delivering = sent && { ...sent, ...(waiting || entry?.resend ? { sendId: sent.id } : {}) };
      return delivering;
    },
    current() { return delivering; },
    end(message: PiMessage) { queued.delete(message); delivering = undefined; },
    holds(id: string): boolean {
      return delivering?.id === id || started.some(({ sent }) => sent.id === id) || [...queued.values(), ...published ?? []].some(({ sent }) => sent.id === id);
    },
    view(): State['queue'] { return list(published ?? queued.values()); },
    topics() {
      const activity = new Map<TopicId, number>();
      for (const { sent } of published ?? queued.values()) if (sent.topic) {
        const topic = topicOf(sent.topic);
        activity.set(topic, Math.max(activity.get(topic) ?? 0, sent.at));
      }
      if (delivering?.topic) { const topic = topicOf(delivering.topic); activity.set(topic, Math.max(activity.get(topic) ?? 0, delivering.at)); }
      return activity;
    },
    takeBack(messages: readonly PiMessage[], selected: { id?: string; topic?: TopicId } = {}) {
      const entries = messages.flatMap(message => { const entry = queued.get(message); return entry ? [{ message, entry }] : []; });
      if (!entries.some(({ entry }) => {
        const prompt = record(entry.sent);
        return (!selected.id || prompt.id === selected.id) && (!selected.topic && !selected.id || prompt.topic === selected.topic);
      })) return;
      published = [...queued.values()];
      for (const { message } of entries) queued.delete(message);
      return { ...list(entries.map(({ entry }) => entry)), taken: new Set(entries.map(({ message }) => message)) };
    },
    endClear() { published = undefined; },
    reset() { queued.clear(); started.length = 0; published = undefined; delivering = undefined; },
  };
}
