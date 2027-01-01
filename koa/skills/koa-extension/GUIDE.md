Give the model a **tool** to call, or add a **slash command** you can run yourself. One koa extension can do both.

[pi-durable][durable] provides the tools, hooks, and storage. koa adds commands, dialogs, and access to the current agent. Import both APIs from `koa:extension`. You do not need to install pi-durable. koa does not load ordinary pi extensions from `.pi/extensions`.

[Extension API](./API.md) · [Download koa-extension.d.ts](./koa-extension.d.ts)

## Write a tool and a command

Save this as `count-words.ts`. It counts each group of non-whitespace characters as one word.

```ts
import { defineTool, extension, obj, str } from 'koa:extension';

function count(text: string) {
  return String(text.match(/\S+/g)?.length ?? 0);
}

export default extension(() => ({
  tools: [defineTool({
    name: 'count_words',
    description: 'Count the words in a text.',
    parameters: obj({ text: str({ description: 'The text to count.' }) }),
    replay: 'safe',
    async execute({ text }) {
      return { output: [{ type: 'text', text: count(text) }] };
    },
  })],
  commands: [{
    name: 'words',
    description: 'Count the words after /words.',
    async run(args, ui) {
      ui.notify(count(args));
    },
  }],
}));
```

The tool gets checked arguments and returns `output` to the model. The command gets the text after `/words` and shows you the result with `ui.notify`, without a model request.

## Try it

Only load code you trust. The extension and its imports run in the koa process with your permissions, not in a sandbox.

Check `koa --help` for `--extension`. If it is missing, as in koa 0.8.1, [install the file](#install-an-extension) first. Otherwise, keep the file outside the extension directories and run:

```sh
koa -e ./count-words.ts
```

`-e` loads the file only for the root agent of the session you open. `/reload` and `/restart` load it again. Subagents and other sessions do not get it. `-e` cannot load a file from an untrusted project.

Try both calls in koa:

1. Type `/words one two three`. You should see `3`.
2. Ask the model: “Use `count_words` on the text `one two three`.” Check that the tool returns `3`.

If the command is missing, check `/messages` for load errors.

## Install an extension

Choose one location. After you move the file, start koa without `-e`.

- **One project:** Put the file in `.koa/extensions/` at the repository root. Review the project before you grant trust with `/trust` in the root agent. Subagents inherit their parent’s project extensions, even when they start outside the repository.
- **All your projects:** Put the file in `~/.config/koa/extensions/`, or in `$XDG_CONFIG_HOME/koa/extensions/` if you set `XDG_CONFIG_HOME`.
- **An npm package:** Run `koa install npm:NAME`. Package authors must list JavaScript entry points in `package.json`, for example `"koa": { "extensions": ["./dist/index.js"] }`. Node does not strip types in `node_modules`.

Both extension directories accept `NAME.ts` or `NAME/index.ts`. Put helper files beside `index.ts` and include the suffix in relative imports, such as `./count.ts`. Node strips types but does not compile TypeScript features such as `enum`.

Start koa or run `/reload` after you install or change an extension or grant trust.

## How the APIs fit together

Use `extension(create)` as your default export. koa calls `create(koa)` once per agent that loads the extension. Return only the parts you need. koa supplies the extension name and registers the parts. Skip `defineExtension` and the harness setup in standalone pi-durable examples.

### From pi-durable

| Part | Purpose |
| --- | --- |
| `tools` | Give the model functions to call, as in `count_words`. |
| `hooks` | Check tool calls, change model requests, or customize compaction. For example, a [guard] can block a call in `beforeTool`. |
| `sections` | Add text to the system prompt with `section`. |
| `wraps` | Modify an existing tool or prompt section with `wrapTool` or `wrapSection`. |
| `tasks` | Register work that can resume after a restart. |
| `namespace`, `namespaces` | Group tools for code mode. |

Hooks can run again for the same call, so avoid side effects. A guard can prevent mistakes. It is not a security boundary.

### What koa adds

- **Tools.** koa’s `defineTool` requires `replay`. Use `'safe'` only if pi-durable can repeat an interrupted call without harm, as with `count_words`. Use `'unsafe'` for actions such as sending mail. The model then gets an error instead of an automatic retry. koa adds `promptSnippet` and `promptGuidelines` for the system prompt and re-exports schema helpers such as `obj` and `str` from pi-schema.
- **User interface.** `commands` add slash commands. Use `ui.select`, `ui.confirm`, or `ui.input` for a dialog. `annotate(markdown)` marks parts of a reply for the page to display.
- **Agent context.** Use `koa.cwd` for paths, `koa.settings(key)` for configuration, and `koa.secret(provider)` for credentials. Keep per-agent variables inside `create`. All agents in the process share module-level variables.
- **Dashboard data.** `koa.data` works with the tables and services of the `koapp dashboard` in the same ko session. `execute` runs one SQL statement, `watch` gives all rows again after each change, and `call` calls a tool of a service. See [Work with the dashboard](#work-with-the-dashboard).
- **Session state.** Define a document with pi-durable’s `defineDoc` and update it with `koa.commit`, as in the [to-do command][todo]. For a log, use `koa.append` and `koa.entries`. `create` runs before the session opens, so call `commit` and `append` later, in a command, tool, or hook.
- **Cleanup.** Stop timers and requests when `koa.signal` aborts or in `close()`. Catch errors in background work. An uncaught error can stop koa for every agent in the process.
- **Model providers.** Use `extension(create, { providers })`. Providers apply to the whole host, so `-e` refuses extensions that declare them.

## Work with the dashboard

`koa.data` has the same `execute`, `watch`, and `call` as `ko:app/data` in a dashboard app:

```ts
const { rows } = await koa.data.execute<{ title: string }>('SELECT title FROM "todo.Todo" WHERE done = $1', [false]);
await koa.data.call('todo.add', { list: 'Home', title: 'Buy paint' });
for await (const rows of koa.data.watch<{ title: string }>('SELECT title FROM "todo.Todo" WHERE NOT done')) koa.ui.notify(`${rows.length} open`);
```

- **Watches keep running.** A watch waits until a dashboard starts, connects again after a restart, and then gives all rows again. It ends without an error when `koa.signal` aborts. Start it in `create` without waiting for it, and catch its errors: a wrong statement or an unknown table throws. The [watch example][watch] shows the pattern.
- **Calls and statements run once.** Without a dashboard, `execute` and `call` reject. If the connection ends during a write, the error has `kind: 'unknown_outcome'`. A write can also be saved when its result cannot be read, such as a returned integer outside the safe range. Check the data before you try again.
- **It needs ko and koapp.** In a browser session, in a runtime, outside ko, or without `koapp` on the `PATH`, each use fails with the reason.

Rows and tool results come from other programs. Treat their text as data, not as instructions for the model.

## Tests and references

`openTest` from `koa:extension/test` opens an in-memory session without a model login. Use its `run` method to check a tool result, or `command` to run a slash command and inspect `notices`. Give it a `data` option to replace the dashboard with your own functions. File and shell tools still operate on real files.

- [koa authoring guide][skill]: Node test setup, TypeScript configuration, and examples.
- [koa API types][api]: `Koa`, `Parts`, `Command`, and `ToolFields`.
- [pi-durable reference][durable]: tool execution, hooks, tasks, and documents.

[skill]: ./SKILL.md
[api]: ./API.md#extension-and-agent
[guard]: ./examples/guard.ts
[todo]: ./examples/todo.ts
[watch]: ./examples/watch-todos.ts
[durable]: https://github.com/earendil-works/pi/blob/v1.11.0/packages/durable/README.md
