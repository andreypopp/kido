import type { Input, Session } from './koa-contract.ts';
import { storedLine, type Topics } from './koa-topics.ts';
import type { TopicId } from './records.ts';
import { errorText } from './text.ts';

export async function submitPrompt({ session, view, input, topic, sent }: {
  session: Pick<Session, 'submit' | 'queued' | 'subscribe'>;
  view: { readonly topics: Topics; ensureTopic(topic: TopicId): Promise<void>; dropEmptyTopic(topic: TopicId): Promise<void> };
  input: Input; topic: TopicId | undefined; sent(): void;
}): Promise<'started' | 'queued' | 'handled'> {
  if (topic) await view.ensureTopic(topic);
  let waited = false;
  const stop = session.subscribe(event => {
    if (event.type === 'entry' && event.entry.input?.sendId === input.sendId) { stop(); sent(); }
    else if (event.type === 'queue') {
      const waits = event.inputs.some(({ id }) => id === input.id);
      if (waited && !waits) stop();
      waited ||= waits;
    }
  });
  try {
    const result = await session.submit(topic ? { ...input, line: storedLine(view.topics, topic) } : input);
    if (result === 'duplicate') stop();
    if (result !== 'handled') return session.queued.some(({ id }) => id === input.id) ? 'queued' : 'started';
  } catch (error) { stop(); if (topic) await view.dropEmptyTopic(topic); throw error; }
  stop();
  if (topic) await view.dropEmptyTopic(topic);
  return 'handled';
}

// The prompts are out of the queue here, so a topic that stays must not keep them from the user.
export async function dropTopics(view: { dropEmptyTopic(topic: TopicId): Promise<void>; feed: { notify(text: string, level: 'warning'): void } }, prompts: readonly { topic?: TopicId }[]) {
  for (const { topic } of prompts) if (topic) await view.dropEmptyTopic(topic).catch(error => view.feed.notify(`An empty topic stays in the list: ${errorText(error)}`, 'warning'));
}
