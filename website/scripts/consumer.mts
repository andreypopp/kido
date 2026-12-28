import { defineTool, extension, hook, obj, str, ToolTask, type Koa, type Model, type ProviderConfig, type ToolRegistration } from 'koa:extension';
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
const test = await openTest(source, { replies: [call('say', { word: 'hi' }), 'done'] });
const koa: Koa = test.koa;
declare const stream: NonNullable<ProviderConfig['streamSimple']>;
declare const model: Model<string>;
stream(model, test.requests[0]);
// @ts-expect-error Raw messages are not a normalized transcript.
stream(model, { messages: [] });
// @ts-expect-error Test commands take a string.
await test.command('save', 5);
await test.close();
