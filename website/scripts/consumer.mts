import { defineTool, extension, hook, obj, str, ToolTask, type Json, type Koa, type Model, type SqlWatch, type ProviderConfig, type ToolRegistration } from 'koa:extension';
import { call, openTest } from 'koa:extension/test';
// @ts-expect-error This type is not an export.
import type { AssistantMessage } from 'koa:extension';
// @ts-expect-error Only the test module exports openTest.
import { openTest as wrongModule } from 'koa:extension';

const fields = {
  name: 'say', description: 'Say a word', parameters: obj({ word: str() }),
  async execute() { return { output: [] }; },
} satisfies ToolRegistration;
// @ts-expect-error The koa wrapper requires a replay policy.
defineTool(fields);
const tool = defineTool({
  ...fields, replay: 'safe', promptSnippet: 'Say a word',
  async execute({ word }) {
    // @ts-expect-error The schema infers a string.
    word.toFixed();
    return { output: [{ type: 'text', text: word.toUpperCase() }] };
  },
});
const source = extension(koa => ({
  tools: [tool],
  hooks: [hook(ToolTask, {
    beforeTool({ name }) {
      koa.ui.notify(name);
      // @ts-expect-error The host does not supply the terminal UI.
      koa.ui.setWidget('name', []);
    },
  })],
  commands: [{
    name: 'save', description: 'Save a note',
    async run(text) {
      const id: number = await koa.append('note', text);
      await koa.entries({ type: 'ids', ids: [id] });
      // @ts-expect-error The public EntryQuery is the one from koa.
      await koa.entries({ conversationId: 1 });
      await koa.commit(async (tx, conversation) => {
        await tx.conversation(conversation);
        // @ts-expect-error A number is not a branded conversation ID.
        await tx.conversation(1);
      });
    },
  }],
}));
extension(async koa => {
  const { rows } = await koa.data.execute<{ id: string }>('SELECT id FROM "todo.Todo" WHERE title = $1', ['milk'], { signal: koa.signal });
  const added: Json = await koa.data.call('todo.add', { title: rows[0]?.id ?? '' });
  const watch: SqlWatch<{ id: string }> = koa.data.watch<{ id: string }>('SELECT id FROM "todo.Todo"', [added]);
  for await (const found of watch) found[0]?.id.toUpperCase();
  // @ts-expect-error A date is not a SQL value.
  await koa.data.execute('SELECT 1', [new Date()]);
  return {};
});
const test = await openTest(source, { replies: [call('say', { word: 'hi' }), 'done'], data: { async *watch() { yield [{ id: 'todo_1' }]; } } });
const koa: Koa = test.koa;
declare const stream: NonNullable<ProviderConfig['streamSimple']>;
declare const model: Model<string>;
stream(model, test.requests[0]);
// @ts-expect-error Raw messages are not a normalized transcript.
stream(model, { messages: [] });
// @ts-expect-error Test commands take a string.
await test.command('save', 5);
await test.close();
