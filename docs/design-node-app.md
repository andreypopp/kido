# Node apps: `ko:app` and `koapp`

An app is TypeScript. Its primary runtime is the browser: the entry
runs in the page pane's WebKit view. A module whose first statement
is the directive `"use server"` runs in Node, as the page pane's
program. The page imports the exports of such a module and calls
them; the build replaces the module in the browser bundle with stubs
that send each call to the server. A module that a server module
imports runs on the server.

ko does not change for an app. An app is a page program
(docs/design-webview.md, "Page panes"): ko starts it, gives it a
serve stream and proxies its page. ko has no knowledge of the RPC.

The rules of the boundary:

- An export of a server module is an async function: a call, a
  stream (an async generator) or a byte call (a result of `Blob` or
  `File`). Arguments and results are JSON. The one other argument
  type is `Upload`, which carries bytes.
- The browser imports no `node:` module. Server code has all of Node
  and npm.
- Enforcement is static only: the build's syntactic checks and a
  type check. The boundary does no runtime validation. A value that
  has another type than it declares (a cast, an `any` of a library)
  crosses as
  `JSON.stringify` gives it: a `Date` arrives as a string.

This file is for a developer of the runtime. The guide for a person
who writes an app is
[webview/app/README.md](../webview/app/README.md).

koa runs on the runtime (docs/design-koa.md); "koa's measured
slice" holds the measurement of its feed. kodiff runs on it too, as
a plain app with one process for each pane (docs/design-kodiff.md,
"Program and page").

## The pieces

The package is `webview/app/`, `ko:app`, beside the webview SDK
(`webview/index.ts`), which it uses. No npm package publishes it;
`koapp` is a Homebrew package ("The installed koapp").

- `client.ts`: the browser runtime: the stub factories, `url`,
  `onProgress`, `TransportError` and the page's selection (`ko`).
- `server.ts`: the Node runtime: the dispatcher, the served page,
  `encoded`, and the registration and dev hooks of the
  runner.
- `lifecycle.ts`: `onInit`, `restart`, and the runtime's start and
  stop of the process and of each tree ("The shared host").
- `voice.ts`: `onVoice` and its types ("Voice").
- `host.ts`: the host's side of `ko webview attach`: the listener
  and one link for each stub.
- `args.ts`: the argument spec, its types and the runtime's parser.
- `app.ts`: the server side of `ko:app`, with only the names that
  an app uses. The runner's hooks are not in it, so `ko:app`
  gives an app no way to enable the dev route.
- `types.ts`: `Upload` and `RpcError`, which both halves export. It
  has no imports.
- `build.ts`: the esbuild plugin, the two bundles, the document, the
  build identity, the install and the type check.
- `schema.ts`: the OpenAPI document of `koapp schema` ("The
  schema").
- `dev.ts` and `watch.ts`: the watch mode of `koapp run`;
  `dev-page.ts` and `dev-diagnostics.ts`: its overlay in the page
  and the diagnostics that it shows.
- `cli.ts` and `bin/koapp`: the tool, with `build`, `check`,
  `schema` and `run`.
- `run.ts` and `slot.ts`: `koapp run` and its cache slot.
- `path.ts`: the lookup of a command on `PATH`.
- `json.d.ts`: the types of the signature check.
- `examples/shelf/`: an example app that uses every form of the API.
- `webview/document.ts`: the inline document and its hash.

`ko:app` resolves through the build, not through `package.json`:
an app outside the package has no `node_modules` link to it. The
scheme says so, as `node:` does, and no npm package can take the
name. The
plugin maps the name to `client.ts` in the browser bundle and to
`app.ts` in the server bundle, and each generated tsconfig has
the same mapping in `paths`. `RpcError` is one class on both
sides, so a shared module can throw and test it alike.

## Transport

The RPC runs over plain HTTP: one POST for each call, one
`EventSource` for each stream, and the close of a request as its
cancel. A multiplexed WebSocket was rejected. The facts:

- It is koa's transport (docs/design-koa.md, "Requests and
  delivery"), so a call has exactly the cost of a koa request.
- ko already bounds, cancels and back-pressures each proxied
  request: WebKit's `stop` closes the proxy connection, the program
  gets `cancel` (docs/protocol.md, section 16), `ko webview serve`
  closes that request's Unix connection, and Node reports the close.
  A slow response does not block the other requests of the pane.
- A WebSocket in Kido.app is a script shim over base64 messages
  (docs/design-app.md, "Webview panes"), with a 64 KiB message limit
  and a bounded queue. One multiplexed socket would need its own
  flow control and cancel for each stream; a large reset would delay
  every call behind it, and one reconnect would fail every call in
  flight.
- An open-ended `fetch` body can hold its last bytes in WebKit (bug
  322545, pinned by `WebviewPaneTests`). So a stream is an
  `EventSource`: a GET with no body, its arguments in the URL.

**Budgets.** Kido.app runs at most 6 fetches of one page at once
(`maxActiveFetches` in `app/App/WebviewPaneView.swift`), and a plain
browser has the same number of connections for each host. Every
request of the page counts: a call, a stream, an upload request and
an `<img>`. Without a budget, a page with 6 open streams makes every
call wait with no error. So the client runtime holds:

- at most 4 open streams for each document (`MAX_STREAMS` in
  `client.ts`); the fifth open fails at once;
- one active upload call for each document (`MAX_UPLOADS`); a
  further upload call waits in the page, with no request, until the
  active one ends. Two upload calls whose functions wait on each
  other could otherwise hold every free slot.

The full count of the 6 slots:

| Use | Slots |
| --- | --- |
| App streams | at most 4 |
| The data stream of `ko:app/data` ("Page tools") | 1, from the first operation |
| The dev stream of `--ko-watch` | 1 |
| One active upload call | 1 |
| Short data POSTs | at most 2, one for each lane |
| Ordinary `/@rpc/` calls, byte calls and images | the rest |

Four app streams and the data stream leave one free slot, which is
sufficient for all data operations, because each POST ends as soon as
the server admits it. With `--ko-watch`, the dev stream takes that slot,
so a page that uses `ko:app/data` can have only 3 app streams there.
The overlay and the data module each set a flag on `globalThis` for
this. Long `/@rpc/` calls or an upload can still take the last slot and
thus delay a transaction. This is not solved: a call that takes long
does not fail, but it holds its fetch.

The server's cap, `MAX_IN_FLIGHT` for each pane
(`ko_wire/src/protocol/webview.rs`), does not change. It counts all
clients of the pane, and the page's cap binds first. A higher cap
needs a raised descriptor limit of the server and a raised stream
limit of Caddy for remote clients; an app that needs many streams
sends tagged records on one stream.

## The runner

An app is a page program. `Command::Page` starts its launcher from
an absolute argv with the server's environment, not the login PATH,
so Node must be on the PATH of the server itself. In a terminal
pane the same program shows its page in webview mode. Outside a
pane `serve` uses the SDK's browser target and prints the page's
URL, so the three cases of the SDK hold for every app.
A built app is a launcher and a share tree with the
document and the server bundle, and needs no `node_modules`: each
bundle holds its runtime and its npm packages, except the packages
that `--ko-external` names. The launcher checks for Node 24 or later on
the PATH and runs Node with
`--enable-source-maps`: the server bundle's map is installed beside
it, without the sources and with paths relative to the app's root,
so a stack names the source files and no path of the build host
ships. The page has no map. ko, ko-bin and Kido.app ship no app
and no `koapp`, which is a package of its own ("The installed koapp").

The server half runs where ko starts the program: on the server's
host, or inside a runtime when the command names one
(docs/design-runtimes.md, "A page pane in a runtime"); there the
image needs Node and the app. The browser half runs in the client
that shows the page.

**Trees.** A tree is what one pane has: its arguments, environment,
launch directory, admission, teardowns and the values of its inits.
The process is the host: the signals, the served page and the set of
trees. A tree's binding is `own` (the process's own facts, its
lifetime is the view's end, its end is the process's exit, its
restart is `execve`) or `attached` (the facts of a stub's record,
its end is the stub's connection, its exit and restart are records,
"The shared host"). Every step that differs dispatches on the
binding in `lifecycle.ts`. A plain app is a host with one `own`
tree.

**The start.** The generated server entry imports every server
module statically and registers each under its id, so no request
runs before every module is evaluated. A module of the server graph
registers its startup with `onInit` while the bundle evaluates; a
later call throws, because the start has already read the specs.
The entry then starts the app. The
server is a `node:http` server that the runtime gives to the SDK's
`webview()`, so the surface, `status`, `end` and `close` stay the
SDK's. It answers `/@rpc/` and serves the document for a GET of `/`
with any query; everything else is 404. It has no raw handler:
calls, streams, uploads and byte calls carry everything. In a
terminal pane the runtime shows the page over the terminal, so an
app started in a shell appears.

**Arguments.** The runtime parses the arguments against the specs
of every `onInit` and its own `--ko-` options before it serves
anything, so a usage error (124) or `--help` (0) never opens a
page. One parser and one help text serve every module of the app,
so a conflict between two specs is the app's fault and exits 1 at
the start. The grammar is strict on purpose: short options take no
clusters and no attached values, and a value that starts with `-`
needs `--name=VALUE`, so a mistyped option never becomes a value.
The runtime's own options have the prefix `--ko-` and never reach
the app's `argv`, which an app keeps only to restart itself with
the same arguments.

**Init.** The runtime serves and shows the page first, then runs
the inits one after the other in the bundle's evaluation order.
An init takes the pane's facts from its context (`Init` in
`lifecycle.ts`), never from `process`: the arguments, the
environment, the launch directory, the pid of the pane's program,
whether the pane is a terminal, a writer to the pane's stdout, and
its tree's `stop`. A spec's `take` names environment variables that
the runtime removes from the tree's environment before it serves
and gives only to that init, so no child sees them. An init's
result gives its `value`, which the accessor that `onInit` returns
reads for the tree whose listener took a call; the call's signal is
the key, so a server function passes its signal.
Calls and streams wait until the last init resolves, so a function
never sees a half-started app; once a stop starts, they get 503 and
the held ones are released, so no function runs against resources
that a teardown releases. The document does not wait: a page
shows its own starting state, and an init stays short and moves
long work to the background. A rejected init stops the start: the
teardowns of the inits before it run with the reason `failed`, and
the exit is 1, or 124 for `UsageError`, the rule between options
that a spec cannot say.

**Stop.** The runtime owns `SIGTERM`, `SIGINT`, `SIGHUP`, the
view's end, uncaught exceptions and the error events of stdout and
stderr, so an app installs no handler of its own; an app stops its
tree with the context's `stop`. An init's `exit` hook runs
synchronously at the exit of the process, for each live tree, and
its `fault` hook runs after an uncaught exception only in an `own`
process: in a host, a fault ends every tree with no teardown. The teardowns run in reverse order under one
deadline of 5 s for all, so a hung teardown cannot keep a pane's
program alive. The reason is the teardown's argument and not state
of the app, because it exists only at the stop. The close keeps
webview mode only for `restart`, where the next process shows the
same page. A second signal during a stop changes nothing, except in a
stop for `restart`: the pane can go away there, and then no next process
comes. The runtime then runs the optional hook `abandoned` of each init at
once, also while the teardowns still run, and ends the tree instead of
the restart. It does not wait for the teardowns, because ko kills the
program of a pane 250 ms after the hangup. An app whose work goes on over
a restart ends that work in this hook.

**Control-D** stops the tree with the reason `user` (user decision: the
key ends each app from each screen, always). The runtime owns it and
not the app, because an app would need a handler for each of its
screens and has none before its code runs. `control-d.ts` is one
function. The build puts its text into the document as a script of its
own before the app's script, also in the watch's placeholder. So the
key works when the app's script fails or is not there yet. It listens
on the window in the capture phase and takes the key from the page,
also from a text field and while an input method composes. A held key
counts once. `keepControlD()` in the page is the only way to keep the
key. The runtime does not look at who handled the event, because an
editor component can bind Control-D without the app's knowledge
(CodeMirror does). kodiff keeps it for half a page down. `beforeStop()`
gives the page at most 1 s before the request, inside the 10 s of the
repeats; koa saves its drafts there. A native
field of Kido.app that has the focus, such as the find bar, gets the
key before the page.

An installed server serves only a page built beside it. The start
reads the manifest, the document and the manifest again ("The
build"); a manifest that names another server hash, or none, makes
the start fail, so an old server never serves a new page that would
get `reload` for ever. The next start takes the new bundle. With an
equal server hash, the served build is the manifest's, also when a
page-only rebuild made it newer than the bundle's own. The watch's
placeholder after a failed first build is its own case, with no
manifest.

**Refresh.** `refresh()` (server side, in `ko:app`) can take a newer
page without a restart. It answers from the installed manifest:
`server` when the server hash differs, and then nothing changes,
because a page runs only beside the server bundle it was built
with; `current` when the build is the served one; `page` after it
serves the new document and its dispatcher takes the new build
identity, so a page of the old build gets `reload` on its next call
or stream. The swap aborts the uploads of the old build at once,
through their calls' signals, because their page can never finish
them. An unreadable manifest, or one that changes during the
read, is an error and changes nothing. An app gets no way to pass a
document: the runtime alone decides which page it serves. The watch's
page swap goes through the same swap, so `refresh()` after it
answers `current`. The page is the host's, so a swap reloads the
page of every tree.

**The shared host.** A build with `--ko-shared` ("The build") can
share a process among panes with the same key in one ko session.
Its launcher has three paths. With `--ko-browser`, with
the app's own-process flag ("The build"), outside a pane, or when
no `ko` is on `PATH`, it runs Node as a plain app. With
`--ko-host=SOCKET` it runs the host, with
`--max-old-space-size` at half of the physical memory, because one
heap holds every tree. Otherwise it replaces itself with `ko webview
attach` (docs/protocol.md, section 16), which starts no Node. The key
contains the server hash, the value of each variable that `--ko-shared`
names and the generation, if any ("Generations"). With the other
parts equal, a new server bundle gets a new host, and a page-only
build keeps the host. Those variables also reach the
host's own environment; the rest of it is the login environment.
The host listens on the socket (`0600`), grows an `attached` tree
for each stub's `attach` record, and ends when its last tree ends,
or 10 s after its start without a tree. It closes its listener
before the teardowns, so a later stub starts a new host. A usage
error and `--help` reach the stub as `exit` and `output` records.
`restart()` replaces the host: it closes the listener, asks each
tree's `restart` answer, and sends each stub its own `restart`
record with the tree's whole environment. Stubs with the same new
key meet in one host. If a restart answer throws or the host has an
uncaught exception, the stack goes to the log, the process exits 1, and
each stub ends with the log's tail. The SDK's `Remote` target lets
the stub, not the SDK, run the serve bridge (docs/design-koa.md,
"The webview SDK").

The stub runs the launcher in its own directory, which can be
deleted, also when a new directory has the same path. `ko webview
attach` fails there. So each restart answer names a directory that
exists in `KO_APP_CWD`: the directory of the tree by its path, else
the `cwd` of the app's `restart` answer, else the home directory. The
launcher goes there only when its present directory does not resolve.
The shell of the launcher then prints one `getcwd` error first.

For both the check and the move of an attached tree, the runtime
looks for the launcher on the stub's `PATH`. Relative and empty
entries start at the stub's launch directory, not at the host's
directory. If the launch directory is gone, the stub needs an
absolute entry: it must find the launcher before the launcher can
repair the directory. The check process starts in the directory
that `KO_APP_CWD` names. If another directory now has the original
path, the host sees the new directory, but the stub can still be in
the deleted one. The host has only the path and cannot detect that
difference.

**The start of Node.** The launcher starts Node one time. Node loads
`start.cjs` before the imports of `server.js`: it refuses a Node
below 24 and turns on the compile cache, which else would miss the
packages outside the bundle. The launcher reads the size of the
memory with `sysctl` or from `/proc/meminfo`. The `package.json`
beside `server.js` only gives the module type, so that Node does not
parse the bundle to find it.

**Generations.** Unlike `restart()`, `Init.generation` acts on one
tree. The app can leave the other trees on the old host or coordinate
several moves with the same id. The runtime does not select a group
or commit its moves together. For koa's process-wide policy, see
design-koa.md, "Reload, restart and failure".

A *generation* is an id that the app chooses.
The launcher takes it from `KO_APP_GENERATION`, else from the file
`NAME/generation` in `$XDG_STATE_HOME` or `~/.local/state`, and adds
it to the key, so another generation is another host, with the same
server hash too. An id that is not valid counts as none. The runtime
takes the variable out of a tree's environment, so no child gets it,
and puts it back into each restart answer.

`Init.generation` has the current `id` and two steps:

1. `check(id)` runs the app's launcher with `--ko-check` and the
   tree's restart answer. For an attached tree the check stub starts
   or joins a host, as for a pane, because only `ko webview attach`
   knows the name of its socket. The
   host makes a *check tree*: it serves nothing, runs the optional
   `check` of each `onInit` with the parsed arguments, and prints the
   problems as one JSON line. A successful check tree stays if no
   normal tree is live. It keeps the host alive until the first normal
   tree attaches or 5 minutes pass. The host gives the check 60 s and
   the caller waits up to 70 s for an answer. The stub's stdin
   is a FIFO that is open in both directions, because the stub of a
   page pane ends at the end of its stdin and must outlive the old
   host.
2. `prepare(id)` asks for the restart answer again and finds the
   command. A failure throws before the tree stops. For an attached
   tree the returned function writes the generation file, then ends
   the tree with the `restart`
   record to its stub only. The file sets the default generation for
   later launches that read it. It does not change any running tree.
   A file that cannot be written is reported, and the pane still moves.

The file is written at the move and not at the check, so a reload that
is cancelled sends no new pane to the new host. An `own` tree writes no
file: its check is a child process that prints and exits, and its move
is `execve`. In a browser it gives its port to the new process in
`KO_APP_PORT`, and that process opens no new tab. No process listens
between the two, so a tab must connect again, and a page that the user
loads in that time fails. If the port is taken, the new process uses
another one and opens a tab. A watched run has no check. Reuse of the
same host key selects the same live host, with its loaded modules. An
app that needs fresh modules can choose a new generation.

A shared app keeps its state for a pane in its init's value, because
a module-level variable is state of the host, shared by every pane.
Its teardown releases everything of its tree, because the host
continues. Code of a dependency that reads `process.env` or
`process.cwd()` gets the host's values.

### The title of the pane

The runtime gives the pane the page's `document.title`. Until the page
has one, or when it is empty, the title is the app's name: `name` in
the `app.json` beside a `page.ts`, else the directory of the
`page.ts`; for a file app `title` of its `export const app`, else the
file name. An installed app uses its installed
name. The tab shows the title of its focused pane, so it follows too.

A small script in each document (`webview/app/page-title.ts`) reports
the title, also in a page that does not import `ko:app`.
`webview/app/title.ts` writes it. The title is
untrusted text. The runtime replaces control and format characters and
cuts it to the limit of a status title before it writes it, because
the text can go into an escape sequence. It sends only the latest
title and has at most one write in work.

A page pane gets the title in its root status record. A terminal pane
gets the same record by OSC 7501, and OSC 0. The record is necessary: a
shell with OSC 133 gives the row the running command line as its title,
and only the title of a record comes before that
(design-program-status.md, "`Terminal`"). OSC 0 is for a shell without
it. The route does not write the record in a terminal, because there it
would bind to no program. The runtime reads the shell's title before its
first write. It writes that title back and clears the record when
the app ends, also after an uncaught error. The clear has no ID, so it
removes all records of the terminal. After the app's own `view.status()`
the record is the app's, and the end does not clear it. A process that
is killed cannot write at its end. The next prompt then clears the
record, and the next title of the shell replaces the old one. A restart in place gives the shell's
title to the next process, which would else read its own.

An app that sets its own title says so with `title: false` in its
`onInit` specification, as koa and kodiff do. The runtime also stops
after the app's first `view.status(…)`, whose record would lose its
fields to the next title.

The dashboard uses the same module for a fixed title, the name of the
project directory and "dashboard".

## The build

`koapp build` bundles, checks and installs; `koapp check` bundles
and checks. One build makes both bundles, with the package's own
pin of esbuild, the same version as koa's.

1. **The browser bundle.** The plugin loads each source file. A file
   whose first statement is `"use server"` is not bundled: the plugin
   returns a stub module and records the module's exports. The
   directive at another place is an error, and so is an import of
   `node:` or a Node built-in, with its import chain.
2. **The exports.** The plugin reads each export's name and kind
   through the TypeScript API (`typescript/unstable/sync`, which is
   why TypeScript has an exact pin): a `Promise` result is a call, a
   `Promise` of the platform's own `Blob` or `File` is a byte call,
   an `AsyncGenerator` is a stream, and a parameter of exactly
   `Upload` is an upload position. A same-named type of the app is
   not `Blob` or `File`, and a `this` parameter takes no position.
   Each value export must be an `async function` or `async
   function*` declaration; a default export, `export const`, `export
   *` and a re-export are errors. Type exports pass.
3. **The stub.** One line for each export, which calls the client
   runtime's factory for its kind with the module's id (its path
   from the app's root, without the extension) and its name. The
   factories are imported under names that no export can take.
4. **The server bundle.** ESM, one file, generated from the recorded
   exports: the registry `{ calls, streams, bytes }` for each
   module, then the start. One bundle gives one instance of each
   module, so server modules share state.
5. **The document.** One HTML response with the script and the
   styles inline (`webview/document.ts`), from the app's HTML file or
   the default one, which has the look of `base.css` ("The base
   look"). The proxy's CSP permits it
   (docs/design-webview.md, "Sandbox boundary").
6. **The build identity.** The hash of both bundles and the document
   source, written into both bundles after the hash, so it does not
   depend on itself. Each call and stream sends it, and a server
   with another identity answers `reload`. This is koa's rule "one
   install is one build" (docs/design-koa.md, "Reload, restart and
   failure"): there is no protocol version. The server bundle also
   carries the hash of its own code, the server hash, which tells
   a page-only change from a server change. When the app root has
   the `openapi.json` of `koapp schema` ("The schema"), that file
   is also an input of the build identity, and the page's script
   declares its `info.version` as `__APP_SCHEMA__` after
   `__APP_BUILD__`. A client that reads the document before it
   connects, such as the phone at discovery, compares that hash with
   the schema that it was built from: a missing or different hash
   means that the app is of another wire.
7. **The publication.** The install writes every file under a
   temporary name, then renames each into place, and the manifest
   `build.json` (the build identity and the server hash) last; it
   removes the old manifest before the first rename. An error while
   it writes leaves the last install whole; a rename that fails
   after another succeeded leaves no manifest, so the install counts
   as incomplete until the next build. The watch's page-only write uses
   the same publication.

A module that both graphs import is in both bundles. A module with
state that both import is a fault that the build cannot see.

`--ko-shared[=VAR,...]` makes the launcher of the shared host ("The
shared host") and turns on its check ("The static checks"). It must
be a build fact, because the launcher decides before Node starts. A
VAR is in the host's key and in its environment; `PATH` and ko's
pane identity variables are refused. `--ko-host-file=PATH` names a
server module that may read the process's facts on purpose, for the
whole host. Both flags are in the slot's key.

`--ko-command=NAME,…` (`build` only) names the commands of the app
(`commands` of its specification, `webview/app/args.ts`): work in the
terminal, without a page. In a pane the launcher of a shared app becomes
`ko webview attach` before Node starts, so it must know the names: with
one of them as the first word it runs Node in the terminal instead. Only
the first word counts, so a positional argument of an app without
commands never changes its meaning. `start` in
`webview/app/lifecycle.ts` runs the command before it binds a port or
asks ko for anything. koapp does not compare the two lists, because the
specification exists only when the bundle runs. A test of the app must:
koa's is in `koa/koa-build.test.ts`.

`--ko-own-flag=NAME` (`build` with `--ko-shared` only) names one
flag of the app. The launcher runs Node without a stub if it finds
`--NAME` as a whole argument before `--`, also for `--ko-check`.
It passes the arguments unchanged. The app declares the flag in its
specification and keeps it in its restart answer. The flag selects
the process, not the browser.

`--ko-plugin=PATH` (`build`, `check` and `run`; it can repeat) is
the one build hook. PATH is a module whose default export is one
esbuild plugin; the CLI resolves it against the working directory.
The plugins go first, in the order of the flags, in the browser
bundle only: the server bundle never sees them. A plugin can set
`initialOptions`, such as `minify`. The paths are in the slot's key,
and each plugin file is an input of the stamp, so a changed plugin
is a miss; a warm start does not load a plugin. Under watch, a
changed plugin file restarts the watch process fresh, because Node
caches a loaded module. A file that the plugin imports is not an
input. kodiff uses the hook for module replacements inside
`node_modules`, `minify` and its bundle guards (docs/design-kodiff.md,
"Development and checks"). The runtime has no configuration file on
purpose; a plugin flag keeps the build a fact of the command line.

## Dashboard directory trust

The dashboard requires trust in the launch directory. This check is
not part of `koapp run`. After admission to a host terminal, the
supervisor must get approval from `webview/app/dashboard-trust.ts`
before it starts the dashboard, opens or connects to a database, or
reads project configuration or code. The gate uses only filesystem
metadata from the project. It does not create `.koapp`.

The terminal shows the resolved directory and asks one question with
yes and no. Services run as programs with the user's rights. Pages,
apps and agents in the session can read and change the data and call
tools without restriction. Trust includes future edits. It is not a
sandbox. Only `y` or `yes` gives trust. No answer, another answer or
end of input cancels the start.

A grant applies to one canonical path and directory identity, not to
its parent, its children as separate projects, or a replacement at
the same path. Yes is saved outside the project in `koapp/trust` under
the user's state directory (`XDG_STATE_HOME` or `~/.local/state`), so
the next start does not ask. The gate refuses links in the path. Each
directory of it belongs to the user or to root. `koapp` and all in it
must also have the private permissions; those of the directories above
are not checked. For a saved grant, the creation time
from the supervisor's open directory must agree with the gate's
filesystem check. On Linux the static broker sends none, because musl
gives a program no creation time, and a creation time of Node alone is
enough; a time that the broker does send must still agree. Node takes
it from `statx`. It is 0 where the file system has none, and the change
time where the kernel or a seccomp filter refuses `statx`. The change
time changes more often, so koapp then only asks again. If there is no
reliable creation time, the question says that yes counts for this
start only. If the save fails, the terminal says the same after the
answer.

The one yes covers all code that the services of the directory load. A
`.koapp/services`, a service file or an import can link out of the
project without another question: a trusted directory can run any code
anyway.

If `.koapp/services` is outside the project, its target stays the same
directory for one run. This keeps the run consistent. It is not a
second approval. An open directory prevents reuse of its inode. The
supervisor holds the launch directory open. The gate holds the external
directory open until the supervisor opens the same directory,
checks its identity and acknowledges the handoff. The supervisor keeps
both directories open for the life of the grant. The gate awaits the
runner's `handoff` callback before it releases its handle. The runner
must wait for explicit acknowledgment within the handoff deadline.
The supervisor must see the final success response, end of input and a
clean exit before it starts work.
The service host must call `checkProject` at discovery and use the
canonical paths from `servicePath` for each load or reload, including
the resolved imports. If the external target changes, the run stops and
needs a new start. The host must not ask for terminal input from a
running page.

To take back all trust, delete the directory `koapp/trust`. Each file
in it is one grant and contains the path of its project as `root`. To
take back the trust of one project, delete the file with its path
(webview/app/README.md, "Trust a project"). A dashboard that runs keeps
its grant until it stops.

No answer permits a link in place of `.koapp`, the database file
`.koapp/db` or its SQLite sidecars. The launch check does not secure
a later open. The storage owner must check these paths again when it
opens the database and protect them until it closes it.

## The hosted tools client

`webview/app/tools/client.ts` supplies `ko:app/data` to one generation
of a service module, and a connect function to its host. The binding is
private to the host. A module cannot select an endpoint and cannot
connect by itself: it exports a definition, and the host opens one
connection for it. The client does not start a broker or look for one in
the working directory.

Use the host grant for the handshake. Check the instance, session and
database against the binding before reading or creating credentials.
Use one connection for the handshake, any enrollment and the subsequent
authentication. Check both the name and the permanent ID in the
authentication reply. Send metadata only when the caller supplied it.
An empty string and an absent field have different meanings.

The host calls `ready()`. It and `listServices()` accept an optional
`{ signal }`. A service list keeps one entry per connection and the UTC
timestamp from the broker. The
service signal reports the end of the connection. The signal that a caller
supplies to an operation applies only to that operation. The host's
scope covers the whole connection, including startup ("Dashboard
service modules"). Register cleanup before opening a socket. Closing
a socket can cancel a caller's wait while credential publication is
still in progress. Cleanup waits for both the socket and the pending
credential work before the host can start a replacement.

Each authenticated service gets one data client on the same connection.
The host calls its `define` for the `tables` of the definition. The
service that `start()` gets has `execute`, `executeBatch` and `watch`, but
not `define`, `register`, `ready` or `close`: the host owns these. The
service cannot supply a different connection or a watch token.
See [Service data](design-ivm-data.md) for the value types, query
results and watch iterator. A service module has its own JavaScript
realm. Before validation the host copies the schema for `define`
from plain records and arrays. It does not call schema accessors.

To make several operations atomic, use `service.transact(async tx => …)`.
Inside that callback use `tx.execute`, `tx.call` or `tx.client`.
The service itself refuses work there, because it would wait for the lock
that its own caller holds.
The SDK sends a transaction handle only on a scoped SQL statement or
tool call. It does not expose the handle value to service code. See
[Transaction callbacks](design-ivm-data.md#transaction-callbacks).

The same authenticated connection carries tool calls in both directions.
Import `service`, `tool` and the schema builders from `ko:app/data`. The
host registers the `tools` of the definition in one batch before it
reports readiness. Use `search()`, `describe(name)`, `call(name, args)`
or `client<typeof todo>("todo")` to use another service's tools, where
`todo` is the default export that `import type` gives. The type checks
the name too. A
caller does not need to announce readiness to make a call. Search and
description include tools whose providers are offline. A call needs a
ready provider. A handler can use these methods on its context to call
another service. The new call uses the handler's service identity.
See “Service tool definitions and calls” below.

Use `service.tables(query)` and `service.describeTable(name)` to find the
tables of all services ([The table catalog](design-ivm-data.md#the-table-catalog)).

`webview/app/tools/socket.ts` keeps the handshake, enrollment and
authentication in sequence. The handshake deadline includes the time
to connect. After authentication the calls can overlap.

A request waits in the client when the connection has enough open work.
It does not fail for the number or the bytes of the requests before it.
An aborted request that still waits sends nothing. The kinds of request
wait for different things:

- **The common window** holds data requests outside a transaction, the
  start of a transaction, `define`, `watch`, `register` and `ready`. The
  client sends 32 of them and 8 MiB at a time, or one larger request, in
  the order of the calls. A larger window needs flow control for the
  results: a client that does not read for a short time could otherwise
  overflow the broker's output.
- **`listServices`, `search`, `describe`, `tables` and `describeTable`** have
  a window of their own. A transaction callback can use them while the writes in the common window
  wait for that same transaction.
- **Statements and tool calls of a transaction, and its commit,** wait
  only for the earlier requests of the same handle. One is open at a time,
  because the broker refuses a second one. A tool that the transaction
  calls gets a handle of its own. A rollback does not wait: the client
  rejects the requests of the handle that it did not send.
- **Opening watches** have a window of their own with the same size as the common
  one, so slow first queries do not hold back the writes.
- **Everything else** goes at once: `next` of each watch, a cancel, a tool
  return and a tool call outside a transaction. Such a call does not wait
  in a queue, because its own caller can hold the place that it needs.

The broker accepts far more open requests than the client sends. Its
limit stops only a faulty client.

A connection has up to eight open tool calls; one more is
refused as busy and leaves the connection usable. Tool returns have eight
separate slots. Each return has
room for a 1 MiB JSON result, the extra escaping of that text inside
the frame and 1024 bytes for the envelope. If all return
slots are full, a completed handler waits within the invocation and
result byte limits. An interrupt can still suppress that return until
the port accepts it.

The writer assigns increasing request IDs in transmission order.
The reader matches each reply by ID and expected type. It can receive
parts of a frame or several frames in one read. The request must have
been sent before the first part of its reply. Replies can arrive out
of order. An authenticated socket also accepts invocation and interrupt
events without a request ID, even when it has no pending requests.
The client dispatches these events in frame order. An invocation cannot
start before the client writes `ready()`, even if the frame ends after
that write. A handler can start work before the promise for `ready()`
resumes. A second `ready()` fails
locally and does not prevent a list on the same connection.
An error from the broker has the
broker's `message` and its `kind`. The message of a statement error has
the text of SQLite or of the broker's check, and it can be only about
the app's own statement. A storage fault has a fixed text. The
page gets the same message. A function
that the authorizer refuses gives `refused`. A rejected watch gives the
same kind as `execute`: `invalid` or `refused`.

Cancellation before the first write sends nothing. After dispatch,
the client sends a separate `cancel` request for the original ID. It
keeps the operation's slot until it receives both the original reply
and `cancel_ack`, in either order. The acknowledgement does not mean
that the operation had no effect.

For `listServices()`, `search`, `describe`, `tables`, `describeTable` and a
pending `next` on an existing watch, cancellation rejects the request immediately. The client still checks
the late reply. For `ready()`, tool calls, `define`, `execute` and `executeBatch`,
the original reply decides the result. A successful write stays
successful after cancellation. If the connection ends before the
result is known, the call rejects with an error whose `kind` is
`unknown_outcome`. A missing acknowledgement cannot change a known
result.

Wait for a dispatched `begin` or commit even if the caller cancels. The
client sends exactly one commit or rollback for each `begun`. Each reply
to it except `unknown_outcome` proves that the broker closed the
transaction, and only `committed` means that something was saved. After
`unknown_outcome` the client ends the connection. It must not try to undo
a possible commit. A `begin` that gets an error has no transaction. See
[Transaction callbacks](design-ivm-data.md#transaction-callbacks) for
ownership and cancellation.

The [data client](design-ivm-data.md#data-client) owns watch cleanup.
The transport sends `unwatch` without waiting for a pending `next`.
Only an `unwatched` reply for the same ID confirms cleanup. If the
client cannot confirm cleanup, it ends that connection before it
releases the slot. The watch reports a cleanup error through `close()`.

The welcome has five seconds. No other request has a time limit, because
each can wait for the write lock or run for a long time. The broker
closes the connection if it cannot continue. A cancel has ten seconds for
the write and then 15 seconds for the acknowledgement, which the broker
sends at once, also while the work still runs. After the acknowledgement
the client waits for the end of the work without a limit.

Before each write, the client checks the deadlines of the cancels. A
late cancel, a malformed frame or an unexpected reply ends the
connection. An idle authenticated connection
has no deadline. The client does not retry a request or reconnect.

## Service tool definitions and calls

`webview/app/tools/definitions.ts` defines the Node tool API. A tool
has a local name when a service registers it. Callers use the full
name, with the service name before the last period. A typed client
constructs that name for each method. Its types do not remove the need
for validation when two services use different source trees.

`tool()` takes a snapshot of the schemas and compiles validators with
format checks. It does not coerce values. Registration requires the
object that `tool()` returned. A copy cannot supply a different handler
under the same contract. Only the contract goes to the broker.

`webview/app/tools/invoke-client.ts` takes an invocation port for one
connection. It does not open a second connection. The broker supplies
the caller identity separately from the arguments. Validate arguments
before running the handler. Validate the result after JSON conversion,
so the schema checks what the caller will receive. If the handler throws,
the caller gets the message of the error, without the secrets of the host
and without the stack.

An optional field that has no value can be absent or `undefined`: the SDK
leaves out each object property that is `undefined`, at every depth, in the
arguments and the results of tools, from pages and services alike. The
types permit it, the page RPC and the JSON columns do the same, and the
wire never carries it. A required field that is left out this way gets the
error of the schema, which names the field. An `undefined` element of an
array is an error, because leaving it out would move the others. Use `null`
only if the schema permits it.

A value that is not JSON gets an error with its path and the reason, in the
form of the schema's errors: `Invalid tool arguments at /tags/0: undefined
is not a JSON value`. The schemas of tools and tables are strict: an
`undefined` keyword is an error there, because without it the stored
contract would permit more than its author wrote.

A successful registration adds all the handlers in its batch. It cannot
replace an existing handler. Wait for registration to finish before
announcing readiness. The broker can send an invocation as soon as it
accepts readiness, before the local promise resumes. A refusal permits
another explicit attempt. If the port cannot tell whether registration
or readiness took effect, it must abort the connection before rejecting
the request. This rule also applies to the callback that sends readiness.
Never repeat the request automatically.

An interrupt cancels the handler's context and its nested calls. The
broker owns the cancelled result. Do not start a return after the
interrupt or send a second return for one invocation. A handler that
continues after cancellation still counts against the concurrency
limit. One client permits 32 concurrent handlers and 64 outstanding
invocations, including pending replies. Argument text in use and result
text pending delivery each have an 8 MiB limit. The port must reserve
capacity for control traffic. Accepting a return commits the port to
drain its reply even if the invocation is then interrupted. A broker
refusal of a stale return can occur after an interrupt. It
completes that return without closing the connection. A transport
failure is different: the client cannot confirm delivery.

The port owner must check the private client's signal when it binds the
client and observe subsequent aborts. Close the transport once, even if
cleanup reenters the owner. The signal reports a local close, a protocol
fault or a return that the client cannot deliver. Closing the client
stops admission and cancels outstanding work. It does not wait for
uncooperative service code.

A handler can use `ctx.execute` and `ctx.transact`. If the caller used a
transaction, the handler joins it. Otherwise each `ctx.transact` is a
transaction of its own, and commits when its callback ends. For example, a todo handler can schedule an event
through `tx.client<typeof calendar>("calendar")` and then insert the todo with
`tx.execute`. A failure in the insert rolls back both writes. The
calendar handler sees the todo service as its caller, not the original
caller of the todo tool.

Only the owner can commit. A result that fails validation after
`ctx.transact` does not undo that commit. A handler that must undo
everything puts all its work into one callback. A return can fail after
commit. Never retry a call on the assumption that a missing reply means
rollback.

## Local service credentials

`webview/app/tools/credentials.ts` selects a credential only after the
client has verified the broker's welcome. Use the database UUID from
that welcome and the exact service name. The client must enroll and
authenticate on the same connection. A new endpoint or session for the
same database must not give the service a new identity.

The caller supplies the user's state directory. Keep credentials under
`koapp/credentials` there, not in project configuration. A digest of
the database UUID and the name selects the record. Check both values
inside the record too. Neither the connection details nor the session's
access grant belongs in the record.

Before the first enrollment request, publish a private pending record
with a random secret. Concurrent callers must use the same published
secret. A lost reply can mean that the broker already accepted it.
After a failure, leave the pending record for the next explicit call.
There is no automatic retry. Save only an identity for the requested
name. Once saved, use the credential without enrollment. Damaged state
or an authentication failure is an error, not permission to replace a
service.

Publish each record by renaming a private directory that already holds
the complete, flushed file. The destination of a successful publication
is never empty, so a second rename cannot replace it. The pending
record stays in place. A separate completion directory identifies a
saved credential. A late reply must agree with the saved identity. No
filesystem lock spans the call to the broker.

Before it sends the pending secret, each caller must sync the directory
chain from the entry to the root and check it again. A caller can see
a directory that another caller has created but has not yet synced.
If the filesystem cannot sync a directory, do not send the secret.

Refuse links in the directory path and check ownership. The
permissions of the directories above `koapp` are not checked.
The store and each entry are private to the user. Open only a small,
single-link regular file, without following a final link. Check the
path and the open file for replacement. Do not put file contents or
system errors from the store in a diagnostic. The caller must select a
state location where access control lists do not grant other users
access to the store. The Node checks cover Unix ownership and mode
bits, not access control lists.

## Pane tools discovery

`webview/app/tools/pane.ts` finds the broker for a host pane. The
caller supplies the trusted absolute path of ko and the pane's socket,
ID and token for this tree. Discovery copies these values. It does not
search `PATH`, read the current directory or use another tree's
identity. It refuses incomplete input before it runs ko. A missing
pane identity can otherwise turn a request into a user request. It
passes the socket path unchanged and requires the same spelling check
as dashboard admission. The server directory can contain `..`.

Each explicit attempt reads the server instance before and after the
layout. The pane must have one live host row and belong to one open
session, as a tile or a float. The first verified ko identity fixes the
instance and session before the socket check. The scope ends if ko
refuses the pane request or discovery sees a different server instance
or session, a dead pane or a pane in a runtime. This also invalidates
handshakes in progress. A return to the original session does not
restore the scope.

Discovery derives the tools socket from the instance, session and user
ID. Before it gives the caller the handshake, it checks that the socket
and its private directory belong to the user. Neither can be a symbolic
link. These checks do not protect against another process of the same
user. Discovery does not start a server or a dashboard, connect to the
broker or read service credentials.

The caller sets the handshake deadline. It passes the welcome from that
connection to the same attempt before it uses credentials. If acceptance
fails, the caller closes the connection.

The first accepted welcome fixes the database. Later
attempts name that database in the handshake. Each attempt can accept
one welcome. Concurrent attempts must agree. A database mismatch
rejects only that attempt. A missing socket, or a stale one that refuses
the connection, gives `NoBrokerError`: no dashboard runs in the session.
A failed operation does not trigger a retry
or permit another binding. The broker still checks the pane token and
live membership ("Local tools transport").

## Pane tools client

`webview/app/tools/pane-client.ts` supplies a connection to a trusted
Node caller, not to a browser. Create one `paneClient` per tree or
agent. Supply the pane facts, absolute state home, service name,
optional metadata and lifetime signal. Two clients do not share a
connection, even if they use the same service name and session.

The first `get()` starts discovery. Concurrent callers wait for the
same attempt. The client sends the pane handshake, not a host grant.
It checks the welcome before it reads or creates a credential. It uses
that socket for enrollment, authentication and service operations
("The hosted tools client"). It does not publish tools or call
`ready()` for the caller.

A signal supplied to `get()` cancels that wait. If the last caller
leaves before authentication, the client cancels the attempt. It does
not close an established connection or cancel another caller's wait.
After cancellation, failure or loss of the connection, a later `get()`
can start a new attempt with the same discovery scope and its original
pins. The new attempt waits for the previous socket to close and its
credential work to finish. The client never reconnects on its own or
repeats an operation.

The lifetime signal or `close()` ends the scope, including a connection
that is still opening. No new `get()` can succeed. Await `close()` to
wait for the socket and any credential writes to finish.

## Data commands

`koapp query`, `watch`, `search`, `describe`, `call` and `migrate`
(`webview/app/data-commands.ts`) use the running dashboard from a host
pane. Each makes one `paneClient` with the environment of its pane, does
one operation and ends the process. The guide describes their use.

- All of them are the service `koapp:cli`, also in `ctx.caller`. The name
  of a service belongs to a database, so many commands at once share one
  credential, and each has its own connection.
- A parameter is JSON. There is no guess of a type from bare text.
- No command connects again or repeats an operation. After a signal, a
  command that has sent a statement or a call says that it can have run.
- `watch` compares each snapshot with the one before
  (`webview/app/row-diff.ts`). It does not use the keys of the broker,
  because they are positions when the query runs on SQLite.
- `watching, N rows` appears on stderr only in a terminal, because a job of
  koa has one log for stdout and stderr.

## Page tools

A value import from `ko:app/data` in the browser graph selects the
page client. This works for an ordinary app and for a dashboard app
with only a page. It does not let the latter import a `"use server"`
module. A type import alone does not select the client. A build without
this feature does not need a broker or a pane identity.

The page can query and change service data, watch a query, use a
transaction and call tools. It cannot enroll a service, publish tools,
call `ready()` or define a table. The service author uses the same
module name in a different context ("Dashboard service modules"). A
page can import a service's client type without running its code.
The browser type checker follows these imports into the service source.
Its declarations therefore include the service authoring API. These
extra declarations exist only for the check. The browser build refuses
value imports of service authoring functions, including access through
a module namespace.

The build gives the server a service name: `page:` followed by the
SHA-256 digest of the canonical entry path in hexadecimal. An edit does
not change this name. The page cannot supply a different name, socket,
pane or state directory. Each tree gets its own lazy pane tools client,
even when another tree serves the same app. An attached tree uses its
own attach facts, not the environment of the shared host. A browser
target has no access to the client, even when its launcher is in a pane.

All requests go to `/@rpc/@tools` through the page proxy. Each one
must have the proxy's pane ID and local host, the current build ID and
a document token. The server refuses foreign origins. Only the native
document gets a token. Each GET of the document gets a new one. A new
build invalidates the tokens of the previous build. A watch or
transaction of one document cannot be used from another one. Node keeps
the pane token, service credentials and broker handles. It maps each
page handle to the connection that opened it. A later connection cannot
take over that handle. `webview/app/tools/page-wire.ts` defines the
entries, the records and the limits.

**One stream.** All results of a document arrive on one `EventSource`,
which the page opens at its first operation and keeps. A second stream
of a document replaces the first one. The server sends the event `open`
first, with the watches that it holds for the document. The builtin
`open` event of `EventSource` has no data, so the page can tell them
apart. It sends `retired` when the build is replaced, stale or stopped.
The page then opens no new stream and does not reload.

**Short requests.** A POST holds a list of operations and cancels. The
server checks the whole list, starts the entries in order and answers
at once. If the document has no stream, it answers 503 and starts
nothing. The page then puts the entries back in their order, opens a
new stream and sends them after `open`. So a write
that waits for the lock holds no fetch. The page has two lanes, each
with one POST in flight: ordinary operations, and control (statements
and calls of a transaction, commit, rollback, unwatch and cancels).
Ordinary ones never delay control ones. A cancel goes only after the
POST of its target has its answer. An abort of an operation that the
page did not send removes it. For a write or a tool call that was sent,
the page waits for the original result. It does not replay a request.
Loss of a reply is not proof of rollback.

**Limits.** A document has no fixed count of watches, operations or
transactions. These limits only protect memory: 64 MiB of ordinary
request bodies without a result in the page, and 16,384 ordinary
operations of a document which did not end in the server. Both give
`busy`. Control operations are never refused as `busy`. A request body
has at most 1 MiB.

**Tool calls.** The pane's connection permits 8 calls at a time, so the
server queues them for all documents, each class in arrival order: at
most 4 ordinary calls, 3 calls of `readOnly` transactions and 1 call of
a transaction that can write. Further calls wait and do not fail. Only
one transaction that can write holds the lock, so a call that waits
never blocks the call for which it waits. A tool that is busy for other
callers can still answer `busy`.

**Watches are pushed.** After the first rows, the server asks `next`
for each watch, writes the result and waits until the stream accepted
it before the next `next`. So a stream that does not drain holds at
most one update for each watch, and the broker merges the later
changes. Only one watch update is written between two drains, so
results of operations do not wait behind them. The page applies each
update on arrival and keeps only the newest rows. A watch that nobody
reads costs one snapshot and stops no other watch.

**A lost stream.** A POST that fails on the network is also a lost
stream. The page opens a new one, at once and then after waits of up to
5 s; the waits start again only after a stream lived 5 s. Operations
that it sent and that have no result fail: decisive ones with
`unknown_outcome`, the others with `unavailable`. It keeps the others,
and sends them after `open`. If an attempt to connect fails, the
ordinary ones that wait fail with `unavailable`. The server cancels the
operations of the lost stream. It keeps the watches and transactions for
90 seconds. This lease runs only while the document has no stream, and
for a transaction not while one of its statements runs. On a new stream,
each watch asks `next` without a version, so the broker sends the
complete rows. After 90 seconds without a stream, all watches and the
control operations that wait fail with `unavailable`. `open` names the
watches and transactions that the server holds. A watch of the page that
it does not name fails with `unavailable`. The page closes a watch that
it does not know, and rolls back a transaction whose end it does not
have in work. Build replacement ends the previous build's operations,
sends their results, and releases its handles before the new build uses
the connection.

## Dashboard service modules

`webview/app/dashboard-services/host.ts` runs in a service process,
not in the page or the dashboard launcher. Its caller supplies the
approved project and the tools module. The process must not have
the pane token or the dashboard owner's credentials.

Each scan looks at the files directly in `.koapp/services`. A project
without this directory has no services. Put helpers in subdirectories.
Hidden files and TypeScript declarations are not entries. Two links to
the same file start only one service.

`webview/app/dashboard-services/compiler.ts` uses koapp's esbuild to
make one CommonJS bundle per entry. Each start gets a new Node VM
context. This separates globals and module state, not privileges. The
services share the process, thread and Node built-ins. The host supplies
`ko:app/data` for that start only. It must release the connections of
that start even if the service fails before it can return them. The SDK
must register cleanup with the scope before it starts an asynchronous
connection. Cleanup must cover a pending connection as well as an open
one. The SDK must not start work after the scope aborts.

A service module has one default export, the result of
`service(name, { title, description, tables, tools, start })` from
`webview/app/tools/service.ts`. `service()` only checks and records the
definition; it opens nothing. The host then does these steps:

1. Build and evaluate the module.
2. Connect with the name of the definition.
3. Define the tables in the order of the list ([Tables](#tables)).
4. Register all tools in one batch, also an empty one. It replaces the
   list of the service ([Tool contracts](#tool-contracts)).
5. Run `start(service, signal)`, if there is one.
6. Report readiness.

`start()` runs before readiness, so no tool call arrives before it ends,
and its tools can use what it prepared. A service whose `start()` fails
does not become ready. The cost is that `start()` must not wait for
another service, because that one can wait for this one. Longer work goes
on after `start()`. It returns a function that ends this work. The signal
aborts when the service stops or loses its connection, and then the host
calls that function. The connection is closed by then.

Each step can fail, and each failure closes the connection, with one
exception. If a table definition fails with a conflict, the connection
stays open and the service is not ready. `koapp migrate` ends it, and the
host then starts the service again
(design-ivm-data.md, "Migration"). The host
reports it by the path of the module, with the name of the table or tool
in the text. A failure in one module does not prevent other modules from
starting. Only the broker can report that a service has a connection or
accepts calls.

A scan starts services but does not wait for them, so a long start does
not hold back an edit of another file. A start that takes longer than one
second gives a row with its present step.

A service that loses its connection starts again by itself, after one
second and then after longer waits up to 30 seconds. An error of its own
code does not start it again. An edit does.

The compiler reads each source through its canonical path, also outside
the project. This includes package sources and `file:` imports. Esbuild
can consult package metadata to resolve names. It does not use the
project's TypeScript configuration. Only built-ins and the injected tools module
can remain as runtime imports. The host checks the inputs again before
it runs the bundle. This is not a guard against a trusted service that
uses Node to read other files.

A scan stops an entry that disappeared or whose inputs changed before
it starts a replacement. A failed import can resolve on a later scan.
The host watches the files of the bundle, not every possible import
candidate. If a new file can take precedence over a file that still
exists, edit the importing module to force a new build.
A change to the project identity or the external services directory
stops all services and requires a new launch. A `start()` or a cleanup
that does not end in its time leaves resource ownership in doubt. The host
then blocks both the entry and its target until restart. If `start()`
ends late, the host still calls its cleanup function.
A cleanup function that throws does not block the entry, because it has
ended. The usual cause is a statement on the closed connection. To close
a watch there is not an error: the watch ended with its connection.

The build and each cleanup have four seconds, and `start()` has 60. After
a stop or an edit, a running `start()` has four seconds to end, or three
when the whole host stops. There is no deadline for the connection, the
tables and the tools, because an index on a large table takes long and
the broker still works on it. No code of the service runs in these steps,
so a stop only closes the connection and never blocks the entry. The
deadlines limit asynchronous work only. The supervisor must stop a service process
that blocks its JavaScript thread.

### Tables

`table(name, fields, { title, description, indexes, unique })` gives the
`obj()` schema of a row, with `id: id(name)` as its first field. A field
`id` in `fields` is an error. The value is also what the tools of the
service use as a schema, so the name and the indexes must not show in
it: they are in a private map of the module `tools/service.ts`, with the
schema as the key. A copy is a plain schema, and `service()` refuses it,
because a copy that lost its indexes would drop them in the database.
`service()` also refuses two tables whose names differ only in case,
because SQL does not see the difference.

`table()` checks the options and the fields of the indexes, so the error
has the line of the table. `define` checks the schema later. The broker
gets only `define`, and it does not know which form the module used.

## Service host process

`webview/app/dashboard-services/process.ts` is the private Node entry
for service modules. Run it in a separate process group with the
approved root as its working directory. Connect the standard streams
to the null device. Do not pass the dashboard's pane identity, Node
options or project options in the environment. The process does not
use the terminal or start a webview.

Descriptor 3 is a private duplex Unix stream. Each message is one
UTF-8 JSON object and a final LF, at most 65,536 bytes including the LF.
The supervisor sends only `init`. It supplies the existing directory
grant and the binding for the hosted tools client. The process checks
the grant and the working directory before it looks for modules. The
supervisor must keep the stream open. There is no acknowledgement
from the supervisor and no renewal of the grant.

`started` tells the supervisor that the host can start its first scan.
It does not mean that any service is ready. `report` replaces the set
of load failures after the first scan and after each change. An empty
set clears previous failures. If the set is too large for one message,
the host keeps whole entries and reports that it omitted others.
An error has its own text and stack, because the service belongs to the
user of this dashboard. `webview/app/dashboard-services/errors.ts` maps
the positions of the stack to the sources of the bundle. It removes the
host grant and the credentials of the services from the complete text
before it cuts it: 1024 bytes and one line for the error, 4096 bytes and
20 lines for the stack. Node, the supervisor and the dashboard page host
accept the same characters, which `report-cases.json` in that directory
tests. A text that only one side accepts would end the service host. The
text goes only to the dashboard page, not to other services or agents.

An uncaught error of a service ends the whole host. The host sends one
`fatal` message with the path of the service that caused it. It finds
that service through `AsyncLocalStorage`, because the value can have no
stack. The write has half a second and cannot delay the end further.
Only the broker can report live connections and readiness.

### The log of the services

Each service has its own `console`, also for its packages and for
`node:console`. Its output goes to `.koapp/logs/services.log`, together
with entries of the host: start, ready, stop, a lost connection and each
error with its stack. The file is the only store, so it still has the
reason after an uncaught error ended the host. `process.stdout.write` and
the output of child processes do not go there. They go nowhere.

`webview/app/dashboard-services/log.ts` is the only writer. An entry is
one line with the time, the level, the file name of the service, its name
and the text. Further lines of the text start with four spaces, so a text
cannot look like another entry. The text has no control characters and
no secrets of the host, and at most 16 KiB. At 5 MiB the file becomes
`services.log.1`, and the one before it goes away. A service never waits
for the disk. If more than 1 MiB waits, the host drops entries and writes
their number.

The project directory can belong to someone else's repository. Each write
and each read checks that `.koapp/logs` is a directory and the same one
after the open. It does not follow a link at the name of the file, and it
accepts only a regular file of this user with one name. If a check fails,
the services run without the log, and the dashboard shows the reason.

The page host reads the last 200 entries of one service from the file, at
most 256 KiB from its end, once a second while the details of the service
are open. The supervisor and the broker do not take part. One very
talkative service can push the entries of the others out of this range.

At its start the service host also writes `.koapp/.gitignore` for the
database, the logs and the backups, only if that file does not exist or
has the text of an earlier koapp. The approval of
a project does not depend on the log or on this file.

### Scans, heartbeats and the end

The host schedules each scan after the last one finishes. It sends
`alive` once a second independently of the scans. A blocked write
must not cause an unlimited queue of reports or heartbeats. Keep only
the latest pending report and one pending heartbeat. Give each a turn
when the stream can accept writes again. A blocked JavaScript thread
cannot send a heartbeat or enforce a deadline. The supervisor must stop and reap a
host that stops responding.

End of input after startup asks the host to stop. Stop new scans and
reports before closing the services. Start cleanup for the remaining
services even if a scan is waiting for another service to stop. Give
asynchronous cleanup at most four seconds. The process must exit even
if a service left a timer or a listener open. Failed cleanup at shutdown,
invalid control input, loss of approval or a stalled control stream is a
failure. The process cannot ask for approval or
restart itself.

## Dashboard app discovery

The host reads the list every two seconds, also without a page, and the
page asks the host for it as often. So a new, changed or removed app
shows without a restart. If a read fails, the page keeps the last list
and shows the reason until the next good read.

After approval, `listApps` in `webview/app/dashboard-apps.ts` checks
project identity before and after it scans the immediate entries of
`.koapp/apps`. It accepts two forms:

- A regular `*.ts` file, except `*.d.ts`, is a page-only app. The ID
  is the filename. The name is the `title` of `export const app`, else
  the filename without `.ts`. This form has no manifest or companion
  HTML file.
  `.koapp/apps/page.ts` gives an issue, because the runtime reads a
  `page.ts` as the entry of a directory app.
- A directory with a regular `page.ts` file is an app. Its ID is the
  directory name. Discovery ignores directories without `page.ts`.

For example, `todo.ts` and `todo/page.ts` have different IDs, `todo.ts`
and `todo`, but both have the default display name `todo`. Discovery
does not build or run a page, and does not read the `page.ts` of a
directory app. It does not inspect packages.
A missing `.koapp/apps` gives an empty list. An invalid apps directory
or a change to the approved project stops discovery. A problem in one
app gives an issue for that app and does not hide the other apps.
Discovery rejects symbolic links, even to the external services
directory. It checks the app directory identity again before it reads
an open manifest and before it lists the app. These checks do not lock
the project against changes during the scan.

`webview/app/metadata.ts` reads `export const app` of a file app with
the TypeScript parser, and resolves no import. Discovery reads a file
again only when its identity, modification time or size changes, and
one compiler process reads all changed files of a scan. A wrong value
gives an issue for the app, and the app stays in the list with its last
good title and description, so an app that runs keeps its view. A wrong
`app.json` does the same. A file with syntax errors keeps them
without an issue. These values are in memory, so a new dashboard
has none at its start. The compiler takes about 175 ms, so the host serves
its page before the first read of the titles ends, and the page waits for
that read before it shows the list. A file whose text cannot have the
export starts no compiler. `koapp check` reports the same errors, also
for `app.json`.

For a directory app, the optional `app.json` is a UTF-8
JSON object of at most 16 KiB. Its optional `name` and `description`
are strings. Discovery ignores other fields. The defaults are the
directory name and an empty description. A name must not be blank.
It must fit a window name: at most 256 UTF-8 bytes and no control
characters. It must have a visible character: ko refuses an empty title,
and with it the records of all apps. Apps can have the same display name. The list sorts by
name and then by ID. Each entry contains the ID, name, description
and kind (`file` or `directory`), not paths or launch options. A
directory name can end in `.ts`. A launch must check the ID and kind
again, not infer the kind from the name. A list entry does not
authorize a later launch.

## Open a dashboard app

`appView` in `webview/app/dashboard-launch.ts` keeps the listed IDs
and their kinds from the last list. The browser sends only an ID and
one of three places to `open`: a frame, a float or a tab. The adapter
checks that ID against the view, then scans the project again. The ID
and kind must still match. The adapter takes the name
from the new list and checks the project and entry paths again. For a
directory app, an optional `page.html` must also be a regular file,
not a symbolic link. A file app has no companion file.

An app opens in a frame of the dashboard's page ("An app in a frame").
Undock and Command-click give it a page pane of its own: a float of the
dashboard's session or a new window (tab) ("An app in its own pane").
Both use the same checks and the same command. The working directory is
the approved project root. The adapter runs the installed runner
directly with the dashboard's Node executable and the absolute entry path. It uses no shell or
executable search and clears the Node options and module search path.
A file app requires a runner that enforces `--ko-page-only`. It must
not fall back to an ordinary directory app launch. Each app runs with
`--ko-watch`, so an edit of its files shows without a command, as an
edit of a service does. The app is its own watcher.

### An app in its own pane

The supervisor makes the pane, not the host. It refreshes the admission
observer just before the request. If `Grant::refresh` has no current
lease yet, it waits within the deadline. It refuses the request on
observer loss or a change to the server instance, session or owner
membership. This check and the creation of the pane are not one atomic
server operation. The supervisor sends one request with the owner's pane
credentials and the original session ID. The command reads the entire
body before it sends the request. The supervisor checks the lease again
before it closes the command's input. It must not follow a moved owner
to another session or retry a request whose outcome is unknown. A pane
confirms its creation, not a successful app build.

A tab is one `POST /panes`. A float is one `add_float` of `ko layout
edit`, which creates the pane as a float: no other pane moves or changes
its size. It is half the dashboard's window in each direction, at least
80x24, in its centre. The exit status of `ko layout edit` does not tell a
refusal from a lost answer. So the supervisor answers `unknown` when it
sent the edit and got no pane. The launch then fails, and the tile says
that the app can already be open in a window of its own. The host does
not open a tab instead, because the app could then run twice.

The parent is the terminal pane that started the dashboard. The app can
continue when the dashboard job exits and the shell returns. It closes
when its parent dies or is removed. The server does not save child
panes, so session restore cannot replay this launch. The child gets its
own pane credentials. It does not inherit the dashboard's permission to
use a running service.

An app runs once: when it gets a pane, its frame and the process of the
frame end, and the state of that page is lost. While the pane lives, the
app is undocked, and a launch of it only moves the focus to the pane.
After the pane closed, the next launch uses a frame again. The host asks
the supervisor which of its panes live. It knows only the panes that
this run opened.

### An app in a frame

`webview/app/dashboard-frames.ts` starts the app as a child of the host,
with the command of a page pane. `KO_APP_EMBED` names a private Unix
socket of the host in a directory with mode 0700. `webview/app/embed.ts`
takes the variable, connects, and gives the runtime a view that is not a
pane. So the app serves as usual, but it does not write the status, the
title or the inbox of a pane. It tells the host the path of the socket
that it serves. A restart in place gives the variable to the next
process, which connects again. Before it closes its server for a restart,
the app says so on the connection.

The child gets the user's environment, without the Node options and the
variables of the dashboard. The supervisor gives it to the host as one
variable for each, with the prefix `KO_DASHBOARD_ENV_`: Linux limits the
length of one variable. The child has the pane identity of the
dashboard, and thus the same access to the services as an app in a pane.

**The end.** The app ends when its connection to the host closes, so it
ends also after the host was killed. At its own end the host sends
SIGTERM, and SIGKILL after one second. The supervisor then stops the
host's process group. One limit: an app whose code blocks its event loop
cannot see the closed connection.

**The proxy.** The host serves each app under `/@app/LAUNCH/`, where the
launch is a random ID for each start of a process by the host. It sends
the method, the path, the headers and the body on, and stops the app's
request when the page's ends. A request during a restart waits for the
next process for at most 30 s. An app that ended answers 502 with its
last output.

**The document.** Kido.app's content policy has `frame-src 'none'`, so an
iframe with a URL or `srcdoc` shows nothing. The page thus fetches the
document and writes it into an empty iframe
(`webview/app/dashboard/app-area.tsx`). Before the write it sets
`__koappFrame` on the window of the frame, with the base of the URLs and
a `reload`. `webview/app/frame.ts` gives both to the client code: an app
in a frame has the location of the dashboard, and `location.reload()`
does nothing in it. A reload after an edit replaces the iframe.
Kido.app gives a theme change only to the main frame, so the page copies
the `--ko-` variables, `ko.theme` and `ko.cell` into each frame and then
sends it `ko-theme`.

**Loaded apps.** Each opened app keeps its iframe and its process until
it gets a pane or the dashboard ends. Only the selected one is visible.
The others are `inert` with `visibility: hidden`, not `display: none`, so
the scroll position, typed text and the focus stay, and a return draws at
once without a request. The iframes never move in the document, because a
moved iframe loads again. An edit of a hidden app reloads it at once.
There is no limit on the number of loaded apps, and each has a process
of its own. After the dashboard's page loads again, only the app that
was shown opens.

**One stream.** Kido.app gives a page six open requests, and each app
holds up to four streams. `webview/app/dashboard/streams.ts` thus
replaces the `EventSource` of each frame. All of them go over one stream
of the dashboard's page, `GET /@app/@streams?page=ID`; a `POST` to the
same path opens and closes them in order. The host tags each part with
the ID of its stream. If the page reads slowly, the host stops reading
from the apps. If the shared stream breaks, each stream of a frame gets
`error` and opens again after 3 s, as after a break of its own. A build
stream stays open over a restart of its app and then reloads the frame.
For an app that ended it also reloads the frame, which then shows the
reason and "Start again".

Other requests of an app still use the six. A hidden app is no
exception: if the loaded apps hold five calls that do not end, the
dashboard's own reads and the next launch wait for one of them.

**What a frame does not have.** All frames and the dashboard are one
origin. They share `localStorage`, and the code of an app can call the
dashboard's functions. The page of a file app, which has no server code,
can thus open the listed apps and read the logs of the services. That is
accepted: the user trusted the files of the project. `window.ko` has no selection and no context menu in a
frame, a WebSocket and the voice route do not work, and `document.title`
does not change the pane. All work in a pane of its own.

## Run and the cache

`koapp run PAGE [args…]` starts an app from its source. The page is
the entry; no configuration file exists. The app's root, for the
bundles' module ids, is the directory of the nearest `package.json`
at or above the page, or the page's directory without one; koapp
reads nothing from that file. The HTML file with the page's name
beside it applies when it exists. A page given through a symlink is its
real file, because esbuild and TypeScript name real paths: the root, the
HTML file and the slot come from there. Only the default name of a
built app is the given one. The root's `tsconfig.json` is the
one configuration of both sides, the bundles and the check: the build
parses it once and carries its `paths` and declaration files in the
graph; koapp sets only the module options, `lib`, `types` and the
check's own flags, and its defaults apply where the root sets
nothing. `paths` is the one way to map a package, because esbuild
and TypeScript read it alike: a package with separate types maps to
its types first and its code second, since TypeScript takes the
first target and esbuild passes over a target with no code.

For a single-file app, the dashboard launcher selects the internal
`--ko-page-only` mode of `koapp run`. A path or file name never
selects this mode. Browser imports and styles work as usual. The
build uses the default document. It does not look for a companion
HTML file or track one in the cache. If the browser graph reaches a
koapp server module, even through another import or with no exports,
the build stops before it generates RPC stubs for that module. Only the built-in
runtime serves the page. This mode does not accept plugin,
shared host or external package options. The mode is part of the
cache key and the restart command, so a start cannot reuse a build
from the other mode.

The build options are the `--ko-` flags of `build`, `check` and
`run`; `run` removes them before the app's arguments, which reach
the app unchanged. An app reads a file of its own through a text or
JSON import attribute (`with { type: "text" }`), so the build puts
the file into the bundle and no file stands beside it; the imported
file is a graph input of the stamp and the watch. Node needs
`--experimental-import-text` (Node 24.19 or 26.5 and later) only for
sources that run outside the build, such as an app's tests. A text
import is a string: the build records the extension of each, and the
check generates their declarations. A text import of a source file
(`.ts`, `.tsx`, `.js`, `.json`, `.css`) or of a file with no
extension, which a wildcard declaration cannot name, is a build
error.

The build of a start is cached, not stored: it can be made again
from the source, so it lives under `$XDG_CACHE_HOME/koapp` on macOS
and Linux, not in the app's tree. A slot's key is the page's
absolute path and the build flags, so two checkouts never share a
slot. A watch has a slot of its own ("Watch"). A slot holds immutable
trees, each under the hash of all of its bytes, and one file `current`,
which names the newest tree and records the inputs of its build with
their sizes, times and hashes.
A warm start reads `current`, compares the stats, and runs the tree
without reading a source or loading esbuild or TypeScript; a
changed stat with equal content is still a hit. A miss builds
without the type check, publishes its tree by one rename, replaces
`current` by a rename, and runs the tree that it built. A failed
build exits 1 and never runs an older tree.

No published tree is moved or changed, so starts at the same time
never break each other: restoring a session starts many panes at
once. Two misses at once both build, and each runs its own tree or
the equal one that the other published; no lock exists. A tree's
modification time is its last use: a start sets it, and a running
app sets it each day. After a miss, the start removes the trees
that `current` does not name and that were unused for 30 days, and
a whole slot whose every tree was unused that long, so a deleted
checkout does not leak. The sweep retires a tree by a rename and
looks again before it removes it, and a miss that reuses a tree
marks it used first, so a tree in use survives. One window stays
on purpose: a start of a tree unused for 30 days can reach its
`execve` while the tree is retired; it fails, and the next start
works. The start then replaces its process with
Node on the tree's bundle, so the pid stays and no build tool stays
in memory.

A slot's tree is a source install: `refresh()` reads `current`
once and takes another tree's page when its server hash equals the
running one. This lets an app serve a page that another start
published. `onInit` is the one registration of the
lifecycle: its callback returns the app's `stop` and `restart`, and only one `onInit` may
return a `restart`. That `restart` returns the arguments and the
environment of the new process, and serves both the app's own
restart and the watcher's, so a restart under watch keeps what the
app would keep. The runtime asks it before the stop, so a teardown
that runs out of time cannot lose it; the environment reaches only
the new process, so no child of the app sees it. Without it, a
restart takes the start's arguments. `restart(after?)` finds the
command of a new start at the call, so a missing command throws
while the app keeps running and before anything stops: a slot's tree
runs `koapp run` again with the page and flags of `current`, a watch
runs the watch again, and a built app runs the launcher of its name
on `PATH`. Then it waits for `after`, so the app can answer the
caller first; a rejected `after` cancels the restart. The stop has
the reason `restart`, adds the runtime's own `--ko-` options again
and replaces the process. A package that
`--ko-external` names resolves
from the app's root, because a cache tree is outside the app.

`koapp run` never attaches, also with `--ko-shared`: a source tree
and the watch are their own process, and there the flag only turns
on the check.

The measured start of koa through `koapp run`, to its first URL:
639 ms cold, 186 ms warm.

## Dashboard host

To build the dashboard in a checkout, run `make build` and
`make -C webview/app dashboard` at the repository root. The supervisor
is `build/koapp/bin/koapp-broker`. The page is
`build/koapp/share/koapp-dashboard/index.html`. Both stay outside
`build/ko`, the tree that Kido.app copies. The ko executable remains
`build/ko/bin/ko`. The page build records the absolute path of its
Node executable beside the page. The launcher uses that path, not
`PATH` from the project terminal. If Node moves, build the page again.
This prevents a project executable named `node` from running the
trust check.

An installed koapp has the broker at `app/bin/koapp-broker`, and that
file selects the installed form of the launcher. It has no recorded
Node: Homebrew and version managers move it. The launcher takes `node`
and `ko` from `PATH`, and refuses one whose path is not absolute or lies
in the current directory, also after links are resolved, so a project
does not choose the program that runs the trust check. The home
directory is the exception: nobody else chose it, and version managers
install below it.
`node` can be a shim, so the launcher asks it for the executable that it
starts, from `/` and without `NODE_OPTIONS` and `NODE_PATH`, and checks
that version. It keeps the path of `ko` as it finds it: a link of
Homebrew stays valid after an upgrade of ko. The page is
`app/dashboard/index.html`.

The installed dashboard needs ko 0.7.11 or later: the hello of the
broker's observer names its webview support, which older ko takes as a
boolean and refuses. `ko version` prints no release number, so the
launcher asks for `ko help page`, a command of the same release. This
checks the command, not the server that runs: an old server refuses the
hello, and the broker says to restart it.

In a ko terminal, change to the project directory and run the checkout's
`webview/app/bin/koapp dashboard`. It starts the foreground supervisor
before the ordinary CLI can inspect the project. The dashboard uses
that terminal's webview. It does not create a second pane for itself,
open a browser or start a listener on a TCP port.

The supervisor starts `webview/app/dashboard-host.ts` as described in
"Dashboard storage". It sends the approved project and the bound
pane and session IDs on a private socket. The host uses the packaged
app modules, not modules from the project. The browser bundle includes
the dashboard view, not the test fixture.
The view host has no database connection and does not load a service.

The page can read the app inventory, read the current service list or
ask to open one listed ID. It cannot supply an executable, a path, a
session or pane credentials.
The host uses a new build ID for each run. A page from an earlier run
cannot issue a launch against a new inventory. The host runs one launch
at a time, in the order of the calls. An equal call joins the launch that
waits or runs. A launch that runs belongs to the host: it goes on when the
page loads again, and the new page joins it. The page also sends one
launch at a time, because a call that waits uses one of its six requests. The
host does not retry the creation of a pane after a lost reply. The supervisor owns the observer and sends the
request to ko.

The page starts with Connecting and requests a complete service list.
It waits one second after one request ends before it makes the next.
The host shares a read in progress between callers. The requests to
the supervisor go out one at a time, in the order in which they came.
A launch is several requests, so a read can go between two of them and
does not wait for a slow app.

The host checks the connection rows with the same codec as the tools
client. It keeps the order of the connections and
puts load failures after them. The dashboard is not a tools client, so
it does not add a connection to the list. An empty list means that the
broker has no live connections or load failures to report.

After three seconds without an answer, the page hides the old list but
keeps the request open. The deadline allows for a launch and a read.
The page can retry a failed HTTP read while the grant is active. It
never retries a launch. A missing route or a build mismatch stops the
reads without a page reload.

Control-D stops the dashboard. The page keeps a pending stop request
only for this run, so a reload can complete it but a new grant cannot
inherit it. The dashboard accepts only the build-specific stop route
and checks the run ID. Ordinary apps do not accept that route. A late
request cannot stop the next program in the same terminal.

Loss of the supervisor connection also ends the host. The host
refuses new calls before it leaves webview mode. The terminal can then
return to the shell.

## Dashboard presentation

`webview/app/dashboard/view.tsx` shows home or one app. Home has the
name of the project, a tile for each app and the services. It shows only
what a person acts on. The connections, their IDs and their times are
for the protocol, not for this page. The tiles use the width of the
pane, and the text keeps its measure.

The dashboard has no sidebar of its own. Each app is a record of the
dashboard's pane, so Kido.app's sidebar lists the apps under it ("The
records of the apps"). In a browser or the terminal client, home and the
way home in an app's top line do the same.

The top line of an app has the project's name, which goes home, the
app's name and Undock. Undock, the small text "undock ↗", shows only while
the pointer is on that line or it has the keyboard focus. Kido.app draws
its pane toolbar over the right 187 px of the line, so Undock stands after the name or, where the
toolbar starts, over the name. A tile on home has Undock too, as the
symbol alone, on hover or with the keyboard focus. It is not there while
the app is undocked.

**The side margin is 8px** (`--side`, at 13px type, in every width) in
home, in this line and in `base.css`, so that the project's name and the
app below it have one left edge. Koa and kodiff have a wider `--side`. An
app with its own layout, such as columns over the whole pane, uses
`var(--side)` for its outer edge too, and no other number.

The host works out the state of an app, and the tile and the record
show the same one: starting, failed with a reason, or undocked. An app
without a state runs in a frame or does not run. The reason of a failed
start shows also after the page loads again. The next launch clears it.

A directory can have a name that ends in `.ts`. A new directory must not
take the place of a single file at launch.

A connection that is not ready is a client, such as a page or an agent,
or a service that does not accept calls yet. The page does not show or
count it. The services are the ready connections, the files that start
and the files that failed. The line says how many run. A failed service
also has a row above the line, because the user must act on it. If the
feed stops, the page removes the services and says that they do not run,
or gives the reason why it has no list. It does not show old rows as
live.

The details of a service open under its row, one at a time. They show
its tools, its tables and its log. A failure shows its position, its
error and the log, which has the stack.

The filter is for the apps only. It shows from nine apps, because a
short list needs none. A letter that is typed anywhere on home goes to
it, and `/` puts focus in it, so both show it in a short list too. It
then stays until Escape or Clear, and does not go away under the caret.
The arrow keys move through the tiles by their columns and then through
the rows of the services. The log of a service is not in that list: it is a stop of Tab while it can scroll, so that the arrow
keys scroll it there. Return or Space opens an app or shows the details
of a service.

Focus and the open service follow the identity of a row, not its place.
If the row goes away, the next one that is left gets the focus. An
update never takes the focus from a field or from another pane. A return
from an app gives home its focus and its scroll position back.

### The records of the apps

`webview/app/dashboard-records.ts` writes one status record for each app
under the dashboard's pane, in the order of home. The ID is `app/` and a
hash of the app's ID, because the ID of a record has a limited length. A
starting app is `working`, a failed one is `error` with the reason, an
undocked one has the label "Undocked", and all others are `idle`. The
host writes them, so they are right also without a page.

ko gives a terminal pane the title and the state of one of its records.
The host thus writes the root record, with the fixed title of the
dashboard, after the others. If the root is in error and another app
fails, it first sets the root to `idle`, else the new failure would take
the title. The writes go one at a time. One that fails goes again at the
next read of the list.

The selection works as koa's topics do: the page sets `ko.select` when
the reader changes the app, and a pick in the sidebar selects the app. A
row takes a click only while the pane has an inbox, so the host opens
one. Kido.app fails a page that answers a pick with another ID. So for an
undocked app the page keeps the picked ID, shows home and moves the focus
to the pane. It selects home when the focus comes back. The host can write
a record before the page has the new app in its list. The page then shows
the app with its next list. The newest choice wins: an older launch that
ends later does not change the view.
The page moves the focus with `window.ko.focus`, which Kido.app obeys
only while the page itself has the focus. After a pick, the page waits
for it for at most five seconds, and a newer action ends the wait.

Kido.app starts with the rows folded, and no field of a record can
unfold them.

At its end the host clears the records with its title. After a host
that did not exit cleanly, the supervisor clears them.

For the presentation checks, use the test dependencies of `webview/ui`,
`webview/app` and `koa`. Run `webview/ui/node_modules/.bin/tsc -p
webview/app/dashboard` and `node webview/app/dashboard/check.mjs`
from the checkout root. The check writes its captures to a new temporary
directory and prints the path. The e2e test
`dashboard_shows_apps_in_frames` covers the built page with a real host:
the frames, the shared stream, Undock, the selection and the reads.

## Dashboard admission

`ko_app_broker/` admits a foreground dashboard before the app starts.
There is no resume path. A restored page can start in a different
working directory, so neither the directory nor a saved command is
proof that the user started the dashboard. The broker requires an
interactive terminal and a complete pane identity. The broker's process
group must be in the foreground on the controlling terminal for input
and output. Input must be in canonical mode so that the terminal
delivers a line at a time. A background job must not take the lock
and then stop when it reads the prompt. The broker never lets `ko` fall back to a request
as the user.

The broker starts the installed `ko api --stream /client` as a passive
observer. The welcome identifies the server instance. The first full
layout must put the live host terminal in an open session. Its webview
must be free at the start. The dashboard can then use it without loss
of the lease. A float belongs to its session as a tile does. The broker
locks the pair of instance and session in a private directory of the
user. It keeps the file descriptor open and leaves the file in place:
an unlink could let a second broker lock another file with the same
name.

The observer stays connected. Each layout replaces the topology, but
only the rows that it supplies replace old rows (protocol.md, section
6). Peers can be terminals or pages. A peer that dies, leaves the
session or enters a runtime loses access. Before work on each turn,
the supervisor must refresh the lease and compare each peer's current
membership with the one from admission. A return in the same batch of
events gives a new membership. If the observer still has events to
read, work must wait.

Loss of the owner's membership ends the lease. A refusal, an invalid
stream or the end of the observer also ends it. The broker never
reconnects to infer that a lease survived the gap. It stops and reaps
the observer explicitly: end of input does not stop `ko api`. The
supervisor owns the broker's poll and signal pipe for its lifetime.
It must stop the grant when it ends, also after a refresh error.

Only after it takes the lock can the broker start the trust gate.
The gate uses the terminal for the prompt and a private socket for
its answer. The broker checks the root against the directory that it
held from the start. Only that directory's creation time, when the OS
reports it, can supply the gate with evidence for a remembered grant.
After the consent, the gate holds any external service directory open
until the broker opens the same directory and acknowledges the grant.
The broker keeps both directories open for the life of the grant. This
prevents reuse of an inode during the
handoff and while the host uses the grant.

`webview/app/dashboard-gate.ts` runs in a separate Node process. It
imports only Node built-ins and the packaged trust module. The broker
gives it the user's state location and terminal settings, not the
pane token or the caller's Node options. The gate reads one bounded
line in the terminal's normal mode. A partial line at end of input is
not consent. The gate must not change terminal settings: the broker
can stop it without notice. It reports messages from the trust policy
but not raw system errors, which can include untrusted path names.

`ko_app_broker/src/admission.rs` defines the gate protocol. For every
grant, the broker sends an acknowledgement and closes its half of the
socket for writes. The gate must see both before it releases its hold
and confirms success. Cancellation needs no acknowledgement. Admission
requires one grant, the confirmation, end of stream, a successful gate
exit and a lease that is still valid. No project code, database or
webview starts on cancellation or failure.

### The foreground supervisor

The checkout builds `build/koapp/bin/koapp-broker`. Its four arguments
are the absolute paths of ko, Node, the trust gate and the dashboard
host, in that order. The checkout uses `build/ko/bin/ko` and keeps the
dashboard page at `build/koapp/share/koapp-dashboard/index.html`. An
installed koapp passes the ko and Node of "Dashboard host".
The supervisor keeps the launch directory. The host gets the terminal
descriptors, the pane's credentials, `HOME`, the absolute path of ko
as `KO_DASHBOARD_KO` and a `PATH` that contains only the directory
of ko. The variables with the prefix `KO_DASHBOARD_ENV_` are the user's
environment, only for the apps in frames. The host does not
inherit Node options or a module search path. It runs in its own OS
session. It can write the webview commands to the terminal. It must not
read terminal input or change terminal settings.

The host uses a new private socket on descriptor 3. Each message is
one JSON line. The limits in `webview/app/dashboard-host.ts` include
the line feed. Only the replies to `services` and `tables` can use the
larger limit.
The supervisor sends `init` with the approved `project`, `owner`,
`session` and `services: true`. The host rejects a missing or disabled
feed. It can then send `open` with the `NewWindow` body. It must
wait for `opened` with a placement or `error` before it sends another
request. `float` has the same body and gives `floated` with the pane: the
supervisor makes it with `ko layout edit`. `panes` returns those panes
which this run opened and which are not gone, from the lease, with no
command.
`tables` returns the names of the tables and of the services that own
them, from the table catalog. The supervisor asks the storage worker
itself. It has no service identity, and the worker accepts a request
without one only for this list. After two seconds without an answer the
supervisor refuses the request. The page asks when the details of a
running service open, because the names seldom change.
There is no general API proxy. The supervisor checks the
launch and the lease before it sends the request ("Open a dashboard
app"). A broken exchange ends the connection. An idle view has no
time limit. A request has ten seconds from its first byte, even
if the host sends only part of the record.

The host requests `services` on the same socket. The supervisor
returns the current connection rows and the latest load failures.
This reply and the one to `tables` can use up to 4 MiB including the
line feed. Other messages can use up to 65,536 bytes including the line feed. The host allows
five seconds for the reply and three seconds from its first byte to
its last. A list that does not fit gets `services_unavailable`.
A refusal removes the old list from the view but does not end the
grant. An invalid reply or a timeout on the private socket ends the
grant. No launch or list request can interrupt a
request that is on the socket.

The supervisor closes the socket on lease loss, before it waits for
an API command to stop. The host then closes the webview. On a normal
stop the host closes the webview first and then closes the socket.
This stop can interrupt a launch. It does not undo a request that ko
already accepted. The supervisor gives the host five seconds to
exit. It stops the host's process group so that an SDK command cannot
survive a host failure. The apps in frames are in that group too. It
reaps its children before it releases the grant.
It does not stop pages that the server has already created.

### Service data in the supervisor

`ko_app_broker/src/supervisor/data.rs` connects the tools transport to
service storage. The supervisor uses the same poll for the data socket
and the catalog socket. Each has its own interests and deadline. A
request for the next watch result can wait while another request
changes the data, the catalog authenticates a peer or the dashboard
opens an app. A change to the lease or the local queues can also make
work possible. Do not wait for a new socket event in that case.

If the observer has an incomplete record, defer authorization and
result delivery. Check the grant again before dispatch. If the storage
link fails, drain its completions and stop the broker. Keep a known
result. Do not repeat a write whose result is unknown. Before closing
the connections, give each writable peer a chance to receive its
queued replies. Limit this work and do not wait for a blocked peer.
A disconnect can still prevent delivery.

The supervisor records which requests create watches. A reset from
`next` does not create one. If the transport cannot accept the first
reset of a new watch, the supervisor must release that watch. It sends
`unwatch` on the same storage handle before it takes ordinary work.
This request needs neither a client slot nor the cancelled ticket.
If removal fails, retire that connection and its handle. If the
connection has already closed, retirement releases all its watches.
Do not retire another connection that uses the same service.

On shutdown, stop taking work and retire the handles before stopping
the transport. Keep the data socket open through storage shutdown.
The close request on the catalog socket stops the worker without a
wait for an idle watch or for the data socket to drain.

### Transaction dispatch in the supervisor

Transaction jobs use the same storage link and sequence as service
data. A job identifies one step of a transaction. Its receipt identifies
one exchange with the storage worker. The worker receives a private
root key, not the public transaction handle or an invocation ID. For
`execute`, the supervisor supplies the service identity of the caller
that has authority for that step. A nested call can use a different
service identity with the same root key.

The prepare record cannot start an operation. Check the job and lease
again before writing the `go` record. If the socket takes no byte, repeat
the check on the next attempt. Notify the transaction owner of dispatch
only after the first byte is sent and before processing another
cancellation or reply. An unsent commit can still be cancelled. After dispatch, consume
the commit result once, even if the caller leaves. Do not retry the
commit or try to undo it when its outcome is unknown.

A discard before dispatch does not close an existing transaction. For
example, an `execute` that never reached the worker can still require
rollback. Give mandatory rollback priority over ordinary jobs. It uses
the private key and does not require the original connection or a live
client ticket. The supervisor must not treat a discarded job as proof
that the worker closed the transaction. A job that waits for the lease
does not hold back the rollback of another transaction. If rollback must
proceed, first discard each prepared job of the same transaction.

An incomplete observer record does not prevent this cleanup. While
it waits for a complete record, the supervisor can account for a
storage result and put a reply in the bounded transport queue. It
cannot send the reply to a client.

### Supervision of the service host

`ko_app_broker/src/services.rs` manages a separate Node process for
all service modules of one approved project. The supervisor starts
it after storage is ready and the tools listener is bound, before it
starts the dashboard host. The service host runs in the approved
directory, in its own OS session, with an empty environment and no
terminal. It gets neither the dashboard connection
nor the pane credentials. Only the private socket on descriptor 3
carries the approval and the binding to the tools listener. The
supervisor registers a new 256-bit grant with the tools listener before
it sends the binding. The binding includes the socket path, the server
instance, the session, the database identity and the state directory.
The state directory is `XDG_STATE_HOME` or, if that is empty or not
set, `$HOME/.local/state`. The supervisor gives the gate and the
service host the same absolute UTF-8 path. It removes extra separators
and `.` components, rejects `..` and does not resolve symbolic links.

The supervisor does not wait for service modules before it starts the
dashboard. The service host has five seconds to report `started`.
This means it can process messages, not that a service is ready.
The broker allows ten seconds between heartbeats. It can detect a
blocked JavaScript thread even during the first scan. A scan has no
separate deadline. Each report replaces all load failures, including
when there are none. The supervisor accepts only relative service paths
and checks the length and the characters of each text. Only the tools
listener can report which services have authenticated and which accept
calls.

If the host fails, the supervisor revokes its grant, closes its
connections and replaces its reports with one failure for
`.koapp/services`: “Service host stopped.” The failure of a
`fatal` message stays next to it. The supervisor does not
restart it. Other panes can still use the broker. The dashboard can
still open apps while the service host stops. To stop the host, close the
write side of the private socket. Keep the read side open during
cleanup so that a report in progress does not get a broken pipe.
Allow five seconds for cleanup. Stop the process group before reaping
its leader. Complete this step before closing storage or releasing the
project grant. If the host ends before it reports `started`, the message
is “Service host did not start.”

The host must not outlive the broker, which can be killed at any time.
Two mechanisms make sure of it, and neither needs the broker:

- The host ends its own process group as the last step of each stop, so
  that child processes of a service end with it.
- A worker thread, `webview/app/dashboard-services/watchdog.ts`, acts
  even if a service blocks the main thread. It reads the pipe on
  descriptor 4. Only the broker holds the write end, until it has reaped
  the host. Thus the pipe does not end on a normal stop. When it ends,
  the thread waits four seconds and then ends the process group. The
  host reads its first record only after this thread is ready, within
  the same five seconds. No service code runs without it.

A child process that a service moves to its own process group is not
covered. `webview/app/signals.ts` is the one module of `webview/app`
that sends a signal. It can only reach a group that its process leads.

## Dashboard storage

`ko_app_broker/src/storage.rs` owns the project's SQLite database.
The supervisor runs a second copy of its executable in a separate OS
session for blocking storage work. It does not give that process the
terminal, the pane credentials or the host's socket. The supervisor
keeps the grant. It sends `Grant::project` in the open request over
a private Unix socket on descriptor 3. The target record alone is not
proof of approval. A client must never supply it. The child checks the user
of its peer. This check does not authenticate the supervisor against
another process of the same user.

The child also gets a copy of the session lock on descriptor 4 and a
second private Unix socket on descriptor 5. It sets all three descriptors
to close on exec. The child gets no observer
or directory descriptor. Neither process explicitly unlocks the
session file. On macOS and Linux, the copies refer to the same lock.
The last close releases it. If the supervisor dies or the child cannot
exit before the shutdown deadline, a second dashboard still cannot
take the session while storage runs.

`ko_app_broker/src/storage/worker.rs` defines the private exchange.
The supervisor checks the lease before it requests the database.
The child checks the project and opens the database before it returns
the database identity. The supervisor checks this reply and the lease,
then binds the tools listener before it starts the dashboard host.
A missing reply, a malformed record or a lost lease stops the start.
The supervisor watches the storage
connection while the host runs, including while it waits for an API
command. An unexpected message or loss of the child ends the dashboard.

After it reports the database identity, the child accepts one catalog
operation at a time on the same connection. It uses the open database
and the transaction checks in "Service catalog". A sequence number
identifies the operation on this connection only. It must increase
even after a refusal. It is not a request ID from a service. The
child returns the sequence and either the effective service metadata
or a refusal. A name conflict, an invalid credential or a full disk
does not end the connection. A framing error, a repeated sequence or a storage
error ends it. The caller must wait for the full reply before it sends
another request. The child checks for early input even while it waits
for space to write a reply. A lost reply does not mean that the write
failed. The child never retries the operation.

The supervisor checks the project and the peer's ticket before it
sends a catalog request. The final line feed lets the worker act. If
the ticket expires before the first byte, the supervisor can cancel
the request. If the ticket expires after a partial write, the supervisor
must close that connection without sending the line feed. It cannot
start a new request on a stream that contains part of an old one.
After a complete write it must read the result, even if the peer left.
An operation can wait for other storage work without a time limit; the
heartbeat of descriptor 5 finds a worker that hangs. A missing or
incorrect reply stops the dashboard, not only the peer.

Descriptor 5 carries service data, tool registration and tool discovery.
Enrollment and authentication use the control connection. After the
open reply, the supervisor can take the `storage::data::DataLink` once.
Keep it open through shutdown, even if no service uses it. The storage
link keeps an endpoint that the supervisor did not take.

Open a new peer handle for each authenticated connection that uses
service data. Supply the service identity from authentication, not an
identity from the request. Two connections to the same service have
different handles. A receipt identifies one job on this link. Neither
value is a client request ID. Retire the handle when the connection
loses access. Drain each receipt once, even after retirement.

The link carries many jobs at once. The first record of a job prepares
it. It does not authorize the child to run it. Immediately before the
first byte of the `go` record, check the lease and the ticket again.
From that byte on, the job counts as dispatched. A prepared job without `go` does not
start and does not hold back the jobs of other peers. The jobs of one
peer or one transaction run in the order of their `go` records.

A dispatched job has no time limit on the link. While a job is open, the
supervisor sends a `ping` at intervals. If the child does not answer one,
the supervisor stops the dashboard. With no open job there is no ping. A
lost connection after dispatch can leave the outcome unknown. Never
repeat the operation to find out if it committed.

The child has three kinds of threads. The link thread in
`ko_app_broker/src/storage/worker/data/relay.rs` owns both sockets and
the order of the jobs. It runs no SQL, so it answers a `ping` or a
`cancel` while a statement runs. The storage thread owns the database,
the transactions and the plans of the watches and runs one job at a time. It alone
writes, commits and makes checkpoints. The read threads in
`ko_app_broker/src/storage/worker/data/read.rs` run the statements that
only read, each on its own `query_only` connection.

The queries of the watches also run on the read threads
(`ko_app_broker/src/storage/worker/data/watches.rs`). The storage thread
keeps the waiting clients. For the start of a plan, the reader must have its
snapshot between two commits. So the storage thread runs no job until the
reader confirms it, for at most 100 ms. After that time the reader hands the
work back and the run starts again. The reader then sends the rows in portions
of at most 256 KiB, two at a time. The storage thread applies them in slices
of about 2 ms between other jobs. If the WAL passes 4 GiB, the storage thread
stops the readers that fill a plan. Their watches stay on SQLite for some
time. See [Shared query watches](design-ivm-registry.md).

The storage process must not start another process, and the supervisor
must have one thread only. While a process starts, the kernel holds a copy
of each descriptor, also of a close-on-exec one. A socket or a lock that
another thread closes at that time stays open until the exec.

The child does not find the class of a statement from its text. It
prepares the statement on a read connection and asks SQLite if the
statement only reads. One that writes stops before its first step and
moves to the storage thread. Until the class is known, the later requests
of the same connection wait, so that a read sees each earlier write of
its connection. A batch only reads if each of its statements does. The
child remembers the class of a text. A wrong entry is harmless, because
the read connection refuses the write. The last free reader is for a
service that has no running read. There are as many readers as CPUs,
and at least six, so that one service can run two watches at a time.

SQLite makes no checkpoint inside a commit. The storage thread makes one
between jobs, if the WAL is large enough and no job waits, or if the WAL
is much larger. It resets the WAL only while no read and no transaction
runs. If the WAL grows more, the link thread holds new reads for at most
one second. The limits are in `ko_app_broker/src/storage/checkpoint.rs`.

`changes()`, `total_changes()` and `last_insert_rowid()` are values of
one connection, which other apps also use. They work in a batch and in
`transact()`. A single `execute` and a watch refuse them. `changes()` and
`last_insert_rowid()` also need an earlier write statement in the same
batch or transaction.

A `cancel` works in each state of a job. A job that has not started ends
as cancelled. A running statement stops, and its write is rolled back.
After the commit starts, the real result counts. A cancelled `begin` or
statement of a transaction also ends the transaction.
The cancel of a watch request removes only that client from the waiting
ones. The query stops when no client waits for it. A storage
error stays fatal even if its job is cancelled. If the supervisor
disconnects, the child stops the running statement of any job.

The storage thread never waits inside SQLite: the holder of the write lock
runs on the same thread. So one queue in order of arrival holds everything
that needs the lock: writes, batches, definitions, transactions,
enrollment, authentication and tool registration. A job waits there
before it takes a connection. A transaction takes the lock at its start.
Reads and watches do not wait for it. `SQLITE_BUSY` is thus a fault of the
broker.

A transaction has no time limit. The storage process rolls back the
holder of the lock only if another job waits for the lock and the holder
ran no statement for ten seconds. The count starts at the end of its last
statement or at the start of the wait, whichever is later. The owner then
gets `expired`. A read-only transaction has a snapshot and no lock. It has
a connection of its own, but uses a read thread only while a statement
runs. If the WAL is so large that it must be reset, one that ran no
statement for ten seconds also expires.

A full disk in a `COMMIT` is not an unknown outcome. The storage thread
asks SQLite if the transaction is still open, rolls it back, and replies
`busy`. All commits go through one function in
`ko_app_broker/src/storage.rs`.

The same dispatch rule applies to a transaction across tool calls.
The private request carries a storage key, not the public handle. For
an execution it also carries the authenticated service identity. To
discard a prepared request is to leave the transaction unchanged. If
the call has ended, the supervisor must still request rollback by key.
Retiring a peer does not identify which call to roll back. Once the
supervisor sends `go` for a commit, it must wait for the
outcome and must not send a rollback.

Cancellation does not retire the connection. When the caller takes the
result of a successful watch registration, it must deliver the reset or
remove that watch. It must not remove other watches on the connection.
Removal checks the peer handle and the watch token, not the database.
This lets a peer release its watches while a writer holds the database
lock. A token from another peer has no effect. The reply does not tell
the caller if the token existed. Retirement removes all watches of that
peer.

On shutdown the supervisor revokes the service host grant and stops
the service host. It closes the tools listener and connections, stops
the proof commands and the dashboard host, and finishes storage cleanup
before it stops the project grant. It must not send a close request
while it still expects a catalog reply. The child closes the database
before it confirms the close. A normal stop requires this confirmation, the
end of the stream and a successful child exit. Loss of the supervisor
also closes the child's socket, so the child can close the database
without a request. The idle connection has no time limit. Startup,
partial records and shutdown have deadlines.

The session lock does not exclude a dashboard in another session.
The storage owner checks the project against the grant and locks the
open `.koapp` directory before it opens `.koapp/db`. It keeps this
lock until SQLite closes, including on an error. It explicitly unlocks
the directory because a duplicate descriptor can outlive the owner.
SQLite's own locks protect transactions, not ownership of the project.
The directory can contain checked-in apps and services, so it can be
readable by others,
and the write permissions of the directory are not checked. The
database and its sidecars must be regular files of the current user, with owner
read and write permissions only and a link count of one. Storage uses
restrictive modes at creation. It checks ownership and Unix mode bits,
not extended access control lists. A project with an ACL that gives
additional access does not have the same protection.

The database identity belongs to the data, not the directory or the
session. Creation writes a random identity and the format version in
one transaction. A later open must find a supported format and one
valid identity. It must not repair unknown data by assigning another
identity. A new database at the same path gets a new identity.

SQLite uses a write-ahead log (WAL). A committed transaction can still
be in that log after a crash. The storage owner leaves recovery to
SQLite. It does not discard the log to get past a failed open.
A missing or empty database with any sidecar requires manual recovery.
Without sidecars, an empty private file can be the result of a stop
between file creation and initialization. A nonempty rollback journal
is not part of this format. Storage refuses it without cleanup.

The owner checks the project and the database paths again before a
transaction, before commit and before the final checkpoint. An
observed replacement stops work. The owner must not checkpoint or
remove files through a replacement path. It disables SQLite's automatic
checkpoint on close and requests a checkpoint on a checked path instead.
A clean close can thus leave the WAL and its shared memory file in
place. These checks do not exclude an attack by a process that runs
as the same user and changes a path during a filesystem call.

`configure` in `ko_app_broker/src/storage.rs` sets the connection
limits and registers the SQL functions. UUID and timestamp conversion
preserve nulls. Timestamp conversion gives UTC text of fixed width so
text order matches time order. Random UUID generation is not a
deterministic function. A failed operation rolls back before the next job.

SQLite cannot check for a cancel inside one function call. A call on
very large text can thus hold the storage thread or a read thread. For example, one `replace` with a search text of 500 KB on 1 MiB
of text took between 5 and 8 seconds in a release build. Storage sets no
size limit to prevent this. The service must limit the text that it
gives to such a function.

## Service transaction frames

`ko_app_broker/src/transactions.rs` manages transaction ownership. It
ports the frame stack from `kodb`. It does not open a database or
send messages. The storage owner must use a private key for each
reservation. A frame handle is not that key. Do not send the key to
a service or use a client-supplied value to select a storage slot.

A transaction has no lifetime here; storage ends a silent holder of the
write lock. An invocation that owns a new transaction must be live on the
requesting provider, and it can have one open transaction at a time. The
caller of the frame manager must verify this binding. The limit of open
transactions for a connection only bounds the memory of a faulty client.

A frame belongs to one authenticated connection generation. Give each
frame a fresh random handle. Only the top frame can run a statement
or enter another call. For example, when a to-do service calls a
calendar service, suspend the to-do frame and give the calendar
service a new handle for the same transaction. Do not let either
service use the suspended handle. The limit of frames ends an endless
recursion. Resume the caller only after the matching child returns
successfully with no statement or nested call pending. A participant
remains a participant after its frame returns. A return does not commit
an independent transaction that the provider started for this
invocation. Abort any such unfinished transaction before forwarding
the return, unless commit was already dispatched.

A failed statement or child call, cancellation, expiry or loss of any
participant invalidates the entire stack. If the owner cannot receive
a successful begin reply, invalidate its frame. Stop a statement that
runs, drain outstanding storage work, and request rollback once if the
transaction is still open. A rollback is mandatory even if the original
request is stale.

The frame manager keeps the root of a closed transaction until its owner
ends it, with the first reason for the close. It needs no storage work or
lock. A rollback of it gets `rolled_back`, and a commit gets the reason. A
new statement or call of the owner also gets the reason, but does not end
it. If the close still runs in storage, the reply to the end waits for it.
Thus an error in a nested tool cannot look like an unknown outcome to its
caller. The record also goes away with the connection of the owner, or
with the return or interrupt of its invocation.

Interrupt each outstanding child call once. Do not interrupt a call
that has already returned. Reject a stale frame or a wrong connection
without changing the transaction. If an authorized call exceeds a
limit or returns too early, the caller of the frame manager must fail
the affected frame before it continues.

Only the owner can commit, with the root frame alone and idle. Check
the pending job again before sending the final dispatch byte to the
worker. Record the transfer only when the write succeeds. If the
socket blocks, check again on the next attempt. Before this transfer, a
cancelled commit requires rollback. After the transfer, drain the
result even if the owner disconnects. Do not issue a rollback or retry
the commit. A late reply must not release a different transaction.

A refusal from storage proves closure only if storage confirms that
no transaction remains for that key. Do not treat a dispatch refusal
as such a reply. If a statement or commit did not reach the worker,
the open transaction still needs rollback. If the worker cannot
confirm closure, stop the broker.

## Live service tool routing

`ko_app_broker/src/invocations.rs` defines the in-memory router for
one session. Storage owns the tool contracts. The router owns the
live providers. A call can inherit a transaction from its caller.
A successful return does not imply a commit. The router does not
open SQLite or own a listener.

The transport supplies a different internal key for each authenticated
connection and a different ticket for each request. Do not use a file
descriptor, a service ID or an ID from a client as a key. Bind the
verified service to the connection once. A caller need not be ready to
provide tools.

A provider can register batches before it signals readiness. It cannot
replace an earlier definition on the same connection. Check the live
limits before dispatch. Add the handlers to the connection only after
storage confirms the whole batch and the connection still has access.
A batch in storage replaces the contracts, but the handlers of another
connection of the same service stay until it leaves.
The dashboard can list these names before readiness. When a provider
leaves, remove its handlers, not the contracts in the database.

Search and description use the stored contracts, even if a provider
has not signalled readiness or all providers have left. Apply Rust's
Unicode lowercase conversion to the query, full name and description.
Search for the literal query substring in either field. An empty query
matches all tools. Return the matches in order of full name.

Reserve one ready provider per call. Rotate among replicas and skip a
full provider only during reservation. If none are ready, the tool is
unavailable. If all ready providers are full, the router reports busy.
Never switch providers or retry a call after reservation. The provider
gets the immediate caller's verified service identity, not a caller
identity from the arguments. A provider can call itself or another
service. Cancellation does not propagate to independent nested calls.
If calls share a transaction, an abort interrupts the calls that still
hold frames on that transaction.

Reservation identifies the chosen connection but does not authorize a
return. The broker draws a random 128-bit invocation ID from the OS.
It refuses a collision with an active call. Uniqueness is probabilistic:
the broker does not keep old IDs. Bind each invocation to the provider
connection and the caller's ticket.

The transport must check membership again and reserve space for
the invocation, reply and interrupt before it takes the invocation.
This transfer is the dispatch boundary. Before dispatch, cancellation
prevents execution. After dispatch, if the caller cancels, delivery
fails or the provider leaves, the effects can be unknown. Send an
interrupt when possible. Do not retry. If the call has a transaction
handle and storage confirms that the transaction closed, nothing was
saved, so the caller gets the reason for the close.

A call has no time limit, because the tool can wait for the write lock or
run for a long time. It ends with its return, a cancel, or the loss of
one of the two connections. Only the chosen connection can return a
result, and only once. The router returns actions to the transport
directly. It does not keep a queue for slow peers or a history of
completed calls. The transport must release each reservation once,
including after a failed dispatch or a connection loss. Do not wait
for an action addressed to a connection that has left.

This stage limits a session to 128 connections and 16 MiB of registered
definitions. Each connection can hold up to 64 definitions in 1 MiB.
Its encoded list of full tool names must fit in 4096 bytes. Count
reserved and dispatched calls together. A connection can make eight
calls and serve eight calls at a time. A session can have 64 calls at
once and hold 16 MiB of arguments.

## Local tools transport

`ko_app_broker/src/tools.rs` owns the local listener and the live
connections. It does not own another server observer, open SQLite or
run a command. The supervisor must hold the admission grant and wait
for the storage owner to supply the database identity before it starts
the listener.

The socket is `/tmp/koapp-<uid>/<instance>-<session>.sock`, next to
the session lock. Before and after it binds, the broker checks that
the lock file in the private directory is the file it holds open. It
accepts only connections from its own user. Under the lock it can remove a
stale socket of that user, not a link or another type of file. At
shutdown it removes only the socket that it bound. The supervisor must
call `Tools::stop` with the same grant on every exit path, before it
releases the lock.

The broker cannot always reach that step. When a pane is deleted,
`ko-pane` sends `SIGKILL` to the process group as soon as its leader has
exited after the `SIGHUP`. If the leader is a shell script that started
the dashboard, the broker gets only a few milliseconds. The storage child
has its own group and holds the session lock, so it survives and removes
the socket when its run ends (`remove_abandoned` in
`ko_app_broker/src/tools/socket.rs`). The end of its link does not prove
that the broker is dead. Thus it removes the socket only after a
connection is refused, and waits at most one second for that. If the
storage child is killed too, the socket stays until the next dashboard
of that session.

The supervisor uses one poll for the observer, the dashboard host,
the listener and its peers, the proof commands and the storage child.
It services them even while it waits for an app launch. It must drain
the observer before it dispatches work, applies a result or writes a
reply to a peer. A partial observer record defers work. Observer loss
stops the broker. The transport checks the original instance and
session and each pane's membership marker. A pane that leaves and
returns loses its old connections even if both changes arrive on the
same turn.

There are two ways to get a welcome:

- A pane must name that instance and session and have live membership.
  If it names a database, that database must match. The transport
  asks the supervisor for proof. The supervisor must run the installed
  `ko api /version` with the broker's socket and the peer's pane ID
  and token. It must check the exit status and the instance in the
  reply. A proof needs the complete response, end of stream and a
  successful exit within five seconds. A failed proof denies only
  that connection. The peer cannot select a server or fall back to
  user access.
- The service host uses a separate random grant. It has no pane token.
  The grant belongs to one run of the host. A restart revokes the old
  grant and closes the old host's connections.

Both paths give the same welcome. The host opens one connection for
each service. The host grant does not replace service authentication
or permit a list before authentication.

Each proof or catalog operation has a ticket, not a file descriptor.
The supervisor takes work only when it has capacity. It must check
that a ticket is current before dispatch. It must not use an obsolete
result to authenticate a new connection. It must still drain the
worker. A disconnect cannot undo a catalog write that already
committed. A change to a service's title or description still applies
to all its live rows. Enrollment creates no live row. Authentication
adds one row with `ready` false. A list sorts the rows by
service name, connection time and connection ID.

Take at most four proofs and one catalog call at a time. Stop a proof
command if its peer loses access. Cancel work that was taken but never
sent. For work that was sent, return every
ticket to its completion method, even if the peer left. Otherwise the
transport cannot release the slot. A storage error outside the catalog's
rejection types must stop the broker.

Run `Tools::turn` after deliveries and other changes, before the next
poll wait. This arms the watches for replies and removes old watches.
The caller must check child status on each wake. A grant refresh can
already have read the signal pipe. The transport does not wait for a child.

At most 32 connections can wait for authentication. At most 128 can
hold or reserve an authenticated slot. Until the broker finishes
writing the authentication reply, each peer sends one frame and waits
for one reply. The handshake has five seconds. The next request before
authentication also has a deadline.

After authentication the peer can send several requests without
waiting for a reply. The broker keeps each connection's pending work
on that peer. It admits cancellation before dispatch and runs ordinary
requests in order. Thus a list after a successful ready request sees
the new state. A second ready request with a new ID returns `invalid`
without cancelling later requests. A repeated request ID, a malformed
frame or a request in the wrong phase ends the connection.

The transport binds the authenticated service to the live router.
Registration adds the full tool names to this connection's list row,
even before readiness. A list must account for the encoded tool names
as well as the service metadata. A ready connection can receive a call
while it waits for another result, including one from itself. The broker
does not wait for a handler to return before it reads the next frame.
A return uses a separate control slot. It can pass ordinary requests
that wait for storage. Otherwise two services that call each other
could each wait for an ordinary slot to send a result. The writer
still finishes the current frame before it starts a control reply.

Before the router transfers a call, the transport checks that both
connections still have access. It reserves space for the invocation,
a possible interrupt and the replies. If it cannot reserve space, it
can report `busy` before dispatch. After dispatch, delivery failure
cannot prove that the handler did not run. Do not retry the call or
report it as `busy`.

The invocation output budget is separate from the ordinary reply
budget. It counts queued invocation events and the largest possible
successful result for each outstanding call. When the result arrives,
the encoded reply replaces that reservation. The writer releases the
charge when it finishes the frame. A disconnect releases all remaining
charges for that connection. A provider return uses the same bounded
input buffer as other requests. Interrupts and return acknowledgments
have separate output space.

For a call with a transaction handle, the transport checks the active
frame and gives the selected provider a new handle before dispatch.
The parent frame cannot execute statements while the child holds the
transaction. Only a successful return from the selected provider can
restore the parent frame. A failure, an early return with an unfinished
statement, or the loss of a participant aborts the transaction. If a
call on an active frame fails before dispatch, the broker also aborts
that transaction. A stale, foreign or suspended handle cannot abort a
transaction through a statement or call.

A provider can start one transaction for an active invocation that
it owns, unless the invocation already has an inherited frame. The
transport checks the invocation ID and the connection before accepting
the request. The invocation can begin another transaction after the first
one ends, but not beside it. A return does not commit unfinished
work. The broker rolls it back unless the commit was already sent.
In that case it waits for the storage result.

The supervisor takes a data operation only when the storage link has
capacity. A taken operation has its own ticket. Its peer key identifies
one authenticated connection, not a file descriptor, a client request
ID or a service identity. The supervisor maps that key to the storage
peer and the ticket to the storage receipt. It must check the ticket
against a fresh lease immediately before it authorizes dispatch. This
check does not read the peer socket. A later request can already be on
that socket.

A taken operation keeps its slot until the terminal reply drains or the
peer leaves. It does not block all later requests. For example, while a
`next` waits for a change, the same peer can list services or remove the
watch. Replies can arrive out of request order. The client must use the
request ID to match them. The client reserves an ordinary request slot
for `unwatch`. A supervisor that must release an undelivered watch uses
the storage link directly, not a client request slot.

No deadline limits the wait of an operation or its result. Input and
output have deadlines of their own.

Transactional statements use the authenticated service of the active
frame. The worker receives a private key, not the public handle. The
supervisor checks the job and lease before it sends the authorization
byte. A successful check alone is not dispatch. The supervisor records
dispatch only after the socket accepts that byte. Before dispatch, a
cancelled commit requires rollback. If the owner tries to commit while
a statement or child call is pending, the broker refuses the commit
and aborts the transaction. It preserves any rollback already in
progress and its reply. After dispatch of a commit, the broker must
drain the commit result. Cancellation cannot replace that
result. If the storage link cannot confirm the outcome, the broker cannot
retry or infer rollback.

Rollback has priority over ordinary jobs. It does not need a live
client, an available client request slot or a fresh lease. The broker
can process a storage acknowledgment while the observer has a partial
record. It must not write to a client until it has a fresh lease. The
broker stops if it cannot confirm that storage closed a transaction.

The supervisor drains cancellation and retirement notices before it
takes more work. A call to `take_data` can itself detect a retirement
and return no work. Before the supervisor waits, it must drain these
new notices and try again if storage has capacity. It retires each
storage peer when its connection ends, even if that peer has no
outstanding operation. On shutdown it retires
all remaining mappings before it stops the transport. After a peer
leaves, the supervisor must still drain storage replies. It must not
deliver them to a new connection. If the transport cannot queue a
completed operation's reply within its output budget, it closes that
connection. It cannot report a committed operation as `busy`.

The broker rotates among peers and limits the number of frames,
bytes and operations per turn. Before dispatch on a peer, the broker
processes all complete frames already in that peer's input buffer.
Thus a turn limit cannot make a request overtake a buffered
cancellation. If complete frames or local work such as `ready` remain
runnable in memory, a timer resumes the work without a new socket
event. A data request alone does not cause an immediate wake. The
supervisor must try to take work when storage capacity becomes
available. An incomplete frame or a blocked write alone does not
cause an immediate wake.

`ko_app_broker/src/tools.rs` and `ko_app_broker/src/tools/peer.rs`
set the queue limits and deadlines. The limit of open requests is for
each connection, so one connection cannot use the places of another.
While the replies to cancellations have no room, the broker does not read
the next frame of that connection. A reply counts against the limit
until the writer finishes it. The writer finishes each frame before
it starts another. Separate input and output budgets
reserve room for small frames from other peers and for cancellation
replies. If a list cannot fit, the broker can return `busy` without
removing the authenticated connection. An overflow can close the
connection that caused it.

A partial input frame, queued work and a blocked output frame have
separate deadlines. The output deadline starts when the broker queues
the frame. New input and progress on earlier replies do not extend it.
An idle authenticated connection has no deadline.
Loss of access or disconnection discards that peer's queued work and
output. A new connection cannot inherit them, even if it has the same
service name or the operating system reuses a file descriptor.

## Service catalog

`ko_app_broker/src/storage/catalog.rs` owns the permanent service
identities in one dashboard database. Database creation installs the
catalog in the transaction that assigns the database identity. An
older format or a missing catalog is an error. The owner must not
repair it by creating an empty catalog. That would let a different
service take an enrolled name.

The project can supply an existing database. Before it reads the
identities, the owner checks the definitions of all private tables.
A matching table name and column list are not sufficient: a view can
supply a false identity, and a trigger can change other data during
enrollment. At open, the owner checks all service and tool rows in one
read snapshot (see "What open checks"). Each write transaction checks
the schema again and compares the database identity with the one from
open. It checks only the service rows that the operation addresses. Invalid stored values
are database errors, not evidence that a name is available.

Enrollment reserves a name and assigns a random service ID. The
client supplies a random secret. The catalog stores only the SHA-256
digest of its lowercase hexadecimal text. If the reply is lost, the
client can enroll again with the same name and secret to get the same
ID. A different secret cannot take the name. Authentication checks
the name, ID and secret together. A failure does not identify which
part was wrong. Neither operation has a force option.

Each operation checks the credential and applies the supplied metadata
in one transaction. On first enrollment, the title defaults to the
service name and the description to empty text. Later, an omitted
value keeps its stored value. Explicit empty text clears it. The
result includes the effective metadata for use by live connections.
Readiness, handlers and connection identities do not persist.

### Tool contracts

`ko_app_broker/src/storage/catalog/tools.rs` stores each tool contract
under its full name. The service name and the permanent service ID
must both match the enrolled owner. Storage checks the private table
definition and its contents when the database opens. Service SQL cannot read or change the table.

One registration batch uses one transaction. The service file is the
truth: a new tool adds a contract, and an existing tool gets the
description, the input schema and the output schema of the batch. There
is no check that the new schema accepts the old arguments, because only
the live handler checks arguments and results, with the schema of its
own code. A tool with a changed schema thus needs no new name and no new
database.

The batch also removes the tools of the service that are neither in it
nor in an earlier batch of the same connection. The broker adds the
names of those earlier batches to the private request. A service without
tools registers an empty batch, so that its last tool goes away. If a
service file is deleted, nothing registers, and its contracts stay.

A name that belongs to another service ID is a conflict. A refusal rolls
back the entire batch, and its text names the tool or the limit. A lost reply
is not evidence that the transaction failed. The broker does not replay the batch.
If the connection closes after dispatch, the contract can persist
without a live handler. A registration does not reset a watch.

If two connections of one service have different schemas, the latest
registration supplies the contracts, but each connection serves calls
with its own code until it leaves. The service host closes the old
connection before it starts the new one. A caller that still uses the
old arguments gets `invalid` with the name of the field, and a call of a
removed tool gets `unavailable`. The SDK does not store contracts.

## Service SQL in storage

`ko_app_broker/src/storage/sql.rs` supplies operations for a transaction
on the storage connection. These operations do not open a database or
accept a path. They do not authenticate a peer. The caller must check
the service identity and the database identity from open. The storage
child checks both in the transaction in which it runs service SQL.
Only the broker can associate a public transaction handle with a
storage key.

The child uses one SQLite connection for catalog operations and
single-job service work. It checks the control socket before it runs
a data job. A partial data record or a blocked data reply must not
prevent a catalog operation or shutdown. An ordinary statement and
an atomic batch each use one transaction. A read can see committed rows
while a tool call holds the write lock.

For a single-job write with active watches, check the schema version
and start capture once, before the first statement. Check the complete
success reply, including its encoded size, before commit. Report the
captured changes to the registry only after commit, even if the caller
has gone. A successful definition invalidates the cached views. A
transaction across tool calls runs on a separate connection and reports
its changes in the same way.

A watch starts with a reset, even for an empty result. A request for
the next result without a version also gets a reset. If the caller
already has the current version, the child keeps the request but
releases the transaction and the job slot. A commit can make the
request ready. The child does not poll the database for changes: only
the child writes it. After 20 seconds it checks the view again before
it reports that the version is still current. It never waits with a
database snapshot open.

The definitions catalog is part of the database format. The owner
creates it with the identity and service catalog, never on a later
open. Only an enrolled service with a simple name can define a table.
A name with a suffix is not a separate SQL namespace. A table name is
one quoted identifier, with the service name and the local name as
declared, separated by a period, for example `"todo.Todo"`. SQL takes
any spelling of the ASCII letters. The schema, the error texts and
`koapp_definitions.source` keep the declared one. A `define` of a name
that differs only in case is a conflict, and the text names the existing
table. In the broker, `TableName` compares names without ASCII case; the
schema gives the declared spelling for a name from outside. A repeat of
the same definition succeeds. A different definition cannot replace the
table. Creation of the table, its checks and its catalog entry is one
transaction.

`ko_app_broker/src/storage/sql/schema.rs` generates strict tables from
closed object schemas. Storage compares the physical schema with the
objects it would create from the stored definitions. The name of a table
alone never grants access.

The checks have three times. When the database opens, storage checks the
physical schema and the catalogs. For a
`schema_version` that it has not seen, it checks the private schema, the
database identity and the physical schema again, and it compiles the
definitions (`ko_app_broker/src/storage/sql/store.rs`). In each
transaction it reads `schema_version` first and takes the compiled
definitions for that version. It also checks the owner of the service.

It is safe to skip the comparison for a known version. Only the broker
writes the database, and each DDL statement changes `schema_version`. A
version that a transaction did not commit is never stored: `define`
marks the transaction before its first DDL statement, and a compile in
a write transaction is not stored. The compiled definitions have no `title` and no `description`, so a change
of those needs no new version.

Each connection checks its settings when it opens. Only code of the
broker can change a setting or a limit later, and it must restore it and
check it, or drop the connection. The authorizer refuses `PRAGMA` in
service SQL.

A column constraint is a SQLite `CHECK` clause.
`ko_app_broker/src/storage/sql/check.rs` makes it from the field type.
A plain boolean, integer, number or string gets a fixed SQL expression.
Each keyword other than `title` and `description`, and each list and
object (docs/design-ivm-data.md, "Lists and objects"), calls the function
`koapp_valid`, and the canonical field type is a JSON argument of that
call in the DDL. The function accepts the same values as pi-schema.
NULL passes; `NOT NULL` is a separate property of the column. SQLite
applies the constraints on writes only; open does not check the stored
rows again. It does not replace the text. Each constraint
has the name `service.table.field`, so that the SQLite error names the
column.

The DDL does not contain annotations. A repeated `define` that differs
only in `title`, `description` or the index list updates the stored
definition. A difference in the columns is a conflict, also with another
index list. An identical `define` compares in a read
transaction and writes nothing, so it does not wait for the write lock
and it does not invalidate the watches.

The exact stored text identifies a row. A declared `INT`
column is a boolean. A declared `INTEGER` column holds a signed
integer from -9007199254740991 to 9007199254740991, the exact range of
a JavaScript number. This distinction keeps the SQLite row ID and
numeric expressions such as a sum numeric, even when the result is zero
or one. A `number` field declares a `REAL` column with finite values
only. SQLite stores an integer such as 1 in this column as a real. It
keeps the sign of a negative zero.

`ko_app_broker/src/storage/sql/query.rs` keeps the SQLite authorizer
in effect from preparation through execution. Service SQL can read and
write the active service tables, including those of another service.
It cannot control the transaction, change the schema or access the
private catalogs. A watch query can only read. It reports its source
tables. A watch shows the value that a function such as `random`,
`gen_random_uuid` or `new_id` gave at its last refresh. Each
statement uses either positional question marks or numbered dollar
parameters. A dollar parameter selects its argument by number, not by
order of use. Result rows follow the order of the columns. For a
statement with output columns, the count is the number of rows it
returns. Otherwise it is the direct change count from SQLite.

The caller must propagate any failure out of the transaction, including
a result conversion error or a limit violation. SQLite can keep the
first changes of a statement that fails. The transaction, not the
statement or the batch, is the unit of rollback.

The authorizer is not sufficient to protect the private tables.
SQLite sends no `READ` callback for the merged column of a join with
`USING` or `NATURAL`. Thus `query.rs` has two more checks, and each
one refuses on its own. For a statement with one of these words, it
finds each name in the text and refuses a private name. For every
statement, it reads the `EXPLAIN` program before the first step,
triggers included, and finds each table that the program opens. This
check fails closed: an unknown opcode, root page or database refuses
the statement. Its `OPCODES` list in `query.rs` must be examined at
each SQLite upgrade.

The tables that a program opens are remembered for each compiled
schema, so a new schema version starts with nothing. The key is the
exact text of the statement. Parameters are not in the key: they can
change the index of a plan, but not its tables. A capture with tables
in `temp`, which only the tests have, does not use this memory. The
triggers of the other captures open no table. Only a result without
error is stored. The authorizer and the checks of names run for each
statement as before. The limit is 16 MiB for each compiled schema that
is alive. A new entry is in a part with 1/8 of this limit, which is
emptied when it is full, and moves to the used part at its first hit.
A full used part becomes the old one, and the old one before it goes.
A text that runs again in each such generation stays. An app that runs
many large texts twice can thus remove the entries of others, which
costs time and does not change a result. The check of a watch at its
open does not use this memory.

The checks of names read a text literal as a name, because SQLite
accepts `'name'` as a table name. A literal that comes after `=`, `<`,
`>` or `|` is not a name: no table name can be there. A statement that
has `USING`, `NATURAL` or a JSON table function and also a literal such
as `'rtree'` or `'koapp_x'` in another place is refused. Pass such a
value as a parameter.

### Row ids

A row id is `<table>_` and 20 characters of lower-case Crockford base32,
for example `todo_01jgc3k9x2v7m4q8t5wz`. The prefix is the table name in
lower case, without the service, also for a table `Todo`. The 20 characters are 100 bits: 48 bits
of Unix milliseconds and then 52 random bits. Thus the text order of the
ids of one table is the order of their creation, and new rows go to the
end of the primary key index.

Each table has the field `id`, and it is the row id of the table:
`id: id("Todo")`, a string with the `pattern` of the table. `table()`
adds it, and `define` refuses every other form. The column gets `DEFAULT (new_id('todo'))`, so
an `INSERT` needs no id. The field takes no other constraint than the
pattern, because that could refuse every default id. Each other field can
use the row id pattern of any table, also of one that does not exist. It
is not a foreign key. A database that has a table with another `id` is
not migrated: open refuses it and leaves its files as they are.

`new_id(table)` in SQL and `newId(table)` in TypeScript make an id
(`ko_app_broker/src/storage/sql/row_id.rs`, `webview/app/row-id.ts`).
When the clock stands still or goes back, the next id is the last one
plus a random number of at most 32 bits. The order holds only in one
process, or in one instance of the module.

A row id shows when its row was made. Where an app must not show this,
use `gen_random_uuid()` in an ordinary column. `INSERT OR REPLACE`
without an id makes a new row with a new id. With `OR REPLACE`, an
explicit NULL id also gets a new id, in `INSERT` and in `UPDATE`,
because SQLite replaces the NULL with the default.

### Indexes

The options of `table()` give the secondary indexes:

```ts
const order = table("Order", fields, {
  indexes: [["customerId", "dueAt desc"], { on: ["dueAt"], where: "done = 0" }],
  unique: [["number"], { on: ["number"], where: "deletedAt IS NULL" }],
});
```

An entry is a list of field names, each with an optional ` asc` or
` desc`, or `{ on, where }` for a partial index. The two lists are the
complete set: `define` creates what is missing and drops all other
secondary indexes, so a table without lists loses them all. The SDK
refuses an unknown field, a repeated field in an entry and a repeated
entry. The definition holds the indexes in one canonical order, so
another order of the lists changes nothing. The name of an index is
`service.table:` and 16 hex digits of the SHA-256 of its entry, and
open compares its DDL as it compares the table DDL.

A `where` is SQL of the app. It is the last part of one `CREATE INDEX`,
which runs under an authorizer that allows only this index, the fields
of its table and the scalar SQL functions of SQLite itself. It refuses
the `koapp_*`, `fts5_*` and `sqlite_*` functions, `to_timestamp`,
`to_uuid`, the date functions and each function whose value depends on
more than its arguments. A condition that fails on a row, such as one
that makes a value that is too large, makes `define` invalid. SQLite
refuses subqueries, parameters
and other tables. The broker also refuses a text that the stored DDL
does not keep, such as one with a final `;`. A refused text is invalid,
and a unique index over duplicate rows is a conflict. In both cases
nothing changes.

A change of the lists is one transaction that holds the write lock, so
all writes and watch steps of all apps wait for it. On a table of
1,000,000 rows (release build, a loaded Mac), an index on two fields
took 2.0 s, a unique index on one text 1.0 s and a partial index over a
tenth of the rows 55 ms; a drop took at most 45 ms. A change invalidates
the watches, which then send a new result. Two running versions of an
app with different lists change the indexes at each start.

An index helps a query that selects few rows by its first fields, that
sorts by them, or that reads only its fields. SQLite has no statistics
here, so it can take a poor index for a join: prefer few indexes that
match the queries. A `date-time` field sorts by its text, which is the
time order only when all values have the same offset and form.

A refused `define` gives the app a text with its kind, such as
`index on title: no such column: nope, in where "nope > 1"`. The text can
have names and conditions of the app, and no values of rows: for an error
of a row while an index is built, it has only the name of the SQLite
error code.

### What open checks

Open checks the database identity, the format (`user_version`), the
catalog, and the table definitions against `sqlite_schema`. It runs
`PRAGMA integrity_check` on the four `koapp_*` tables and their indexes
only. Another `user_version`, a stored definition that is JSON but does
not compile, or table or index DDL that differs from the definitions gives
the error that another version of koapp made the database, with the files
to move or delete. SQLite errors of a damaged file and a definition that
is not JSON give the text for damaged data. Damage that leaves valid JSON
or changes the text of a table or index can still look like another
version. SQLite recovers the WAL. The cost of the checks grows with the number of
tables, services and tools, not with the number of rows, so open has no
deadline of its own. SQLite reads the whole WAL to recover it. The
start deadline of the supervisor (10 s for the complete start) still
applies: if it ends, the start fails and the supervisor kills the storage
process. The WAL stays as it was, and the next start recovers it again.

Open does not run `PRAGMA integrity_check` on the whole database, as
stock SQLite does not. Thus, for a service table, open does not find a wrong value, a wrong index or a damaged page
that another program or the disk made. A statement that reads a wrong
value gets the value, or an error if it cannot convert it. A statement
that reads a damaged page gets `SQLITE_CORRUPT` or `SQLITE_NOTADB`,
which ends the storage process with an error that names the code. The
broker does not change or delete the files to repair them.

### Change capture

`ko_app_broker/src/storage/sql/capture.rs` records changes between the
start and end of capture in the same transaction. Temporary triggers
record both keys of a move. Recursive triggers also record each row that
SQLite deletes to resolve a replacement conflict. The transactional
log below discards its list after 10,000 mutations and requests a
reset. The Rust recorder has no such count; memory limits it. Storage
refuses to commit with capture still
active, even if the statement changed no rows. The caller must not
publish changes until the outer commit succeeds. The triggers cover
only their own connection. Each connection that runs service SQL has
its own triggers.

For a watched statement, batch or transaction, the worker reuses temporary
triggers that call the Rust recorder. It collects the keys and, where
possible, the projected values described below. A SQLite-only watch
needs keys but no projected values. With no watches, remove an old
installation before the next write and run without capture. Clients
cannot choose a method.

The low-level interface for transactions with savepoints installs
triggers and a temporary log for one transaction. The log has no unique
constraint. An outer conflict policy must not discard a change. Rollback
to a savepoint removes its records. Storage combines repeated keys when
it reads the log.

One transaction uses one set of compiled definitions for capture setup,
statement execution and collection. A transaction across tool calls
keeps its set, because its snapshot cannot change after the first read
and service SQL cannot change the schema. The service cannot supply a
physical schema, a trigger, a capture method or a compiled definition.
The storage comparison stops at the transaction boundary. It excludes
reply encoding and transport for all methods. The worker still checks
the encoded reply before commit.

The reusable methods keep temporary triggers on one connection. The
first observed write installs them. An installation does not mean that
capture is active. Check the exact temporary objects and the idle state
before reuse. A change to the set of sources or the columns to collect
requires a new installation. A rollback must leave the previous
installation usable. Never adopt unexpected temporary objects.
The exact check of a Rust recorder installation reads each trigger.
Storage skips it when `temp.schema_version` equals the version of the
last check of this installation that ended in a commit. The first check
after an installation and after any failed transaction is complete.

For comparison, a second reusable method writes a temporary log and
empties it after each capture. The production method calls a private
Rust function from the verified triggers. Service SQL cannot call that
function directly. The function copies bounded data. It cannot run SQL
or update a subscription.

SQLite cannot undo a Rust callback. For this reason, Rust capture is
available only if every failure aborts the whole transaction. The
caller cannot make a savepoint or retry a statement. Any failure, including a result conversion or reply
size error, discards the data and aborts the transaction. Code that
needs savepoints must use the transactional log.

A transaction across tool calls keeps one recording for all its
statements, also when the services differ. Its memory charge covers
the whole transaction. Between statements
the recording is not active. The first captured statement selects the
columns to collect. They do not change until the transaction ends. If
a watch that opens later needs another column, the registry reads the
row by key. A rollback, a failed statement or an expiry discards the
recording.

A transaction starts to record only while watches exist and before its
first write. If a watch opens after that write, the commit invalidates
the views. The watch started from a snapshot without the write and
thus cannot miss it.

The callback gets the old and new IDs and the columns that active
incremental queries need. It processes events in trigger order and
keeps one entry per ID. The first event for an ID gives the row before
the transaction, and the last one gives the final row. This is exact
because the recording starts before the first write, and because the
verified service schema permits no other triggers or foreign key
actions that can change that row. If this condition changes, read the
final rows from SQLite instead. An update that changes the ID is a
deletion of the old row and an insertion of the new one.

Each of the two images is a row, a known absence or unknown. An absent
row differs from a row with null fields. A value that does not fit the
column kind makes its image unknown. The triggers pass the old values
only for a source with a plan that needs them; no plan does so yet.
Without them, the image before an update or a deletion is unknown. With
them, an update that leaves all recorded columns as they were marks
the ID as unchanged. If the old and new columns together exceed
SQLite's function argument limit, record only the new ones. If the new
ones alone exceed it, keep only keys for that source.

A recording charges its keys and images to the memory that it shares
with the watches. If the charge is refused, discard all images of the
recording first. Then discard the keys of the largest table and report
that all of its rows can have changed. The other tables keep their
keys. A shortage of memory never fails the write. See
[Shared query watches](design-ivm-registry.md) for the plan selection
and recovery rules.

## Transaction records

`ko_wire/src/protocol/tools/transaction.rs` and
`webview/app/tools/transaction-wire.ts` define the transaction requests
and successful outcomes. Both codecs use
`webview/app/tools/transaction-wire.json` for their tests. These records
are not complete transport frames. A transaction can start for a tool
invocation or independently. Use a fresh random handle for each call
frame so that a late request from a previous call cannot use a new
frame. A handle is not a storage key. The codecs check its format, not
whether the sender owns the active frame.

### Transactions across tool calls

`ko_app_broker/src/storage/transactions.rs` manages separate SQLite
connections for tool calls that must commit together: one for write
transactions, because only one can hold the lock, and one for each open
read-only transaction, up to a limit. The pool
opens the same database under the existing directory lock and file
checks. It does not create a database. The database and its pool share
one directory lock. A second pool cannot open under that lock. Stop
all transactions and close the pool before the primary connection
makes its final checkpoint.

One transaction uses one connection for the full call chain. Each
nested call uses the same storage key and sees earlier writes. The
caller checks which participant can act. Storage checks the service
identity of the current participant before it runs a statement. A key
identifies a transaction inside the worker. It is not a credential.

A write transaction takes the write lock at its start. It thus never
fails because another writer committed after its first read, and generated
apps need no retry. The cost is that it blocks other writers from its
start. See "Dashboard storage" for the queue and the end of a silent holder.
A read-only transaction takes its snapshot at its start.

A failed statement ends the whole transaction. Storage checks that SQLite
has left the transaction before it uses that connection again. Rollback
succeeds if the worker has already removed the transaction. A commit
cannot succeed on an absent key.

A successful write commit gives its captured changes to the watch
registry. If capture did not cover the whole transaction, the commit
invalidates the views. A failed commit with an unknown outcome also
invalidates them. Do not retry it. The worker does not publish changes
for individual statements in a tool call or for a rollback.

## Local tools protocol

`ko_wire/src/protocol/tools.rs` and `webview/app/tools/wire.ts` define
one local protocol. Both test suites use `webview/app/tools/wire.json`.
This protocol is separate from the page RPC and the ko HTTP API.

Each frame is one UTF-8 JSON object and a final LF. The size limit
includes the LF. Use the smaller limit until authentication succeeds.
Send compact JSON with unique keys and decimal integer tokens. Do not
send null for an absent field. Duplicate keys are outside the protocol:
serde rejects duplicate record fields, but `JSON.parse` keeps the last
value. Never forward the original frame. Encode the checked value.

A client identifies a live pane and can require a particular database.
The private host uses a separate grant. It must not give the owner's
pane token to a service. A refusal ends the handshake. A welcome names
the database and the connection. It does not authenticate a service.
Enrollment establishes a permanent service identity. The client can
then authenticate on the same connection or close it. Authentication
and readiness apply to one connection only. A list has one row for
each authenticated connection, even when several use the same service
identity. Use the connection, not the service ID, as the row key.

List the effective metadata from the service catalog, even when the
client omitted it. The producer sorts the tool names and removes
duplicates. The codecs check the names, not the order.
Match the complete service name before the separator:
a service name can itself contain a period. No list or diagnostic
may include a pane token, grant or enrollment secret.

An authenticated peer uses `invoke` requests to register, find,
describe, call and return from tools. A successful `invoke` reply has
the request ID. The broker can also send an `event` without a request
ID. The provider uses the invocation ID in the event to match a call
and its interrupt. A return has its own request ID, in the same
increasing sequence as ordinary requests and cancellations.

A return can cross an interrupt. A late, duplicate or wrong-provider
return gets `refused` without ending that connection or changing the
call result.

The reply to a call that failed in the provider is the `invoke` outcome
`failed` with a kind and a message of at most 8 KiB. The client throws it
as an error with that message:

- `invalid`: the tool name or the arguments are wrong. The handler did not
  run. An `invalid` error of the handler's own SQL is not this kind.
- `failed`: the handler threw, or its result does not fit its schema. It
  can have committed before that, so this kind does not say that nothing
  was saved. Do not repeat a write only because of it. A provider with too
  many calls gives this kind too, with a message that says so. So does a
  statement of the handler that ends a transaction of the caller, with a
  fixed text: the text of a nested statement is not for the owner. It goes
  to the log of the handler's own service, once for each call.
- `unknown_outcome`: the provider, the connection or the reply was lost,
  or the call was cancelled after its dispatch.

The message keeps its line breaks. The host removes its secrets before it
cuts the text. The stack never goes to the caller. The host writes it to
the log of the services, also for an invalid result, but not for invalid
arguments.

An optional field of a table reads back as null, but the schema `opt()`
does not allow null. At the border of a tool, for arguments and results,
the SDK drops a null whose key is not required and whose schema does not
allow null. It goes through objects, arrays and `nullable()`, not through
other unions. It does not change the object of the handler.

Use a `transaction` request to begin, commit or roll back. The reply
has the same request ID. The optional `tx` field on a transport frame
is valid only for a `data` request to execute one statement, an
`invoke` request to call a tool, or an `event` that invokes the tool.
It is not part of the statement, arguments or result. Omit it for an
independent operation. An interrupt or return uses the invocation ID,
not the transaction handle.

An authenticated peer can send a `data` request. The operation and
successful outcome use the types in `ko_wire/src/protocol/tools/data.rs`.
The reply carries the original request ID. A failure uses the same
error reply as other requests. The peer does not supply an actor or a
storage handle. The broker uses the service that authenticated on that
connection.

A cancellation has its own request ID and names an earlier ID on the
same authenticated connection. The broker acknowledges the cancellation
with `cancel_ack`. This acknowledgment does not mean that it undid an
operation. If the target was still queued, its own terminal reply is
an error of kind `cancelled`. After the supervisor takes a data
operation, the broker forwards the cancellation and waits for the
storage result. The acknowledgment can arrive first. A known write
result or an unknown outcome still stands. If a cancelled `watch`
succeeds before the transport accepts its result, the supervisor must
release the new watch and the client receives `cancelled`. A reset from
`next` is not a new registration. A cancellation cannot retract a reply
that the transport has already queued.

An unknown earlier ID, a completed request or a cancellation as target
is a no-op. The broker does not keep a history of completed IDs. A
request cannot target itself or a future ID. The error `unknown_outcome`
means that the result of the original operation is not known. Neither
error kind is a cancellation acknowledgment.

The codecs check complete frames. They do not prove the caller's
identity, check the order of requests or enforce a deadline. The
transport must collect fragments within the size limit, bound the
queue, enforce the handshake and authentication sequence, and check
that request IDs increase on each connection.

### Tool invocation records

`ko_wire/src/protocol/tools/invoke.rs` and
`webview/app/tools/invoke-wire.ts` define the records for tool
registration, discovery and calls. Both codecs use
`webview/app/tools/invoke-wire.json` for their tests. These records
are not complete frames. They do not assign request IDs, route calls
or grant permission to run a tool.

A registration supplies up to 64 definitions with distinct local names.
An empty one is valid ([Tool contracts](#tool-contracts)).
Check the whole batch before accepting any definition. The 1 MiB limit
applies to the compact registration record, including its type, but
not to its transport envelope. Each description and search query can
use up to 4096 UTF-8 bytes. Leave 64 KiB of the 16 MiB frame limit for
the envelope. In a search result or a contract, use
the full tool name. Split it at the last period. The service name
can contain periods. The producer must sort summaries by full name
and remove duplicates.

The caller's request and the provider's invocation have separate
identities. The provider gets the caller's service identity and a
local tool name. It uses the invocation ID for its return or to match
an interrupt. A return acknowledgement is not the result of the call.

Schemas, arguments and results travel as JSON text so that the outer
frame's integer rules do not change tool data. The codecs check the
text without sorting the keys or changing number formats. Reject
repeated object keys, including keys that differ only in their escape
sequences. Each schema is an object or a Boolean of up to 64 KiB.
Arguments must be an object. A result can be any JSON value. Each of
these two texts can use up to 1 MiB. Each JSON text can contain up to
65,536 values, including the root, and 64 levels of nested containers.
An object key such as `__proto__` is data. Do not
use it to set a prototype. The codecs check the shape of the schema,
not whether the arguments or results satisfy it.

## The installed koapp

`make -C webview/app install PREFIX=DIR` installs `bin/koapp` and
`share/koapp/`; the formula ships the same tree (release.md, "koapp").
`share/koapp/` has the relative layout of `webview/`: `app/` with its
sources (including `app/tools/`), guide, example and packages. Beside
it are the files of the SDK that `ko:app` reaches (`index.ts`, `document.ts`,
`ko-api.d.ts`) and `theme.css`, which the example imports.
`webview/ui` is not in it, because only koa and kodiff use it.

koa and kodiff ship bundles. koapp ships its TypeScript sources, and
Node strips their types, which it does outside `node_modules`:

- An app's bundles contain `ko:app` from these sources, and the check
  reads their types, so the sources ship in each case.
- Under `--ko-watch`, koapp and the app's server bundle must share one
  runtime instance ("Watch"). A bundled koapp would have a second copy.

The packages are esbuild, TypeScript, Node's types and
`@earendil-works/pi-schema`. The first two are native, so an install
is for one platform. The service SDK uses the schema package in Node,
not in the browser runtime. npm runs no install script, so no file
depends on the build host.

One launcher serves the checkout and the install: it follows the links
to its own file and starts Node with the `start.cjs` of a built app
("The start of Node"). koapp writes nothing into its install; its cache
is the user's ("Run and the cache").

An app under `koapp run` keeps the real path of its koapp, which has the
version in a Homebrew keg. After an upgrade and `brew cleanup`, such an
app runs on, but its `restart()` throws before anything stops, and a
watch reports an error for each edit: start the app again. A built app does not have this limit.

A dashboard that runs during an upgrade has the same problem: Homebrew
removes the keg, and `make install` replaces `share/koapp` in place.
`webview/app/installation.ts` records the directory of koapp and the
Node executable when a process loads it. If one of them is gone or is
another file, the dashboard does not open an app and does not start a
service; the page and the row of the service say to start the dashboard
again. What runs already goes on.

**ko's version.** An app uses only ko's command line: `ko webview
serve`, `enter`, `leave` and `attach`, and `ko api` for the status and
the messages. In a pane, `ko` on the PATH is the one of the pane's
server, so ko checks its own versions. There is no handshake between
koapp and ko. A pane without `ko` on its PATH, and a ko that does not
know `ko webview serve`, each end the start with an error that says so. A browser needs no ko. `X-App-Build` ("The wire") is
between a page and its own server and says nothing about ko.

## The static checks

The syntactic checks run in every build ("The build"). The type
check runs in `koapp check` and `koapp build`, with incremental
state in the page's cache slot ("Run and the cache"); `koapp build` installs nothing
when it fails, so no installed app skips it. It has three parts,
and a fourth for a shared build.

**The process check** of a `--ko-shared` build refuses, in each
server module of the app (not in `node_modules`, not in the runtime,
not a `--ko-host-file`), a read of the global `process` for a fact of
the pane: `env`, `cwd`, `argv`, `stdin`, `stdout`, `exit`,
`exitCode`, `on`, `once`, `chdir` and `execve`. Each is a diagnostic
with its file and line. It cannot see module-level mutable state:
that stays the app's duty.

**The server project** judges the signatures. It is composite, has
Node's types and emits declarations. Its roots are the server
modules, and it follows their value and type imports, so it reaches
the app's whole server program. It sets `skipLibCheck`, as the browser project does:
koa's program reaches pi, whose declarations a check of declaration
files cannot finish in time. Because it emits declarations, an
exported value of any module it reaches needs a type that
TypeScript can name: where the inferred type names a type that its
package does not export, the app writes the annotation. Node's
types come from one copy only, the app's own `node_modules/@types`
when it holds `@types/node`, otherwise the runtime's; two copies
make a global such as `AbortSignal` a type that cannot be named.
A generated file holds one line
for each export, which applies `Call`, `Stream` or `Bytes` of
`json.d.ts` to it, with the upload positions that the build found.
An error names the export and the parameter or the result.

- `Json` accepts primitives, arrays and tuples of JSON, and objects
  of JSON properties, so an interface passes with no index
  signature. It refuses `any`, `unknown`, `bigint`, `symbol` and
  functions, so `Date`, `Map`, `Buffer` and a class with methods fail
  through their methods. A property may be `undefined`, required or
  optional, because `JSON.stringify` omits it and the reader gets
  `undefined` again. An array element may not: it arrives as `null`.
- A parameter is JSON, or `Upload` exactly at a detected position.
  A type with the same members as `Upload`, or an `Upload` inside a
  value, fails `Json`.
  A byte call takes JSON parameters only.
- A parameter is plain TypeScript: it may be optional or include
  `undefined`, and its type without `undefined` is JSON, or `Upload`
  at an upload position, which stays required. There is no rest
  parameter. A last parameter whose type without `undefined` is
  `AbortSignal` is the signal; the others are the values that the
  page fills. The build records their count for each export, and the
  check and the server both take it from there, so they cannot
  disagree on the signal's place: the server puts its signal at that
  index, whatever the page passed, and refuses more arguments.
- A signature that is not JSON reports one line for each fault, with
  the export's place, the value's path and the reason, not the
  generated check's TS2344: the check reads the faults from the
  generated check's type through the checker, and passes every other
  diagnostic unchanged.
- A result is `Promise` of JSON or `void`, a stream's yields are
  JSON, and a byte call's result is exactly `Blob` or `File`.

**The browser project** has the DOM library and no Node types, and a
reference to the server project, so an import of a server module
resolves to its declaration. A Node global in browser code fails
here. The project sets `skipLibCheck`: the declarations of server
modules reach the server runtime's declarations, which import
`node:http`, and a check of declaration files would fail every app.
The page's own sources are checked in full, and no accepted
signature can name a Node type, because the server project refuses
it.

**The shared pass.** tsc gives a referencing project the
declaration of a file that is a root of the referenced project. So
a module that both graphs import is checked only with Node's types,
and `process` in it would pass. The build therefore checks those
modules a third time through the TypeScript API: one program with
the browser project's options and no reference, whose roots are the
shared modules, and only their diagnostics count. The check is
one-sided on purpose: DOM use in a shared module fails in the server
project, where the module is a root without the DOM library.

## The schema

`koapp schema PAGE` writes an OpenAPI 3.1 document of the app's
wire to stdout, for a client that is not the app's own page, such
as a native app. The app's TypeScript types stay the one source, as
the Rust types are for ko. The command builds the graph as `koapp
check` does and reads the types through the server project's
checker; it adds no dependency.

- **Paths.** One path for each export of the registry ("The
  build"), in the form of "The wire": a call is a POST whose body
  is the tuple of its values, without the signal, and whose answer
  is the result, or 204 for none; a stream is a GET whose events
  have the yield's schema; a byte call is a GET with a binary
  answer of any media type and a range answer. An upload call
  describes its open.
- **Components.** Each type alias or interface that the walk
  reaches is one component with its declared name. An anonymous
  type and an instance of a generic alias are inline. Two
  declarations with one name are an error.
- **Unions.** A union of objects that all have one property of
  distinct literal values is a `oneOf` whose members carry the tag
  as a constant, the form of ko's own document; any other union is
  an `anyOf`. The walker accepts what `Json` accepts ("The static
  checks").
- **The hash.** `info.version` is the SHA-256 of the serialized
  paths and components, so it changes exactly when the wire
  changes. An app that commits its document compares it in its lint
  with a fresh run, which keeps the hash true; the server can import
  the document as JSON and name the hash to its clients.

## The API

A server module and a page that uses it; the page imports the
functions and calls them.

```ts
"use server";
import type { Upload } from "ko:app";
export async function read(path: string): Promise<{ text: string }> { … }
export async function* watch(path: string, signal?: AbortSignal): AsyncGenerator<{ text: string }> { … }
export async function attach(name: string, file: Upload): Promise<{ bytes: number }> { … }
export async function image(id: string): Promise<Blob> { return openAsBlob(pathOf(id), { type: "image/png" }); }
```

```ts
import { url, onProgress } from "ko:app";
import { read, watch, attach, image } from "./notes.ts";
const { text } = await read("/tmp/a.md");
for await (const { text } of watch("/tmp/a.md")) show(text);
onProgress(file, sent => bar.value = sent);
await attach(file.name, file);
img.src = url(image, id);
```

- **A call** is one POST; the arguments and the result are each JSON
  once.
- **A stream** is one request that stays open, of the stream budget.
  The request starts when the iteration starts. The server pulls the
  next value only when the response takes writes.
- **An upload** takes a `Blob` or a `File` from the page for an
  `Upload` parameter. `Upload` is structural (`types.ts`): a `Blob`
  has its members and a `File` also has the name, so the page needs
  no second type. The server reads `upload.stream()`. There is no
  total limit; the app sets its own.
- **A byte call** is one GET whose response is the bytes. `url(fn,
  ...args)` gives the URL for an element, so the bytes go from the
  disk to WebKit's loader and the script holds no copy; `await
  fn(...)` gives a `Blob`. It is a function of the client runtime and
  not a member `fn.url`, because the page sees the server function's
  own type, which has no such member. The proxy's CSP has no `blob:`
  image source (`ko_wire/src/http.rs`), so an element needs the URL.
- **Cancel.** A function that ends with `signal?: AbortSignal` can be
  cancelled in every form; a `break` out of a
  stream's loop also cancels. The page passes its signal; the server
  function gets the server's own signal, aborted when the request
  closes, and a stream's `finally` runs.
- **The person.** `person(signal)` gives the person of a call, with
  the server function's own signal: `{ login, name?, owner }` from ko's
  `Ko-Person` header (protocol.md, "Webview panes"). It works in every
  form, in an upload, for `onVoice` and in a dashboard's frame. It is
  `undefined` in a browser target, which removes the header because no
  proxy has checked it. It says who asks. It gives no right.
- **Errors.** A thrown error crosses as `{ message, data? }` without
  a stack; `data` is the JSON that the server gave to `new
  RpcError(message, data)`, and `undefined` for any other error. The
  page gets the same `RpcError` with that `data`. A failure that the
  function did not throw is a `TransportError`: `failed` with the
  proxy's status if any (a lost connection, a refused size or limit,
  an invalid frame) or `reload` (another build), so a caller can
  retry only `failed`. On `reload` the client runtime reloads the
  page. The wire does not tell a generic error from an `RpcError`
  without data.
- **Push.** A stream is the only push. An app that needs push holds
  one stream and sends tagged records on it, as koa's feed does.
- **`encoded(json)`** yields or returns a value that is already JSON
  text, which the dispatcher writes as it is. koa's feed encodes a
  record once for all subscribers and counts its bytes.

### Context menus

The page export `ko` exposes the native context menu only when the
view supplies it. There is no browser substitute. The call stays in
the view: no RPC or ko request carries the menu or its
answer. See [the app guide](../webview/app/README.md#context-menus)
and [the native bridge](design-app.md#webview-panes).

### The selection of a page

`ko` of `client.ts` is the page's side of the sidebar's record rows
(design-app.md, "Sidebar"): the page says which status record of its
pane it shows, and the app asks it to show another one. The page is the
one source of what it shows; the app keeps what the page said last. A
pick is only the app's request, and the page's answer is the selection.

- `selected` is the record that the page shows. It is `undefined` when
  the view has no record, and `{ id: "" }` for the root. At the start of
  a document it is `{ id }` of the view that the app loads the document
  for, and `undefined` when the app has none.
- `select` takes an id, a record or `undefined`. It is synchronous. It
  throws `TypeError` for a record that ko would not take: the names,
  the limits and the id form are those of the status route (protocol.md,
  section 6). It also refuses the fields that a page cannot promise:
  `closeable` and `promptable` (an action of the program on an id that
  the server does not have), `app` (the owner of the pane), `started` (a
  fact of the server's set) and `selectable` (the selection implies it).
- A record with more than an id draws a row under the pane while the
  page selects it, only while the server has no record with that id. A
  server record always wins, whole, also when it arrives later: a page's
  change of it would be a second source. So a page can show a thing that
  its program does not publish, such as an archived topic of koa, which
  is state of one client. The page gives only the one record that it
  shows, and no children, and there is no row while the pane has no root
  record.
- `onSelect` listeners run only for a pick of the app, with `selected`
  already changed, also for a pick of the shown record. The pick is
  complete when all their promises have settled; an error goes to
  `reportError` and counts as settled. A pick with no listener is
  refused, so a page that takes picks adds its listener before any
  `await` of its module. A page calls no `select` between a pick and the
  end of its switch: the app takes that as the page's other answer.

In Kido.app the three members are part of `window.ko`, which the app
sets in every page at document start, so a page without `koapp` has them
too. `ko` is `window.ko` when that has `select`, else an object with
state of its own: in a browser the page needs no second path. The
runtime sets no `window.ko`, because its presence is the pages' test for
the app. `ko` resolves at its first use, because `client.ts` also loads
in Node. design-app.md, "The selection of a page", gives the transport.

## The wire

All paths are under `/@rpc/`, which the runtime owns. The registry
of the server bundle names each function's kind: a POST finds only
calls, a GET finds only streams and byte calls, a name of another
kind is 405, and an unknown module or name is 404. A GET never runs
a call.

**A call** is `POST /@rpc/MODULE/EXPORT` with `Content-Type:
application/json`, which a cross-origin form cannot send, the build
identity in `X-App-Build`, and the arguments as one JSON array.
JSON has no `undefined`, so in every form the client drops trailing
`undefined` arguments, writes `null` for the others and lists their
positions, ascending, in the query parameter `u`; the server
restores `undefined` there and for the missing trailing ones. A `u`
position outside the list, out of order or with a value that is not
`null`, and more arguments than the export's values, are the
refusal of bad arguments before the function runs. The
browser target of the SDK strips request headers that start with
`kido-`, so the header has another name. A call without the header
is refused, so no request that another origin can make is a call;
another identity is 409 with `reload`. Ordinary apps reload the page
on this reply. Dashboard calls keep the status instead. An old page
must not follow a new grant. The reply to a successful call is the
result as JSON, or 204 for none. The client refuses a body over ko's request
limit (`MAX_BODY`) before it sends.

Kido.app waits at most 40 seconds for the head of a response. So a
function that did not end after 20 seconds (`lateMs` in `server.ts`)
gets the head then, with status 200 and its own content type
(`lateType` in `types.ts`), and the body holds the outcome: the value,
or the error. The client gives the same value or error as for a fast
call. A body that is cut off is a transport error. The requests of an
upload call that wait for the function do the same. A call has no time
limit, but it holds one of the 6 fetches until it ends.

**The stop** for an ordinary app is `POST /@rpc/@stop` with the build identity and
`Content-Type: application/json`, and no body ("Control-D"). It
does not wait for the inits, because an app that starts must end too,
and it accepts each build identity, because a page of an old build must
end the app. The header must be there, so another origin cannot send
it. The reply is 204, and the stop starts when the reply is out. A
tree that stops for a restart answers 503. The page then sends the
request again each 250 ms for at most 10 s, until one 204, so the next
process gets the key once. Two limits, both only in a browser: after
`restart()` or a restart of the watch the new process has another port,
so the old tab cannot reach it; and an app whose first calls use all
connections of the browser while a slow init runs gets the key only when
one of them ends.

The dashboard uses `POST /@rpc/@stop-build` instead. It rejects a
stop from a different build with 409. The dashboard page does not
retry a stop after 404 or 409 ("Dashboard host").

**A stream** is `GET /@rpc/MODULE/EXPORT?a=ARGS&b=BUILD` through
`EventSource`, with the arguments as a JSON array in the URL; the
client refuses a target over its limit, half of ko's head limit. Each
value is one `data:` event. The generator's return is `event: end`,
a throw is `event: fail` with the error, and another build is
`event: reload`; the client closes the source on each, so the
browser never reconnects. A server event named `error` would reach
the listener of `EventSource`'s own connection error, so the names
differ. A refusal that the page must read is a 200 event stream,
because `EventSource` cannot read a status; only a wrong URL gives a
plain 404 or 405. The server collects the frames of the values that
are ready before the event loop turns and writes them as one write,
at 16 KiB or on the next `setImmediate`; it never waits for a value
that is not ready, and a collected frame precedes the `end` or
`fail` event. It waits for `drain` before it pulls the next value.
One write for each value made the server's delivery, not the page,
the limit of a burst. The runtime never reconnects and
keeps no cursor: resume is the app's protocol, with its own cursor as
an argument.

**An upload call.** The server asks and the browser sends; one call
has one request in flight, whatever the number of its uploads.

1. The open is the call's POST with a call id that the client mints,
   the JSON arguments and the upload positions, where each position
   holds the blob's name, type and size. The function starts at
   once. The answer waits until the server knows what the function
   wants: the position of an upload that a reader waits on, or done.
2. A chunk is `POST /@rpc/@upload/CALL/POSITION` with raw bytes, no
   JSON and no base64 of the runtime's, and a flag on the last one.
   It is valid only for the position that the last answer named, and
   goes directly to the waiting reader: the server keeps no buffer.
   The answer names the next position, or done when the function has
   ended or every upload has its last chunk. A chunk is at most
   `UPLOAD_CHUNK`, under ko's request limit; the page copies
   one slice at a time (`Blob.slice`, then bytes, because a `Blob`
   body does not reach Kido.app's scheme handler).
3. The result is a separate request, answered as a plain call.

That is the back-pressure: a function that does not read gets no
bytes, and it reads its uploads in any order. A design with one
sequence of chunks for each upload, each with a chunk in flight, was
rejected: with the page's 6 slots, a function that first reads an
upload whose chunk waits for a slot never gets it, because the held
chunks are answered only when they are read. A chunk for another
position is refused and fails the call. A byte count that differs
from the size fails the stream. The page's signal aborts the request
in flight and posts `/@rpc/@upload/CALL/abort` at once, also during a
slow slice. A request of the call that closes before its answer, an
abort, or the idle time with no request of the call in flight (a page
that went) aborts the function's signal; the idle timer runs only
between requests. `onProgress` reports the bytes of a blob whose
chunks the server took; the last report can lag, because a chunk is
answered when the function reads again or ends.

**A byte call** is the stream's URL form, but its refusals are
statuses, because an element or `fetch` reads them: another build
is 409 with `reload`, bad arguments are 400 and a target over the
limit is 414. Its head comes from the blob, so a function that needs
more than 40 seconds for the blob fails in Kido.app. An `<img>` of a page from an older build stays broken
until the page reloads. Its response has the
blob's type and size, `Accept-Ranges`, `nosniff`, the sandbox CSP and
`no-store`, and for a `File` its name as `Content-Disposition`, because
the bytes can be a document that the user did not write. A single
`Range` gets 206 from `blob.slice`, which costs nothing for a file
blob; an unsatisfiable one is 416. The server reads the first chunk
before it sends the head, so an error before the first byte is the
JSON error with its status; a later error ends the response. A byte
call is a GET that an element can repeat and that carries no
identity header, the one RPC path that another origin's element can
request, so its function must be a read with no effect. The types
cannot check that. Whether Kido.app's scheme handler gives a
`<video>` a 206 that it accepts is not checked.

## Voice

`onVoice` (`voice.ts`) lets Kido.app talk with an app: it reads a
context and sends spoken requests. The registration belongs to the
process and is made while the bundle evaluates, as for `onInit`; the
call's signal selects the tree.

It is on the server, not in the page. A request outlives its page: a
hidden page is released, and a page reloads.
The one fact that only the client has, the shown view, is the
location that each call carries. A bridge in the page was rejected
for this reason. The runtime keeps no voice state between two calls.
Also rejected: the request as a ko message with its result as a status
record. A message has no result, and the server never reads its text.

The wire is two paths that the runtime owns, beside `@upload`:

- `GET /@rpc/@voice/context?location=L`: an event stream; each value
  is a JSON string.
- `POST /@rpc/@voice/request` with the JSON body `{ location, text }`:
  an event stream of `VoiceUpdate`.

Both use the stream writer of "The wire", with its `end` and `fail`
events, and the admission of a call: they wait for the inits and get
503 during a stop. Their other refusals are plain statuses, because
the client is no `EventSource`: 404 with no registration, which
tells a client that the app takes no voice, then 405, 400, 413, 414
and 415.

They carry no build identity, because Kido.app and an app have
separate releases; so this wire does not change with an app, and a
page swap does not end its streams. A stop does: it closes the open
voice responses first, because the listener's close would wait for
them. The check of the content type
replaces the identity header as the guard of the browser target: a
form of another origin cannot send `application/json`.

The close of the connection is the cancel, and it cancels the
listening only. What a request started is the app's own matter. An
abort calls the generator's `return`, which waits behind a pending
`next`, so an app's wait must watch the signal.

An update's `id` exists because two requests can listen to the same
event, from one client or from two. The server cannot tell them
apart without state, so the client drops the repeat.

`koapp schema` describes the two paths when a source of the app's
server graph calls the runtime's `onVoice`; it finds the call through
the checker, so an alias counts and an equal name does not.

## The base look

An app with no HTML file gets the default document, and only this document
has `webview/app/base.css`: Kido's look for plain HTML. An app with its own
HTML, koa, kodiff and the dashboard get nothing. The rules for authors are
in `webview/app/README.md`, "The look of an app"; these are the reasons:

- **The app always wins.** All rules are in `@layer ko-base`. A rule of the
  app outside a layer wins, and so does a layer of the app, because
  `ko-base` is the first one of the document. The selectors are in
  `:where()`, so that the order in the file decides between two rules of the
  look. The look has a `style` element of its own before the app's, so that
  an `@import` stays the first rule of the app's styles. Font, text colour
  and background are on `:root`, so that a font or colour of the app on
  `:root` or on `body` wins, also by inheritance. A background of the app on
  `body` alone does not fill the pane, because `:root` has one.
- **Nothing to undo.** `body` has no margin. `main` and plain block elements
  directly in `body` have the side margin; a `div`, a `canvas` or a
  framework's root there has none.
- **The theme.** Colours and sizes come from the `--ko-*` values of
  Kido.app and fall back to system colours and 13px in a browser. The names
  for authors (`--secondary`, `--line-color` and so on) are those of
  `webview/ui/tokens.css`.
- **A build input.** The file is in the document source, so it is part of
  the build identity, and it is an input of the cached build of `run`: a new
  koapp gives an app the new look at its next start.
- **The error overlay** of the watch is in a shadow root and starts with
  `all: initial`. Custom properties still come in, so it sets each one that
  it uses on `:host`. The page that stands in for a failed first build has
  the look too, for its background.

`webview/app/base.test.ts` proves these points in Playwright's WebKit. The
stage `kodiff-page` runs it, because that stage installs the browser and is
the one for `webview/app/`; CI does not run it.

## Watch

`koapp run PAGE --ko-watch` is itself the program of the pane: it builds, loads
the server bundle into its own process with the runtime outside the
bundle, so both share one runtime instance, and watches every input
of both graphs. Its errors print to its output, which the page
hides in a terminal pane and which no route returns in a page pane,
so the page also shows them: the dev stream carries the newest build
or type-check diagnostics, and a dev-only overlay in a shadow root,
with no dependence on the app's styles, shows them as a bottom panel
and goes when they are fixed. A page that opens gets the present
diagnostics at once.

- After each rebuild the outputs decide. A changed server bundle
  stops the app with the reason `restart` and restarts the process
  in place (`process.execve`) with the answer of the app's `restart`,
  because Node's module cache has no eviction. The watch stops
  scheduling builds at the handoff, and the new process finds the
  edits made during the teardown. The
  pane and the pid stay, the serve stream opens again, and the page
  loads the new document. The replacement starts from the bundle
  that the old process built, so an edit during the restart cannot
  leave the pane without a server.
- A change of only the page swaps the document in the running
  server and sends `reload` on the dev stream: under watch every page
  holds one `EventSource` of `/@rpc/@dev`, one of its 6 slots, and
  reloads on its event. The route exists only under watch. A dev stream
  that names another build gets `reload` at once, so a page that
  outlived a restart reloads.
- The type check runs after each rebuild and prints its errors; it
  never delays a reload, and only the check of the newest edit
  prints. A build error prints and keeps the running page.
- A file that the app imports only as a type is not in the bundle. The
  watch takes it from the TypeScript project. Its edit reloads the page,
  for example after a change of a service, and does not restart the
  server.
- `--ko-page-only` holds for each rebuild and each restart. A server
  module is then a build error, and a companion HTML file is not read.
- The watch stops its esbuild service after each build, because an idle
  one keeps about 25 MiB for each app. The next build starts it again.
  The watch has its own instance of the module, so this does not stop a
  build that the server code of the app runs.
- A first build that fails does not end the watch: it serves a document
  with only the overlay, watches the inputs that the failed build
  named, and starts the app in place with the first good build.

A watch uses the cache of `koapp run` ("Run and the cache"). Its build
is another one than that of a plain run: the runtime is outside the
server bundle and the page has the overlay. So `--ko-watch` is one of
the flags of its slot's key, and the two never meet. Each watch runs
from its own directory in its slot, which it removes at its stop.

- Each good build is published as a tree, also a rebuild, so the next
  start after an edit finds it. A build with an input that changed
  during the build is not published; the next build is. koapp's own
  files must be older than the process: a watch which runs old code of
  koapp publishes nothing, else its output would look current.
- A start whose inputs are all unchanged copies the tree into its
  directory and serves it. It loads neither esbuild nor TypeScript
  before that. From there it is a start from a prepared build, as
  after a restart. When it watches, it compares the times of the
  inputs with the time before the check of the cache and checks the
  cache again, so an edit or a removal between the two gives a build.
  The limits of the cache apply: a file that a plugin imports and a
  package directory without npm's lock file are not inputs, so such a
  change shows with the next build.
- No process runs from a tree of a watch, so a publication removes the
  one that it replaces. A start that loses its tree during the copy
  builds.
- The first type check starts 1 s after the app serves: TypeScript's
  API is synchronous, and its calls would hold the server while the
  page loads.
- A file event can come late or not at all: on macOS `fs.watch` returns
  before its event stream runs. So the watch compares the times of the
  inputs with the start of its build again before the first type check,
  and after each check before its report. An edit without an event thus
  still gives a build, and a check of files newer than the build reports
  nothing.

A built app refuses `--ko-watch` (124).

The limits: a restart loses the server's state; an app that must
keep it reads it from its own files, as koa reads its session. In the
browser target such a restart takes a new port, so the old tab is dead;
only a move to a new generation keeps it ("Generations"). A
page swap loses the uploads in flight.

## koa's measured slice

koa is an app of the runtime: `koa/koa-api.ts` imports
`koa/koa-main.ts`, which registers koa's `onInit`, and the feed stream `events` of
`koa/koa-events.ts` drains the subscriber's queue of the feed
(`koa/koa-feed.ts`) with its cap. The last parameter of `events` is
the signal, and it is required: the dispatcher puts its own signal
at that index, whatever the page passed ("The static checks"), so
the subscriber's queue always closes with the request.

`make -C koa measure` (`koa/scripts/measure-feed.ts`) measures the
feed in headless WebKit with `--metrics`: a streamed answer, a cold
open of a long session, a resume with a cursor, a switch to a
subagent's view and back. The result that guided the design was a
burst of records through the real broadcast path: with one write for each value, the server's
delivery was the limit, and the page applied a record more slowly
than on a plain event stream. With the collected writes ("The
wire") the page applies a record in 2.25 µs (median, on a loaded
host); the rest is the server's step for each value of the
generator. Kido.app, local and through `bench/rtt_proxy.py`, was
not measured.

## Not built

- A call from the server into the browser.
- Runtime validation at the boundary, and a schema of the functions.
- Server rendering: the browser renders; the document is static.
- Streamed request bodies in ko's proxy. With them, `Upload` uses one
  request in place of the chunks, with no change for an app.
- The loopback WebSocket bridge, until an app needs it.
- Publication of `ko:app` as an npm package.
