# koa: native extensions

Status: proposal (2026-12-23). Nothing is built. It builds on
`plans/koa-config-dirs.md`, in its approved version (`Dirs`, CONFIG,
STATE, `koa-durable install`). "(user)" marks the user's own decisions.
`[V]` marks what a run in `/tmp` showed. All other facts come from the
code.

- New extensions are native extensions of pi-durable (user).
- pi-claude-bridge and the memory (pi-observational-memory) are part of
  koa's build. Nobody installs them (user).
- The bridge runs the `claude` of `PATH` (user). koa installs no copy.

## 1. The bundled bridge and memory

This is the first unit. It does not need the new form: the bridge runs
through today's adapter and the memory through its `"koa"` entry.

**Dependencies.** `koa/package.json` gets two exact pins:

- `pi-claude-bridge` 0.13.4. It has the two models of the user's local
  edit (`MEASURED_ONE_M`), so koa needs no patch file.
- `pi-observational-memory` as
  `git+https://github.com/andreypopp/pi-observational-memory.git#45ef77e9b38fcbd46243a2641d3456f5b83b0e94`,
  the head of the public branch `durable`. No npm release has the koa
  entry.

`npm ci` installs both with an empty npm cache, no git configuration,
no credentials and SSH blocked `[V]` (npm 11.21.3), so CI needs no
secret. The lockfile says `git+ssh://` for the memory, but npm gets it
over https. `dist/` is in git and the package has no `prepare` script,
so no build step runs. Its peer versions of pi are `*` and resolve to
koa's own 1.11.0: the tree has one copy of each pi package, and no
version in today's lockfile changes `[V]`. npm does not check the
integrity hash of a git dependency; the commit hash does that job.

Both are MIT, by Eli Dickinson and by elpapi42. The pruned tree keeps
their `LICENSE` files `[V]`.

**`koa/scripts/packages.ts`.** `kept` gets `pi-claude-bridge/src`,
`pi-observational-memory/dist` and `zod`, which the Claude Agent SDK
needs. The text of the `zod` rule goes away. The bridge stays
TypeScript, because pi's loader loads it. From the pruned tree both
load with no problem: the bridge with its models, the memory with
`recall` and its four commands `[V]`.

**Claude Code comes from `PATH`.** The bridge has a safe way to resume a
turn (its issue 274). It turns it off when `pathToClaudeCodeExecutable`
is set, and on when `bundledClaudeExecutable()` finds the binary package
of the SDK. So koa puts a small package in the place of that package,
and the bridge stays unchanged. A new `koa/claude-on-path/` has a
`package.json` and one script, `claude`:

```sh
#!/bin/sh
for arg do
  if [ "$arg" = --await-initialize ]; then
    set -- "$@" --mcp-config '{"mcpServers":{"custom-tools":{"type":"sdk","name":"custom-tools"}}}'
    break
  fi
done
exec claude "$@"
```

`overrides` in `koa/package.json` gives
`file:../../../claude-on-path` for the four packages
`@anthropic-ai/claude-agent-sdk-{darwin,linux}-{arm64,x64}`. The path
starts at the SDK's directory. npm then never downloads a binary, in an
install, a worktree or CI, and no version in the lockfile changes `[V]`.
Do not replace the musl and Windows packages: npm skips them on the
other systems, and two Linux packages would start the slow libc check of
the bridge's issue 287. `koa/scripts/packages.ts` also copies
`claude-on-path` to its stage and runs npm with `--install-links`, so the
install has files and no links `[V]`.
*Rejected:* `--omit=optional`, which also removes the binaries of
esbuild, oxc and TypeScript `[V]`; a patch of the bridge at the build,
which a run from source does not have.

- **The added flag is necessary.** Without it 2.1.355 tells the model
  "You have no tools that can run commands" in each turn that resumes
  after a tool result, and the model believes it: 4 of 4 reloads at a
  tool call. With the flag the line does not come `[V]`. 2.1.321 does
  not have this line. The flag goes away when the bridge passes it.
- **Which `claude`.** That of the host's `PATH`, which is the login
  environment. The shell looks at each start of a child, and nobody
  stores the path. So `brew upgrade` is safe: a running child keeps its
  file, and the next one is the new version.
- **`pathToClaudeCodeExecutable`** in `claude-bridge.json` still wins,
  with the other prompt path that it has today.
- **The oldest version** is `claudeCodeVersion` in the `package.json` of
  the SDK, now 2.1.321: the version that the bridge was made for. koa
  runs `claude --version` one time after the load of the bridge, in the
  background (about 30 ms `[V]`). An older version gives a warning with
  both numbers. koa does not refuse it.
- **An update of Claude Code can break the bridge**, and koa does not
  hide that with a second binary. The bridge's own contract tests
  (`tests/int-cc-contracts.mjs`, 33 tests, about 80 s) and
  `koa/scripts/durable-check.ts` show it before the user's tap takes a
  new version. `durable-check.ts` gets a check that a reload at a tool
  call leaves no "You have no tools" in the transcript. The way back is
  the older version in the tap.

**What was tested.** Bridge 0.13.4 and SDK 0.3.321 with the user's
2.1.355, on Haiku `[V]`:

| Case | Result |
| --- | --- |
| First turn, tools, parallel tools | passes |
| Reload in an answer and at a tool call (274) | passes with the flag; no "No response requested." |
| Quit at a tool call, then a new prompt | passes with the flag |
| Steer, abort in an answer and in a tool | passes |
| Compaction, also inside a turn; the memory | passes |
| Image; two agents at once | passes |
| Cache over a reload | passes: 16972 tokens read, 14 written |
| Contract tests of the bridge | 31 of 33 |

The two others do not touch the bridge. One reads the request for a
session title, which the bridge turns off; with the bridge's environment
it passes. The other expects an error for a cut at a hidden message, and
the bridge never cuts there. Both pass on 2.1.321.

**Size** on darwin-arm64: `node_modules` goes from 85 MB to 107 MB
`[V]`, and not to 421 MB as with the binary.

**The release.** The tarball has no binary and is the same for each
platform. The JavaScript of the SDK (5 MB) is also "all rights
reserved". So the tarball leaves out `@anthropic-ai/claude-agent-sdk`,
and the formula gets it from the npm registry as a `resource` with its
checksum.

**Two copies are impossible.** `loadSources` in `koa/koa-extensions.ts`
adds the two paths of koa's own `node_modules` itself. It skips each
other source whose `package.json` has one of the two names, in each
form: npm, git, a path. This extends `OWN` (`koa/koa-extensions.ts:23`).
One notice names the source and says `koa-durable remove SOURCE`. To
test a local memory, install it into `koa/node_modules` with
`npm install --no-save PATH` and run koa from source.

**Off switches** in CONFIG`/settings.json`, beside `koa.topics`:
`koa.claudeBridge: false` and `koa.memory: false`. With no bridge its
models are not in the list. With no memory durable makes the summary, as
today. The packages keep their own settings: `claude-bridge.json` and
the key `observational-memory`.

**Claude Code is missing or not logged in.** Today the bridge writes
the error as the answer of the model, and koa gives no notice `[V]`:
"Claude Code process exited with code 127", or "Not logged in · Please
run /login". The second is wrong in koa: its `/login` does not log in
Claude Code. So koa gives one notice for each:

- No `claude` on `PATH`, from the check of the version: "Claude Code is
  not on PATH, so the claude-bridge models do not work. Install it:
  https://code.claude.com/docs/en/setup". No notice when
  `pathToClaudeCodeExecutable` is set.
- Not logged in, from the text of the answer: "Run `claude auth login`
  in a terminal". There is one login on the machine.

koa's tests need no `claude`. They put a script with that name on
`PATH`, which writes its arguments to a file.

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
(`docs/design-node-app.md`). koa resolves it with
`module.registerHooks` to its own file, so an extension and koa have the
same `ToolTask`, also from another directory `[V]`. The hook refuses an
import of `@earendil-works/*` from an extension and names
`koa:extension`. *Rejected:* `koa`, a package on npm; and
`@earendil-works/pi-durable`, which can resolve to a second copy.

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
| `koa.signal`, `close` | the same; `close` has 5 s and can still write |
| A document (`defineDoc`) or an entry (`append`) | the session file |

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
  silently. So koa refuses the second extension that has a tool,
  command, section, task or provider with a name that exists, also one
  of koa's own, and gives a notice. To change a tool of koa, use
  durable's `wrapTool`.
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
3. `.koa/extensions/` of a trusted project, in the same two forms.

The project directory is `.koa/` and not `.pi/`, because pi loads each
file in `.pi/extensions` and would fail on `koa:extension`. Decision 10
of `plans/koa-config-dirs.md` stays for all else in `.pi/`: its reason, a
patch of pi, does not apply, because koa finds these files itself.

**Trust.** pi's `hasTrustRequiringProjectResources` does not know
`.koa/`. A project that has only `.koa/extensions` would count as one
that needs no trust. `resolveTrust` (`koa/koa-context.ts:8`) must
therefore ask for a stored decision when `.koa/extensions` exists. The
warning of decision 11 covers it.

**The guard of this repository.** `.pi/extensions/no-git-writes` stays
for pi and today's koa. A new `.koa/extensions/no-git-writes.ts` (the
example above) uses the same `policy.ts`. Until the adapter goes,
koa-durable loads both, and a double refusal does no harm. When
koa-durable replaces koa, the pi entry stays only if the user still
runs pi here.

## 5. The bridge without the adapter

The bridge is another author's pi extension and stays one. It needs
little of pi, so `koa/koa-bridge.ts` becomes a host for this one package
(about 150 lines):

- `on`: `session_start`, `session_before_compact`,
  `session_before_tree`, `session_compact`, `session_tree`,
  `agent_start`, `session_shutdown`, `tool_call`. koa sends no tree
  events. `tool_call` only sets a timeout for `bash`.
- `registerProvider` with `streamSimple`, and `getAllTools`.
- `ctx`: `cwd`, `hasUI`, `model`, `modelRegistry.getProvider`,
  `sessionManager.getSessionId` (the provider's session id) and
  `ui.notify`.
- One signal for each run, as today.

An unknown member throws, so an update of the bridge that needs more
fails in the test and not in a session. No change upstream and no patch
is necessary. `koa/scripts/packages.ts` compiles its TypeScript to
JavaScript in place, because it uses a parameter property. esbuild can
do it `[V]`; the bridge reads its own `package.json` beside its source
directory, so the output stays in that place.

**The memory** changes its `src/durable.ts` to
`extension(koa => …)`. `ledger`, `since` and `entries` become the one
`entries(query)`. Its copy of `Memory` and `MemoryHost`
(`src/durable-host.ts`) goes away. This is one more commit on the fork,
a push that the user approves, and a new pin.

## 6. The user's extensions

| Extension | What happens |
| --- | --- |
| `pi-fetch.ts` (470 lines, one tool) | Port to CONFIG`/extensions/web-fetch.ts`: `defineTool`, `koa.models`, `koa.settings('fetch')`. `replay: 'safe'`. |
| `pi-web-search.ts` (1183 lines, a tool and a login) | Port to CONFIG`/extensions/web-search.ts`. The login of Yep goes into `providers`, its key comes from `koa.secret`. `replay: 'safe'`. |
| `pi-infer-questions` (the user's package) | A second entry, `"koa"`, with only `annotate`. The native addon and the pi entry stay. New: koa calls `annotate` for each text of a finished reply and stores the result, so the entry needs no events. |
| `pi-idle-compact.ts`, `pi-minimalist.ts` | Nothing. koa skips them today; the skip list goes away with the adapter. |
| `.pi/extensions/no-git-writes` | See section 4. |

The originals in `~/.pi/agent/extensions` stay for pi. Only the parts at
the edge of each file change; the search and fetch code is copied.

## 7. The general pi adapter goes away

**Recommendation: delete it** when sections 5 and 6 work (see the question).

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
  tests 250). These are estimates.

**What the user loses:** each pi package from npm or git that has no koa
entry, pi's `/llama` command and its llama.cpp provider, virtual models,
and MCP servers that an extension registers. Of the packages in the
user's settings, none is lost. koa gives a notice for a package with
only a pi entry.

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

Each unit leaves the trial copy usable. Sizes are estimates of changed
lines, without the lockfile.

| Unit | Content | Lines | Tests |
| --- | --- | --- | --- |
| 1 | Section 1: bundled bridge and memory, `claude` from `PATH`. After the directories work. | 200 | a source that names one of them is skipped with a notice; each switch; the two notices; the bridge's own `bundledClaudeExecutable()` gives koa's script, so a changed lookup fails; the script adds the flag only with `--await-initialize`; `koa/testdata/packages-probe.ts` loads both from an installed tree |
| 2 | Sections 2 to 4: the form, the loader, packages and `.koa/extensions`, the guard, the skill. CONFIG`/extensions` still belongs to the adapter. | 700 | the three examples; a refused name; a failed import; a missing `replay`; `.koa` without trust; state after a restart and a fork; a guard that throws |
| 3 | Section 6: the two web tools and `pi-infer-questions`. In the same step CONFIG`/extensions` changes to the native loader. | 300, and the copied code | each tool on the faux provider; annotations of a post |
| 4 | Section 5: the bridge host and the memory in the new form. | 350 | the bridge's events, session id and run signal; a compaction with the memory; `koa/scripts/durable-check.ts` with real models |
| 5 | Section 7: delete the adapter. Docs: "Extensions, memory and MCP" in `docs/design-koa.md`, `docs/dev-koa.md`, `docs/reply-annotations.md`. | −2600 | the suite passes |

Units 1 to 4 can go back one at a time. At the merge kow drops its pins
of the bridge and the memory (`docs/kow.md`). Its Claude Code (2.1.295)
is older than 2.1.321 and must move up.

## Risks

- **The bridge changes often.** An exact pin and a host that throws on
  an unknown member make each update a deliberate step with a test.
- **A new Claude Code can break the bridge** without a change of koa, as
  the "no tools" line shows. It gave no error: only the answers were
  worse. So the checks of section 1 run before each update of the tap.
- **`koa:extension` exports all of durable.** An update of durable can
  break extensions. koa has no compatibility layer; the examples in the
  lint show the break first.
- **Unit 3 changes the user's own files.** The originals stay in
  `~/.pi/agent/extensions`, so an older build still has them.

## Question

May unit 5 delete the pi adapter, so that a pi package with no koa
entry no longer runs in koa? Recommendation: yes, after unit 4 was in
daily use for some days.
