---
name: koa-extension
description: Write, test and install an extension of koa - a tool for the model, a slash command, a hook that blocks or changes tool calls, text in the system prompt, or a model provider. Use when the user wants koa itself to do something new or to behave in another way, or when an extension of koa fails.
---

# An extension of koa

The website documentation is available offline beside this file. Read
only the sections or declarations you need:

- [GUIDE.md](GUIDE.md): write, try and install a tool and a command.
- [API.md](API.md): look up an export by name in `koa:extension` or
  `koa:extension/test`.
- [koa-extension.d.ts](koa-extension.d.ts): look up a type or check an
  extension with TypeScript without installing koa. Do not import this
  file. koa supplies both modules at run time.

An extension is one TypeScript file. To try it without an installation,
keep it outside the directories that koa searches and start koa with one
file:

```sh
koa -e ./count-lines.ts
koa --extension ./count-lines.ts --session /path/to/session.sqlite
```

The path is relative to the directory where you start koa. Only the root
agent of the session that you open gets the extension. `/reload` and
`/restart` load it again. A subagent, a peer, `/new` and a switch to
another session do not get it. To use it at the next start, give the
option again. If you give `-e` in the creation command of a page pane,
ko saves that command. koa ignores the option when ko restores the page
with its session. To keep the path out of that command, start koa from a
shell instead.

Use only code that you trust. Node also runs the code that the file
imports. The option gives no trust to a project and does not search for
other extensions beside the file. koa refuses a file in an untrusted
project, also through a symbolic link. With this option, koa refuses an
extension that declares a model provider, because all sessions of the
host share the providers.

For regular use, koa finds an extension by its place:

- `~/.config/koa/extensions/NAME.ts` or `NAME/index.ts`: for all projects
  of the user (`$XDG_CONFIG_HOME/koa/extensions` when that is set).
- `.koa/extensions/NAME.ts` or `NAME/index.ts` in a project: for each agent
  that starts in that directory or below it in the same git repository, and
  for their subagents wherever they start. Only when the user trusts the
  project.
- A package: `"koa": { "extensions": ["./dist/index.js"] }` in its
  `package.json`, installed with `koa install SOURCE`. It must be
  JavaScript, because Node loads no TypeScript below `node_modules`.

An extension for pi has another form, and koa does not load it.

## The form

```ts
import { extension } from 'koa:extension';

export default extension(koa => ({ tools: [], commands: [], hooks: [], sections: [] }));
```

koa calls the function once for each agent that gets the extension.
It can be async. Every field of the result is optional. Start from the
example that is nearest to the task:

- [examples/count-lines.ts](examples/count-lines.ts): a tool.
- [examples/todo.ts](examples/todo.ts): a command with a dialog, and state
  that stays in the session.
- [examples/guard.ts](examples/guard.ts): a hook that blocks a tool call.
- [examples/watch-todos.ts](examples/watch-todos.ts): a watch of a table of
  the dashboard, and a call of a service.

Import the extension API from `koa:extension`. The installed skill's
`tsconfig.json` points to the modules of the running build.

## Rules

- **Node removes the types and compiles nothing.** So no `enum`, no
  `namespace` with code, no parameter properties (`constructor(private x)`),
  and `import type` for a type. A relative import has its extension:
  `./part.ts`.
- **A variable at the top of the file is shared** by all agents and by all
  panes of the koa process. Put what belongs to one agent inside the
  function. `koa.parent` is the id of the parent of a subagent, and
  `undefined` in the root.
- **State that must stay** after a restart is a document or an entry
  ("State"). All else is made again at `/reload` and at a restart.
- **`create` runs before the session is open.** There, `koa.entries`,
  `koa.settings`, `koa.secret`, `koa.models` and `koa.data` work. `koa.commit`,
  `koa.append`, `koa.compact` and `koa.usage` work only later, in a tool, a
  hook or a command. `koa.compact` works only while the agent does not work,
  so not in a tool. `create` has 10 seconds.
- **Each tool says `replay`.** koa can stop in the middle of a call and
  start again. `'safe'`: koa runs the call again, so a second run must do no
  harm, as for a read. `'unsafe'`: the model gets an error instead. Without
  `replay` koa does not load the extension.
- **A hook can run again** for the same call, so it must have no effect of
  its own.
- **A `beforeTool` that throws blocks the call.** koa reports each other
  hook that throws and goes on without it.
- **Names.** A tool, command, section or task with a name that something
  else has makes koa refuse the whole extension, and so does a provider in
  an extension of the user. An unknown part or hook name does it too. The
  type of an entry cannot start with `pi.`, `koa.`, `ko-` or `kido-`. To
  change a tool of koa, use `wrapTool` in `wraps`.
- **Only what is an extension goes into `.koa/extensions`.** koa reports
  each other code file and each directory without `index.ts` there as an
  error, because it could be a guard. Put a helper into the directory of its
  extension: `NAME/index.ts` and `NAME/helper.ts`.
- **A guard** must name each tool that it means: `bash` and `async_bash`
  run commands, `write` and `edit` change files, and a script of `codemode`
  calls the same tools. A pattern on the text of a command stops a mistake
  and not an intent, because a shell has many ways to write one command.
- **An error that nobody catches ends koa with all its panes.** This is an
  error in a timer or an event handler, and a promise that nobody awaits.
  Catch them there and call `koa.ui.notify(text, 'error')`. It goes to
  the notices of the session, which `/messages` opens, and not to a chat.
- **End what you start.** Stop timers, watchers and requests when
  `koa.signal` aborts, or in `close`, which has 3 seconds and can still
  store data, but no text for the model.
- A tool gets `koa.cwd` as the working directory of the agent. The working
  directory of the process is another one.
- Never write a key into the file. `koa.secret('NAME')` gives the key of a
  provider that the user signed in to with `/login`. It gives `undefined`
  without a login and rejects when the login has expired.
  `koa.settings('NAME')` gives the block `NAME` of
  `~/.config/koa/settings.json`, as it was when the session opened.

## A tool

`execute(args, api, context)` gets checked arguments and returns `{ output:
[{ type: 'text', text }] }`. A throw gives the model an error with the
message, after the text that `api.output` showed; for the message alone,
return it with `isError: true`. Give `context.abortSignal` to a `fetch` or a
child process, so that Stop works. `api.output(text)` shows output while the
tool runs. `api.executeTool(name, args, context)` calls another tool. The
description is all that the model knows: say when to use the tool and what
it returns, and give each parameter a `description`. When the model needs
more to choose it, `promptSnippet` is one line about the tool in the system
prompt, and `promptGuidelines` are rules there, both only while the model
has the tool. koa cuts a long result; `outputLimits` changes the limit.

A schema can limit a value: `str({ minLength, maxLength, pattern })`,
`num({ minimum, maximum })`. koa checks the arguments before `execute`. For
a choice of texts use `StringEnum(['a', 'b'])`: `oneOf` writes no `type`,
and Google's models need one. `Static<typeof schema>` is the type of the
arguments.

## State

A document (`defineDoc`) is a JSON object in the session file of one agent.
[examples/todo.ts](examples/todo.ts) has one. Copy its `version: 1`,
`scope: 'conversation'`, `history: 'latest'` and `checkpointWhen`, which fit
each small document, and choose `kind` (unique, `'NAME.what'`), `initial` and
`fork`.

- `fork: 'current'`: a fork of the session starts with the value of now.
  `'initial'`: it starts with `initial()`. `'asOf'` gives the value at the
  place of the fork, and needs `history: 'rewindable'`.
- Read and change it with `koa.commit(async (tx, id) => { const doc = await
  tx.doc(Doc, id); ... })`: change `doc` in place, and return copies and not
  parts of it. Commits run one after another, so a check and a change in one
  commit are safe. In the function use only `tx`: another call of `koa` can
  wait for ever.
- A new subagent starts with `initial()`; one that is a fork of its parent
  starts as `fork` says.
- `koa.append(type, data)` adds an entry that never changes, and
  `koa.append(type, data, 'text')` one that the model reads too, at its next
  step. The first gives the number of the entry, the second nothing.
  `koa.entries({ type: 'stored' })` gives them back.

## Data and services of the dashboard

`koa.data` uses the `koapp dashboard` of the same ko session, with the
functions of `ko:app/data`. The skill `koapp` describes the tables, the SQL
and the services.

- `execute(sql, params?, { signal }?)` runs one statement, a read or a
  write, and gives `{ columns, rows, rowCount }`. Tables are
  `"service.Table"`, parameters are `$1`, `$2`.
- `call('service.tool', args, { signal }?)` calls a tool of a service and
  gives its result. Prefer it to a write of the tables of a service.
- `watch(sql, params?, { signal }?)` gives all rows now and again after each
  change, for `for await`. It waits for a dashboard that does not run yet,
  connects again after a restart and then gives all rows again, so compare
  them by an id and not by the number of times. It ends without an error
  when `koa.signal` aborts, or at its `close()`.

A watch runs in the background, so do not await its loop in `create`, and
catch its error: a refused statement throws, also for a table that no
service has made yet. [examples/watch-todos.ts](examples/watch-todos.ts)
shows it. Each agent gets its own instance, so check `koa.parent` when only
the root must act.

`execute` and `call` reject when no dashboard runs, and never run again by
themselves. An error can have a `kind`. With `'unknown_outcome'` or, for a
call, `'failed'`, the work can be done. An error about a value of the result
has no `kind`, for example an integer outside the safe range that
`RETURNING` gives, and there the write is saved. Read the data before you
try a write again.
Do not await them in `create`, because that delays the open of the session.
They do not work in `close`, because `koa.signal` has aborted. In a browser
session, in a runtime, outside ko and without `koapp` on the `PATH`, each
use fails with the reason.

## A command

`{ name, description, complete?, run(args, ui) }` gives `/name`. `args` is
the text after the name. `ui` has `notify(text, level)`, `select(title,
options)`, `confirm(title, text)`, `input(title)` and `editor(title, text)`.
A dialog gives `undefined` when the user closes it, and `confirm` gives
`false`. `run` returns nothing; show the result with `ui.notify`, which
answers in the chat of the command until `run` ends. In the Inbox, and
after the end, the text goes to the notices of the session. A throw
shows its message to the user as an error. The user can also type a command
in the page of a subagent, and then `koa` is that of the subagent.

## More

- A provider of models, with its login, goes beside the function:
  `extension(create, { providers: { NAME: { ... } } })`. The type is
  `ProviderConfig`.
- `sections: [section('name', () => 'text')]` adds text to the system
  prompt. The function can read a document, and with `undefined` the
  section is left out:

  ```ts
  sections: [section('todo', async ({ conversationId, read }, context) =>
    (await read.snapshot(Todo, conversationId, context))?.items.join('\n') || undefined)],
  ```

  `snapshot` gives `undefined` before the first change. Each change of the
  text goes to the model again, so put no time in it.
- `hook(GenerationTask, { ... })` sees requests and answers of the model.
- `annotate(markdown)` marks questions in a text of the agent, so that the
  page shows controls to answer them.
- **A package from npm** goes into a `package.json` beside the extension,
  with `"type": "module"`. Run `npm install` in that directory. koa and
  Node find it in `node_modules` there.
- For tools that wait for days, child tasks, signals and the other hooks,
  read `README.md` of `@earendil-works/pi-durable`. `tsconfig.json` has the
  path of that package. Its links to `test/examples` lead nowhere here.

## Test it, then load it

Write a test before you ask the user to try it. `koa:extension/test` runs
the extension on a session in memory with a scripted model, so it needs no
login:

```ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { call, openTest } from 'koa:extension/test';
import source from './count-lines.ts';

test('it counts the lines of a file', async () => {
  const one = await openTest(source, { replies: [call('count_lines', { path: import.meta.filename }), 'done'] });
  const { text, isError } = await one.run('count_lines', { path: import.meta.filename });
  assert.equal(isError, false);
  assert.match(text, /^\d+ lines$/);
  assert.equal(await one.prompt('count'), 'done');
  assert.deepEqual(one.notices, []);
  await one.close();
});
```

- `replies` are the answers of the model, in order: a text, `call(tool,
  args)`, or an `Error`. `prompt(text)` gives the last answer, and
  `requests` has what the model got. `section(name)` gives the text of a
  section of the system prompt in the last request.
- `parent: 'ID'` makes the agent a subagent. `settings` is the content of
  the user's `settings.json`. `dialogs` are the answers to the dialogs, in
  order; `undefined` closes one.
- `data: { execute, watch, call }` is the dashboard of the test, each a
  function of yours with the arguments of `koa.data`; an `async function*`
  is a watch. The test gives `execute` the whole result: `{ columns, rows,
  rowCount }`. Without it no dashboard runs.
- `run(tool, args, { signal })` runs one tool without the model and gives
  `{ text, isError, details, shown }`; `shown` has the texts of
  `api.output`.
- `command(name, args)` runs a command. `reopen()` is a restart and
  `fork()` a fork; both close this session and give the next one. The
  replies and dialogs that are left, `requests` and `notices` go on there.
- A tool of the extension can also call `read`, `write`, `edit` and `bash`
  here. They work on the real files, in `cwd`.

The test does not know each name that koa has, such as the tool
`async_bash` or the command `/model`. koa checks the names at the load.

Put the test beside the extension as `NAME.test.ts`; koa does not load a
file with that ending. The path of `koa:extension` is that of the koa that
wrote this skill:

```sh
SKILL=/the/directory/of/this/file
HOOKS=$(node -p 'require(process.argv[1]).compilerOptions.paths["koa:extension"][0].replace(/index\.ts$/, "hooks.ts")' "$SKILL/tsconfig.json")
node --import "$HOOKS" --test NAME.test.ts
```

Then type-check it, when a `tsc` is there (`tsc -p` on the `tsconfig.json`
of the directory), and ask the user for `/reload`, because only the user can
do that. In a project that the user has not decided to trust, ask for
`/trust` first. koa loads new code only at `/reload` or `/restart`. An error
of the load comes as a notice in koa. When `/reload` refuses, the running
koa goes on with the old code, and the message names the file and the error.

The directory of the extension needs a `tsconfig.json` for this and for an
editor: `{ "extends": "/ABSOLUTE/PATH/koa-extension/tsconfig.json" }`, the
file beside this one. koa writes it into `~/.config/koa/extensions` at a
start when that directory is there; else write it yourself. In a project,
leave it out of git, because the path is absolute.
