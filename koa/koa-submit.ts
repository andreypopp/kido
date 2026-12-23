import type { Input, Session } from './koa-contract.ts';
import type { TopicId } from './records.ts';

export async function submitPrompt({ session, view, input, topic, sent }: {
  session: Pick<Session, 'submit' | 'queued' | 'subscribe'>;
  view: { ensureTopic(topic: TopicId): Promise<void>; dropEmptyTopic(topic: TopicId): Promise<void> };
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
    if (await session.submit(input) !== 'handled') return session.queued.some(({ id }) => id === input.id) ? 'queued' : 'started';
  } catch (error) { stop(); if (topic) await view.dropEmptyTopic(topic); throw error; }
  stop();
  if (topic) await view.dropEmptyTopic(topic);
  return 'handled';
}
