# Node apps: the port of koa and kodiff

Status: proposal. "(user)" marks the user's own decisions. The
runtime exists: docs/design-node-app.md describes `@kido/app`,
`koapp`, the transport, the checks and the measured slice. This plan
holds only what is not built.

## Goal

koa can be rewritten on this runtime with no loss of performance
(user). The rewrite is written after the user's look at a Kido.app
run of the measured slice; the headless measure was inconclusive at
its 1 ms resolution and showed no cost beyond its noise
(docs/design-node-app.md, "koa's measured slice").

## koa on this runtime

Each item names what moves and what stays. The feed logic
(`koa/koa-transcript.ts`, `koa/koa-view.ts`) does not change; only
its edge does.

- **The feed stream.** `/events` goes, with the response case of
  the subscriber, `--metrics-transport`, its meta and the
  EventSource branch of `koa/page/page.ts`; `events` of
  `koa/koa-events.ts` is the one feed. Epochs, the cursor and the page's
  backoff (`connect` in `koa/page/page.ts`) stay koa's. `view_gone`
  and koa's `reload` stay records of the feed. A job feed is the
  same with its epoch and byte offset.
- **History paging, lazy runs and the other routes.** Each route of
  `Routes` (`koa/page/http.ts`) becomes one exported function with
  the route's request and response types: `/items`, `/runs`,
  `/history`, `/prompt`, the sessions, topics, queue, dialog and job
  routes. The session binding (`sessionOf`) stays an argument. The
  access and scope table of `koa/koa.ts` becomes a wrapper that each
  function calls; a failed check throws.
- **Uploads and drops.** The upload's create, chunk route and
  progress become one function with an `Upload` argument, which
  writes the stream to the attachment store; the page's chunk loop
  (`koa/page/attach.ts`) goes, and progress comes from
  `onProgress`. Delete stays a JSON call. The limits of
  `ATTACHMENT_LIMITS` stay koa's, but for `chunkBytes`, which the
  runtime owns.
- **Files.** `/images/`, `/path-previews/` and the step files become
  byte calls that return `openAsBlob` of the file, after the access
  checks that the routes make now; the page's `<img>` and
  `window.ko.preview` take `url(fn, ...)`. koa's raw handler goes.
- **The editor.** `/editor/open`, `/editor/path` and `/editor/ack`
  are calls. The result still arrives as state on the feed, with the
  `opener` token. The float pane is the server half's work with `ko
  api`, unchanged.
- **Host hooks.** `window.__koSelect`, `window.ko`, the find and
  quote hooks, the theme and the location (`replaceState`) are
  browser code in the entry and do not cross the boundary. The
  runtime sets no global.
- **Start, reload and restart.** "The page is the entry" below.
  The agent extension stays a source file that plain pi can load.
- **Metrics.** `--metrics` and its `flush` records stay as they are;
  they are the measure of this port.

## The page is the entry

The user's model (user). The page module is the app's entry: `koapp
run PAGE [args…]`. A page that imports no server module gets the
runtime's own main, which only serves. A page that imports server
modules gets a server bundle, and that bundle is the process. A
module of the server graph registers its startup with `onInit`; the
runtime parses the arguments, serves the page, then runs the
startup. What exists differs: koa has a second root (`--main
koa-main.ts`), parses and calls `serve` itself, owns its signals,
has its own launcher (`koa/koa.ts`) and `KOA_CHECKOUT`, and `koapp`
only builds.

### `onInit`

```ts
import { onInit } from "ko:app";
onInit(async (args, ctx) => { … });
onInit(spec, async (args, ctx) => { …; return reason => { … }; });
```

- **The name.** `@kido/app` becomes `ko:app`. The name resolves only
  through the build already; a scheme says so, as `node:` does, and
  no npm package can take it. Not checked: that tsc accepts the key
  `ko:app` in `paths`; if it does not, the generated tsconfig
  declares the module in a file.
- koa imports the runtime's files by relative path, not as
  `ko:app`: its tests run its sources outside the build, where the
  name does not resolve. The plugin maps the runtime's own files by
  resolved path, so both spellings give one instance and one init
  registry, also with the runtime outside the bundle.
- `onInit` is valid only while the server bundle evaluates; a later
  call throws. Any module of the server graph can call it, also one
  without the directive that a server module imports. `serve`
  leaves the API, and `--main` goes.
- `f: (args: Args<Spec>, ctx: Init) => Promise<void | Teardown>`,
  with `Teardown = (reason: StopReason) => void | Promise<void>`.
- `Init = { view: Webview; argv: readonly string[] }`. `view` is the
  SDK's (the surface with the reopened page's path, `supported`,
  `status`, `show`); `argv` is the raw arguments without koapp's own
  options, for `restart`.

**The start**, in the generated entry's runtime:

1. Evaluate the bundle. `onInit` only registers.
2. Collect the specs. A name in two specs (an option, a short name
   or a positional), positionals in two modules, a name that starts
   with `ko-`, or the name `help` is an error of the app: printed,
   exit 1.
3. Parse the arguments against all specs and the runtime's options.
   `--help` prints the usage that the runtime composes from every
   item's help text, and exits 0. A usage error prints and exits
   124. Nothing is served before this.
4. Serve, and show the page (a terminal surface, a browser). The
   page shows its own starting state.
5. Run the callbacks, one after the other, in registration order.
   Calls and streams wait until the last has resolved (user). So an
   init is short: long work runs in the background and reports on
   the app's own stream, as koa's `life: starting`.

**The order** of registration is the bundle's evaluation order: the
generated entry imports the server modules sorted by path, and ESM
evaluates a module's imports first. An app with more than one init
does not rely on the order between unrelated modules.

**A rejected init** stops the start: the later inits do not run, the
teardowns of the inits that resolved run with the reason `failed`,
the runtime prints the error and exits 1. A rejection with
`UsageError` of `ko:app` exits 124: a rule between options that the
spec cannot say (koa: `--session` with `--fork`).

**The stop.** The runtime owns `SIGTERM`, `SIGINT`, `SIGHUP` and the
view's `end`; an app installs no handler for them. A stop runs the
teardowns in reverse order, each awaited, under one deadline of 5 s
for all; then the runtime drains stdout and stderr, closes the view
and exits with `process.exitCode`. A second signal during a stop
changes nothing.

`type StopReason = "user" | "shutdown" | "restart" | "failed"`.
`SIGINT` is `user`; `SIGTERM`, `SIGHUP` and the view's end are
`shutdown`. The app stops itself with `stop(reason: "user" |
"shutdown")` of `ko:app` (koa's `/quit`, after its page has the
reply). The reason is the teardown's argument, not a field of `ctx`:
it exists only at the stop, and a field would be unset for the whole
life of the app. koa's teardown writes the OSC 7577 `clear` only for
`user`. The view's close keeps webview mode only for `restart`; that
choice moves from koa to the runtime.

### The argument spec

```ts
type Item = { help: string };
type Option = Item & { short?: string } & ({ type: "flag" } | { type: "value" | "values"; value: string });
type Positional = Item & { name: string; type: "one" | "optional" | "rest" };
type ArgSpec = { options?: Record<string, Option>; positionals?: readonly Positional[] };

type Args<S extends ArgSpec> =
  { [K in keyof S["options"]]: S["options"][K] extends { type: "flag" } ? boolean
      : S["options"][K] extends { type: "values" } ? string[] : string | undefined }
  & { [P in NonNullable<S["positionals"]>[number] as P["name"]]: P extends { type: "one" } ? string
      : P extends { type: "rest" } ? string[] : string | undefined };

function onInit<const S extends ArgSpec>(spec: S, f: (args: Args<S>, ctx: Init) => Promise<void | Teardown>): void;
```

A key of `options` is the long name; `value` is the placeholder of
the help text. `values` repeats. `one` positionals come first, then
`optional`, then at most one `rest`; another order is an error at
the start. The grammar is the present one: `--name VALUE` or
`--name=VALUE`, where a value that starts with `-` needs the second
form; `--` ends the options; an unknown option, a repeated `value`
and a missing or extra positional are usage errors. A short name
is one letter: `-x`, or `-x VALUE`; a cluster (`-rc`) and an
attached value (`-nNAME`, `-n=NAME`) are usage errors. `-h` is
`--help`, so the short name `h` in a spec is a conflict. An init gets
only the arguments of its own spec. The parser is the runtime's, so
`node:util`'s is not used and `koa/koa-args.ts` goes.

**The runtime's options** have the prefix `--ko-` (user) and are
removed from `ctx.argv`. An unknown one is a usage error.

- `--ko-browser` (was koa's `--browser`) selects the browser target.
  Without it the target is the pane when `KO_PANE` is set and the
  browser otherwise. ko writes this word for `Command::Koa {
  browser: true }` (`ko_server/src/panes.rs`), so ko and koa change
  together.
- `--ko-watch`: "Watch" below. In a built app it is a usage error.

### koa

`koa/koa-main.ts` is a module of the server graph that
`koa/koa-api.ts` imports. Its top level is the one `onInit`:

```ts
onInit({ options: {
  resume: { type: "flag", short: "r", help: "Select a session" },
  continue: { type: "flag", short: "c", help: "Continue the latest session" },
  session: { type: "value", value: "FILE", help: "Open a session file" },
  fork: { type: "value", value: "FILE", help: "Start from a copy of a session file" },
  name: { type: "value", short: "n", value: "NAME", help: "Name the agent" },
  pi: { type: "value", value: "PATH", help: "Use this pi executable" },
  metrics: { type: "value", value: "PATH", help: "Write rendering metrics" },
  "session-id": { type: "value", value: "ID", help: "Use this id for a new session" },
  model: { type: "value", value: "MODEL", help: "provider/model-id[:thinking]" },
  runtime: { type: "value", value: "NAME", help: "Route tools to a runtime" },
} }, async (args, ctx) => { … });
```

- **The top level** of `koa/koa-main.ts` removes `OSC7577_TOKEN`
  and keeps it, because the runtime starts its helpers when it
  serves, before the init. **The init** binds the program, publishes
  `life: starting` and starts the background start (pi's package,
  the SDK, the root). It returns koa's shutdown as the teardown. So
  the feed answers within milliseconds, and koa starts with no page:
  a spawned or restored agent that no client shows runs.
- **Before the SDK.** The root's view exists from the init, made
  without the tree; `createTree` takes it for the root and makes no
  second one. So `starting` and `failed` are the root view's own
  `life`, on its own feed, and no record type is added. Before the
  tree exists, the feed of the root answers, another view is
  `view_gone`, and every call refuses but `agentStart` in `failed`.
- **Errors of the background start** are state: a missing or old pi
  and a failed SDK load publish `life: failed` with the message, on
  stderr too, and Start again repeats the start. koa stays; exit 127
  goes.
- **`--metrics` stays koa's**: its records are the stamps of koa's
  page for koa's feed, through koa's own call.
- **`/restart`** calls `prepareRestart()` before its reply: without
  a command koa notifies the error, the reply has no reload action
  and koa keeps running. After the page's `leave`, koa's pending
  stop calls the returned function. koa's `onRestart` gives
  `ctx.argv`, where `--session=FILE` replaces the session options
  when the root has a file, and `KOA_RELOAD` and the token as `env`.
  The OSC 7577 report uses the same arguments.
- **Gone from koa:** its signal handlers, its `serve` call and view
  close, `parseKoaArgs`, `restartArgs`' pass-through,
  `startupResult`, `sdk.pi.parseArgs` of the start, `@file`, the
  error "koa requires a Kido pane or --browser". The crash handler
  (`uncaughtException`) stays koa's.

**`--resume`.** The page renders the session picker (user); the
terminal picker goes: `koa/koa-resume.ts`, `pickSession`, its fd 3
result and `KOA_RESUME_ARGS`.

- `Life` gets the case `picking`. With `--resume`, the init
  publishes it, unless a session is named already: by the `session`
  of the view's page path whose file exists, or by `--session`,
  `--fork` or `--session-id`, which win over `--resume` as now. In
  `picking` the background start loads only pi's package, the SDK and the settings, which the
  list needs. No session manager, pi session, extension or inbox
  exists before the choice.
- The page opens the list of `/resume` (`koa/page/sessions.tsx`) on
  that state, with its loading row. The list, the switch and the
  new-session calls answer in `picking`; every other call that needs
  a session refuses. The choice starts the root on that file.
- **Cancel** (Escape) starts a new session (user): the list is the
  one of `/resume`, whose cancel returns to the composer, and a quit
  from a key would remove a page pane.
- While the picker of the start shows, the composer's text is its
  search, as in `/resume`; no command runs there, also not
  `/restart`. A koa that starts again before a choice (a restored
  pane) has its original arguments and shows the picker again.

**The options outside the first set**, as decided (user):

| Option | Caller | Becomes |
| --- | --- | --- |
| `--browser` | ko's `Command::Koa { browser: true }`, the fake ko, koa's fixture and measure | `--ko-browser` |
| `--runtime`, `--session-id`, `--model` | ko's `Command::Koa` (`ko_server/src/panes.rs`), from a routed start and koa's top-level spawn | stay, as in the spec above |
| `--metrics-mode` | `koa/scripts/measure-feed.ts`, two tests | `KOA_METRICS_MODE` in the environment |
| `--session-dir` | every program test | `PI_CODING_AGENT_SESSION_DIR` |
| `--extension`, `--no-extensions`, `--no-skills`, `--no-prompt-templates`, `--no-context-files` | the test fixture | the fixture's private agent directory holds the test's extensions and settings |
| `--no-session`, `--approve`, `--no-approve`, `--append-system-prompt`, `--provider`, `--thinking` | some tests | go with those tests |
| positional messages | users (`koa "text"`) | go; a spawn gives its task as `koa.task` already |

Kido.app's New Agent, the layout editor, pane restore and the
visual driver send none of these.

**The type check has one rule.** The roots of the server project
are the server modules, and it follows their imports; this now
reaches koa's whole program, with pi's types. The server project
sets `skipLibCheck`, as the browser project and koa's own tsconfig
do. The branch on `main` in `checkApp` goes. Measured on koa: 3.3 s
cold, 2.1 s warm. Two consequences:

- The project emits declarations for the whole server graph,
  because the browser project reads the server modules' types from
  them. So an exported value of any module of the graph needs a type
  that can be named: where the inferred type names a type that its
  package does not export, the app writes the annotation (koa:
  `runBash` in `koa/koa-agents.ts`, `createView` in
  `koa/koa-view.ts`). A check without that emit was not designed: it
  needs another route for the server modules' types into the browser
  project.
- One copy of Node's types. The server project takes `@types/node`
  from the app's own `node_modules` when the app has it, and from
  the runtime's otherwise, so the types of the app's packages and
  the project's globals are one declaration.

### `koapp run PAGE [args…]`

There is no bare `koapp PAGE`, and no configuration file. The app's
root, for the bundles' paths, is the directory of the nearest
`package.json` at or above the page, as for esbuild (user); koapp
reads nothing from it. Without one the root is the page's
directory. A server module outside the root is a build error. The build
options are defaults and `--ko-` flags, which `koapp build`, `check`
and `run` take; `run` removes them before the app's arguments.

- The HTML is the file with the page's name and `.html` beside it,
  when it exists; the browser tsconfig is `tsconfig.json` beside the
  page, when it exists. koa needs no flag for these.
- `--ko-node-path DIR` and `--ko-external PKG` repeat. A flag's
  path is relative to the working directory. A `--ko-external`
  package stays a bare import in `koapp build`'s tree, where the
  install supplies it; in a tree of the cache, which has no
  `node_modules`, the build writes the import as the absolute path
  that the name has from the app's root, and a name that does not
  resolve there is a build error. koa holds its flags in two places:
  `koa/Makefile`, which its check script inherits, and the launcher
  `koa/koa`.
- **No files beside the bundle** (user): `--ko-file` goes. An app
  imports a file that it reads with an import attribute, `with {
  type: "text" }` or `with { type: "json" }`, and the build puts it
  into the bundle; the check has a declaration for a text module. So
  a built app does not need Node's support for the attribute. Only
  an app's sources that run outside the build need Node's
  `--experimental-import-text`: koa's tests, visual checks, measure
  and prompt dump pass it. pi takes a skill as a path, so koa
  imports `skills/ko/SKILL.md` as text, writes it at its start into
  a temporary directory that the process owns, gives pi that
  directory, and removes it in its teardown.

1. **The slot** (user). `$XDG_CACHE_HOME/koapp/KEY/`, default
   `~/.cache/koapp`, on macOS and Linux alike, as ko's own paths: a
   build can be made again, so it is cache and not state, and it is
   not in the app's tree. The key is the hash of the page's absolute
   path and the `--ko-` build flags, so two checkouts never share a
   slot. The check state of `checkDir` moves there too, as `check/`;
   `ROOT/build/koapp` goes.
2. **Trees are immutable.** A build is `trees/TREE/` in the slot,
   with the layout of `koapp build`'s share tree. `TREE` is the hash
   of the build identity, the document as written, the server
   bundle's map: the name names every byte of the tree. A tree
   appears by one rename of a whole directory and no file in it
   changes after that. Only the sweep moves or removes a tree. Restoring a session starts many koa panes at once, so no
   start may fail because another start published.
3. **The stamp is the pointer**: the file `current` of the slot,
   replaced by rename. It names the tree, koapp's `cli.ts`, the
   page, the build flags (for `restart`) and each input with its
   size, mtime and content hash. One read gives the inputs and the
   tree's name together, so a hit never pairs the inputs of one
   build with the tree of another; a symbolic link with a stamp in
   the tree would need a file of the tree that changes. The inputs:
   the files of both graphs outside `node_modules`, the HTML, the
   imported text and JSON files, the tsconfigs,
   `node_modules/.package-lock.json` of each `node_modules` that a
   graph read, and koapp's build sources with its own lock marker.
   The tsconfigs are the ones the build read and each file that
   they extend by a path. A lock marker that does not exist is
   recorded as absent, and a hit needs it absent still; a change in
   that `node_modules` is then not seen. A new file that changes a
   resolution and no input is not seen either; removing the slot
   clears it.
4. **A hit** is: `current` read once; every stat equal or, for a
   changed stat, an equal hash (a new `current` with the new stats
   then replaces it); and the tree's directory takes a new mtime,
   which is the tree's last use. If the tree is gone, it is a miss.
   A warm start reads no source and loads no esbuild or TypeScript.
5. **A miss** builds without the type check into a temporary
   directory of the slot, renames it to `trees/TREE`, then replaces
   `current`. When the tree exists already, it has the same content
   by its name: the miss sets its mtime before it uses it or
   replaces `current`, and removes its own copy. An input that goes
   during the build fails the build. The start runs
   the tree that it built or found, whatever `current` names by
   then; so two starts that miss need no lock, no validation of the
   other's tree and no second attempt. A failed build prints its
   errors and exits 1, and `current` does not change.
6. **The start** is `process.execve` of `node --enable-source-maps
   SLOT/trees/TREE/server.js args…`: the start of an installed
   launcher, with the pid kept and no build tool in the process. A
   page with no server module has the same bundle with an empty
   registry.
7. **The sweep** runs after a miss's publish, where the start has
   paid for a build already; a warm start does not read the cache
   directory. The age is the last use, not the build time: a start
   sets its tree's mtime, and the runtime of a source install sets
   it again each day while it runs, so a tree that runs is never
   old. The sweep takes a tree that `current` of its slot does
   not name and that was not used for 30 days: it renames the tree
   to a retired name, looks again at its mtime and at `current`,
   and then removes it, or renames it back when it came into use.
   So a tree goes in one step, and a miss that wants its name
   either set the mtime first or finds no tree and publishes. A slot whose every
   tree, the named one too, was not used for 30 days goes whole
   (a checkout that is gone): `current` first, then a second look at
   the mtimes, then the trees. It is best effort and ignores
   errors. One window stays: a start of a slot that was idle for 30
   days, in the moment of its removal, fails at the load; the next
   start builds.

A tree of the cache is a source install, a case of the runtime's
`Install` type: the runtime knows its own tree from its bundle's
path and the slot two directories above. A built app has no slot,
and nothing changes for it.

- **`refresh()`** does not build. A built app answers from the
  manifest beside its bundle, as now. A source install reads
  `current` once: its own tree is `current`; for another tree it
  reads that tree's manifest, and answers `server` when the server
  hash differs, or serves that tree's document and answers `page`.
  A tree does not change, so the read needs no second look at the
  manifest. So `/reload` reloads the pi sessions and takes a page
  that is already published by another `koapp run` of the page.
- **`onRestart(f)`** is new in `ko:app`, with `f: () => { args:
  string[]; env: Record<string, string> }`. It is the app's answer
  to "how does this app start again", for every restart: the app's
  own and the watcher's. The runtime calls it once, synchronously,
  before the stop, so the stop's deadline cannot lose the answer.
  `env` is added to the new process's environment only, never to
  this process's, so no child of the app sees it. Without a
  registration the answer is `ctx.argv` and no `env`. An app
  registers at most one, in its init.
- **`prepareRestart()`** is new in `ko:app`. It finds the command
  of a new start now and throws when there is none; it returns `()
  => void`, which asks `onRestart`, stops with the reason `restart`
  and then replaces the process with that command. Two steps,
  because an app answers its page between them, and a restart that
  cannot run must fail before that answer. A source install runs
  `koapp run PAGE` with the page and flags of `current` and the
  arguments, which builds on a miss; a built app runs the launcher
  of its name that `PATH` names at the preparation
  (docs/design-koa.md, "Reload, restart and failure"). The runtime
  adds its own `--ko-` options again. An `execve` that fails after
  the stop is printed, and the process exits 1. `KOA_CHECKOUT` and
  koa's own `execve` go.

**Watch.** `koapp run PAGE --ko-watch` replaces `koapp dev` (user):
`dev.ts` becomes the watch mode of `run`, with its process model
(koapp stays the pane's program and loads the bundle with the
runtime outside it), the error overlay, the dev
stream and the background type check. A page change swaps the
document and reloads the pages; a server change stops with the
reason `restart` and restarts in place. Each watch has a
working directory of its own, `watch/ID/` in the slot, which it
writes in place and removes at its stop; it publishes no tree and
does not replace `current`, so two watches and a plain run of one
page do not meet. The restart in place gives the directory with the
prepared bundle to the new process as `--ko-watch-restart=DIR`,
which starts from it without a build. A prepared restart under watch runs
`koapp run PAGE --ko-watch` without that option, so it builds. Both
ask `onRestart`, so a server edit keeps koa's session and token. The
sweep takes a watch directory that was left, by the rule of a
tree. Under watch an edit of koa's program ends
the running work at once, so watch is for page work. `koapp build
--watch` and `make -C koa watch` go.

`koapp build PAGE --out DIR [--name N]` stays, for a release and for
the tests that run the built tree: it type-checks, writes the
launcher, and its tree has no stamp.

### Installed koa, and a checkout

- **Installed koa ships prebuilt, and a host never builds** (user):
  the release packs `koapp
  build`'s launcher and tree, and the host needs Node and pi, no
  `koapp`. The reasons: koapp's packages are 43 MB and specific to
  the platform, a build also needs koa's `node_modules`, the tarball
  is 3.7 MB for every platform, and a host start can never fail in
  a build. A runtime image takes the same tarball.
- **A checkout** runs `koa/koa`, a shell script in place of
  `koa/koa.ts`: it brings the three `node_modules` up to date
  through make, then `exec`s `koapp run page/page.ts` with koa's
  flags and `"$@"`. For page work: `koa/koa --ko-watch`.

### Deleted

`--main` and `main` of `AppOptions`, with the branch of `checkApp`
and its fixture `testdata/app/main.ts`; the name `@kido/app`;
`serve` in the API; the flags `--html`, `--tsconfig`, `--external`
and `--node-path`; `koapp dev` as a command and `koapp build
--watch` with `watchBuild`; `koa/koa.ts`, `KOA_CHECKOUT`;
`koa/koa-args.ts`; `koa/koa-resume.ts` with `pickSession`; koa's
signal handlers; in `koa/Makefile` the `SUPPORT` and `skills` copy
rules and `watch`; exit 127.

### Units

Each lands on `node-app`. koa's program tests keep running the tree
of `make -C koa build`. Unit 2 changes ko with koa.

1. **`onInit` and the runtime's start and stop**, in `webview/app/`,
   with the rename to `ko:app`; `--main` still works. Tests: the
   inferred type of `args` (a type test for each item kind); the
   parser's table (each form, each usage error as 124, `--help` as 0
   with every item's text, both before anything is served); a name
   in two specs exits 1; the document is served while an init has
   not resolved, and a call made then answers only after it; the
   init order and the reverse teardown order; each signal and the
   view's end give their reason; `stop()`; the deadline ends a
   teardown that hangs; a rejected init runs the earlier teardowns
   and exits 1, `UsageError` 124; `onInit` after the start throws;
   `--ko-browser`; an unknown `--ko-` word.
2. **koa on `onInit`.** koa's spec and init, the cut of the options,
   `--ko-browser` in ko and koa, `--main` and the check branch go.
   Until unit 5 the runtime has an interim `restart(file, args,
   env)`: it stops with the reason `restart`, closes the view, then
   runs `execve` of that command with `env` added; koa
   still chooses the command (`KOA_CHECKOUT` or `koa` on `PATH`).
   Tests: the page shows `starting` before pi loads; a missing pi is
   `failed` in the page and Start again starts; a usage error prints
   and exits 124 with no page; `SIGINT` writes the OSC 7577 `clear`
   and `SIGTERM` does not; `/restart` keeps `--name` and
   `--ko-browser`; ko's argv for `browser: true`; `koapp check` of
   koa in its time limit. The update of the present tests has the
   time box of AGENTS.md; the manager reports what is left.
3. **`--resume` in the page.** Tests: `picking` arrives before the
   SDK loads; no pi session exists before the choice; a choice
   starts that file; Escape starts a new session; a location
   `session` skips the picker; visual snapshots of the picker at
   start.
4. **`run`, its cache and the build flags.** Tests, on the fixture
   app: the root and the defaults from the page's place, with
   another working directory; a second `run` builds nothing; a
   touched input with equal content is a hit; an edit of the page,
   of a server module, of an imported text file, of the HTML and of a
   lock marker each rebuild; another flag or another checkout is
   another slot; the slot is under `XDG_CACHE_HOME`, given in the
   child's environment; a second build of other content leaves the
   first tree whole and a process that runs it serves on; many
   starts at once, hits and misses, all start; a tree that
   `current` does not name goes at the next miss after 31 days
   without use and stays after 29; the named tree stays; a slot with
   only old trees goes whole; a failed build leaves the
   slot and exits 1; two runs at once leave one whole tree; `run`
   keeps the pid; koa's built tree has the present files, less the
   picker's two.
5. **Watch and restart; koa moves.** `dev` becomes `--ko-watch`; its
   tests move with it, and one passes `--resume` to the app.
   A prepared restart runs `koapp run` again with the flags of `current`, and in a
   built app the launcher on `PATH`; `refresh()` takes a page that
   another run published. koa's reload and restart tests move from
   `KOA_CHECKOUT` to these; `koa/koa` starts koa in a browser.

## The command

`Command::Webview` replaces `Command::Page` when koa and kodiff move
to this runtime (user). `Command::Argv` and `Command::Shell` are not
part of this plan (user).

## Open questions

1. **The fields of `Command::Webview`.** `Command::Page` needs an
   absolute argv and does not use the login PATH. Recommendation:
   `Webview { name, args }`, which runs `<its ko> shell -- NAME`, so
   the login PATH finds the app and Node as it finds koa now; decide
   it in the plan of the move, with the `Koa` case and the `Config`
   case of plans/webview-panes.md.
2. **Sharing the launcher's Node check.** `koapp`'s launcher copies
   the Node gate of `koa/bin/koa`, which `kodiff/bin/kodiff` also
   has; one shared prefix would keep the minimum in one place.
