import assert from 'node:assert/strict';
import { format } from 'prettier';

const groups = [
  ['Extension and agent', /^(extension|KoaExtension|Koa|Parts|Command|Ui|EntryQuery|ModelText|SessionEntry)$/,
    'Export the result of `extension` as the default export. koa calls `create` once for each agent. You can read settings and entries there. Wait until the session opens before you call `commit`, `append`, `compact` or `usage`.'],
  ['Data of the dashboard', /^(Data$|Sql|Json$)/,
    '`koa.data` reads and changes the data of the `koapp dashboard` of the same ko session and calls its services. `execute` runs one statement, `watch` gives all rows again after each change, `call` calls a tool of a service.'],
  ['Tools', /^(defineTool|Tool|Nested)/,
    'Use `defineTool` for a tool of koa. It requires `replay` even though `ToolRegistration` alone does not. Use `safe` only if koa can run the call again after a restart. `promptSnippet` and `promptGuidelines` add text to the system prompt.'],
  ['Schemas and JSON', /^(obj|str|num|int|bool|arr|oneOf|opt|StringEnum|Static|JsonObject|JsonValue)$/,
    'Use `obj` for the parameters of a tool. `Static<typeof schema>` gives the TypeScript type of a value that the schema accepts.'],
  ['Models and providers', /^(Model|Api|TextContent|ImageContent|ProviderConfig)/,
    'Use `koa.model` for the selected model and `koa.models` to find and call models. Pass provider configurations in the second argument of `extension`.'],
  ['Hooks and sections', /^(hook|Hook|section|wrap|Wrap|Extension|defineExtension|PromptSection|After|Yield)/,
    'Use `hook` with the task that runs the operation. For example, `hook(ToolTask, handlers)` checks tool calls. `section` adds a named section to the system prompt.'],
  ['Documents and transactions', /^(defineDoc|Doc|Commit|TableCommit|Tx|CommonDoc|.*Doc(Family)?Token|Rewindable|Latest|StoredDoc)/,
    'Use `defineDoc` or `defineDocFamily` for state that must survive a restart. Read and change it in the transaction that `koa.commit` supplies.'],
  ['Entries and transcripts', /^(defineEntry|.*Entry|Transcript|ConversationTranscript|Context)/],
  ['Tasks and signals', /^(defineTask|Task|.*Task|defineSignal|Signal|Wake|Phase|Join|Checkpoint|SetTimer|Blocked)/],
  ['Conversations and input', /^(Conversation|ROOT_|Inbox|Submission|SettledSubmission|Input|UserInput|Withdrawn|PromptInput|Queue)/],
  ['Runs and compaction', /^(Run|Live|Generation|Compaction|Summary|Usage|recordUsage|Provider|Progress|DEFAULT_(?!HARNESS))/],
  ['Sessions and storage', /^(Session|createSession|.*Storage|Watch|NativeWatch|Read|Cursor|Page|Seq|Scan|Observation|Observer|Id$)/],
  ['Harness and registry', /./],
];

const related = {
  ToolRegistration: ['Tool', 'ToolArgs'], Model: ['BaseModel'], Ui: ['ExtensionUIDialogOptions'],
  Harness: ['DurableHarness'], obj: ['Properties', 'Schema', 'Annotations'],
  Reply: ['FauxResponseFactory', 'FauxProviderState'],
  Models: ['ModelsApiStreamOptions', 'ModelsSimpleStreamOptions', 'ModelsRequestTransforms',
    'ApiStreamOptions', 'ApiOptionsMap', 'SimpleStreamOptions', 'StreamOptions', 'ProviderRequestOptions'],
};

export async function markdown(reference, version, notices) {
  const sections = [`# Extension API

[Download koa-extension.d.ts](./koa-extension.d.ts)

Save the file next to your extension. Include both files in your TypeScript project. With TypeScript 6 or later installed, you can also check one file directly:

\`\`\`sh
npx tsc --ignoreConfig \\
  --strict --noEmit \\
  --module NodeNext \\
  --target ES2024 \\
  koa-extension.d.ts \\
  my-extension.ts
\`\`\`

The file declares both modules. It does not install code. koa supplies the modules when it runs the extension. You do not need to install pi or a provider SDK. For imports from Node.js, install \`@types/node\` (tested with version 24) and add \`--types node\` to the command.

This reference uses pi ${version}. If you supply an Anthropic client to \`koa.models.stream\` or \`koa.models.complete\`, the file checks its public fields and that its methods are callable. It checks the response method that pi uses, but not the private identity of the SDK class or the full signatures of its methods and services.

## The koa:extension module

Import the names below from \`koa:extension\`. This includes the exports of pi-durable, with koa’s own \`defineTool\` and \`EntryQuery\`. Only the names in the headings are exports. The download also defines the types that the signatures use.

\`\`\`ts
import { extension } from 'koa:extension';

export default extension(koa => ({
  commands: [{
    name: 'where',
    description: 'Show the working directory',
    async run() { koa.ui.notify(koa.cwd); },
  }],
}));
\`\`\`

${[...groups.map(([title]) => title), 'Test an extension'].map(title => `- [${title}](#${title.toLowerCase().replaceAll(' ', '-')})`).join('\n')}`];
  const remaining = new Set(reference);
  const anchors = new Set();
  for (const [title, pattern, intro] of [...groups, ['Test an extension', /./,
    'Import these names from `koa:extension/test`. `openTest` uses a scripted model and a session in memory. Give `replies` and `dialogs` in order. Use `call` for a model reply that calls a tool, or `run` to test a tool without the model. Call `close` when the test ends.']]) {
    const test = title === 'Test an extension';
    const items = [...remaining].filter(item => item.test === test && pattern.test(item.name));
    assert(items.length, title);
    items.sort((a, b) => Number(b.value) - Number(a.value) || a.name.localeCompare(b.name, 'en'));
    sections.push(`${test ? '##' : '###'} ${title}`);
    if (intro) sections.push(intro);
    sections.push(items.map(({ name }) => {
      const slug = name.toLowerCase();
      const anchor = anchors.has(slug) ? `${slug}-1` : slug;
      anchors.add(slug);
      return `[\`${name}\`](#${anchor})`;
    }).join(' · '));
    for (const item of items) {
      remaining.delete(item);
      sections.push(`#### ${item.name}`);
      if (item.name === 'Koa') sections.push('`parent` is the ID of the agent that started this subagent. For a root agent it is `undefined`. `signal` aborts when the agent starts to close.\n\n`append` without text returns the entry number. With text, it queues a message for the next model step. `compact` rejects while the agent works.');
      if (item.name === 'EntryQuery') sections.push('`stored` returns extension entries and compactions, oldest first. Use `after` for entries after a number, or `ids` to request specific entries.');
      if (item.name === 'Test') sections.push('`requests` contains the inputs to the model. `section` reads the last request. `reopen` and `fork` close this test and return a new one.');
      const helpers = related[item.name]?.map(name => {
        assert(item.helpers.has(name), name);
        return item.helpers.get(name);
      }).join('\n');
      for (const code of [item.text, helpers].filter(Boolean)) {
        if (code === helpers) sections.push('Related types (not exported):');
        const formatted = await format(code.replace(/^ +(?:private |#private).*\n/gm, '').replace(/^(const|function|class) /gm, 'declare $1 '), { parser: 'typescript', singleQuote: true, printWidth: 76 });
        sections.push(`\`\`\`ts\n${formatted}\`\`\``);
      }
    }
  }
  assert.equal(remaining.size, 0);
  sections.push(`## Notices\n\n\`\`\`text\n${notices}\n\`\`\``);
  return `${sections.join('\n\n')}\n`;
}
