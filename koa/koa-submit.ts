import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Input, Session } from './koa-contract.ts';
import { refuse } from './koa-program.ts';
import { conversationOf } from './koa-store.ts';
import { storedLine, type Topics } from './koa-topics.ts';
import type { TopicId } from './records.ts';
import { errorText } from './text.ts';

// A prompt that left the queue without an entry was taken back. One that ran keeps its entry, also after an abort or an error.
export async function takenBack(session: Pick<Session, 'harness' | 'store'>, id: string): Promise<boolean> {
  const conversation = await conversationOf(session);
  const record = await session.harness.commit(tx => tx.submissionByRequest(conversation.id, id), BACKGROUND_CONTEXT);
  return record?.type === 'input' && record.status === 'unanswered' && record.entry === undefined;
}

export async function submitPrompt({ session, view, input, topic, sent, taken }: {
  session: Pick<Session, 'submit' | 'queued' | 'subscribe'>;
  view: { readonly topics: Topics; ensureTopic(topic: TopicId): Promise<void>; dropEmptyTopic(topic: TopicId): Promise<void> };
  input: Input; topic: TopicId | undefined; sent(): void; taken(id: string): Promise<boolean>;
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
    if (result === 'duplicate') {
      stop();
      if (await taken(input.id)) throw refuse('This prompt was taken out of the queue. Send it again.', { kind: 'stale' });
    }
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
