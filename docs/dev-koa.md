# koa: development

This file describes the workflow for code in `koa/`. The design of koa
is in [design-koa.md](design-koa.md).

## Source layout and types

Start at these owners rather than duplicating their contracts:

- `koa/koa-contract.ts`: the types between the parts of the harness.
  It has only types.
- `koa/koa-main.ts`: program startup, the server functions' program
  and view selection; `koa/koa` is the checkout launcher.
- `koa/koa-api.ts`, `koa/koa-files.ts`, `koa/koa-events.ts`: the
  server modules, the page's calls, byte calls and feed.
- `koa/koa-store.ts`, `koa/koa-index.ts`: the session file and its
  index. `koa/koa-fork.ts` and `koa/koa-import.ts` make new files.
- `koa/koa-session.ts`, `koa/koa-live.ts`: one agent on durable's
  Harness, its queue and its events.
- `koa/koa-sdk.ts`, `koa/koa-context.ts`, `koa/koa-sources.ts`,
  `koa/koa-plugins.ts`, `koa/koa-bridge.ts`, `koa/koa-mcp.ts`: the pi
  packages, the prompt's files and trust, what the settings and the
  directories name, the load of it, the host of pi-claude-bridge, and the
  MCP servers.
- `koa/koa-login.ts`: `/login` and `/logout` on pi's model runtime.
- `koa/koa-native.ts`, `koa/extension/`: the loader of koa's own
  extensions, and what an extension imports. Node loads the files of
  `koa/extension/` as they are, outside the bundle, and the bundle has its
  own copy of `host.ts`, so no module there may hold state.
- `koa/koa-skills.ts`, `koa/skills/`: the skills that koa gives its agents.

- `koa/koa-notices.ts`: the list of a view's session notices and its
  document in the session.
- `koa/koa-agents.ts`, `koa/koa-view.ts`, `koa/koa-inbox.ts`: the tree of
  agents, the view of a session and the pane's messages.
- `koa/koa-generation.ts`: one `/reload` or `/restart` for all agent
  trees in the process. `koa/koa-main.ts` registers each root and gives
  the runtime its check and restart answers. `koa/koa-agents.ts` drains
  and closes a tree and writes the notice for its root's model.
- `koa/koa-agent.ts`: the tools for agents and topics, and the registry.
- `koa/koa-jobs.ts`, `koa/koa-job-run.ts`, `koa/koa-supervise.ts`: the
  tools for commands, koa's side of a supervised command, and the
  supervisor.
- `koa/koa-env.ts`, `koa/runtime-exec.ts`: the place where an agent's
  tools work.
- `koa/koa-records.ts`, `koa/records.ts`: page records and the details
  of agent messages.
- `koa/koa-topics.ts`, `koa/runs.ts`, `koa/page/topics.ts`: topics:
  the topics in memory, the agent's topic references and the small
  model; what a topic
  shows; the page's selection.
- `koa/koa-voice.ts`, `koa/speech.ts`: the context and the requests
  of the voice chat, and Markdown as speech (design-koa.md,
  "Voice").
- `koa/row-store.ts`, `koa/rows.ts`, `koa/row-wire.ts`: the host's
  item store, the projection of rows and their wire form.
  `koa/row-stage.ts` is the host's stage: it takes the transcript's
  item records and makes the row feed (`feed` of
  `koa/koa-events.ts`). `koa/row-client.ts` is a client's reducer of
  that feed. The page imports only keys, fold helpers and types from
  `koa/row-wire.ts` (design-koa.md, "The row feed").
- `koa/page/`: page composition, editor, Markdown and pure rendering models.
  `koa/page/page.html` is the real DOM structure used by tests.
- `koa/scripts/`: the check entry `test.sh`, the Node gate `node.sh`, the
  lint `lint.py`, the prompt dump `dump-prompts.ts` and the check with
  real models `durable-check.ts`.
- `koa/testdata/`: fixtures, replay, scenarios, fake ko, themes and the
  prompt snapshot.
- `koa/visual/`: the page's visual checks, a TypeScript runner on
  Playwright's WebKit, with its references in `koa/visual/__Snapshots__/`.

- `webview/ko-api.d.ts` is generated from ko's schema (`make schemas`).
- `webview/index.ts`: pane and browser transports.
- `webview/app/`: `ko:app` and `koapp` (design-node-app.md),
  which build and serve koa.

`koa/package.json` and its lockfile pin the build and test
dependencies, including the pi packages that koa ships. Each target that
needs them runs `npm ci` when the lockfile changed. TypeScript checks
the Node side with `koa/tsconfig.json`. `koapp check` checks the
whole server program through the server modules, which reach
`koa-main.ts`, so an exported value of koa's program needs a type
that TypeScript can name (design-node-app.md, "The static checks").
The page goes through `koapp check` with the same
`koa/tsconfig.json`, whose `paths` map the UI packages of
`webview/ui/` to their `@types` first and their code second, for the
check and the bundles alike. The page check
has DOM globals only, and it gets the types of the server modules
from the server declarations that the check emits, with no
hand-written copy. Like every app's
browser project it does not check declaration files
(design-node-app.md, "The static checks"). `make -C koa
typecheck` also checks `webview/app/`, its fixture app and its
example. Keep type-only ko imports at the boundary; do not
hand-copy API shapes.

## Build, install and run

Install the released harness with Homebrew:

```sh
brew install andreypopp/tap/koa
koa install npm:pi-claude-bridge   # the models of Claude Code, optional
```

koa needs Node 24 or newer and no installed pi: it ships its own copy of
pi's packages. Sign in to a provider with `/login` on the page. The
models of pi-claude-bridge use the login of Claude Code
(`claude auth login`). A user of a koa before 0.8 reads "Move from the
old koa" first.

A checkout needs Node 24 or newer with npm:

```sh
koa/koa --help
koa/koa --ko-browser
make -C koa install PREFIX=/path/to/prefix
```

The program is named `koa`: "name" in `koa/package.json` is the one
source of the name, for `koa/Makefile` and for `programName` in
`koa/koa-sdk.ts`. `make -C koa build` runs `koapp build`
(design-node-app.md, "The build"). Its output in `build/koa/` is koapp's
launcher `bin/koa`, the packages in `node_modules/` and the tree
`share/koa/` with the server bundle `server.js` and its map, the
document and the manifest `build.json`; the shell script and `package.json`
are text and JSON imports inside the bundle. `koa/scripts/ship.ts` then
copies `koa/extension/` and `koa/skills/` beside `server.js` and adds their
hash to the manifest, so an install sees a change of them. The build passes
`--ko-shared` and `--ko-host-file` (`SHARED` in `koa/Makefile`), so the
installed launcher normally attaches a pane to its session's host
(design-koa.md, "Ownership"). Only the build also passes
`--ko-own-flag=isolated`, so `koa --isolated` runs without a stub.
Use it to try an extension in one pane, for example
`koa --isolated -e ./tool.ts`. This keeps `/reload` and `/restart`
local to that pane. It does not give the pane separate settings or
session files. Without the flag, `-e` alone does not prevent a move
of the other trees in the process. `make -C koa koapp-check` checks
the rules for a shared process.
A host's log is `HEX.log` in the `ko-app` directory (protocol.md, section
16). The release ships this tree prebuilt, so an installed host runs no npm.
The bundle is unminified for WebKit inspection and is not committed.

The "dependencies" of `koa/package.json` stay outside the bundle
(`--ko-external`, `EXTERNAL` in `koa/Makefile`), so the program and the
extensions that it loads share one copy of each package. The
"devDependencies" are the tools and the packages that the bundles
contain. The memory is a dependency that is not in `EXTERNAL`: no module
of koa imports it, and koapp cannot resolve a package without a main
entry. koa finds it beside pi. `koa/scripts/packages.ts` makes
`build/koa/node_modules/` with `npm ci --omit=dev` and removes what the
program does not load: source maps, types, tests, documents and esbuild.
It keeps the types that an extension needs in an editor, with
`@types/node`, and the `README.md` of pi-durable, which the skill names.
It keeps the licences. Then esbuild joins the
modules of `@earendil-works` and `typebox` into the chunks of
`node_modules/.koa/`, because the load of pi's 1580 single files took
most of the start. Each entry file of a package becomes a re-export of
its chunk, so koa, pi and an extension share one copy of a module. The
other files stay for the code that finds a file beside itself: a joined
module keeps the `import.meta.url` of its own file. A file that koa or a
package loads by its path, and not by an export, must be in the list
`loaded` of the script; else it brings a second copy, and
`koa/koa-build.test.ts` fails. The result has about 85 MB. The step runs
again only when the lockfile or the script changes. A test of
`koa/koa-build.test.ts` starts `koa/testdata/packages-probe.ts` in an
installed tree under `/tmp`; add a call there for a package that starts
a worker or loads a file by path.

`make -C koa install` installs the build under `PREFIX`, default
`~/.local` (design-koa.md, "Reload, restart and failure"). A test
always gives a `PREFIX` under `/tmp`.

`koa/koa` is the checkout's launcher, a shell script: it brings the
three `node_modules` directories up to date through make, then runs
`koapp run page/page.ts` with the arguments of its call
(design-node-app.md, "Run and the cache"). koa's tests and scripts run
the sources outside the build, so they pass
`--experimental-import-text`. A checkout's koa is never shared: each
pane is its own process. The tests of the shared host,
`koa/koa-shared.test.ts`, start the built `server.js` with
`--ko-host` and act as the stubs themselves (`stub` of
`webview/app/app-fixture.ts`), so they need no ko. The tests need
Node 24.19 or 26.5 or newer;
an installed koa needs only Node 24. A warm start reuses the
cached build; an edit rebuilds at the next start. The server bundle
runs with source maps, so a stack names koa's sources. Run it in a
pane for the native page. Outside a pane, use browser mode.
`loadSdk` of `koa/koa-sdk.ts` loads the pi of koa's `node_modules`,
at the exact version of `koa/package.json`, in a checkout and in an
installed tree. To use a different pi, change that version and the
lockfile.

For page work:

```sh
koa/koa --ko-watch
```

A page edit swaps the document in every open page of that koa,
without a process restart. A program edit restarts koa in place at
once, without the checks and waits of `/reload`. Use watch for page
work. Without watch, `/reload` runs `koapp run` again, which builds a
change of the page or of the program. Work continues in the new process.

For an installed preview, install into a preview prefix and put its
bin directory before Homebrew in the login shell's PATH. New Agent
resolves that PATH at each start; a change of only the server's
environment does not select the preview.

Use a private ko server under `/tmp` for integration work. Do not
stop or change the live server that runs the developer's pane.

**The memory** is a git dependency with the hash of a commit of the
branch `durable` of `andreypopp/pi-observational-memory`, because no npm
release has the entry for koa. Its `dist/` is in git, so build it there
and commit it before you move the hash. npm 12 refuses a git dependency
unless the command has `--allow-git=root`, so each `npm ci` of koa has
it. To try a local copy, run `npm install --no-save --allow-git=root
PATH` in `koa/` and start koa from source; `npm ci` brings the pinned
one back. An installed koa gets it only from the lockfile: for a test of
that, let `koa/package.json` and the lockfile name an `npm pack` of the
copy. The shared fixtures of the tests set `koa.memory: false`, so a
scripted model gets no request of the memory; a test of the memory turns
it on.

## Move from the old koa

The koa before 0.8 ran on pi's agent. It kept its sessions, settings and
logins in pi's directory `~/.pi/agent`. koa now has its own directories
and its own session files (design-koa.md, "The directories", "The session
file") and reads nothing of `~/.pi/agent`. Nothing there changes, so pi
works as before.

1. Type `/quit` in each pane of the old koa before the update. The new
   program cannot continue a session of the old one, so a `/reload` in an
   old pane does not move it.
2. Install the new koa. koa's formula no longer brings pi, so Homebrew can
   remove a pi that only koa needed. To keep pi, run
   `brew install andreypopp/tap/pi-coding-agent`.
3. In a checkout, `node koa/scripts/migrate.ts` prints what it would copy
   from `~/.pi/agent` to `~/.config/koa`: the settings, `models.json`,
   `mcp.json`, `trust.json`, `AGENTS.md`, the skills, the prompts, the
   extensions and the npm packages. `--apply` does it. It deletes nothing,
   does not replace a file that exists and does not open a login file.
   This step is optional: without it koa starts with no settings. koa
   names each copied extension or package that has only pi's form and does
   not load it.
4. Start `koa` and sign in with `/login`.
5. `koa install npm:pi-claude-bridge` brings the models of Claude Code,
   if step 3 did not bring that package.

**An old session** is not continued by its id or its name. `koa --import
FILE`, in the directory where the work goes on, makes a new session from
a file of `~/.pi/agent/sessions`. It brings the messages, the topics, the
read marks and the memory, and leaves the file as it is. It does not
bring the subagents (design-koa.md, "Forks and imports").

**What is different:** pi extensions do not run, except pi-claude-bridge,
and an extension has koa's own form (the skill `koa-extension`). The
memory (pi-observational-memory) is a part of koa. `/export` is gone.

## Checks

`koa/Makefile` is the one entry point of koa's checks:

- `make -C koa typecheck` checks all TypeScript code in `koa/`
- `make -C koa lint` other lint checks; it also compares
  `koa/openapi.json` with a fresh `koapp schema`, and it runs knip two
  times (`koa/scripts/knip.ts`): over all files, for an export that no
  other file uses, and with `--production`, for product code that only
  tests use
- `make -C koa schema` writes `koa/openapi.json` again after a change
  of the wire's types
- `make -C koa test` runs the test suite: the files that
  `koa/scripts/test.sh` selects by name (`koa-*.test.ts`,
  `agents.test.ts` and the files that it lists). A test file with
  another name does not run. `FILE=` runs only the named files.
- `make -C koa check` runs these three above
- `make -C koa prompts` regenerates `koa/testdata/ko-prompts.txt`
- `make -C koa visual` runs the page's visual checks 
- `make -C koa verify` runs `check` and `visual`.

```sh
make -C koa test FILE=koa-scroll.test.ts
make -C koa test FILE="koa-program-session.test.ts koa-webview-sdk.test.ts"
```

`koa/scripts/node.sh`, which every target sources, skips without
Node 24 or newer and scrubs pane identity from the test environment.
Under `KO_TS_TEST_REQUIRED=1`, which CI sets, a missing Node is a
failure. Fixture children get a private home and private `XDG_*` directories. A
gate waits for a test action, not elapsed time.

The typecheck is the typecheck of `webview/app/`, `koapp check` of
the page and `tsc --build` of `koa/tsconfig.json`, with its
incremental state in `build/koa-typecheck/`. The test run keeps Node's compile
cache in `build/koa-test-cache/`. The full suite runs up to 12 files
at once, never more than the CPUs; `KOA_TEST_CONCURRENCY` sets another
number. `koa/scripts/test.sh` starts the slow program files first, so
they do not finish last. A test that fails only at a higher
concurrency has a race: fix its wait, do not lower the number.

The check targets keep their tests fast: `make -C koa check` and
`make -C koa visual` each take under 60 s on a developer Mac. A
program test starts a real koa, which costs about 0.7 s; put
cases that share a setup into one test, with a count cursor before
each action, instead of a new start for each case.

## Choose the test boundary

Write the narrowest test that observes the rule:

- Pure logic (parsers, queues, scrolling, Markdown): the
  `koa/koa-*.test.ts` file of its module.
- DOM presence, order and events: `koa/koa-dom.test.ts`, on the real
  page HTML without CSS layout. Do not assert geometry there.
- The session file, the index and a fork: `koa/koa-store-fixture.ts`.
- An extension of koa: `openTest` of `koa/extension/test.ts`. The loader,
  the names and two agents: `koa/koa-native.test.ts`.
- One session with the user's extensions, the queue, an abort and a
  reopen: `koa/koa-session-fixture.ts`, durable with a scripted model.
- The tree, its subagents and a second open of it:
  `koa/koa-tree-fixture.ts`.
- Agent tools and the registry: `koa/koa-agent-fixture.ts`, a real tree
  with a scripted model and the fake ko.
- The move of a group: `koa/koa-generation.test.ts` uses fake trees
  and a controlled clock for cancellation, checks, late dialogs, the
  shared drain and close limits, and failures before and after close.
  `koa/koa-shared.test.ts` uses `koa/koa-shared-fixture.ts` for two
  hosts, the checks and restart records of individual panes, and the
  first ready state after a move.
- Session, startup, reload and feed behaviour:
  `koa/koa-program-fixture.ts`, a real koa process with a scripted
  model. `koa/koa-program-extension.test.ts` runs the installed
  launcher with `--isolated`. For the hidden `koa.move` message, check
  the root's saved entries and the model requests, not the page's
  `reloaded` or `restarted` answer.
- An exit at a bad moment: the tests start a process that ends itself
  at a named point (`koa/testdata/session-exit.ts`,
  `koa/testdata/tree-exit.ts`), and `koa/koa-program-kill.test.ts` kills
  a whole koa. A change of an order of commits needs such a test.
- Page appearance and browser geometry: a visual case in `koa/visual/`.
- The page's selection and the picks of Kido.app: `fakeApp` in
  `koa/testdata/app-bridge.ts`, the one fake of the app's side, which
  the DOM tests and the visual pages use. A change of the contract
  (design-app.md, "The selection of a page") changes it too.
- Native behaviour (focus, menus, floats, the bridge): the app's
  tests, not koa's. Browser mode does not replace them.

## Row stage

`koa/koa-row-stage.test.ts` runs the stage with `verify`, which
compares each optimised flush with a full projection, and holds the
regression cases of the stage and the reducer: the filing under a
page's base, the Inbox's threads, the window cut, a wide tail, the
turn's tail and the warnings, and a history page that joins the
client's list with no projection in the client.
`koa/koa-row-harness.test.ts`, under `KOA_UPDATE_VECTORS=1`, writes `koa/testdata/rows-vectors.json`,
the feed records and the lists that they make, which the phone's
tests replay; otherwise it compares them. A change of that file is a
wire change for the phone.

## Fake ko and fake model

`koa/testdata/fake_ko/` is a Rust program on ko's real protocol types,
so a wire change fails its build. `make -C koa test` builds it, and the
fixtures drive it. `koa/koa-fake-provider.ts` is the scripted model: an
HTTP provider that refuses a request that its script does not expect.
No test needs credentials or a model service.

A test that starts a command ends the commands of its directory before
it removes the directory (`endRuns` in `koa/koa-run-fixture.ts`), because
a command outlives its koa.

## The check with real models

`koa/scripts/durable-check.ts` runs the user's extensions, an MCP server
and pi-claude-bridge on durable with short turns of Haiku. The fakes
cannot show how the bridge's Claude Code child behaves: one child for
each run, a warm cache, an abort, a reload in an answer or a tool, a
compaction with the memory. Run it by hand after a change of
`koa/koa-bridge.ts`, `koa/koa-plugins.ts`, `koa/koa-mcp.ts` or of the
versions of pi, the bridge or the memory. No make target and no CI runs it.

```sh
cd koa
node --experimental-import-text scripts/durable-check.ts
node --experimental-import-text scripts/durable-check.ts tools memory
```

Without names it runs all checks but `search` and `devtools`, which use
a web search and a Chrome. It prints a line for each check and the
tokens and the cost at the end.

- **It uses the user's login and costs tokens,** so an agent runs it
  only when its brief says so.
- It works in directories under `/tmp` with a copy of the settings and
  the packages of `~/.config/koa`, and removes them at the end. The
  login is a link to koa's file and never a copy, because a refresh in a
  copy would end the login of the user.
- The Claude Code child writes the transcript of each conversation to
  `~/.claude/projects`, and the check does not remove it.
- It uses the web tools and pi-infer-questions of the user when they are
  there, and prints SKIP for the others. The memory is koa's own.
- `--install` gets the tested pi-claude-bridge from npm into the private
  directory. Without it, the check needs the one of the user. `--files DIR`
  names a directory with extensions that the user has not installed yet.

## Replay scenarios and snapshots

`koa/testdata/replay.ts` serves the built page from a scenario,
without a session. A scenario in `koa/testdata/scenarios/` is a typed list of
steps (`koa/testdata/scenario.ts`): records to send and page requests
to expect. An unexpected request or an unused step fails the run.

`make -C koa visual` runs each fixture of `koa/visual/cases.ts`
against its replay in headless WebKit and opens no window. Up to 8
workers, never more than the CPUs, each with one browser, run the
fixtures at once; `KOA_VISUAL_WORKERS` sets another number. Each
fixture has its own browser context and its own replay, if it has
one, and its log prints as
one block when it ends, in the order of completion. For a new
state, add the scenario steps, the capture and its policy in
`cases.ts`, and the actions in `koa/visual/driver.ts`. A capture is
compared with its reference in `koa/visual/__Snapshots__/`; the actual
image and the difference go to `build/koa-visual/output/`.

```sh
make -C koa visual ONLY=Fixture
make -C koa visual ONLY=Fixture/capture RECORD=1
```

Record only the captures that you changed, after the last code change,
then open the images. Two states that show the same pixels share one
reference: the second compares with the first's PNG and never writes
it under `RECORD=1`.

## Topics in tests

Many fixtures model an existing conversation but leave out who owns
its rows. A root state with no topics is valid by itself (the page's
first state, a session with only session-wide rows), but the page
hides a row that should own a topic and has none. Such fixtures are
not edited one by one. `koa/testdata/single-topic.ts` makes them "a
session with one topic": it gives the state one fixed topic, and
that topic to each row, `!` card and queued prompt that can own one
and has none (also to notices and command rows, which then model
rows that were typed in that topic), and it adds the topic to the
requests that a scenario expects. It leaves a record that states a
topic or more than one topic exactly as it is, and it does
not touch a subagent's or a job's records. Replay applies it to
every scenario but `topics`; the visual driver applies it where it
pushes records. A test of the session-wide rules, of the Inbox
or of several topics uses raw records, so the adapter cannot hide a
fault there.

The layers for a topic rule:

- The topics in memory, the parsers and the small model's deadline:
  `koa/koa-topics.test.ts`, pure. A deadline is an argument, so no
  test waits for the product's timer.
- What the index makes of the topic entries: `koa/koa-store.test.ts`. It
  compares the rows after each commit with a new build.
- What the extension decides (the topic of a spawn and of a job, the
  topic in each delivery's details): `koa/koa-agent-topics.test.ts`,
  on the agent fixture, whose host delivers at once, as the product
  does.
- The view's part (a post, a move, a merge, the first topic's claim, the
  small model's answer, a change that comes during a load):
  `koa/koa-view.test.ts`.
- The queue that the topics rely on (a prompt during a compaction, a
  take-back, an exit between a send and its run):
  `koa/koa-session.test.ts`.
- The event orders that need a whole koa (a steer from another topic,
  the topic line in a request, a compaction inside a turn, the routes,
  the windows): `koa/koa-program-topics.test.ts` and
  `koa/koa-program-agents.test.ts`. An automatic compaction needs
  `compaction.keepRecentTokens` 1, an earlier turn to cut and a
  reply that reports more tokens than the fake model's window less
  the reserve.
- The projection, the selection and the drafts: `koa/koa-page.test.ts`
  and `koa/koa-scroll.test.ts`; the page in the DOM:
  `koa/koa-dom.test.ts`. A page starts on the Inbox; it starts on a
  topic through its saved selection in `history.state`.
- The look: the visual fixtures `Topics` (one topic's chat, a moved
  message, a merge) and `TopicsWidget` (the ten states of the mockup,
  and a geometry check with no capture: a switch to another topic
  and back gives the same row boxes and position), and
  `TopicMessages` (an open output step, a post in its own chat and as
  a step in another, a failed post, a turn with no post) and
  `TopicOrder` (a geometry check with no capture: the popup's order
  holds through a Control-Tab walk) and `Inbox` (the states of the
  Inbox mockup in the wide and the narrow form, "show more", a filled
  reply field, a waiting prompt, a stuck title, the popup, a long
  windowed list, a resize with a focused field and an empty Inbox,
  with a geometry check of the mockup's edges and gaps, and of a
  widget that does not move at a view switch) and `InboxPreviewCuts`
  (the whole-line cut of a message in each block kind) and
  `InboxSendSlide` (painted frames of a send from a reply field, from
  the Inbox's composer and with Reduce Motion) and `InboxBreadcrumb`
  (the agent's name in the Inbox's title and `‹ @AGENT TOPIC` in a
  topic's, wide and narrow, with its truncation) and
  `InboxScrollShadow` (the line and shadow of each head, at rest and
  scrolled) and `InboxStuckNames` (the narrow push, equal to the wide
  one, and the gap) and `NarrowChatWidth` (the narrow chat's edges)
  and `WideHeaderEdge` (the faded right end of a wide head) and
  `TranscriptArchive` and `InboxArchive` (the archive control and an
  archived thread's removal) and `Notices` (the fresh
  chips, the small chip and the list, wide and narrow, with geometry
  checks: no box of the composer or a row moves, the list stays in a
  short pane, and a hold ends when the pointer's chip moves away; the
  driver holds the chips' timer) and `TopicChevrons` (the popup's
  chevron) and `KoaDateLabels` (dates in prose, their column and
  baseline) and `InboxPopupToggle` and `InboxTopicPopupToggle` (the
  popup's toggles and their glyph's ink) and `ArchiveTitleBaselines`
  (the archive label on the name's baseline) and `InboxTopicOrder`
  (the Inbox in the widget's order, and midnight during a hold) and
  `InboxOrderHolds` (a geometry check with no capture: the holds of
  the scroll, a reply field, a marked row and the pointer, the end of
  each, selected text, and the loss of the focus) and `KeyboardNav` (the
  keyboard's mark, the widget and the popup after Tab, with geometry
  checks: no scroll at an entry or a move between visible rows, a
  stop that lands on the dock's edge, a marked row that holds its
  screen top). The list's
  hold and its date groups are checked by the catalogue's `topics`
  events and `webview/ui/topics-list.test.tsx`.

## Voice in tests

`koa/koa-program-voice.test.ts` calls the two voice paths over HTTP
with the fake model; no test calls a voice provider.
`koa/koa-speech.test.ts` is pure. `KOA_VOICE_NOTE_MS` shortens the
interval of the progress notes. The mark's look is the visual
fixture `Spoken`.

## Measurement

`koa --metrics PATH` writes the page's rendering metrics
(`koa/page/metrics.ts`); `KOA_METRICS_MODE` in the environment
selects the measure.
`make -C koa measure` measures the feed in headless WebKit and
writes its report to `build/koa-measure/` (design-node-app.md,
"koa's measured slice"). `KOA_MEASURE_SESSION=FILE` rebuilds one
session file through the transcript and the stage and prints the
bytes of the stage's encoded reset; use a copy of a session, never
a file of the user's own directories. The budget: the reset of the
largest copied session, 2026-10-05 with 29 topics, is at most
127,583 bytes, its size when the page moved to the host's rows; a
larger value needs a reason.
Under `--metrics` each tree also writes a `loop` record each second
with the delay of the host's loop (`koa/koa-loop.ts`).
The `start` record has the time from the rows of the session to the first
request of the page (`rowsToRequestMs`) and to its open feed
(`rowsToFeedMs`). A negative time means that the page asked before the
rows were ready.
`KOA_MEASURE_CASE=S` measures that delay in a fresh shared host with
1 and with 7 trees that stream at once; its budget is a p99 of at
most 16 ms or twice the p99 of 1 tree, and a max of at most 100 ms. It takes about ten
minutes; run it through `async_bash`, and only for a change of the
feed's transport.
