# koa: one shared process for the agents of a ko server

Status: a plan. Nothing here is built. "Decisions" records what the user and the
top-level session decided on 2026-12-20. No question is open.

The request: each koa pane runs its own Node process. One process
for many panes would use less memory, and `koa` in a pane would
find or start that process and start a new top-level agent in it.

## Measurements

Measured on 2026-12-20, macOS arm64, Node 26.15, pi 1.10.0, with the
user's real agent directory (7 extensions and 4 built-ins). The
scripts load pi's SDK as `koa/koa-sdk.ts` does and make sessions in
memory, with no koa bundle and no transcript.

| Step | RSS | V8 heap used / total |
|---|---|---|
| Node, empty | 13 MiB | 4 / 5 |
| + pi's SDK (`dist/index.js`) | 97 MiB | 33 / 65 |
| + first session with the user's extensions | 173 MiB | 53 / 119 |
| + sessions 2, 3 and 4 in the same process | 173 MiB | 54 / 119 |
| the same without extensions | 100 MiB | 36 / 68 |
| the same, all extensions, `--max-semi-space-size=1` | 107 MiB | 54 / 61 |
| pi-infer-questions after its first inference (Core ML, not ONNX) | + 43 MiB | native |
| a process that only holds a socket and reads stdin | 13 MiB | |

What the numbers say:

- The fixed cost of a koa process is about 175 MiB before koa's own
  bundle and data, and about 224 MiB as observed. A further idle
  agent in the same process costs less than 1 MiB. The saving for
  idle panes is thus almost the whole process.
- Only about 54 MiB of the 173 MiB is live heap. About 65 MiB is the
  high-water mark of V8's young generation after the load of pi and
  the extensions. One Node flag removes it with no design change.
- The cost of the extensions is 73 MiB RSS, 20 MiB of it live heap.
  pi-infer-questions loads its models at the first reply, not at
  the start; it costs 43 MiB for each process that used it.
- A busy process is not fixed cost. The host of this session (one
  root, about 10 live subagents, 4.5 hours) has a footprint of
  914 MiB, about 700 MiB of it V8 heap. A shared process does not
  reduce this part.
- RSS hides swapped memory: a koa with 58 MiB RSS had a footprint
  of 720 MiB. Measure the footprint (`vmmap --summary`), not RSS.
- With the provider `claude-bridge`, each running turn has a child
  `claude` of 260 to 350 MiB. Eight were alive during the
  measurement, 2.4 GiB, more than all koa processes. No design in
  this file changes that; it belongs to pi-claude-bridge.

The projection for 7 panes with idle agents:

| Design | Memory | Saving |
|---|---|---|
| Today | 7 x 224 = 1567 MiB | |
| The semi-space flag only | about 1100 MiB | about 30% |
| One host for each of S ko sessions, 7 `ko` stubs | S x 224 + 7 x 1.5 MiB; 235 MiB for S = 1, 680 for S = 3 | 85% to 57% |
| Both | S x 158 + 11 MiB; 169 MiB for S = 1, 485 for S = 3 | 89% to 69% |

## Cheaper alternatives

- **`--max-semi-space-size`** in the launcher that `koapp build`
  writes: 66 MiB for each process, measured. The cost is more
  scavenges. Not planned (decision 7).
- **Lazy loads.** pi's index loads every provider SDK (84 MiB RSS,
  29 MiB heap); that is pi's code. The user's extensions can load
  their dependencies at first use; that is their code. Expected: 20
  to 40 MiB for each process, outside this repository.
- **A Node startup snapshot.** It makes the start faster. The heap
  that it restores is private memory of each process, so the saving
  is about zero. `node --build-snapshot` also takes one CommonJS
  file, and pi is ESM. Not recommended.
- **Worker threads**, one for each top-level agent. Each worker is
  its own isolate and evaluates pi and the extensions again. Only
  the process base (about 13 MiB) is shared. It keeps loop and heap
  isolation, but the saving is about 5%. Not recommended.

## Decisions

The user's:

1. One host for each **ko session**, not for each server.
2. A `koa` typed in a terminal pane **also attaches**.
3. The shared failure domain is accepted. No limit of trees for
   each host.
4. `/restart` **always restarts every tree** of the host.
5. **No isolation** ("if the process fails, it fails"; this replaced
   an earlier decision for containment of each tree). A host fault
   ends the host and every tree, and each pane then ends as a
   single koa ends today. A stub never attaches again by itself.
6. The stub is a **`ko` subcommand** in Rust, about 1.5 MiB for each
   pane. A koa with this feature needs a ko release.
7. **No semi-space flag.** The launcher keeps V8's defaults.

The top-level session's:

8. No watchdog for a loop that does not return.
9. `/restart` does not ask for confirmation.
10. The host's own environment is the login environment.

## The key of a host

A host is one Node process. Its key has two parts. ko's part is the
ko server (the pane's `KO_SOCKET`) and the id of the pane's ko
session at the attach. The app's part is one string that ko does
not read: the build identity, and the values of the environment
variables that the app's build names. For koa that is pi's agent
directory (`PI_CODING_AGENT_DIR`).

- The place follows from the key. A stub inside a runtime has the
  runtime's listener as `KO_SOCKET` and the runtime's file system
  for the host's socket, so a host never crosses a place. A routed
  koa is a tree of the host's host process.
- The build is in the key, so a stub and its host are one build and
  no protocol version exists between them. After an install, a new
  pane gets a new host; the old host serves its trees until they
  end or until `/restart`.
- The stub reads the session id from `GET /layout`: the session
  whose window or float holds its pane. No environment variable has
  it, and a pane's row does not name its session. The runtime gate
  permits the route (`runtime_gate` in
  `ko_server/src/state/runtime_ops.rs`) and answers with the layout
  that the caller can see, which holds the panes of the caller's
  own runtime, so the read works inside a runtime too.
- **A pane that moves to another session** keeps its tree in the
  host of its birth: the key applies only at an attach, and the
  tree's lifetime is its connection. The next `/restart` of that
  host attaches the tree again, with the session that the pane has
  then. Peer discovery reads ko's sessions, not the host, so the
  moved agent has the peers of its new session at once.
- **A session that closes** removes its panes. Each stub ends, each
  connection closes, each tree stops, and the host ends with its
  last tree. No message and no signal goes to the host. A moved
  pane keeps its birth host alive after that session closed. A
  closed session that opens again runs each pane's creation
  command, so its stubs start a new host; a restored session is the
  case where many stubs race, and the bind of the socket is the
  lock.

## A generic mechanism

The shared host is a mode of `ko:app`, not of koa. Any page
program of `ko:app`, such as a text editor with one document for
each pane, opts in with one declaration, and koa is its first user.
The layers, and what each knows:

- **ko** (`ko webview attach`) knows panes, sessions, a socket and
  the records. It has no name of koa and no knowledge of Node or pi:
  the app's part of the key is an opaque string, the program to
  start is an argument, and the arguments, the environment, the
  `output` bytes and the restart record are data that it passes on.
- **`ko:app`** owns the host, the trees, the attach protocol's Node
  side and the launcher. It has no name of koa. The scope of a
  host is the ko session for every app; a second scope would be a
  second case of the declaration, when an app needs it.
- **The app** provides the declaration and code that obeys the
  contract below.

**The declaration** is the build flag `--ko-shared[=VAR,...]` of
`koapp build` and `koapp run`, beside `--ko-external`. It must be a
build fact: the launcher decides before Node starts. The build
writes the launcher that attaches, puts the build identity and the
named variables into the app's part of the key, and turns on the
check below. Without the flag an app is one process for each pane,
as today.

**What a shared app must provide:**

- Its state for a pane lives in what its `onInit` makes, because the
  inits run once for each tree. A module-level variable is state of
  the host, shared by every pane of the session.
- It takes the pane's facts (arguments, environment, launch
  directory, view, lifetime) from the init's context. `koapp check`
  refuses `process.env`, `process.cwd()`, `process.argv`,
  `process.stdin`, `process.exit` and `process.on` in the server
  graph of a shared build, with an allow-list in the build's flags
  for a deliberate host-wide read.
- Its teardown releases everything of its tree, because the host
  continues after it.
- Its `restart` answer gives the arguments and the environment with
  which its own stub starts again, so each tree says how its pane
  comes back (koa: the session file).
- `stop` ends the caller's tree. `restart` replaces the host, for
  every tree: a process replacement is the only way to load new
  program code, so it has one meaning for every app. An app that
  only wants a new state for one pane makes it itself.

**What stays koa's:** unit 1 (koa's closure reads process facts in
many places), the tree's environment for its commands, `/reload`,
the heap limit's use, the loop measure, and the choice of
`PI_CODING_AGENT_DIR` for the key.

## The model

Today the process is the pane: `koa/koa-main.ts` is one `onInit`
whose closure is the root's tree, and it reads the pane from
`process.env`, the lifetime from `process.stdin` and the restart
from `process.execve`. The feature splits that concept, and every
place that reads a process fact for a pane fact changes:

- **The host** owns what one process has once: pi's SDK, the
  `ModelRuntime`, the trust store, the compile cache, the served
  document and its build identity, the temporary directory, the
  signals and the fault handlers.
- **A tree** is what one pane has: the root agent, its subagents and
  jobs, its inbox, its status publisher, its feeds, its pane
  identity and token, its launch directory, its environment, its
  arguments and its private HTTP listener.

A process that serves only itself (browser mode, the watch) is a
host with one tree, so there is one code path. How a tree is bound
is an enum: `own` (the facts of the process, the lifetime is stdin
or the terminal, the end is the process's exit, a restart is
`execve`) or `attached` (the facts of the attach record, the
lifetime is the stub's connection, the end is an exit record, a
restart is a restart record).

The server does not change: no route, no body case, no proved
module. A page pane stays one program that the coordinator
supervises (design-webview.md, "Page panes"); that program is the
stub. The six-request budget and `MAX_IN_FLIGHT` stay for each
pane.

### `ko webview attach`

The stub is not a new concept. `ko webview serve --socket PATH` is
already the pane-side process that forwards the pane's serve stream
to a Unix socket, with the pane's identity and its stdin as its
life. `attach` is that same forward (`ko_client::webview::serve`,
split so that a second loop can step it) with a socket that a shared program gives, and in a
terminal pane it also writes the `enter` and `leave` that `ko
webview` already encodes.

    ko webview attach --key KEY --program NAME -- ARGS...

`KEY` is the app's part of the key, `NAME` is the launcher's own
name on `PATH` or its absolute path, by the rule of `ko:app`'s
restart command, which also starts the host (`NAME --ko-host`), and
`ARGS` are opaque to ko. The launcher of a shared build runs Node
itself only with `--ko-browser`, `--ko-watch` or
`--ko-host`, or without `KO_PANE`; otherwise it replaces itself
with this command.

1. The stub reads its session id, makes the socket's name from the
   whole key and connects to it in a private `0700` directory. With
   no listener it starts the host through the login shell, as `ko
   shell -- NAME --ko-host` does, in its own session and group, with
   no stdin and its output in a log file. So the host's own
   environment is always the login environment, whichever stub came
   first, and a pane's removal, which signals the pane's group,
   never reaches the host. ko never signals the host: it ends
   through its connections.
2. The stub sends the attach record: `ARGS`, the launch directory
   and its environment, which holds `KO_PANE`, `KO_PANE_TOKEN` and
   `KO_SOCKET`. The token goes from the stub's environment over the
   `0600` socket into the tree's record, and from there only into
   the environment of the tree's `ko api` children. It is in no
   argv and in no file.
3. The host makes the tree's HTTP listener and answers with its
   socket. The stub then opens the serve stream to it and relays the
   stream's status lines (the surface with the location, then
   `supported`) to the host, which keeps the order that the SDK
   needs: the listener exists before the stream opens, and the tree
   reads its location before it serves.
4. The records from the host: `show` and `hide` (the stub writes
   `enter` or `leave` to its terminal; nothing in a page pane);
   `output`, bytes that the stub writes to its stdout and does not
   read (in a terminal pane the OSC 7501 root, the title, the OSC
   7577 report and the notice for a client without webviews; the
   stub is the pane's foreground, so the status rule holds);
   `exit` with a code and a text for stderr; `restart` with
   arguments and an environment, on which the stub replaces itself
   with `NAME`, found on its `PATH`.
5. The end of the stub is the end of the tree, as a visit's end is
   the end of its connection: the end of stdin in a page pane;
   `SIGHUP`, `SIGTERM` or `SIGINT` in a terminal pane. The stub
   writes `leave` before it exits there.
6. A connection that ends with no record is a host that died. The
   stub exits 1 with the tail of the host's log, so a page pane
   goes with that text in its failure notice, as after a crash of
   koa today.

Usage errors and `--help` come from the host as an `exit` record
(124 or 0), because only Node has the specs. A `koa --help` with no
host starts one for about 0.3 s.

### The host in `ko:app`

The runtime (`webview/app/lifecycle.ts`, `server.ts`) owns the
start, the serve, the signals and the restart, so the shared mode
is the runtime's, and `shelf` tests it without pi. The login-shell
start of the host applies to every app: an absolute launcher starts
the same way, and Node is then found on the login PATH. The
launcher sets the host's heap limit from the physical memory.

- The unit of `onInit` becomes the tree: the inits run once for
  each tree, with a context that has the tree's environment, launch
  directory, view, `stop` and `restart`.
- The dispatcher gives each call the instance of the tree whose
  listener took the request.
- The SDK's `webview(server)` takes its target as data: the pane's
  identity, the lifetime, and who runs the bridge (the SDK's own
  `ko webview serve` for `own`, the stub for `attached`).
- The host ends when its last tree ends. It unbinds its socket
  before its teardowns, so a later stub starts a new host.

### koa

- **Identity and peers.** Each tree writes `koa.session`,
  `koa.name`, its root status and its record set with its own
  pane's token. Two trees of one host are peers through ko, with the
  same inbox messages as two processes; no in-process path between
  trees exists. The resume lock and the starting-pane record now
  cover the trees of one host, which is one session: the scope of
  peers.
- **Directory, environment and PATH.** koa does not change the
  process directory. Everything that koa starts for a tree (bash,
  jobs, user `!` commands, the editor, `ko api`) takes the tree's
  environment: the login environment of a page pane, or the shell's
  environment of a typed `koa`. pi and third-party extensions read
  `process.env`, which is the host's login environment at its
  start. So a virtual environment of a typed `koa` reaches its
  commands, not its extensions, and a new API key in the dotfiles
  needs `/restart`.
- **Extensions and settings.** Each agent has its own services,
  settings and resource loader for its directory, and pi loads
  extensions with `moduleCache: false`. So each tree has its own
  instances of the global and the project-local extensions and its
  own trust decision. Their npm dependencies are shared.
- **`/reload`** reloads the sessions of the caller's tree, with the
  idle rule for that tree. The page step is the host's: an equal
  program with a changed page swaps the document for every tree.
- **`/restart`** (decision 4) is `ko:app`'s `restart`. The host unbinds
  its socket, stops every tree and sends each stub its `restart`
  record; each stub runs `koa` again and attaches by its present
  key, so all of them meet in one new host: a new build, a new pi
  SDK, a fresh heap and each pane's present session. The running
  work of every tree ends, with no confirmation.
- **Failure.** A reported provider or extension error stays in its
  agent, as today. An uncaught exception is the host's: it writes
  the stack and exits 1, and rule 6 ends every pane. Memory
  exhaustion, a native crash and a kill do the same. A loop that
  does not return stops every pane of the session until the user
  ends the host.
- **Memory and the loop.** No fence exists for each tree. The host
  sets `--max-old-space-size` from the physical memory, because 7
  busy trees can exceed V8's default of about 4 GiB. Every agent
  of the session shares one loop and one collector; the host
  measures its loop delay under `--metrics`, and unit 4 has a
  budget for it with 7 working trees.

## Rulings for the user's review

The top-level session's planner made these while the user was away:

- The files of a host are `HEX.sock`, `HEX.lock` and `HEX.log` in
  `$XDG_RUNTIME_DIR/ko-app`, or `/tmp/ko-app-UID` without it, by
  the rule of the runtime directory `ko-rt`. `HEX` is the first 16
  bytes of the SHA-256 of the key's fields.
- The stubs take a file lock for the start of a host, so two stubs
  never remove each other's socket. A stub waits for a host that it
  started with a connect retry of 20 ms for at most 10 s, not with
  an inherited ready descriptor, which an interactive login shell
  can close. A host that gets no tree in 10 s ends.
- The stub checks that the host's socket peer has its own uid
  before it sends the attach record.
- The host runs in the user's home directory. Its environment is
  the login environment (ruling 10): the stub starts the login
  shell with only `HOME`, `USER`, `LOGNAME`, `SHELL`, `KO_SHELL`,
  `ZDOTDIR`, `TMPDIR`, `TZ`, `LANG`, each `LC_*`, each `XDG_*` and
  `KO_RUNTIME` from its own environment, and a fixed system `PATH`;
  the login files make the rest. No other variable of the first
  stub reaches the host: not its `PATH`, not `KO_PANE`,
  `KO_PANE_TOKEN` or `KO_SOCKET`. The host needs no ko variable of
  its own, because each tree gets its stub's whole environment in
  the attach record. So a variable that only the ko server's own
  environment has, and no login file sets, does not reach pi and
  the extensions.
- A signal ends the stub at once with code 0; the stub does not
  wait for the tree's teardown.
- The records are `AttachStub` and `AttachHost` in
  `ko_wire::protocol::webview`, in the schema beside `ExecClient`,
  one JSON line each, at most 1 MiB.
- Unit 1 adds the pane's facts as fields of the init's context
  (`env`, `cwd`, `tty`, `write`). The `own` or `attached` union is
  unit 3's, where its second case is made.
- An init can declare environment variables (`take`) that the
  runtime removes before it serves and gives only to that init.
- A server function finds its tree through the signal of its call:
  `onInit` returns an accessor that takes the signal. No
  `AsyncLocalStorage` is used.
- `koapp run` never attaches: a source tree and the watch are their
  own process, and `--ko-shared` only turns on the check there. So
  a koa from a checkout stays one process for each pane.
- The app's part of the key is the hash of the server bundle, so a
  build that changes only the page keeps its host.
- The host's heap limit is half of the physical memory.
- `--ko-host-file=PATH` names a file of the server graph that may
  read process facts. The check cannot find module-level state.
- A synchronous `exit` hook of a tree replaces an app's own
  `process.on("exit")`.

## What does not change

- Browser mode, the watch and a `koa` outside a ko pane are their
  own process.
- Kido.app's New Agent sends the same `Command::Koa`, and the server
  builds the same argv. A new agent starts faster in a live host.
- An inside koa attaches to a host inside its runtime; the session
  is in the key there too.

## Release

The koa launcher needs `ko webview attach`, and koa has no fallback
for a ko without it. So ko, Kido.app (which ships ko), koa and kow's
pins release together, and users upgrade all of them. kow's
provisioning does not change.

## Units

The units land on one branch that merges whole after its closing
demo.

1. **Pane facts become data** in `koa/` and the SDK: the identity,
   the environment, the directory and the lifetime come from a
   record, and `koa/koa-program.ts` binds for each instance. No
   behaviour changes. The check that refuses process facts is unit
   3's, in `koapp check`.
2. **`ko webview attach`**: the command, the key and socket, the
   host's start, the records and the terminal's `enter` and
   `leave`. e2e tests with a fake host. No route and no new
   `unsafe`. It can run beside unit 1.
3. **The shared mode of `ko:app`**: `--ko-shared`, the launcher,
   the key, one instance for each tree, the attach side, `exit` and
   `restart`, the end of the host, the heap limit and the check of
   process facts. Tests on `shelf`, built shared, with no koa name
   in `webview/` or in ko. Docs: design-node-app.md, design-webview.md.
4. **koa attaches**, page and terminal panes: the flag in koa's
   build, the tree's environment, `/reload`, `/restart`, the loop
   budget with 7 working trees. Docs: design-koa.md, design.md,
   design-runtimes.md, dev-koa.md. Then the joint release.

## Risks

- One fault, one memory exhaustion or one blocked loop of any
  agent ends or stops every agent of the session, and their panes
  go (decision 5).
- `/restart` in one pane ends the work of every agent of the
  session.
- A blocking step of one agent delays the typing in every pane of
  the session.
- An extension that keeps state outside its module instance (a file
  with a fixed name, a port, a global) meets itself.
- Code of pi or of an extension that reads `process.cwd()` or
  `process.env` for a root gets the host's value.
- Unit 1 changes the largest closure of koa (`koa/koa-main.ts`) and
  every program fixture.
- The saving is for idle agents, and it is smaller with one host
  for each session. The heap of a busy tree and the `claude`
  children stay.
