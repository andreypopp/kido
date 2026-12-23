import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Input, Session } from './koa-contract.ts';
import type { DraftSave } from './koa-records.ts';
import { refuse } from './koa-program.ts';
import { conversationOf } from './koa-store.ts';
import { storedLine, type Topics } from './koa-topics.ts';
import type { TopicId } from './records.ts';
import { errorText } from './text.ts';

// A prompt that left the queue without an entry was taken back. One that ran keeps its entry, also after an abort or an error.
export async function submissionOf(session: Pick<Session, 'harness' | 'store'>, id: string): Promise<'none' | 'taken back' | 'sent'> {
  const conversation = await conversationOf(session);
  const record = await session.harness.commit(tx => tx.submissionByRequest(conversation.id, id), BACKGROUND_CONTEXT);
  if (record?.type !== 'input') return 'none';
  return record.status === 'unanswered' && record.entry === undefined ? 'taken back' : 'sent';
}
export const takenBack = async (session: Pick<Session, 'harness' | 'store'>, id: string): Promise<boolean> => await submissionOf(session, id) === 'taken back';

export async function submitPrompt({ session, view, input, topic, draft, sent, taken, clear }: {
  session: Pick<Session, 'submit' | 'queued' | 'subscribe'>;
  view: { readonly topics: Topics; ensureTopic(topic: TopicId): Promise<void>; dropEmptyTopic(topic: TopicId): Promise<void> };
  input: Input; topic: TopicId | undefined; draft?: DraftSave & { key: string }; sent(): void; taken(id: string): Promise<boolean>; clear(draft: DraftSave & { key: string }): Promise<void>;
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
    const result = await session.submit(topic ? { ...input, line: storedLine(view.topics, topic) } : input, draft && { draft });
    if (result === 'duplicate') {
      stop();
      if (await taken(input.id)) throw refuse('This prompt was taken out of the queue. Send it again.', { kind: 'stale' });
      if (draft) await clear(draft);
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
