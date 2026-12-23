# koa: native extensions

Status: approved (2026-12-23). Section 1 and unit A (sections 2 to 4 and 8)
are built, and so are unit C1 (section 6), unit B (the
bridge of section 5, and section 7) and unit C2 (the memory of section 5);
`docs/design-koa.md` has them. It
builds on `plans/koa-config-dirs.md`, in its approved version (`Dirs`,
CONFIG, STATE, `koa-durable install`). "(user)" marks the user's own
decisions. `[V]` marks what a run in `/tmp` showed. All other facts come
from the code.

- New extensions are native extensions of pi-durable (user).
- The memory (pi-observational-memory) is part of koa's build. Nobody
  installs it (user).
- pi-claude-bridge stays a package that the user installs and updates,
  with the Claude Code binary of its SDK (user). It is the one pi
  extension that koa still loads at the end.
- Other pi extensions do not have to keep working (user). There is no time
  with both forms, and the adapter goes without a wait.

## 1. The bundled memory

This is the first unit. It does not need the new form: the memory loads
through its `"koa"` entry, as today.

**Dependency.** `koa/package.json` pins `pi-observational-memory` as
`git+https://github.com/andreypopp/pi-observational-memory.git#45ef77e9b38fcbd46243a2641d3456f5b83b0e94`,
the head of the public branch `durable`. No npm release has the koa
entry.

`npm ci` installs it with an empty npm cache, no git configuration, no
credentials and SSH blocked `[V]` (npm 11.21.3), so CI needs no secret.
The lockfile says `git+ssh://`, but npm gets it over https. `dist/` is
in git and the package has no `prepare` script, so no build step runs.
Its peer versions of pi are `*` and resolve to koa's own 1.11.0: the
tree has one copy of each pi package `[V]`. npm does not check the
integrity hash of a git dependency; the commit hash does that job.

The package is MIT, by elpapi42. `koa/scripts/packages.ts` keeps its
`LICENSE`, and `kept` gets `pi-observational-memory/dist`. From the
pruned tree it loads with `recall` and its four commands `[V]`. It adds
about 1 MB to the 85 MB of `node_modules`. The release ships nothing of
the bridge or of Anthropic's SDK.

**Two copies are impossible.** `loadSources` in `koa/koa-extensions.ts`
adds the path of koa's own copy itself. It skips each other source whose
`package.json` has that name, in each form: npm, git, a path. One notice
names the source and says `koa-durable remove SOURCE`. To test a local
memory, install it into `koa/node_modules` with
`npm install --no-save PATH` and run koa from source.

**Off switch** in CONFIG`/settings.json`, beside `koa.topics`:
`koa.memory: false`. Durable then makes the summary, as today. The
memory keeps its own key `observational-memory`.

**Rejected by the user: a bundled bridge that runs the `claude` of
`PATH`.** It worked on 2.1.355, but only with one more flag. That finding
stays useful if somebody sets `pathToClaudeCodeExecutable`, or when the
bridge's SDK moves up from 2.1.321:

- Claude Code 2.1.355 tells the model "You have no tools that can run
  commands" in a turn that resumes from a prompt in the transcript, as
  after a reload at a tool call. The model believed it in 4 of 4 runs.
  There is no error. 2.1.321 does not do this `[V]`.
- The cure is the flag `--mcp-config
  '{"mcpServers":{"custom-tools":{"type":"sdk","name":"custom-tools"}}}'`
  beside the bridge's `--await-initialize`: 0 of 22 transcripts had the
  line `[V]`. Without `--await-initialize` it was not tested.
- With `pathToClaudeCodeExecutable` the bridge takes its other prompt
  path, where Claude Code can add "No response requested." (its issue
  274).

## 2. The form

An extension is a TypeScript file. Its default export is
`extension(create, { providers })`. koa calls `create(koa)` once for each
agent. It returns durable's own parts, with no name. All three examples
passed `tsc` and ran on durable with a faux provider `[V]`.

A tool:

```ts
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { defineTool, extension, obj, str } from 'koa:extension';

export default extension(koa => ({
  tools: [defineTool({
    name: 'count_lines',
    description: 'Count the lines of a text file.',
    parameters: obj({ path: str({ description: 'Relative to the working directory.' }) }),
    replay: 'safe',
    async execute({ path }) {
      const text = await readFile(resolve(koa.cwd, path), 'utf8');
      return { output: [{ type: 'text', text: `${text.split('\n').length} lines` }] };
    },
  })],
}));
```

A command with a dialog and its own state:

```ts
import { defineDoc, extension } from 'koa:extension';

const Todo = defineDoc<{ items: string[] }>({
  kind: 'todo.items', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ items: [] }), checkpointWhen: () => true,
});

export default extension(koa => ({
  commands: [{
    name: 'todo',
    description: 'Add a task, or choose one that is done',
    async run(args, ui) {
      if (args) return koa.commit(async (tx, id) => { (await tx.doc(Todo, id)).items.push(args); });
      const items = await koa.commit(async (tx, id) => [...(await tx.doc(Todo, id)).items]);
      const done = items.length ? await ui.select('Which task is done?', items) : undefined;
      if (done === undefined) return;
      await koa.commit(async (tx, id) => {
        const list = (await tx.doc(Todo, id)).items, at = list.indexOf(done);
        if (at >= 0) list.splice(at, 1);
      });
    },
  }],
}));
```

The guard of this repository:

```ts
import { extension, hook, ToolTask } from 'koa:extension';
import { refusal } from '../../.pi/extensions/no-git-writes/policy.ts';

export default extension(koa => ({
  hooks: [hook(ToolTask, {
    beforeTool({ name, arguments: input }) {
      const block = refusal(name, input, koa.parent);
      return block === undefined ? undefined : { block };
    },
  })],
}));
```

**The type**, in a new `koa/extension.ts`. It replaces `Memory` and
`MemoryHost` in `koa/koa-contract.ts`.

```ts
export * from '@earendil-works/pi-durable';   // but defineTool is the one below
export { arr, bool, num, obj, oneOf, opt, str } from '@earendil-works/pi-schema';

export type Koa = {
  readonly id: string; readonly parent: string | undefined; readonly cwd: string;
  readonly signal: AbortSignal;                 // ends when the agent closes
  readonly ui: Ui;                              // notify, select, confirm, input, editor, setEditorText
  readonly models: Models; readonly model: Model<Api> | undefined; readonly working: boolean;
  settings(key: string): JsonValue | undefined; // a block of the user's settings.json
  secret(provider: string): Promise<string | undefined>;
  entries(query: { type: 'stored' } | { type: 'after'; entry: number } | { type: 'ids'; ids: readonly number[] }): Promise<SessionEntry[]>;
  commit<T>(change: (tx: Tx, conversation: ConversationId) => T | Promise<T>): Promise<T>;
  append(type: string, data: JsonValue, model?: string | (TextContent | ImageContent)[]): Promise<number>;
  compact(instructions?: string): Promise<void>;
  usage(): Promise<{ tokens: number | null; window: number }>;
};
type Decided = { replay: 'safe' | 'unsafe' };
export const defineTool = <P extends object, D extends JsonValue = JsonValue, C extends JsonValue = JsonValue>(
  tool: ToolRegistration<P, D, C> & Decided) => tool;
export type Parts = Omit<Extension, 'name' | 'tools'> & {
  tools?: readonly (ToolRegistration<any, any, any> & Decided)[];
  commands?: readonly Command[];                // name, description, complete?, run(args, ui)
  annotate?(markdown: string): Promise<JsonValue[]>;   // docs/reply-annotations.md
  close?(): Promise<void>;
};
export type KoaExtension = {
  readonly create: (koa: Koa) => Parts | Promise<Parts>;
  readonly providers: Readonly<Record<string, ProviderConfig>>;   // pi's type, with its login
};
```

- **The parts are durable's**, so its README is the documentation. koa
  adds only what durable does not have: commands, dialogs, providers,
  annotations.
- **Providers are outside `create`**, because one model runtime serves
  all agents of a host.
- **Not in the first version:** MCP servers (`mcp.json` has them), key
  bindings, widgets, a change of session.
- *Rejected:* pass durable as an argument, as `MemoryHost` does. Types
  then need a second import, and definitions cannot be outside the
  function.

**The import name is `koa:extension`**, as `ko:app` is
(`docs/design-node-app.md`). koa resolves it with `module.registerHooks` to
its own file, so an extension and koa have the same `ToolTask`, also from
another directory `[V]`. It resolves `@earendil-works/*` from each file
outside koa's tree to koa's own copy, so an extension or a package of it
never brings a second one. *Rejected:* a refusal of such an import, because
a package can be linked or come from git, so its place does not tell who
wrote it; `koa`, a package on npm; and `@earendil-works/pi-durable`, which
can resolve to a second copy.

**Node loads the TypeScript itself**, with no jiti. So there are no
enums and no parameter properties, and `tsconfig` has
`erasableSyntaxOnly`. Node refuses TypeScript below `node_modules`
`[V]`, so an installed package must ship JavaScript.

**Types in the editor.** The install keeps the `.d.ts` files of
pi-durable, chord, pi-ai, pi-schema and pi-coding-agent (3.1 MB) and
adds `@types/node` (2.6 MB). koa writes
CONFIG`/extensions/tsconfig.json` when it is not there, with `paths`
through the stable link `share/koa-durable`.

## 3. Lifetime, state and failure

| What | Lives as long as |
| --- | --- |
| The module and its top-level variables | the host: shared by all panes of it |
| What `create` makes | one open of one agent; each subagent has its own |
| `koa.signal`, `close` | the same; `close` has 3 s and can still write |
| A document (`defineDoc`) or an entry (`append`) | the session file |

- **Before the session is open,** `create` can call `entries`,
  `settings`, `secret` and `models`. `commit`, `append`, `compact` and
  `usage` reject with a message. There is no start part.
- **Restart and `/reload`:** the documents stay. All else is made again
  in a new process, because Node cannot unload a module. `reloadId` sees
  a changed file, as today.
- **Fork:** the `fork` field of the document decides: `initial`,
  `current` or `asOf`.
- **Replay.** `defineTool` does not compile without `replay` `[V]`, and
  koa refuses such a tool at the load too, because nobody has to run
  `tsc`. `safe` says that a second run does no harm. An `unsafe` tool
  that was cut gives the model an error. `beforeTool` runs again after a
  wake, so it must have no effect of its own, or use `api.memo`.
- **Names.** koa makes the name of the extension: `file:NAME`,
  `project:NAME` or `package:NAME`. Durable replaces an equal name
  silently. So koa refuses the whole extension that has a tool,
  command, section, task or provider with a name that exists, and gives a
  notice. The first of this order keeps the name: koa and MCP, the
  memory, the project, the packages, CONFIG. So an extension of the user
  cannot turn off a guard of a project. The order of the install, which
  counts for hooks and wraps, is a separate thing. To change a tool of
  koa, use durable's `wrapTool`.
- **Errors.** A failed import or `create` gives a notice, and the others
  load. A command or `close` that throws gives a notice. A `beforeTool`
  that throws blocks the call, so a guard fails closed. Durable reports
  and skips each other hook that throws.
- **No isolation of the process.** An error in a timer or a promise that
  nobody awaits ends the host with all its panes. The skill says so.
- **A guard that does not load does not guard.** The notice for a
  project extension is therefore an error, in each agent.

## 4. Where koa finds them

1. CONFIG`/extensions/*.ts` and `*/index.ts`.
2. The packages of `settings.json`, by `"koa": { "extensions": [...] }`
   in their `package.json`. `koa-durable install` puts them there.
3. `.koa/extensions/` of a trusted project, in the same two forms: each
   one from the directory of the agent up to the top of its git worktree
   (the first directory with a `.git` entry). Without one, only the
   directory of the agent counts. The outermost comes first in the order of
   names, and each has its own trust. *Rejected:* only the nearest one,
   because an empty nested directory would hide the guard of the
   repository.
4. For a subagent also the project extensions of its parent, wherever it
   starts, so that a child in `/tmp` cannot commit with `git -C` (decided by
   `ko`). The parent's trust covers them. The same file loads once
   for one agent, and in another worktree of the same repository the
   child's own copy counts.

These guards stop mistakes and are not a sandbox: an agent can write a
file or make a `.git` entry.

The project directory is `.koa/` and not `.pi/`, because pi loads each
file in `.pi/extensions` and would fail on `koa:extension`. Decision 10
of `plans/koa-config-dirs.md` stays for all else in `.pi/`: its reason, a
patch of pi, does not apply, because koa finds these files itself.

**Trust.** pi's `hasTrustRequiringProjectResources` does not know
`.koa/`. A project that has only `.koa/extensions` would count as one
that needs no trust. `resolveTrust` (`koa/koa-context.ts:8`) must
therefore need a stored decision when `.koa/extensions` exists. The
warning of decision 11 names `/trust`.

**`/trust`** (user) is a command of the page, as `/login` is. It shows the
outermost directory that needs a decision and what a trust lets load
(`.koa/extensions`, and the `.pi` extensions, settings and MCP servers), and
asks. It writes the answer to koa's own `trust.json` through pi's store, and
the notice then names `/reload`. Only the user can run it: no tool of an
agent and no subagent. *Rejected:* a command in the terminal; pi's own
`/trust`, because koa must not need pi.

**The guard of this repository.** `.pi/extensions/no-git-writes` stays
for pi and today's koa. A new `.koa/extensions/no-git-writes.ts` (the
example above) uses the same `policy.ts`. Until the adapter goes,
koa-durable loads both, and a double refusal does no harm, so the guard
has no gap. When koa-durable replaces koa, the pi entry stays only if the
user still runs pi here.

## 5. The bridge without the adapter

**Recommendation: a small host for this one package.** Native extensions
are the rule for all others. `koa/koa-bridge.ts` (about 150 lines) loads
the source whose `package.json` has the name `pi-claude-bridge`, in each
form that `koa-durable install` takes. It has what version 0.13.4 uses:

- `on`: `session_start`, `session_before_compact`,
  `session_before_tree`, `session_compact`, `session_tree`,
  `agent_start`, `session_shutdown`, `tool_call`. koa sends no tree
  events. `tool_call` only sets a timeout for `bash`.
- `registerProvider` with `streamSimple`, and `getAllTools`.
- `ctx`: `cwd`, `hasUI`, `model`, `modelRegistry.getProvider`,
  `sessionManager.getSessionId` (the provider's session id) and
  `ui.notify`.
- One signal for each run, as today.

**Any version can come,** because the user updates it. So an unknown
member does not throw and the models stay. koa gives one notice:
"pi-claude-bridge VERSION uses NAME, which koa does not support". An
unknown member of `pi` is a function that does nothing, because a call of
`undefined` would throw in the load. An unknown member of `ctx` is
`undefined`, as with today's `guarded`. The handler of an unknown event
never runs. A load that fails gives an error notice with the version.

**Tested version:** the one that `koa/scripts/durable-check.ts` ran with,
now 0.13.4. The docs name it, and koa does not warn about another. koa's
own tests use a small package with the same name and need no bridge.

**Its TypeScript** is below `node_modules`, where Node refuses it. pi's
loader loads it with jiti, as today (`importWithPi` in
`koa/koa-bridge.ts`), and gives it koa's copies of the pi packages.
That function moves to `koa/koa-bridge.ts` and stays only for this
package. koa's build compiles nothing of the bridge.

**Not logged in:** the bridge answers "Please run /login", but koa's
`/login` does not log in Claude Code. koa adds a notice that names
`claude auth login`.

*Rejected:* a `"koa"` entry upstream. The package has another author, so
koa would wait for that author. If the package gets one, the host
goes away.

**The memory** changes its `src/durable.ts` to `extension(koa => …)`.
`ledger`, `since` and `entries` become the one `entries(query)`. Its copy of
`Memory` and `MemoryHost` (`src/durable-host.ts`) goes away. Its build must
write JavaScript, and `"koa"` must name that file, because Node refuses
TypeScript below `node_modules`; its imports of the pi packages then resolve
to koa's. This is one more commit on the fork, a push that the user
approves, and a new pin.

## 6. The user's extensions

| Extension | What happens |
| --- | --- |
| `pi-fetch.ts` (470 lines, one tool) | Port to CONFIG`/extensions/web-fetch.ts`: `defineTool`, `koa.models`, `koa.settings('fetch')`. `replay: 'safe'`. |
| `pi-web-search.ts` (1183 lines, a tool and a login) | Port to CONFIG`/extensions/web-search.ts`. The login of Yep goes into `providers`, its key comes from `koa.secret`. `replay: 'safe'`. |
| `pi-infer-questions` (the user's package) | A second entry, `"koa"`, with `annotate` and the guidelines for questions. The native addon and the pi entry stay. New: koa calls `annotate` for each text of a finished reply of a subagent and stores the result, so the entry needs no events. |
| `pi-idle-compact.ts`, `pi-minimalist.ts` | Nothing. koa skips them today; the skip list goes away with the adapter. |
| `.pi/extensions/no-git-writes` | See section 4. |

The originals in `~/.pi/agent/extensions` stay for pi. Only the parts at
the edge of each file change; the search and fetch code is copied.

## 7. The general pi adapter goes away

The user decided it: delete it when section 5 works.

- Code: `koa/koa-extensions-commands.ts`, `-compaction.ts`,
  `-context.ts`, `-events.ts`, `-requests.ts` and `-tools.ts` (997
  lines), most of `koa/koa-extensions.ts` (358) and
  `koa/koa-requests.ts` (105). In `koa/koa-contract.ts`: `Bound` gets
  small; `userBash`, `cacheWarming`, `beforeSwitch`, `beforeFork` and
  `input` go. In `koa/koa-mcp.ts`: the servers of plugins (lines 247 to
  268).
- Tests: `koa/koa-extensions.test.ts` (964 lines, 34 tests),
  `koa/koa-requests.test.ts` (99), and most of the two
  `koa/koa-plugins-*.test.ts` (287).
- Install: pi's `docs` and `examples` (4.3 MB), which the system prompt
  names for an agent that writes an extension.
- Decision 22 of `plans/koa-durable-decisions.md` and the rows of
  `plans/koa-durable-parity.md` about extensions.
- About 2600 lines go, and about 600 come (loader 200, bridge host 150,
  tests 250). These are estimates. pi's loader and jiti stay in the
  install for the bridge.

**What the user loses:** each pi package from npm or git that has no koa
entry, pi's `/llama` command and its llama.cpp provider, virtual models,
and MCP servers that an extension registers. Of the packages in the
user's settings, none is lost. The bridge has its host.
koa gives a notice for each other package with only a pi entry.

*Rejected:* keep it beside the new form. It costs those 2600 lines, two
ways to do each thing, and a check of pi's event list at each update of
pi. The notices for unsupported members show that many pi packages work
only in part.

## 8. The skill

`koa/skills/koa-extension/SKILL.md`, written to STATE`/skills` by
`writeSkill` (`koa/koa-reload.ts:13`), which then writes all of
`koa/skills`. It has:

- where the file goes, and the rules of section 3 in one list;
- the three examples of section 2 as files beside it. They are the one
  copy: the docs name them and do not repeat them;
- how to test with no real model: `koa:extension/test` gives
  `openTest(extension)` on durable's memory storage and pi-ai's faux
  provider, with scripted dialogs. It comes from
  `koa/testdata/plugin-session.ts`. The command is `node --test` with
  `--import` of koa's resolve hook;
- `/reload` at the end, and to read the notices after it.

The lint of koa runs `tsc` on the examples, and one test runs each of
them. So an example that does not compile fails `make -C koa lint`.

## 9. Order of work

Sizes are estimates of changed lines, without the lockfile.

| Unit | Content | Lines | Tests |
| --- | --- | --- | --- |
| 1 (built) | Section 1: the bundled memory. | 100 | a source that names it is skipped with a notice; the switch; `koa/testdata/packages-probe.ts` loads it from an installed tree |
| A (built) | Sections 2 to 4 and 8: the form, the loader for CONFIG`/extensions`, packages and `.koa/extensions`, trust, the guard, the skill. The adapter loads only the bridge and a project's `.pi/extensions`. | 700 | the three examples; two agents with one module; a refused name; a failed import; a missing `replay`; `.koa` without trust; state after a restart and a fork; a guard that throws |
| C1 (built) | Section 6: the two web tools and `pi-infer-questions`, and `annotate` in koa. | 300, and the copied code | each tool on the faux provider; annotations of a post and of a reply |
| B (built) | Section 5, the bridge host, and section 7, the deletion of the adapter. | −2300 | the bridge's events, session id and run signal; an unknown member and an unknown event give a notice, and the models stay; TypeScript below `node_modules` loads; `koa/scripts/durable-check.ts` with real models |
| C2 (built) | Section 5: the memory in the new form, and one module that decides what each source is (`koa/koa-sources.ts`). | 100 | a compaction with the memory |

C1 comes before B, because the user has no web tools between A and C1. The
memory kept its first entry until C2. At the merge kow drops its pin of
the memory and keeps that of the bridge (`docs/kow.md`), which is 0.13.0
today. koa was not tested with it, so it moves to the tested version.

## Risks

- **The bridge changes often,** and the user can install a version that
  koa was not tested with. The notice names what is missing, but a
  changed meaning of a known member gives no notice. The way back is
  `koa-durable install npm:pi-claude-bridge@VERSION`.
- **A newer Claude Code in the bridge's SDK** can bring the "no tools"
  line of section 1. `koa/scripts/durable-check.ts` gets a check for it
  after a reload at a tool call.
- **`koa:extension` exports all of durable.** An update of durable can
  break extensions. koa has no compatibility layer; the examples in the
  lint show the break first.
- **Unit C1 changes the user's own files.** The originals stay in
  `~/.pi/agent/extensions`, so an older build still has them.
