# koa: design

koa is Kido's agent harness. It runs its agents with pi's packages in
one Node process and shows one HTML page in a pane or a browser.
This file owns the design of koa, its page, its agent extension and
its release. [dev-koa.md](dev-koa.md) holds its development workflow.

The boundaries have their own contracts:

- [protocol.md](protocol.md): ko's routes, pane identity and webview
  transport. koa's page routes are not ko routes.
- [design-webview.md](design-webview.md): ko's webview pane mode and
  reverse transport.
- [design-app.md](design-app.md#webview-panes): the native webview,
  sandbox, keys, theme and preview bridge.
- [design-runtimes.md](design-runtimes.md): runtime placement,
  identity, path mapping and exec sessions.
- [design-program-status.md](design-program-status.md): the server's
  classification and reduction of program status.
- [reply-annotations.md](reply-annotations.md): the contract between
  annotation producers and consumers.

`app/design/koa/NOTES.md` indexes the UI references. Use those
references for visual decisions; use the source for constants,
record shapes, command catalogs and tool schemas.

## Overview and process model

### Ownership

`koa/koa-main.ts` is koa's one `onInit`: it connects the agent tree
and the page's server functions to the runtime's start and stop.
It imports the runtime by relative path, as koa's other modules do,
because koa's tests run the sources outside the build.
`koa/koa-agents.ts` owns the tree. Each agent has one session
(`koa/koa-session.ts`, "The session"), one session file, its own
instances of the extensions, and one view from `koa/koa-view.ts`.
A subagent is not a pane or a process. A background command is
a job, not an agent. A top-level spawn is a separate koa pane.

`koa/koa-contract.ts` has the types between the parts: store, session,
extensions, runtimes, commands, tree and reload. It has only types, so
a part can be tested with a fake of its neighbour.

An installed koa is a shared app of `ko:app` (design-node-app.md,
"The shared host"). By default, panes of one ko session share a host
process when their keys match. The key has the server hash, the
generation ("Reload, restart and failure"), `HOME` and the three
`XDG_*` variables that give koa's directories ("The directories"),
and `PI_OFFLINE`, which pi reads from the process. A tree is one pane's
root, subagents, jobs, inbox, status publisher, feeds, identity,
launch directory and environment, and it reads them from the init's
context, never from `process`. Each tree has its own `codemode` sandbox.
Trees share the modules of pi and of the extensions, the model runtime,
the command supervisor, the compile cache, the served page and the
event loop. Module-level state of koa
belongs to the host: the feeds' owners, the completion cap, the loop
sampler and the coordinator of `/reload` and `/restart`. The agents of
two trees communicate through ko only. Browser mode, the watch, a checkout's
`koa/koa` and a koa outside a pane are their own process, a host
with one tree.

`koa --isolated` gives the pane its own process from the start.
Its subagents run in that process. A new peer pane starts as usual.
The flag selects neither a browser nor separate files. For example,
`koa --isolated -e ./tool.ts` loads the extension for this root in
its own process. `-e` alone does not select a process. Both `/reload`
and `/restart` keep the private process mode.

The host mediates inside the process. ko mediates between panes.
Neither the extension nor the host reads ko's state directory or
another live agent's private state. The extension uses `ko api`,
with types from `webview/ko-api.d.ts`; the webview SDK uses
`ko webview`. ko does not read session files.

This shared process gives one extension-loading path and one event
path. The accepted cost is a shared failure domain: an uncaught
exception, memory exhaustion or a loop that does not return ends or
stops every agent of the host, and their panes go. Their work stays in
the session files. No watchdog
exists. Each agent has its own instances of the extensions, so an
extension that keeps state outside its instance (a fixed file, a
port, a global) meets itself, and pi's own helpers and every
extension that read `process.env` or `process.cwd()` get the host's
values. koa has no terminal UI.
A client without webviews gets a notice on stdout while koa continues
to serve. Outside a ko pane, use browser mode. A plain `pi` is not
this harness; its classification belongs to the status model.

### Startup and the SDK boundary

koa uses two packages of pi for two different things:

- `@earendil-works/pi-durable` is the harness: the loop of the model and
  the tools, the queue, compaction and storage.
- `@earendil-works/pi-coding-agent` is a library for the user's files:
  models and credentials, settings, skills, prompt templates, context
  files, project trust, packages, and the loader that pi-claude-bridge
  needs. koa makes no `AgentSession` of it.

The launcher that `koapp build` writes checks Node before it starts
the bundle. The init makes the root's view before pi loads, so the
feed answers at once with `life: starting`, and an agent that no
client shows runs too. The SDK and the root then load
in the background. A failed SDK load is
the root view's `failed` state with its message, on stderr too, and
Start again repeats the background start: koa stays, because a
page pane that exits would remove itself. Until the tree exists,
the root's feed comes from that view, another view is gone, and
every call but Start again is refused. The host needs Node 24 or
later. The client that shows the page does not.

`loadSdk` of `koa/koa-sdk.ts` loads
the pi of koa's own `node_modules`, at an exact version, because koa
reads modules and fields that pi does not export. An installed pi is not
needed, and an update of it does not change koa. `loadSdk` ignores
`PI_PACKAGE_DIR`, which would point pi at the files of another copy.
The installed program is one bundle (`server.js`). It registers a
resolve hook only for extensions ("Extensions, memory and MCP"), and Node
finds the packages that stay outside it in
the `node_modules` above the bundle: pi, pi-durable, chord and the
other "dependencies" of `koa/package.json`. The values of the SDK
come from `loadSdk` and reach the code that uses them as arguments,
because an import of pi is slow and the page must answer before it.
Node's compile cache is enabled before the SDK loads.

All parts read settings through `settings` of the SDK: koa's
`settings.json`, with pi's keys, and the `.pi/settings.json` of a
trusted project over it. The model and the thinking level that the user
chooses are of the session and change no setting.

The SDK boundary also imports pi modules that its public index does
not export. A pi update must check these imports and the copied shell
and session-directory rules, not only TypeScript types. An update of
pi-durable must also pass the test that stores an input with the mode
`held` ("The queue of the session"), which the types of durable do not
name. All pi packages have one exact version, and an update of them is
its own unit, because durable changes its API and its storage often.
Three open issues of durable touch koa:

- #12181: a progress write after the retry of a new process can make a
  session unreadable. It needs two live processes on one file, and koa's
  lock ("The session file") prevents that.
- #12508: `(doc.x ??= {})[key] = value` in a commit is lost. koa writes
  the empty object in a statement of its own.
- #12460: nothing prunes a session file, so it only grows.

koa's options are the spec of its `onInit` in `koa/koa-main.ts`;
the runtime parses them (docs/design-node-app.md, "Arguments").
koa takes no positional messages and no pi pass-through options:
the page is the input, and a test sets up koa through the
environment, with private directories. Two of `--session`, `--fork`
and `--import` are a `UsageError`, a rule that the spec cannot say.

In a page pane koa reads the session from its location ("Views")
before it opens a session. A `session` whose file
exists wins over the start of the arguments (`--session`, `--fork`,
`--import`, `--continue`, `--resume` or a new session), so a koa that was
created with `fork` or that switched its session in the page opens
the session that it showed, and a fork does not fork again. koa then
works in the directory that this file has stored, not in the directory
of the pane. The launch directory stays when the arguments name this
session or made it (`--session`, `--session-id`, `--import`). When the
stored directory is gone, the start fails and names it; Start again
works when it is there again. `KOA_CWD` of a reload or a restart comes
first. Without such a file the arguments apply. A restart reuses the arguments of
the start, with `--session=FILE` in place of every competing start
option when the root has a file; the runtime adds its own `--ko-`
options again. After `/reload` and `/restart` the session keeps its own
name and model, so `--name` and `--model` do not apply again.

At the first start from the command line the launch directory is
authoritative, including when the arguments open a saved root session.
Resource paths resolve from that directory. `startRoot()` in
`koa/koa-main.ts` gives `start()` of the tree its directory: Start again
uses the one of the session that failed, and a session of the `--resume`
picker its stored one. The picker refuses a session whose directory is
gone and stays open.
A later session switch in the page uses the selected
session's directory. koa does not change the process working directory.
A child uses its own directory and resources; the root's
command-line options are not inherited.

Project trust (`resolveTrust` in `koa/koa-context.ts`) is a decision in
koa's own `trust.json`, in pi's format; the one of the nearest directory at
or above counts. Each directory with `.koa/extensions` ("Extensions, memory
and MCP") has its own. koa does not ask at a start. A project with
`.koa/extensions` or with resources of `.pi/` and without a decision is not
trusted, unless the setting `defaultProjectTrust` says `always`, and its
extensions, settings and MCP servers do not load. One warning says so and
names `/trust`: a project can have a guard as an extension, which must not
go away in silence. `/trust` asks for the outermost directory without a
decision and stores the answer, which counts from the next `/reload`. Only
the page of the root runs it, so no agent can trust a project for the user.
A subagent of a trusted agent is trusted in each worktree of the same
repository, unless the user decided against that directory. A parent that
had nothing to trust gives no trust. The trust of its parent at each open
counts ("Spawn, resume and peers").

### The directories

koa has its own directories and reads nothing of an installed pi: no
settings, no login, no package (`Dirs` in `koa/koa-contract.ts`,
`koaDirs` in `koa/koa-sdk.ts`). The rule of the paths is that of ko: the
XDG variable, else the default in the home directory.

- `~/.config/koa`: `settings.json`, `auth.json`, `models.json`,
  `mcp.json`, `mcp-auth.json`, `trust.json`, `AGENTS.md`, `SYSTEM.md`,
  `skills/`, `prompts/`, `extensions/` and the packages in `npm/` and
  `git/`. pi's library and pi-claude-bridge take all of these from one
  directory, so secrets and packages are beside the user's files. A
  repository of dotfiles must leave out `auth.json` and `mcp-auth.json`.
- `~/.local/state/koa`: the sessions, the subagents, the commands and
  their logs, `mcp.log` and koa's skills.
- `~/.cache/koa`: the model catalog, the tool lists of the MCP servers
  and the stubs that load pi-claude-bridge and the memory. All of it can
  be deleted.

`~/.agents/skills` and the `.pi/` directory of a project stay the places
that koa and pi share. A project's extensions for koa are in
`.koa/extensions`, because pi would load each file of `.pi/extensions`, and
koa runs no extension of pi. The
launcher's generation file (design-node-app.md, "Generations") is in the
directory of the program's name.

**`PI_CODING_AGENT_DIR`.** pi-claude-bridge, and pi's own code, find the
directory through this variable, so `loadSdk` sets it to
`~/.config/koa` in the process of koa. A value from outside does not move
koa. A command that koa starts for the user or the agent does not get
koa's value, because a `pi` or an older koa in that command must use its
own directory; a value of the user's own stays. A process that pi's
library or an extension starts by itself, such as a local MCP server,
inherits koa's value.

**The packages** (`koa/koa-packages.ts`). `koa install SOURCE`, `remove
SOURCE`, `update [SOURCE]` and `list` use pi's package manager on koa's
directory. They are commands of the program and not of the page
(design-node-app.md, "The build"), so they work outside ko and print
what npm prints. A start of koa installs nothing: it names a missing
package, with the command that installs it.

- They change only the packages of the user. The `.pi/settings.json` of a
  project is not read or written; a package of a project needs pi.
- A local path is stored absolute. pi stores it relative to the settings,
  so it would change its meaning when the file moves.
- One command that changes something runs at a time (`packages.lock` in
  the state directory). pi's lock on the settings covers one write, and
  npm has none, so two installs would lose a package. The lock does not
  stop `pi --agent-dir`.
- To load the change, use `/reload` once in each running koa process.

**The model catalog.** pi refreshes its catalog only in its own
interface. So each start of a root asks for a refresh in the background,
for at most 15 s, and none with `PI_OFFLINE`. pi reads a list again only
after 4 hours. Any other refresh in the host, such as one of a second
pane that loads its extensions, ends a running one, so one refresh for each
host would not be enough.

### The session file

Each agent has one SQLite file. A root's file is in `sessions/`, a
subagent's in `agents/`, below koa's state directory, in a directory
for each working directory (`sessionFile` in `koa/koa-store.ts`). The
setting `sessionDir` replaces the directory of the roots. One file for each agent keeps
`resume_from`, a message to an ended agent and a deletion simple, and a
damaged file costs one agent.

`openStore` is the one function that opens a session file: for an agent,
for a fork and for an import. A file has one owner. The function first
takes a lock, `BEGIN EXCLUSIVE` on a small database beside the file
(`.lock`). The system releases it when the process dies. Nothing else in
the owner's process may open the lock file, because the first `close` of
any descriptor of it releases the lock. The lock goes by the file behind
a link. When another koa has the file, a start waits for 5 s and then
says that the session is open in another koa. After a reload it waits
longer, because the old host can still close.

The list of sessions reads the row `koa_session` of each file with a
raw read-only connection, `openRead`. Durable's own read-only mode can
migrate a file that another host uses. A closed file is opened as
immutable, so the reader leaves no `-wal` file behind.

An entry is one record of the conversation: a message with its text for
the model, or a fact of koa or of an extension without one. Entries are
only added. `sessionEntry` gives an entry in the shape of pi's session
entries, which the transcript, the extensions and the memory read. Its
`id` is durable's number as text. koa's kinds are:

- `koa.user` and `koa.custom`: an input. Its data has koa's facts of the
  input (`InputData`): the topic, the send id, the text as typed and the
  attachments. The model's text is beside it.
- `koa.bash`: a `!` command. `koa.aborted`: the mark of an abort that
  left no answer. `koa.session`: the name.
- the facts of topics, posts, read times, jobs, agents and annotations.

Documents hold the state that changes: durable's own, and koa's
`koa.agents`, `koa.jobs` and a few small ones. A document has one
owner, and a fork starts koa's documents empty where they own something
that runs.

#### The index

The entries are the truth. koa also keeps tables with one row for each
item of the transcript and for each topic (`koa/koa-index.ts`), so a
large session opens without a read of its entries.

Durable gets a database whose `transaction` runs durable's work and then
koa's step in the same SQL transaction (user decision). The step reads
the entries after the last indexed one and writes their rows. So a
reader never sees an entry without its rows, and a crash at any point
leaves both or none. Entry ids come in commit order, so the step misses
no entry. `follow` gives the changed rows after the commit, one change
for each commit.

- **A fault in the step does not stop the agent.** The step has a
  savepoint. On an error it goes back to the savepoint, marks the index
  as broken and durable's entries commit.
- **A full disk** ends the whole transaction, so also the savepoint. The
  error is then durable's, and the session ends as failed.
- **There is one repair:** a new build from the entries, in pages, when
  the index is broken, not complete or of another version. An entry that
  fails in a build is left out. One warning for each repair gives the
  number of these entries and the session's file. After a build the
  change `rebuilt` comes, and the view loads all rows again.
- The version of the index changes with each change of what a row means.
  There is no migration, because the entries can always build it again.

koa puts no trigger and no view on durable's tables. A migration of
durable can remove a trigger with no error and fails on a view.

#### Forks and imports

`forkSession` (`koa/koa-fork.ts`) serves `--fork` and `spawn_agent` with a
copy. It works on a copy under a
temporary name and renames it at the end:

1. A worker thread copies the source with `VACUUM INTO`, so the source
   continues its turn and its commits. A close of the source waits for
   this copy, because a close truncates the `-wal` file and would block
   the loop.
2. The copy opens in a Harness with no models, tools or extensions. It
   aborts all copied work and each queued input. With extensions this
   abort would end the source's Claude Code child.
3. The conversation forks at its newest entry, and `koa.self` names the
   new one. It has a new provider session. A plain copy would continue
   the source's turn in the source's provider session.

`forkSession` does not write
`koa.edge`: the tree writes it when it opens a subagent, because an
extension such as `no-git-writes` finds a subagent by it.

`importSession` (`koa/koa-import.ts`) makes a session from a pi session
file, for `--import`. It takes the active branch, because a session
here has no branches. The source does not change. It rewrites the entry
ids in the data of topics and of the memory, because these facts name
their entries. What it cannot convert goes into the entry `koa.import`
and into a notice. Subagents are not imported: that entry has their
names, and a message to one of them is refused, so no new agent appears
under an old name (user decision). There is no way back into pi's
format (user decision). An open of a pi session by `--session` or by the
address of a page is refused with the command that imports it
(`piError` in `koa/koa-store.ts`), and writes nothing.
A second `--import` of the same pi session opens the first copy, with a
notice; `listSessions` finds it by the id of the pi session in
`koa.import`. A fork of the copy does not count. When the pi file is newer
than the import, the notice says that its newer messages are not in the
copy.

### The session

`koa/koa-session.ts` makes one agent from durable's Harness and the
parts beside it. Its type is `Session` in `koa/koa-contract.ts`, and the
view, the tree and the extensions use only that.

**Events.** Durable gives views of its state. `koa/koa-live.ts` turns
the difference between two views into events of pi's shape, and the
session adds an event for each stored entry and for the queue. The rules
that a listener can rely on:

- An `entry` event comes after its `message_end` and after the change of
  the index of its commit. Its `live` is the same object as in
  `message_end`, so the feed joins the streamed message with its stored
  row. A user's message comes only as an entry.
- A method that writes resolves after its commit and after its events, so
  a caller reads its own write.
- `commit` stores related edits together and gives one change. For
  example, a post to a new topic stores the topic, its name and the
  message together. `commitToolEdit` stores a topic edit and the
  result of its tool task together ("The agent's edits").
- `append` with text for the model starts no run. In a run the text waits
  for the next step, so a tool never waits for it. When a user's archive
  needs cleanup, the view uses `submit` instead. One commit admits the
  cleanup input and stores the archive edit. If admission fails, the
  topic stays as it was.

**The order of an open.** After the extensions are loaded ("Binding and
readiness"), koa makes those of the agent (`create`), the Harness opens,
pi-claude-bridge hears `session_start`, the session chooses its model, the
tree decides about work from another place (`opened`, "A session in another
place"), and then the tree connects the view, the agent part and the jobs.
No model request and no tool starts before `resume()`, and the tree calls it
when all its agents are open. Without this gate a subagent could report to a
parent that does not exist yet. The prompt and the tools are complete at
`resume()`, so the first request has the prompt that later ones have.

**The order of a close**, for each reason (`CloseReason`):

1. the abort, but not for `reload` and `lost`: with these two the work
   continues at the next open;
2. `close` of the extensions, in which they can still store data;
3. the memory, which ends its model calls;
4. the Harness;
5. pi-claude-bridge (`session_shutdown`).

The bridge is after the Harness because it ends its stream at the
shutdown. That would end a live answer with an error, and the next process
would not continue the run. A close of the Harness alone is not a stop:
the next open finishes the old turn.

**After an exit in a turn** the next open continues it (user decision),
if it is in the same place ("A session in another place").
A tool that says `replay: "safe"` runs again and each other tool gets
the result that it was interrupted. The request of a cut answer goes out
again. The cut answer stays in the file, and the transcript hides it only
when the later answer of the same task is stored. It stays visible when
that answer fails or is stopped. koa permits five such recoveries in a
row for one request, whatever the user's retry settings are, so a session
that kills koa does not do so for ever.

**The model.** The session stores the model and the thinking level.
When the stored or named model is missing, the session uses another one,
gives a notice with the reason and keeps the wanted one in
`koa.wanted-model`, so the next open or login takes it back ("`/login`
and `/logout`"). Two answers of the
model that end at the output limit in a tool call are asked again with
an error for each call, as in pi; the third ends the run with a notice.

**A run that ends without an answer says why.** `agent_settled` has the
reason as text for the user, and the view shows it once ("Transcript
model"). A parent gets the same text as the report of its
subagent. An abort and a reset are no failure.

**A failed automatic compaction does not end the run,** as in pi. Durable
ends the run there. koa starts one more run for the same input, stores
its task in `koa.idle` as `without` and switches the automatic compaction
off for this run. A notice gives the reason. The first run then has no
end of its own: the parent gets no error notice and the root no reminder
to post for it. The one report or reminder comes after the next run, and
a failure of that run is told once. `lostToCompaction` in
`koa/koa-live.ts` is the one rule for the session, the report, the
reminder and an open. Two cases end the run: a
compaction after an overflow, because the request does not fit without
it, and a cancel by the user.

**Idle compaction.** An input that finds the session idle for long
starts a compaction before its request, when the memory has covered the
history. The input is stored first, so an exit does not lose it.

### The queue of the session

All inputs go through `submit`: prompts of the page, messages and
reports of agents, notices of jobs and archive cleanup requests. The
id of an input is its request id in durable, so an input that arrives
twice is stored once. For a prompt it is the page's send id, and for
a message from ko the message's id.

Durable's inbox is the queue. koa keeps no second list, because an input
could get lost between the two. Durable gives all waiting inputs of the
modes that it knows to one request. pi sends the steers first and the
follow-ups after the answer. So an input that must wait has the mode
`held`, which durable passes over, and keeps its place. It gets its mode
back when its turn comes. The settings `steeringMode` and `followUpMode`
then apply.

- Each input is stored with `onAbort: "keep"`. **An abort ends the run
  and withdraws nothing,** because a report that a Stop withdrew could
  not be sent again: the same id gives the old, withdrawn input. After
  the abort the session starts a run for what still waits.
- **A message that interrupts is stored first,** and then the present run
  or manual compaction ends (`submit` with `aborts`). In the other order
  an exit between the two would end the work and lose the message. The
  abort is the next commit, so the run that ends cannot take the message.
  koa notes what works before it stores the message. So a duplicate ends
  nothing, and neither does the message end a run that starts after it. A
  compaction that starts in the same moment can miss the abort; the
  message then gets its answer after it.
- `withdraw` takes back named inputs and returns them with the text as it
  was typed. The page's Stop calls it for the prompts of its topic before
  the abort ("Composer, commands and queue").
- **After an abort, a failed run, a compaction or an open** one eligible
  input starts alone, a steer before the others. The others follow by the
  user's modes. The wait after `interrupt()` still applies ("A session
  in another place").
- A run that failed does not hold the queue. koa starts the next run and
  not durable (`afterFailedRun: "keep"`), because a run that durable
  starts in the same commit would keep the failure of the old one.

### Extensions, memory and MCP

**An extension of koa** is a TypeScript file whose default export is
`extension(create, { providers })` of `koa:extension`
(`koa/extension/index.ts` has the types). `create(koa)` returns parts of
pi-durable without a name: tools, sections, hooks, wraps and tasks. koa
adds commands, `annotate` and `close`. `koa/koa-sources.ts` finds the files,
`koa/koa-native.ts` loads them, and `koa/extension/host.ts` makes the parts of one agent. The
skill `koa/skills/koa-extension/` is the guide for an author, and its
examples are the only ones.

- **Places:** `extensions/` of koa's configuration directory, the
  packages of the settings that have `"koa": { "extensions": [...] }`, and
  `.koa/extensions/` of a trusted project. In such a directory a file
  `NAME.ts` or a `NAME/index.ts` counts, but no `*.test.ts` and no
  `*.d.ts`.
- **A project** has each `.koa/extensions/` from the directory of the agent
  up to the first one with a `.git` entry, or only that of the agent when
  there is none. All of them count and not only the nearest, because an
  empty nested directory would hide the guard of the repository.
- **A subagent also gets the project extensions of its parent,** wherever it
  starts, so that a child in `/tmp` cannot write to the repository with
  `git -C`. The trust of the parent covers them, and an open makes them again
  from the parent that is open. The same file loads once for one agent.
  `koa.parent` is the parent in the running tree and not the one of the
  session file, because a root session can go on as a subagent. In
  another worktree of the same repository the child's own copy counts,
  unless koa refuses it. In another repository an equal tool name makes koa
  refuse the child's one.
- **These guards stop a mistake and are not a sandbox:** an agent can write
  a file, make a `.git` entry or hide a command from a text pattern.
- **One module, many instances.** Node imports a file once for each host,
  so the variables of a module are shared by all agents and panes of the
  host. koa calls `create` once for each agent that opens, root or
  subagent, with its own `koa` object, and installs the result only in the
  registry of that agent. So a hook or a tool never acts for another
  agent.
- **`create` runs before `Harness.open()`,** because durable needs the tools
  and tasks to continue stored work. It can read the entries, the settings,
  the credentials and the models. A write rejects until the session is open,
  and a `create` that takes more than 10 s is refused.
- **One copy of each package.** `koa/extension/hooks.ts` resolves
  `koa:extension` and each import of `@earendil-works/*` from outside
  koa's tree to koa's own copy, so an extension and koa have the same
  `ToolTask`. Node removes the types and compiles nothing, and it refuses
  TypeScript below `node_modules`, so a package ships JavaScript.
- **Names.** Durable replaces a tool of an equal name without a word. So koa
  refuses a whole extension that has a tool, command, section, task or
  provider with a name that exists. koa and MCP keep a name first, then the
  memory, the extensions of the parent, the project from the outermost
  directory inwards and its packages, the packages of the user and the
  user's directory, so an extension of the user cannot turn off a guard of a
  project. The names of the tools that can come late (MCP, code mode, tool
  search) are always taken. A provider is shared by the host, so its name
  counts at the load.
- **The order of the install** is another one: the extensions of a project
  come last, so a guard sees the arguments that the `beforeTool` of a
  package or of the user changed. It does not see a change by `wrapTool`,
  which runs inside the call, or by a project file whose name sorts
  later.
- **A guard never fails in silence.** An extension that does not load gives
  a warning, and one of a project an error in each agent. This includes a
  file or directory in `.koa/extensions` that koa does not take as an
  extension, and a part or a hook with an unknown name. A project extension
  whose provider exists already loads without the provider. A `beforeTool`
  that throws blocks the call. A new error of the load makes `/reload`
  refuse the new host; an error of `create` does not, because koa calls it
  only for an open agent.
- **The close** aborts `koa.signal`, then gives `close` 3 s, in which it can
  still store data, and then closes the harness. At a quit the closes of all
  agents run at once, because the runtime ends the whole teardown after 5 s.
  While koa moves to a new host, the result of a safe tool, a hook, a
  section or a task of an extension is not stored, whether it fails because
  of the abort or returns: the next host runs it again. The result of an
  unsafe tool and its `afterTool` is stored.
- **`koa.append` with text for the model** ends when the text is in the
  queue, because its entry comes only at the next step of the run, and a
  tool that waited for that would wait for itself. `koa.compact` rejects
  during a run for the same reason.
- **No isolation.** An error that an extension does not catch in a timer
  ends the host.
- `koa:extension/test` (`koa/extension/test.ts`) runs an extension with a
  scripted model and storage in memory, with the same `host.ts` as koa.

`koa/koa-skills.ts` writes the skills to the state directory at each
start, and removes from there what the running build does not ship. It
writes them with a `tsconfig.json` that has the paths of that build. It
writes one into the `extensions/` of the configuration directory only when
that directory has none.

**What koa finds.** `koa/koa-sources.ts` finds the packages in the
settings, the extensions of koa, the memory and pi-claude-bridge.
`koa/koa-plugins.ts` loads them. koa runs no other extension of pi.
At startup koa names each package that is only for pi, is not installed
or has a different version from the one in the settings.

**`.pi/extensions` of a trusted project** does not load. The root shows one
warning, and so does a subagent in another such project, with the names of
those that have no extension of the same name in `.koa/extensions`, because
one of them can be a guard, and a guard must not be lost without a word. It
is a notice and not a problem of the load, because a new problem makes
`/reload` and `/restart` refuse the new host.

**pi-claude-bridge** (`koa/koa-bridge.ts`) is the one pi extension that koa
runs, because its author is another one and it has no form for koa. koa was
tested with version 0.13.4 (`koa/scripts/durable-check.ts`) and does not
warn about another one.

- pi's loader loads it with jiti, because Node refuses TypeScript below
  `node_modules`, and gives it koa's copies of the pi packages. Nothing
  else in koa uses this loader.
- The factory runs once for each host. All state of the bridge is in its
  module, with the id of the provider's session as the key, and koa calls
  its handlers with a `ctx` of the agent that an event is about.
- koa has only what the bridge uses: eight events, `registerProvider`,
  `getAllTools`, and a few members of `ctx`. Another member does nothing or
  is `undefined`, and the handler of another event never runs. The user gets
  one notice for each name, and the models stay.
- **One signal for each run.** The bridge ends its Claude Code child when the
  signal of a request aborts, and durable aborts that signal at the end of
  each phase. So koa gives it a signal that ends with the run or at the
  close (`createRuns`).
- The bridge hears of a compaction before the next request, not after the
  event, because it must not continue its old conversation.
- `tool_call` changes the arguments of the call that runs, for example the
  timeout of `bash`. The stored call keeps those of the model.
- **Each agent has the bridge of its host,** also when only the settings of
  another project name it, because its models are in the model runtime that
  all agents share.
- The bridge keeps the `ui` of the agent that started last. So a subagent
  gives it the one of its root, and when that root has closed, a notice goes
  to another root that is open.
- When Claude Code is not logged in, koa names `claude auth login`, because
  its own `/login` does not do that.
- The bridge starts the Claude Code of its own SDK, and koa does not point
  it at the `claude` of `PATH` (user decision). Claude Code 2.1.355 told
  the model after a reload at a tool call that it has no tools, with no
  error. An `--mcp-config` flag that names the bridge's tool server cured
  that.

koa installs no package at a start. A package that the settings name and
that is not there gives a notice. A tree reads the list of extensions once
for each directory with its trust.

**The memory** (pi-observational-memory) is a part of koa: an exact
commit in `koa/package.json`, loaded from koa's own `node_modules`. Its
settings stay under `observational-memory` in `settings.json`, and
`koa.memory: false` in the user's settings turns it off. A project cannot
turn it off.

- A source of the settings that names the memory too is skipped, so
  there are never two copies. The root shows one line that names it and,
  for a package of the user's settings, the command that removes it. A
  fork with another package name and no entry for koa is not known as
  the memory; it needs `koa.memory: false`. The line is a notice of
  `Plugins` and not a problem, because a new problem makes a `/reload`
  refuse the new host.
- It is a koa extension as each other one, but koa itself adds it
  (`memoryPlace` in `koa/koa-sources.ts`). It keeps its names before all
  other extensions, also those that a subagent gets from its parent, and
  its hooks install before theirs.
- When it does not load, that is a problem, as for each other extension.
  When it fails for one agent, that session opens with a warning, and
  durable makes its summaries. The records stay in the session file, and
  the next open tries again.

The memory reads its records with `koa.entries`, writes them with
`koa.append`, and gives a compaction its summary from its records, so the
session's model gets no request for it. `backgroundTokens` is 0: durable's
background compaction would start before the memory's own trigger. Without
a memory, durable makes the summary, and `koa/koa-summary.ts` adds the
lists of files that pi has at its end.

**MCP** (`koa/koa-mcp.ts`). A tree has one connection for each server of
pi's `mcp.json` and of a trusted project's `.pi/mcp.json`, because a
server such as a browser has state that the agents of a pane share. A
server starts at its first use and ends after 10 minutes without a
call. koa stores the list of its tools by its configuration, so the
prompt has them before the server runs. A server without a stored list is a
pending namespace of `codemode`, and the first call that names it waits
for the connection. A server whose tools are given directly to the
model starts at the open, because the model must have them in its
first request.

**The dashboard tools** (`koa/koa-dashboard-tools.ts`). An agent has the tools
for the services and the data of `koapp dashboard` when it runs in a host
pane of ko and an executable `koapp` is on its `PATH`. koa checks this once,
when the agent opens, so that the list of tools and the prompt cache stay
the same. A browser session and an agent that works in a runtime do not
have them.

- **No connection before the first use.** Each agent then has its own, as
  the service `koa:<session-id>`. koa never starts a dashboard. Without one,
  each tool says so, and the next use tries again.
- **A tool that can write runs once.** `service_call` and `data_query` do not
  run again after a restart, because their outcome can be unknown. The
  searches and descriptions do.
- **`data_query` has the rights of `execute`** in a service, writes included.
  The broker decides what a statement may do, and koa does not examine the
  SQL.
- **The output of `data_search` and `data_query`** has at most 50 KB, and a
  query at most 2,000 rows. koa leaves out complete tables or rows and says
  how many.
- **koa has no tool that watches rows** (user decision). The description of
  `data_query` names the command `koapp watch` with the absolute path of the
  `koapp` that koa found. The agent runs it with `async_bash` as a service
  with a stream, so the batches of the job wake it, and the job has the
  life, the view and the stop of each other job.

**`koa.data`** gives an extension `execute`, `watch` and `call`, with the
names, arguments and types of `ko:app/data`. It uses the connection of the
dashboard tools of its agent, so an agent has one connection or none.

- **It is always there.** Where it cannot work (a browser session, an
  agent in a runtime, koa outside a pane of ko, no `koapp` on the `PATH` at
  the open), each use fails with the reason. It does not depend on the
  setting that selects the tools of the model.
- **The types are declared in `koa/extension/index.ts`,** because Node
  loads that directory without `webview/`. The typecheck of
  `koa/koa-dashboard-tools.ts` compares them with those of the client.
- **No statement and no call runs a second time.** The error of the client
  comes through with its `kind`, so an extension sees `unknown_outcome`.
- **A watch lives as long as the extension.** Without a dashboard, or when
  the connection ends, it tries again after 250 ms, with a wait that doubles
  up to 10 s, and then gives all rows again. Each try without a socket runs
  `ko api` three times, so the wait does not stay short. A statement that
  the broker refuses throws at once. Other failures of the connection throw
  after 8 in a row, because some of them never end: the pane moved to
  another ko session, or the directory of the credentials is not private.
- **The close of the agent ends a watch without an error.** Its loop runs
  in the background, and an error that nobody catches there ends the host
  with all its panes. The client closes before `koa.signal` aborts, but a
  watch then waits for `koa.signal`: an extension that starts a new watch
  until `koa.signal` aborts would else run without a pause and stop the
  event loop of the host.
- An extension gets no fact of the connection, such as the token of the
  pane.

### Binding and readiness

The HTTP server and the view exist before the session opens. The root
then opens in this order (`openRoot` and `openAgent` in
`koa/koa-agents.ts`):

1. The view shows the rows of the session file (`view.show(store)`), and
   koa waits a short time for the page. The user can read the chat while
   the slow part runs.
2. The trust of the directory, and then the load of the extensions.
3. "The order of an open". The tree connects the view (`view.attach`)
   after the session opens. The view takes dialogs and notices before
   that, so an extension's `create` can ask a question.
4. koa waits for the load of MCP and reopens the subagents that have
   not ended. On a move it also writes any notice for the root's model
   ("Reload, restart and failure"). Only then does `view.ready()` set
   the root's life to `ready` on startup. koa calls `resume()` from
   the leaves to the root.

No model request or tool runs before the extensions are made, because
one can be a guard. On a session switch the root does not wait for the
page. A subagent has no first step: its rows come with `attach`. In
both cases `attach` sets the view to `ready` itself.

The load of the extensions blocks the event
loop, so at a start or a reload of the program koa waits before it: at
most 250 ms for the first request of the page, and, when that came, at
most 1 s until the page's first rows are written. A hidden pane sends no
request, and with no client that shows webviews koa does not wait. The
time that Kido.app needs from ko's `serving` event to its first request
is not measured; a longer one only takes the gain away and breaks
nothing. Until the session is ready, koa refuses a read mark as not
ready, and the page sends it again at `ready`.

A host has one pi model runtime (`koa/koa-sdk.ts`), and every tree,
root and subagent uses it, as all sessions of one pi process do. Auth and
the providers that extensions register are therefore shared by these
trees. The selected model and the thinking level stay with each session. An
extension gives its providers beside `create`, and koa registers them once
for each host, before any agent opens. pi reports a provider that
`models.json` names only for its overrides as present, with no
models, so a model runtime for each tree would not get the bridge's
models. Each open reads `models.json` again. The warning about a broken
file shows for the root only. An explicit model that does not resolve fails
the agent with pi's error.

The dialogs, notices and editor text of an extension go to the page
(`dialogApi` in `koa/koa-view.ts`). After a change of the session, the
extensions of the old one can open no dialog and set no editor text. Their
notices still show, because they can tell what went wrong.

Each server function declares its access and scope in
`koa/koa-api.ts`.
Session actions wait for readiness. Startup dialogs can be answered
before readiness, and completion and uploads have their own access
rules. Do not replace these declarations with a general ready check:
a startup handler can wait for a page answer.

### Session changes

The page's session picker and `/new` replace the root's session
(`replace` in `koa/koa-agents.ts`). The steps:

1. The new file opens and takes its lock. When this fails, or when the
   directory of that session is gone, the old session stays.
2. The subagents stop, and the old session aborts its run and closes.
3. The new session opens with the subagents that have not ended.

From step 2 on, a failure leaves a failed view. The page keeps the rows
of the old session until the rows of the new one are there (`kept` in
`koa/koa-view.ts`), so it never shows an empty session. Notices of that
time come after the new rows. What the user types in that time goes to
the new session's field, and Enter does not send it.

The page asks before it switches away from a running turn or user
shell command. The picker lists top-level sessions only. A session
that nobody used (no message, `!` command, job, topic, name or waiting
input) is not in the list, and `--continue` does not open it. Its file
stays, because a restored pane names it with `--session`. The picker is
a page
(`koa/page/sessions.tsx`), a layer over the transcript that leaves
the transcript's scroll state alone: the list stands at the bottom
over the composer's band, newest lowest, and the composer's draft is
its search. The page keeps the user's draft, with its mode, and puts
it back when the sessions page closes; while it is open the search
is plain text (no `!` mode, no completion), the composer keeps the
keys, and an open picker has the keys first. The search matches the
letters of the query in order, case-blind, in the name, the first
message or the directory, and keeps the newest-first order (no
ranking), so the newest match is the lowest row. Subagent files are
in another directory, so the list does not find them.

`koa --resume` opens the same list at the start, when no
`--session`, `--fork`, `--import` or `--session-id` and no existing location
`session` names the session. The root view's life is then
`picking`: the init publishes it before pi loads, and the
background start loads only the SDK and the settings
that the list needs. No session, extension or
inbox exists before the choice, so a picker that the user leaves
open costs nothing and runs no extension. The list, the switch and
the new session answer in `picking`; every other call that needs a
session refuses. A choice starts the root on that file, and Escape
starts a new session, because a quit from a key would remove a
page pane. The composer's text is only the search, so no command
runs in the picker, also not `/restart`. Before a session exists
the page shows only the list: no head, no topics widget and no
model in the foot, because no agent, topic or model exists yet. The
list, the band and the main column keep the geometry of `/resume`,
so nothing moves when the chosen session opens. A koa that starts again
before a choice, such as a restored pane, has its original
arguments and shows the picker again.

### Reload, restart and failure

`/reload` and `/restart` move **all agent trees in the calling koa
process**, including idle trees. They do not address a ko session or
search for other processes. With `--isolated` only that pane and its
subagents move. Work continues from the session files, and the command
supervisor keeps the commands and jobs running. A new process loads
koa, its page, the extensions, settings and MCP configuration again.
Node cannot unload a module or remove an extension's timers and patches.

`koa/koa-main.ts` registers each root with the process coordinator in
`koa/koa-generation.ts` when it starts to open a session. It stays
registered until shutdown, even if the open fails. A `--resume` picker
with no choice yet does not participate. It stays on the old host.
During a move koa refuses session switches and new sessions, including
a first choice in that picker.

Both commands run only in a root view and answer at once. There is one
move at a time. Until the close starts, `/reload` from any root cancels
the move, and `/restart` changes it to a restart. A root that joins or
leaves before the close cancels the move. The root that asked first gets
session notices for a dialog or editor wait, an error or cancellation.
In a group the notices identify the affected pane, agent and session
when known. Cancellation discards late results but does not stop a
check that is still running.

1. **Check the group.** A starting, failed or switching root blocks
   the whole group. Each root's working directory must still exist.
   koa records which trees have work now
   ("What the agent learns of a move" below). It chooses one fresh
   random generation id and calls `generation.check(id)` for each root
   in parallel (design-node-app.md, "Generations"). Each check uses
   that root's launcher, arguments, directory and environment. It
   resolves trust, loads the extensions (including `-e`) and MCP
   configuration, and checks the root session file and its format.
   It does not open the agents, call their extensions' `create` or
   check each subagent's files. A shared pane checks in the candidate
   host. With `--isolated`, a child process checks and exits. A watched
   run skips the launch check.
2. **Compare the results.** koa collects the failures of all checks.
   A problem counts as known only if its path and message match a
   problem of that same tree. One new problem or a failed check stops
   the whole move. After the checks koa verifies the trees and their
   directories again, then ends all open logins. A later cancellation
   does not restore them.
3. **Wait and drain.** `/reload` waits without a time limit for every
   agent dialog and external draft editor to close. Agents can work
   during this wait. Then koa starts all drains. Each agent, including
   one that opens now, stops before its next model request or tool call. A
   running answer and a tool that cannot run again have time to finish.
   `bash` and jobs do not hold the drain. New input stays in the queue.
   All drains share 60 s. If a dialog or editor is open at the end of
   the drain, koa releases all drains, waits again and uses only the
   remaining drain time. At the limit koa proceeds without waiting for
   model requests or tools to finish. `/restart` starts all drains but
   skips both waits. It does not skip the checks.
4. **Prepare every move.** koa verifies each tree and directory again
   and calls `generation.prepare(id)` for each root. This takes a new
   restart answer and finds the launcher before any tree closes. A
   failure or cancellation up to this point releases all drains and
   leaves the trees running.
5. **Close and move.** From here on, another command cannot change the
   move. koa closes all trees together with the reason `reload`, waits
   at most 10 s in all, then calls each prepared function. It logs a
   close error, a timeout or a launch error and still tries the other
   moves. There is no rollback. A shared pane writes the generation
   file and its stub starts the launcher again. A private process
   replaces itself without a stub or a write to that file.

**Limits.** The checks do not reserve a build or freeze the files while
koa waits. A start can still fail after the close. The same generation
puts the panes on one new host only if the other parts of the host key
match. For example, two panes can find different builds on their own
`PATH`. The generation file sets the default for later launches that
read it. It does not move a running process. A picker or a root that
joins after the close starts can keep the old host alive.

**A tool that the close cuts runs again in the next koa.** The agent tools
(`spawn_agent`, `message_agent`, `post_message` and the others) are
`replay: "safe"`, so they do not hold the drain, and the close can make
one fail. A stored failure would be the result of the call, and the
model would read that its agent or its post does not exist. So from the
start of a close with `reload` or `lost` such a tool throws and stores no
result (`tool` in `koa/koa-agent.ts`), and the drain is on before the
first tool can fail. The second run does the work once, because its ids
come from the call: the child has the same session, the receiver keeps
one message, and a committed post is not made or filed again ("The
agent's posts"). `bash` and `async_bash` follow
the same rule and attach to their command.

**What the agent learns of a move.** A tree has work if any session in
it is `working` or any agent has a running background job, including a
service. A user shell command alone does not count. The decision at the
start of the move stands even if work starts or ends during the checks
or the wait. Only a tree that had work gets `KOA_MOVE_NOTICE`, the id
of its root. The new koa checks both the session file and that id. After
it reopens the subagents and before it marks the root ready, it appends
one hidden `koa.move` message to the root session: "koa reloaded." or
"koa restarted without waiting." The final command determines the text.
The message is passive: it starts no turn, makes no visible row and
goes to no subagent. It enters the model's context at the next step,
not necessarily in a request that koa must replay. A reconnect or an
ordinary open adds nothing.

Separately, each root that starts again gives the page a `reloaded` or
`restarted` answer with the count of continuing subagents, if any. It
uses the topic in that pane's location, or the session notices when
there is no topic.

A move keeps the id of the feed's `hello`, so the page keeps its
document, its drafts and its files when the page's build is the same. A page of
another build gets `reload` from the runtime. The old host keeps its
status records, and the new one takes them over, so the sidebar does not
flicker. A topic name or a file listing that was asked for is
cancelled.

The code of a new version must accept what an old one stored: the
arguments of a tool that runs again come from the file and are not
validated again, and an entry of an unknown kind is ignored.

**A start opens a tree** in this order: the root, then each subagent
that has not ended, then theirs, and last `resume()` from the leaves to
the root. "Has not ended" is the test, and not "works": a subagent that
waits for its job or for its own subagent has no live task. A subagent
that cannot open stays in the tree as failed ("Spawn, resume and
peers"). After a crash the model of each parent gets one line that names
the subagents that continue. A move does not add that list.

| End | Work |
| --- | --- |
| `/quit`, `/new`, a session switch, `stop_agent` | Aborted. Nothing continues, and jobs stop |
| The pane goes away: the user closes it, ko stops, restarts or crashes, or the pane's visit of a runtime ends | The same as `/quit` |
| `/reload`, `/restart` | Continues in the new host |
| koa or its host crashes | Continues at the next open. Jobs run on |

**The pane goes away** (user decision: when ko stops or restarts,
everything that it runs ends). A job goes on only where koa itself knows
it: at its own move, and after a crash, which runs no code that could end
it. Each other end is a quit (`CLOSE_REASONS` in `koa/koa-main.ts`), and
koa asks ko nothing. It does not need to know why the pane went, because
every way ends its program there: the end of stdin, `SIGHUP` or the end
of ko's stream ends koa or its stub, and the end of the stub ends its link
to the host. The kernel closes that link also for a stub that was killed.
The same holds inside a runtime. A host with several panes ends only the
tree of the link that ended. A sleep of the machine ends nothing, but a
transport of a runtime that breaks after it ends the pane's program, and
so the jobs. After a restart of ko the page comes back with its session
and its waiting prompts, and the cut turn does not continue.

**What the agent learns of a quit.** koa starts no ended job again; the
agent starts what it still needs (user decision), so it must know what
ended. A quit marks each job that it stops in `koa.jobs` and each subagent
that it ends in the parent's row. The next open of that session gives the
agent one hidden text that names them, and removes the marks. The text goes
in before `resume()`, so a waiting prompt already has it, and it starts no
turn. A stop by name, `/new` and `/resume` set no mark.

The pane can also go during a move:

- While the agents close, the tree stops their commands (`endRuns` in
  `koa/koa-agents.ts`): at once, because ko kills a koa that is the pane's
  own process 250 ms after the hangup, and again after the close, for a
  command that started in between. The supervisor ends them also when koa
  is dead.
- In the teardown after that, the runtime calls the hook `abandoned`
  instead of the restart (design-node-app.md, "Stop"), and koa does the
  same there.
- Before the new koa has opened its tree, it does not know the jobs. So
  the restart answer gives it the sessions, and it stops the commands in
  their run directories. It skips a session whose lock another koa holds:
  after a failed start, the user can open that session in another pane.
- **Limit:** from the `restart` record until the init of the new koa runs,
  no koa can act for the pane. Before the first contact nobody can know
  it: the stub's `exec` and its death look the same to the old host. After
  the contact, a tree whose link ends before its init has nothing to tear
  down. A koa that is the pane's own process, as from a checkout, also
  does not see the end of stdin while its view closes for a restart; the
  `SIGHUP` that ko sends with it is seen, but a killed ko sends none. When
  the pane goes in that time, the jobs run until they end or until the
  session opens again.

The rule that pairs the page with the program is: one install is one
build, and koa serves a page only beside the program that it was
built with. The page bundle compiles the shared modules into itself,
and one `koapp build` of `koa/Makefile` makes the page and the
program from the same sources, so equal
program files mean a page of the running program. There is no page
protocol version and no hash of the wire types: those find a changed
type, not a changed meaning, and would permit a new page beside an
old program.

`make -C koa install` (`koa/scripts/install.ts`) keeps the files of a
running koa, which can load a package late:

```
bin/koa                                   the launcher
share/koa                                 link to LOCK/BUILD of koa-builds
share/koa-builds/LOCK/node_modules/       LOCK: hash of the lockfile and the pruning script
share/koa-builds/LOCK/BUILD/server.js     BUILD: the build id of build.json
```

A directory gets its name by a rename when it is complete, and does
not change after that. The install then renames the link into place and
last the launcher. Node resolves the link when a process
starts, so a running host keeps its own build and packages. If
`share/koa` is a directory with a `server.js`, a koa before 0.8 installed
it. The install renames it to `share/koa.old-ID` just before the link and
says so. It never deletes that directory, because a host of the old koa can
still run. When the link cannot get its name, the directory gets its own
back. Another directory in that place stops the install with an error. After the link changed, the install removes the builds that are not
in use. It always keeps the new build and the one before it, because
a host can start from the old link just before the change. Before
each removal it reads the process list, and it stops when a
command contains `/share/koa/server.js` or when `ps` fails:
the command of a host does not name its build. An install of the
same build does not change the link and removes nothing. One install
runs at a time: it holds the lock `share/koa-builds.lock`, and a second
one stops with an error, because its cleanup could remove a build that
the first has not linked yet.

An installed koa uses the `koa` on each pane's `PATH`, not the running
bundle, so a `brew upgrade` or a `make install` takes effect. For a
shared pane, the check and the move resolve relative and empty entries
from the stub's launch directory, not the host's directory or the
selected session's. For a deleted launch directory, see
design-node-app.md, "The shared host".
koa does not ask a login shell again. A host pane got its `PATH` from
the login shell at its start (design.md, "Starting a koa agent"); a koa
in a runtime has that runtime's `PATH`. A checkout (`koa/koa`) runs
`koapp run` again, which builds a change of the program or page.

Each `restart` answer of `koa/koa-main.ts` keeps that pane's session,
directory (`KOA_CWD`), `--isolated` flag, `hello` id (`KOA_UPLOADS`)
and resume token. For a root with an active `-e`, it keeps the resolved
file and the original name (`KOA_EXTENSION_NAME`). A session switch
removes `-e`, not `--isolated`. `KOA_RELOAD` distinguishes a move
from a crash. Only the handover, not the check, needs `KOA_TREE` with
the session ids and files for cleanup and, for a tree with work,
`KOA_MOVE_NOTICE`. A server edit under `--ko-watch` keeps the session
but does not request a model notice.

A failed session start keeps the transcript and offers Start again.
The root retries from its session file or else from its arguments; a
child retries from its
spawn plan. An uncaught exception is the runtime's: it writes the
stack and exits with status 1. In its own process koa's `fault` hook
first tries to set the pane's close policy to keep, only when stdout
is a terminal: a page pane has no close choice, and its client shows
the stack from the exit's output notice. In a host every stub ends
with the tail of the host's log, so each pane shows the stack. Reported
provider or extension errors do not take that crash path. A session
whose storage failed shows as failed: durable has no way on without its
file, and Start again opens it.

Shutdown cancels dialogs and closes the agents before
other teardown. A quit has two parts, because the host has 5 s for its
end and one subagent that hangs must not keep the others at work:

1. **Stop all work at once.** `halt` in `koa/koa-agents.ts` stores the end
   of each run and sends the stop to each command and job of the tree,
   before any close waits. A command has 2 s between `SIGTERM` and
   `SIGKILL` (else 5 s), and the supervisor kills it also when koa has
   ended. No next open continues such a run.
2. **Close from the leaves to the root,** because the end of a subagent is
   stored in the session of its parent.

`stop_agent` does the same for its subagent and all below it, with the
5 s. It stores in the parent that this subagent has ended before a close
waits, so a koa that starts in that time does not open it again. The
subagents below it get their mark one after the other, each before its
own close. So when koa ends in the middle, some of them can stay not
ended in the session of the stopped one. They come back only when
somebody resumes that one. Each step of a close is bounded so a stuck extension
cannot keep koa alive. Each resource registers cleanup when created.
A page's quit and confirmed close do not stop koa from
their reply: the reply carries a token, and koa holds one pending
stop. The page reads the reply, then calls `leave` with the token,
which runs the stop; a call with another token does nothing, and
without one a timer of one second runs it. So koa stops only after
the page that asked has its reply, or when no page answers. The
runtime's call signal cannot show this: it ends when the reply's
bytes leave koa, not when the page has read them.
Signals to koa's own helper groups go through `signalChild` in
`koa/koa-child.ts`; the signals of commands and jobs belong to the
command supervisor.
In a page pane the end of stdin (the SDK's `end`) and for an attached
tree the end of its stub's connection show that the pane went away.
The tree's teardown removes the pane's variables and replaces
its record subtrees with empty ones, and the host continues. The
synchronous cleanup at a process exit is the init's `exit` hook.
Temporary images are removed on normal shutdown. Uploads are beside the
session file ("Images, attachments and previews").

### A session in another place

The work of a session continues by itself only in its place, because a
command that was meant for a runtime must never run on the host. The
document `koa.place` (`koa/koa-place.ts`) has the place: `host`, `routed`
(a koa on the host with `--runtime`) or `inside` (a koa in the runtime),
the name of the runtime and the directory. `routed` and `inside` are two
places also for one runtime, because their paths differ. The directory is
its real path, because ko starts a program again in that path.

A crash, `/reload`, `/restart` and a page that ko restores ("Startup and
the SDK boundary") open the session in the same place. Another place
comes from a start with another `--runtime` or without it, from a koa
that runs inside a runtime when the one before did not (or the reverse),
from a launch directory with `--session` or `--session-id`, from a switch
of session in a koa with another runtime, and from a spawn that resumes a
subagent in another runtime.

`settle` in `koa/koa-agents.ts` compares the places at each open of an
agent, before `resume()`, so before anything can start. A
session with no unfinished work stores the new place, with no notice.
Otherwise `interrupt()` of the session ends the stored work:

- Its first commit stores the new place and the wait (`koa.waiting`)
  together. So a koa that ends directly after it leaves nothing that the
  next one would continue.
- The run ends as aborted. The result of each cut tool says that the tool
  did not go on and that it may have run in part.
- koa stops the commands of the cut calls through their run directories,
  after the open and with a limit. A command that does not answer gives a
  second notice. Background jobs are not part of the turn: they go on,
  and koa attaches to them.
- **Nothing starts** until the user sends an input or an input with
  `wakes` comes. Messages and steers of agents and the cleanup steer
  of a user's archive have it ("The user's changes"). Reports, job
  output and ordinary notices do not: they wait in the queue, and the
  next run takes them. This includes the notice that the user stopped a job.
  The wait is stored, so a new process keeps it.
- **The user's old prompts stay in the queue also after that,** until the
  user takes them back or removes them: they were written for the old
  place. A move into the field would need a new field in the page's
  state, and the phone would refuse the feed. `koa.place` keeps their
  ids, because they are not work: a subagent that has only such prompts
  left has ended its work and can report.

The notice names both places. It comes again at each open until an input
wakes the session.

An old waiting user input without a send id has no row on the page:
for example, the task of a subagent or an unfiled `ko prompt`.
koa puts its text into the notice and withdraws it, so it cannot get
lost unseen. The ids in
`koa.place` say which inputs these are. So when koa ends before the
withdrawal, the next open tells and withdraws them, also after an input
woke the session, and a new prompt is never taken for an old one. For a
subagent the
parent gets the notice with this text as a system message, and it is not
among the subagents that "continue". Only the parent can decide if the
task is still right in the new place. The message to a parent is stored
before the input is withdrawn and has a stable id, so after an exit
between the two the parent still has it once. The notice of a root is
only on the page and is not stored: after a `/reload` its text is gone.

Two limits: when koa ends after the first commit and before it stopped the
old command, the next koa does not know that command, and it runs to its
end. A session with no stored place counts as one from an unknown place,
so its unfinished work stops once. `/reload` and `/restart` are the
exception, because they do not change the place.

## Page and transport

### The webview SDK

`webview/index.ts` defines `@kido/webview`. It has no package
runtime dependencies and is shipped with ko and with koa. It is not
published to npm. A page program gives `webview(server)` an ordinary
`node:http` server, not a special handler. The SDK owns listening and
closing. It listens on a private Unix socket before it starts the
bridge, so the app cannot load a document before its server is ready.
HTTP stacks and WebSocket upgrades can use this same server.

The option `env` gives the environment of the SDK's `ko` commands,
with the process's as default. A third target, `Remote`,
lets another process run the bridge: the SDK gives it the private
socket after it listens, takes the status lines from it, and its
`onEnd` is the lifetime; show and hide go to it, with no TTY check.
`ko:app`'s host uses it for an attached tree (design-node-app.md,
"The shared host").

For the pane target, ko determines pane identity. The SDK does not
infer it from environment variables. A missing ko executable or the
bridge's no-identity exit returns no view. Support reports come from
the bridge, and an unexpected bridge exit starts a reconnect.


The bridge's first line is the pane's surface, which the view exposes
as `view.surface` (design-webview.md, "Page panes"). In a page pane
show and hide do nothing, and the SDK reads stdin, the pane's
lifetime pipe, to its end: it reports the end as the `end` event and
does nothing more, so the program runs its own shutdown. Two helpers
call `ko api` and change no wire type. `view.status` sets the whole
root record through the status route. A `close` listener opens the
pane's message stream and takes the root close: the SDK acks a
user's `close` of the empty record, then emits `close`, and refuses
every other message. A program registers `close` before the status
call that sets `closeable: true`, so no close arrives without a
listener. The helper owns the pane's one inbox, so a program with
its own message stream, such as koa, does not use it.

Show and hide calls run in order. Pane show needs a TTY on stdout,
because `ko webview enter` writes the escape there. The SDK's shown
state records its own last action, not the app's current display.
Close cancels listeners and queued work and removes the private
socket directory. Close without leave supports process replacement.
The deadlines and child escalation are defined in `webview/index.ts`.

The browser target forwards a loopback listener to that same socket
and needs no ko. It validates Host and Origin on each request and
WebSocket upgrade, not only at connection creation. A foreign Host
is refused, as is a foreign or null Origin. An absent Origin is
allowed: local processes may call the routes. Host-owned request
headers are removed before forwarding. This is not authentication
against a local process.

Browser show opens a URL with an absolute path. Repeating the current
path does nothing; hide cannot close a browser tab. Close allows
responses in progress to finish within its bound before it destroys
remaining connections. Browser mode supplies neither Kido's sandbox
nor its page bridge.

### The component library

`webview/ui/` is the one React component library of the webview
pages: koa's page and kodiff's page now, konfigure later. The designer owns
its look and its list of components
(`app/design/webview-ui/NOTES.md`); `webview/ui/catalogue.html`
shows each component in each state (`make -C webview/ui serve`).
React and react-dom are its only runtime dependencies, pinned to
one exact version in its lockfile.

Each program bundles the files that it imports with its own esbuild,
with one React copy (the library's), so no installed program needs
the library or React in a `node_modules`, and ko and koa ship no
copy of the library.
The rules keep it small and safe beside other renderers, because
kodiff's bundle has a size cap and also holds Preact (inside
`@pierre/trees`):

- One value export for each file and no index file, so a page takes
  only what it imports. A component does not import its CSS; the
  page's stylesheet imports `tokens.css` and the sheet of each
  component that it uses.
- No component names the global `document` or `window`, sets a
  global, or adds a listener outside its own nodes except in an
  effect, to its `ownerDocument`, removed in the cleanup.
- Every size is a token of `tokens.css`, scaled by the terminal
  font (one design px is the font size / 13, rounded to whole
  pixels). A size that JS needs is read from the computed style of
  the component's own nodes. Text widths are content and keep their
  fractions; written positions are whole pixels.
- A state (hover, focus, marked, open) changes no box. Colours come
  only from the `--ko-*` properties of `webview/theme.css`.

The library's node tests check the markup, the import isolation of
each file and the source rules over every file. koa's visual fixture
`Catalogue` checks the boxes in each state, the scale at two font
sizes, the narrow limit and the listeners in WebKit.
`koa/koa-build.test.ts` measures the bytes that the library and React
add to koa's `page.js`; the cap in the test is the decision of the
unit that adds them.

A page can take a component's look without its React code: kodiff's
diff library makes and removes its own elements, so kodiff builds
those as DOM with the component's class names and imports its sheet
(design-kodiff.md, "The libraries"). Such a page keeps a check
that renders the component in React with the same properties and
compares the markup, so the two cannot drift. A component's
property that only one page needs (`LineField`'s `rest: 'none'` for
kodiff's filter, the `Popup`'s `opener` and `align`) is still the library's: the
designer adds it to the catalogue with its states.

### Painting

These rules apply to every webview page: koa's page, kodiff and the
pages that follow. The user sees each painted frame, so a state that
exists only between two steps of one change is a visible defect: a
blink, a jump or a flash of old content.

- **One change, one frame.** A change paints in the frame where it
  starts, complete. Its DOM change, its measurement, its scroll
  write and its position update happen in the same task, before the
  browser paints. An `await`, a promise callback, a timer, a later
  `requestAnimationFrame` or a `ResizeObserver` callback lets the
  browser paint between two steps; none of them stands between the
  insert of an element and the write that places it.
- **Ready before shown.** An element appears only when its size,
  position and content are final. A page that waits for data (a
  history page, a restored selection, a font) keeps the previous
  presentation until the data is there, then swaps in one frame.
- **Reserve, do not correct.** A box whose size arrives later (an
  image, a lazy block) reserves its size before it is inserted. A
  control that appears or goes in the flow (a button, a title, a
  spacer) is set for the destination state before the page measures,
  not after.
- **No shifts.** Nothing that the user reads moves up or down
  because something else appears, changes or goes. Transient
  elements (docks, status lines, "↓ Latest") cover the content and
  do not push it. The user's own act (unfold, resize, a send) may
  move content.
- **No stale fades.** A transition never shows an old state: a
  control that is no longer valid goes in the same frame, not by a
  fade.

A test of such a change records every painted frame (a
`requestAnimationFrame` loop that logs the positions from the
change on) and fails if any frame shows an intermediate state. A
test that checks only the final state does not find these defects.
koa's frame checks run in WebKit in `koa/visual/driver.ts`: a send
(idle and while working) and its slide, a switch to a shorter view, a restored
selection and anchor, "Load earlier", a wide title, an inline reply
that changes height, a font change, a job view, Latest, and the load
of a run's details from the click to the open, a failure and a
retry, in a short and a scrolled chat. In koa,
the transcript stays hidden while a restored anchor is
not ready, the old typography stays until the new font is ready, and
a row's size change is measured and placed before the paint.

### Surfaces

koa reads `view.surface` and runs on either. In a page pane (New
Agent, a top-level spawn, a routed koa, a koa inside a runtime) the
page shows from birth: koa never shows or hides.
In a terminal pane (a typed `koa`, `--ko-browser` in a pane) koa shows
on support. Without support both print
a notice and keep serving. The surface decides only these edges:

- Root status and title: in a page pane, the status route
  (`view.status`), whose root record carries the title and the
  unread total ("Status records and signals"); in a terminal
  pane, OSC 7501 and OSC 0. A route root names an agent only in a
  page pane. Each status call replaces the whole root record, so koa
  keeps the latest state, message, question and title and publishes
  them together, coalesced to the newest while one call is in
  flight. The root is `closeable` only after the inbox is open. A
  page pane's root is not cleared at exit: the pane goes with koa.
- The root close ("The root close" below) exists only in a page
  pane.
- The crash's close policy ("Reload, restart and failure").
- Resume: in a page pane ko restarts koa from its creation command
  and its location ("Views"). In a terminal pane with
  `OSC7577_TOKEN`, koa reports itself with OSC 7577 (docs/protocol.md)
  on stdout: `koa` and its restart arguments on the root session's
  file, with its directory, when the root first has a session file
  and on each change of that file. A user quit (`/quit`, or `SIGINT`
  to the process) writes `clear`; `SIGTERM`, `SIGHUP`, the end of the
  view and `/restart` do not, so the pane comes back with koa. The
  page's Control-C key is not a quit: the page takes it to stop the
  running command or turn. A report
  that the grammar would refuse (too many arguments, a control
  character, too long) is not sent.

koa removes `OSC7577_TOKEN` from its environment at the start of
its init, before it loads the SDK or starts a child, and keeps the
token only for its reports. So no job, tool, user shell command or
helper of koa sees it, and no child can report for koa's pane. Only
koa's own restart answer gives it back. The agent extension does not
remove it: in plain pi, which does not
report, a child that reports speaks for the pane.

### One document, one process

`koapp build` makes koa's page one document with its script and
styles inline, so a remote page load pays no round trip for each
asset, and the runtime serves it (design-node-app.md, "The
build"). koa reads the shell-completion script at startup.

The document is static, so a fact of the process reaches the page
on the feed: the first record of every `events` stream is `hello`,
with the pane's upload id, the hash of koa's wire schema and, under
`--metrics`, the measure. The schema is `koa/openapi.json`, which
`koapp schema` writes from koa's types (design-node-app.md, "The
schema") and koa's lint compares; the hash is its `info.version`.
A client that was built from another schema refuses the feed; the
page is of the host's own build and ignores it. The page document
carries the same hash as `__APP_SCHEMA__` (design-node-app.md,
"The build"), so a client sees the mismatch before it connects,
also for a koa whose feed it cannot open. The `process` field of
`hello` keeps the same id across both `/reload` and `/restart`. A later
`hello` with a different id reloads the page. The build identity of
the runtime ties a page to one build: a call or stream of another
build gets `reload`. Both are reload boundaries, not support for old
record formats.

**Sharing a host in a ko session.** A koa process has a fixed cost of
about 175 MiB before its own data (pi's SDK, the extensions and V8's
young generation), and a further idle agent in the same process
costs less than 1 MiB. So by default the koa panes of a ko session share one
host, and a pane's program is a stub of about 2.4 MiB. Measured
with 7 idle panes in one session (physical footprint): 197 MiB
shared against 2358 MiB with one process for each pane. The heap of
a busy tree and the `claude` children of pi-claude-bridge stay. The
host's scope is the ko session, not the server, so a fault ends the
agents of one session only. A typed `koa` attaches too. A loop
delay budget for 7 working trees is in dev-koa.md, "Measurement".
Rejected: `--max-semi-space-size` (66 MiB for each process, more
scavenges); a startup snapshot (the restored heap is private to
each process); worker threads (each isolate evaluates pi again,
about 5%); a containment of each tree.

`koa/koa` runs koa from a checkout through `koapp run`; under
`--ko-watch` a page edit reaches the running koa at once, and
`/restart` runs `koapp run` again (docs/dev-koa.md, "Build, install
and run").

### Requests and delivery

koa uses the calls and one stream of `ko:app`, not a WebSocket
(design-node-app.md, "The wire"). The feed is `events` of
`koa/koa-events.ts`. The page's requests are the server functions of
`koa/koa-api.ts`, one line for each, which names its scope (root,
agent or job) and its access; `koa/koa-program.ts` binds them to the
program in `koa/koa-main.ts`, which resolves the view, refuses an agent
action on a job view and applies the access before the body runs.
Each function takes the call's signal, and the page joins its own
with a deadline of 30 s. A refusal that the page reads is an
`RpcError` whose data is a `Refusal` (`koa/koa-records.ts`); any
other failure is only its message. The types guarantee a request's
shape, so koa checks only values: ids, ranges, limits and the
session and state rules. A server module imports no pi type and no
type that names one (`ResolvedView` stays in `koa/koa-agents.ts`): `koapp
check` follows the type imports of a server module into the page's
check. An upload is `attach`, whose file is an `Upload` of the
runtime, and the file reads are the byte calls of `koa/koa-files.ts`
("Images, attachments and previews"); `koa/koa-calls.ts` holds the
records of both modules. The records are in
`koa/koa-records.ts`. Page records do
not import pi types: pi's declarations would introduce Node globals
into the DOM-only type check. Compile-time checks at the host boundary
compare the shared pi value sets and statistics.

POST bodies must have the required non-simple content type. This
rejects cross-origin form submissions even if a browser omits Origin.
Bodies are strings or bytes. WebKit does not give the scheme handler
a Blob or FormData body. The app's tests pin that external constraint.
The bridge requests identity encoding; compressed responses are not
supported by the native scheme path.

Use EventSource for an open-ended response. WebKit bug 322545 can
hold bytes received while a fetch-body reader is busy until another
chunk or EOF. A quiet stream can therefore hide its tail. EventSource
uses a different loader. `WebviewPaneTests` pins the fault; finite
fetch responses are not affected. The transport must not work around
it with invented keepalive data in a model answer.

A request that acts on a session carries its session identity. koa
checks it after reading the body and again at asynchronous ownership
boundaries. A switch must not send an old prompt to the new session.
Uploads belong to the pane's shared attachment store; sending a prompt
is the session gate for them.

### Views

Each agent has a feed, and each running job that a client shows has
one. A view is the root, an agent or a job. The selection is client
state (the user's decision): koa holds no selection and no map from
a connection to one, so a view change on one device does not move
another. Every request and every event stream names its view with
`view`, in the query of a GET and the body of a POST; no `view` is
the root. `Tree.resolveView` in `koa/koa-agents.ts` resolves a view
id or a live status record id; a topic's record is not a view. The
host has no route that changes a view. The page switches by opening
streams (below); sidebar record actions (a pick of Kido.app),
page links and the view bar use that switch. The root's topic (the
Inbox or one topic) is client state too: the root state names none.
In the page, `koa/page/topics.ts` owns it, and a topic switch is one
frame with no request. The page maps a topic's record to its topic
through the `record` of its topic rows. An archived topic is
selectable, and a merged topic resolves to its target. A saved or
URL selection of the page applies at the session's first ready root
state, with no request. The view bar is the
library's path row (`koa/page/path.tsx`): when the names do not fit,
the middle ancestors go into one "…" whose popup lists them; a
change of the row's layout closes that popup, and Escape gives the
focus back to the "…". When a subagent or job ends, every stream of
its view gets a gone-view record that names the root and ends; the
host moves no one, and the client returns to the root. A stream that
opens for a view that is gone gets the same record in a 200 event
stream, and ends, as a page of another build gets its reload; the
other requests get 404 with the gone-view body. So the page has one
path for an ended view and does not retry it. A stream sends state
before transcript data, since links and image requests need the new
identity. A switch does not rebuild an agent's feed, interrupt its
work or cancel the external editor.

A map in the host from a connection to its selection was rejected.
The client must hold its selection anyway, to restore it after a
reconnect or a reload, so the host's copy would be a second store;
one state record serves every subscriber of a feed and would need a
part for each subscriber; and each request would need a connection
identity, which the view name already is. What stays one for the
pane is what belongs to the session or to an agent, not to a
viewer: the feeds and their epochs, the topics, the read state
("Unread"), the queue, the turn, the status records, the one
external editor and the close dialog. A dialog belongs to its agent:
every client that shows the agent sees it and can answer, and the
first answer removes it for all; a client that shows another view
sees the agent's `blocked` record. The location that ko keeps is
one for the pane and is read only at a restore, so the client that
reported last decides it.

The composer, abort, queue, dialogs, pickers, user shell commands and
session-local commands act on the agent that the request names. The
page binds each request to the view and the session of the state
that it shows when it sends (`sessionOf` in `koa/koa-records.ts`), so a
later switch does not redirect it. The topic widget uses the root's
view and session even when the page shows a child. Process and root
session commands remain root-only. A job view refuses agent actions;
no key in it aborts the job owner's turn.

The page prevents every plain Control-C keydown, so in Kido.app the
key never reaches koa as an interrupt (koa quits on SIGINT).
Control-C is the one stop key: a running `!` command first, then
the turn, each only in the chat that shows it ("Topics", "The
page"). Escape never stops work and never clears a draft, in any
state (user decision). When nothing runs, Control-C does nothing.

The page keeps drafts by target and scroll positions by view, and
in the root view by selection ("Topics"), with session
identity for a saved scroll position. A switch cancels uploads and
pending completion/history requests and closes transient UI. Returning
to a reader position loads older content until its anchor is present;
a missing anchor opens at the end. Selection is not persistent
session state.

**Drafts live in the session** (user decision), so unsent text and
chosen files are there again when the session opens again: after
Control-D, `/quit`, a closed pane or a crash. The document `koa.drafts`
(`koa/koa-drafts.ts`) is in the file of the agent whose view has the
draft. Its keys are a topic id, `new` and `agent`. A draft has the text,
the selection, the files, the id of a send without an answer, and the
target of an open external editor. A save writes a full copy, and
durable keeps no old one, so 1,000 saves do not grow the file. The
drafts of other people are in a document of their own ("Who wrote a
message"). A draft
is no entry: the model, the transcript, the index, the unread state and
the topic order do not see it. A fork and an import start with none. A
session that holds only a draft counts as used, so the session list
shows it.

The page (`koa/page/drafts.ts`) reads the drafts when it opens a view of
a session that is `ready`, and again after each reconnect. It saves
300 ms after a change and at least each second, at once after a change
of the files, and before Control-D (`beforeStop` of `ko:app`), `/quit`,
`/new`, `/resume`, `/reload` and `/restart`. The commit that stores a
prompt also removes its draft, if the stored draft is the one that the
prompt names. So after a crash a prompt is in the queue or in the field,
and not in both. Text that the user typed after Enter stays.

`localStorage` (`koa.drafts.<session id>`) is only the page's outbox: it
holds what koa has not confirmed, and koa's answer removes it. It covers
a move to a new host, a lost link and a view that Kido.app drops. It is
no second source: with an empty outbox the page knows only koa's drafts.

A save has an identity, the id of the page and the page's own count.
Each edit names the save that it started from. When another page saved
the draft in between, koa does not overwrite it and returns it
(`others`). The page then joins the two texts, with a blank line between
them, and saves again. When one text begins with the other, the longer
one stays. A page whose answer was lost knows its own save by the
identity, also after a load of the document, and then its text counts.
There is no live push between two pages.

The files of a draft stay in the directory of the uploads beside the
root's session file, also for a subagent's draft. `/new` with files
moves them to the directory of the new session. At its end koa deletes
the uploads that no draft and no prompt names. A file that is gone
leaves its draft with a notice.

Limits: a crash or a closed pane can lose the last 300 ms of typing, or
1 s when the user types without a pause. After "!" and "/" commands the
page's next save removes the text, so a crash in that time can show it
in the field again; it does not run again. An end of koa before the
session is ready leaves the text only in the outbox. A draft over the
request limit of 1 MiB stays in the outbox. The user's end of koa ends
the subagents, so a draft for one of them has no view until something
starts it again. When two pages write one draft at the same time, or
merge its topic in that moment, a joined draft can hold a text twice; no
text is lost. Before an end the page waits 0.6 s for the answer to an
open send. When none comes, text typed after that Enter is stored in one
draft with the sent text, and koa cannot know that a part of it was
sent.

The page holds the root's stream for the life of the document and,
while it shows a subagent or a job, one stream of that view (`Stream`
in `koa/page/page.ts`). Each stream reconnects on its own, with its
own backoff and cursor: an agent stream with its epoch and the
feed's version, answered by a `resume` record at an equal version
or else by a reset; a job stream with its epoch and byte offset; a
stream that has installed nothing opens cold. A failure of one
stream does not close the other. `pagehide` closes both, and a
persisted `pageshow` opens both again.

A switch of view or session shows once. It is prepared as data and
committed in one frame (`prepareSwitch` and `commitSwitch` in
`koa/page/page.ts`). The old view stays as it is, with its
transcript `inert`; the new stream's state, its reset and the
records after it collect in the pending switch, which no DOM reads;
the root's records keep their own path while a child's switch is
pending. A gone-view record of the pending child drops the switch
and closes only that stream. The page loads
the older pages that the destination's saved anchor needs into the
pending reset. When the reset has arrived, the session's life is not
`switching`, and the anchor is loaded or its load failed, the page
applies the state, installs the reset and its records and runs one
frame, which mounts and measures the rows in the view and places
them before paint. So the user never sees old rows with new chrome,
estimated row heights or an interim position. A second switch
replaces the pending one, and so do a state that changes the
root's topic listing or its merges and a topic pick while the
root's switch is pending, because the prepared history coverage
depends on them. A history failure ends the preparation as
an anchor that is not loaded, so a switch never stays pending.

A return to the root view does not rebuild the root (the user's
decision: the built indices stay) and makes no request. While a
child's or a job's view shows, the root's stream keeps the root's
data live (the root of `koa/page/transcript/engine.ts`): its store,
its read ledger and its history coverage take every record, and only
its presentation is parked: the measured heights, the folds and the
mounted rows with their context. A hidden reset or a session change
of the root drops that presentation. A return closes the child's
stream, rebinds the root's data and presentation and runs one frame;
a topic pick from a child's view applies its topic in that frame.
`pagehide` during a switch saves the memory of the view that still
shows. A selection switch resets no feed: it is one frame.

A reload of the same document entry keeps this memory: the saved
positions with the current reader anchor and each session's
selection.
The page writes
them to `history.state` on `pagehide`, so a `reload` record and the app's Reload Page keep them,
and reads them once at start. `history.state` needs no storage
permission or origin and ends with its entry. A following view saves
its following intent, not an anchor. Restoration is the `restoring` path of a switch, so a
position of another session is not used. Transcript folds do not survive
a reload. Attachments, pickers
and dialogs do not survive. A process replacement loads a new entry,
so the memory is gone.

The location is the part of that memory that a restore keeps
(design-webview.md, "Page panes"). In the root view the page
puts the root session's file, the selection (`topic=all` or
`topic=` and the topic's id) and its position (the following intent or a message anchor) into the query
of its URL with `replaceState`, and keeps `history.state` as it is.
It writes on a session change, a selection switch and a reader position
that has settled: no load request is open and the placement is
done, so an interim position never reaches the location. A
subagent or job view does not change these parts. Kido.app reports the
location to ko, which keeps it in the pane's surface and in the
saved session. A document with no `history.state` (a restore or a
`/restart`) takes its selection and position from the query, only
for the session that the query names; a document with
`history.state` uses its memory, so a reload of the same entry is
unchanged. A query anchor that is not loaded loads as a saved
position does. The drafts and the positions of the other topics and
sessions are not in the location (user decision): it is too small
for them, and it is not private enough for a draft. The drafts come
from the session ("Drafts live in the session"). A restore loses the
positions; koa keeps no file of its own for them.

In a subagent's or a job's view the location also has `view=` with
the view's id, the name that koa's requests use, and it keeps the
root's session, selection and position. A change of `topic=` or
`view=` writes the location at once, before the page's `ko.select`
("Kido.app and browser embedding"), because the voice sends the spoken
words to the location; a write that keeps both (a settled position)
waits 500 ms, so a fast series of positions writes once. Nothing is
written while a restore or a pick is pending, including the root's
view of a child restore. A restore reads `view=` once: when the first
ready root state lists that subagent or job among its children, the
page opens its view, with the root's saved topic kept for the return;
else it shows the root. The location is the one source of the view to
restore; `history.state` does not hold it. Kido.app reads no parameter
of it.

Agent feeds live with their agents. A job feed lives while a stream
subscribes it; several clients share one feed and its epoch, and the
feed closes with its last stream, so the next stream gets a new
epoch.

The external draft editor is one for the pane (the float is one
pane). Its owner is the agent that `editorOpen` names, and the
owner's state carries `edit`. The request carries the page's
`opener` token, and the result carries it back
(`state.editor.opener`, "Completion and editors").

### Transcript model

`koa/koa-transcript.ts` shows the whole conversation, not only the
model's current context. A compaction keeps the earlier turns visible
and adds a summary at its place. A message that is shown live and the
same message after a load go through the same conversion
(`koa/koa-item.ts`), so a load shows what was there.

**The rows come from the index** ("The index"), and the bodies from the
entries when a reader needs them. At the load of a session the feed
reads one row for each item: its kind, time, topic and what its filing
needs, but not its text. That is enough for the history index, the
topics, the unread counts and the bounds of each window. The bodies of
the first window and of the open turn follow. So the start of a large
session does not depend on the size of its texts.

- A body that is stored, final and outside the window can leave the
  memory again (`trim`). An item with no row, such as a notice, lives
  only in memory and keeps its body.
- A computation that needs a body which is not there runs again after
  the body is loaded (`whole`). It changes nothing before all bodies are
  there, so a load in the middle leaves no half-changed state.

**A load happens once for each session** (user decision), and after it
the view applies only changes. `koa/koa-view.ts` gets two streams of one
commit: the changed rows of the index and the events of the session. It
keeps the rows until the `entry` event of the same entry comes and then
applies both, so the topics, the read state and the transcript never
show different commits. During the load it holds both streams and
applies what is newer than the loaded rows. Only a new session and a
new build of the index load again, with a new epoch. A load keeps the
items that are only in memory: notices, and an answer that still
streams.

The rows need only the file, not the session. `show(store)` loads them
and gives the page its one reset. `attach(session)` of the same store
then adds the events of the session and applies the entries that were
stored between the two, with no second reset. An `attach` with no
`show` before it does both steps.

What the page keeps when the session goes:

- **A switch:** the rows, the topics and the unread counts of the old
  session, until the rows of the next one are there. When the switch
  fails before that, they go, because the failed view does not belong
  to the old session.
- **A session that does not open** after its rows were shown: these
  rows stay, so the user can still read them. A request for older rows
  is then an error.
- **An end after which the work continues** ("Reload, restart and
  failure"): everything. The state with the life `reloading` is the
  last record that a connected page gets, so the close of the tree
  cannot clear the page. The next process sends the rest.

An answer streams from the events and gets its row at its `entry`
event, which names the same message object. A user's message, a custom
message and a `!` command show only from their entry. The sidebar line
is the last qualifying text block of the newest item. The usage of the
context comes from durable, and the state is published only when it
changed.

In a root session a text block of the model's message is an `output`
block, a step, and a `post_message` call adds a post item after the
model's item ("Topics", "The agent's posts").

Tool results belong to their call blocks. Partial messages are held
until a flush; only the newest is converted. An assistant item becomes
final when its message has ended and every call has a result or will
not run. Tool and thinking times come from live events; replay cannot
invent thinking durations that no entry has.

The module caps large arguments, results and agent text and reports
truncation. It keeps the facts of all items in memory. The bodies, the
wire windows and the mounted DOM are bounded.

#### Compact work

The feed does not send the bodies of final work. A folded run shows
only how long it worked, so its steps (tool names, arguments, results,
thinking, output, reports and job facts) stay on the host until the
reader opens the run. `koa/koa-records.ts` defines the two kinds of
the transcript's item: a full item and a `work` item. An entry that no
chat shows, such as a compaction summary, keeps its place as an
`unshown` item with no text.
Items are internal to the host: the stage turns them into rows
("The row feed"), and no client reads an item.

A `work` item replaces one maximal stretch of final items that have
the same filing and display behaviour, from `seq` to `through`,
inclusive, in the original seqs. It is not a filing `Segment` and
not a displayed run: a run holds an ordered list of these stretches
and the notices between them. A stretch ends at every cut that the
projection can make: a user message, a post, a `!` command, a command's
answer, a notice, a failure, an unshown item, metadata, a terminal assistant, an error, prose of a
subagent and a change of the filing owner. An `input` (a message or steer) and a `report`
are singletons, because their topic decides where they show. A
subagent message with prose and steps is one `mixed` item whose parts
keep their original block indices. The item carries a `Summary`: the
span in milliseconds before the page applies the closing edge, and
whether it failed or aborted. It has no count, no names and no steps.
`posts` is one entry for each distinct target of the successful
`post_message` calls in the stretch, because those calls show as
steps only in the chats that do not show the post. `id` is the
ordinal of the stretch's first source message in the session
(non-post assistant, agent and job messages), which the page uses
with the session and view as the logical identity of a run; it is
never a cache key across epochs.

While a turn runs, the feed sends its open work full: the
working chip's steps and `openWork` read the full sources. A stretch seals
when its close is definitive and every member is final; a late
result of a parallel call joins its old owner. The seal is one
`item` record at the first seq with a revision above every earlier
publication there, and it removes the full items of the range. A
correction of any member (a result, a `retopic`) publishes the owner
again with a higher revision, never an inner item or a patch. A
settle seals the remaining final work even when nothing else
changed. A reset and a history page use the same split. A history
page cut inside a stretch moves the cut to the stretch's first seq,
so no answer holds a part of a stretch.

The page reads the details with the call `runs` of koa (not of ko),
on the same session and view gates as the other koa calls. A request
names the epoch and a list of refs (`seq`, `revision`, and the
`part` of a mixed item); the host resolves each against its
published heads and refuses a malformed, duplicate, overlapping,
out-of-range or wrong-part ref (400), a stale epoch, revision,
session or view kind (409) and a gone named view (404). The ref is
an address, never an end that the caller chooses. One request
loads a whole run; there is no paging of steps and no new cap. The
same route counts find matches (`find`) and exports plain text for
Select All and quote (`copy`), so the host never ships all bodies
for a miss.

`details` answers with ready steps (`Step` in `koa/koa-records.ts`),
not items: the host makes them with the same function that the page
uses for its unsealed work (`koa/steps.ts`), so the page renders a
loaded run and a live run from one shape. For a request in a topic the host first hides that
topic's own posts (`shownInTopic`), as the page did; the Inbox and a
child view hide nothing. Each fact that styles a step is a typed
field (its kind, label kind, level, failed, aborted, live), never a
class name, because the phone draws its own look. The facts that
follow the state and not the item stay with the client: a post's
topic name and colour, the displayed cwd of a bash step, the agent
mention and the job's open link. The page keeps the answers by ref;
only a range whose posts a topic can hide is kept for each topic.

A root transcript also keeps a history index for its epoch
(`koa/koa-history.ts`, on the weighted ordered tree of
`koa/seq-index.ts`), so that a history window does not project the
whole session again. The index holds only facts and links by seq: the
filing role of each item, its resolved topic, its segment, and
ordered postings for all topics, the session-wide rows and the own
rows and replies of each topic, weighted by counted messages. It holds
no payload, text or page; the items stay the one store of the
records. A window finds its cut by a rank search over those
postings, so its cost depends on the rows and bytes that it returns,
not on the length of the session. A subagent's transcript has no
index and keeps the contiguous walk.

The index changes before a reader can see the change. The flush
updates the facts of each new and dirty seq, and refiles work only when a
structural fact (role, cut, topic edge or terminal flag) changed: from
the input before the change to the input after it, never the whole
session for a suffix of text. The topics report their accepted changes
(a listing, an archive, a merge) through one
synchronous listener; a rename or alias changes no postings. A
load builds the history index in bulk from the rows of the session.
The history index is in memory and only for the feed. It is not the
session's index in the file ("The index"). The
index also keeps each topic's activity maxima, so a clean flush does
no scan. The projection (groups, breaks, runs and open work) is not
indexed: the stage computes it with the batch functions of
`koa/runs.ts` and takes its filing from the index. A test keeps the
previous batch window as a reference and compares the two over
fixtures and random edit sequences.
Image bytes are stored separately. Constants and the item vocabulary
belong to the source, not a second table here.

The answers of commands and the failures of runs have no entry, so they
live only in memory. A new load of the same session keeps them, but
places them after the stored items, so a failure then stands apart from
the run that it ended; another session drops them. A compaction has no row: the working chip shows it
while it runs, and its result is a session notice.

A run that fails has the status `error`, and one `failure` item gives
the reason, in the topic of the newest input. An answer that stops at
the output limit gives one too. There is no failure when the errored
answer after that input shows the reason already. A compaction that
ends a run gives the failure in the topic and a session notice; a
manual one that fails gives only the notice. The view reads
the answer from the rows and not from the events, because a run can
end while its session opens, and then only the end of the run arrives.
When the run worked before it failed, the reason is a step of that run.
A folded run then shows only that it failed.

Each load makes a new epoch. Within an epoch, every published
change of an item increments its revision; the stage reads the
revisions to keep an encoded row while its sources hold.

A connection, as a view switch, gets the state before the reset, so
the page knows the view before its snapshot. A restore waits for the
snapshot that follows its switch, except at the start of a page: a
snapshot that arrives before the first state can only be of that
state's view.

#### The row feed

The host composes the rows; the page and the phone only show them
(user decision: one composition, and the page's behaviour is the
reference). The host owns which rows exist, in which order and with
which content: filing, the topic selection, `shownInTopic`, the run
breaks and merges, the run's time, notice visibility, the open work,
the `!` cards, the waiting rows, the step and notice texts, the
Inbox's candidates, the window and the history pages. A client owns
how a row looks and where the view stands: Markdown, measurement,
the layout table and scroll, folds and "show more" by key, the
selection, the local row of a send, the "new messages" line and the
read ledger, the Inbox's order, titles and reply fields, the mark,
find over the shown rows, copy, and the job view.

The stage (`koa/row-stage.ts`) stands behind the transcript. It
takes the transcript's internal item records and the state's facts
(topics, merges, the first topic, the turn, the queue, the `!`
commands) and makes the row records, with the store
(`koa/row-store.ts`), the projection (`project` in `koa/rows.ts`),
the filing of `koa/runs.ts` and the encoder of `koa/row-wire.ts`.
The wire types are in `koa/koa-records.ts`; the page's reducer of
the feed is `koa/row-client.ts`. The page's bundle holds no
projection: it imports from those host modules only the key and
fold helpers that `koa/row-wire.ts` exports, and types.

The row feed is one stream for each view, `feed` of
`koa/koa-events.ts`. A child's feed has one list. The root's feed
has one list for each topic that has a row in the window, and the
Inbox's threads: one stream for each shown topic was rejected (user
decision), because a selection switch must cost no request and a
send from the Inbox must land in its topic in the frame after the
Enter. A job's view has its own stream, `events`, with its job
records and its byte cursor.

A row is a tagged union on `kind`, with a `key` and a `seq`. The
`seq` is the row's place, the seq of the source at which it stands,
and never decreases in a list, so it orders the rows and addresses
ranges. Keys name the source (`u`, `s`, `t`, `r`, `n`, `b`, `c` with
the seq, block or send id), so a measured height, a fold and an
anchor survive every record and a reset of the same epoch. Each row
carries its content, so no client reads an item. A run's part is a
`Ref` whose details load later, or a ready `Step` when it is not
final: a final item that is never sealed would else repeat its whole
text in every topic that shows it. A merged run whose last run is a turn's tail carries
`split`, the two rows that stand in its place when the "new
messages" line is at that post: the client chooses and computes
nothing. A row has no revision: a stream is ordered, so a client has
no gap case and compares a range by key and value.

The records beside `hello`, `state`, `unread`, `flush`, `reload`
and `view_gone`: a `reset` with the epoch, `version`, `through`, the
lists, the threads and the work; `rows`, a list of changes, each a
range `[from, to)` of a scope's row seqs and the rows that now stand
there, which the client replaces, and the scopes whose history
changed; `text`, a suffix of a streaming block, the one patch;
`threads`; `work`, the next work's topic and the ready steps of the
open work, for the working chip; and `resume`. `version` counts the
records of a view's feed in one epoch, and `through` is the highest
item seq that a record reflects. A reconnect sends the epoch and its
version; the host continues at an equal version and else sends a
reset. A reset of the same epoch keeps heights, folds and anchors by
key; a reset is always written whole, and the 1 MiB cap of
`koa/koa-feed.ts` counts only the live records queued after it.

The `rows` call pages history: a scope and `before`, tagged `page`,
or `top` for a stale scope. Its cut is the hundredth counted message
of the scope. No cut is clean for every row (a run at the bottom of
a client's list can merge with the page below it), so the host
projects the scope twice under one upper bound, with the client's
coverage and with the new one, and answers with the difference: the
older rows and the restated rows above them up to where both agree;
when they do not agree under the bound, the bound grows. The client
installs the answer with no projection of its own. A page takes its
filing from the index, and a run's time reads every input of the
projected range as context, so a page's answer and the feed agree.
The feed owns a scope's rows only from its first cut row in the
window; history owns the rows under it. A quiet topic whose last
run takes a wide item at the tail is named stale, with no
projection, and only a client that shows or holds the run asks for
the top. A `rows` record names each scope whose history changed:
gone (a merge), reopened (the client drops its rows under the given
start and loads them again: the target of a move or a merge, and a
late record under the floor), stale, or the feed's own start moved.
While a request is pending, the client holds the changes of that
scope that lie under its history and applies, after the page, those
with a higher version.

A window, and each older page, holds the newest rows back to and
including the hundredth counted message. A user message and an
assistant message with visible text count; tool steps, agent and job
items, notices and metadata records do not, so a tool-heavy turn
does not fill a page by itself. A page has no byte limit: the
per-field cuts of tool arguments and results bound its rows. The
page asks for older history when its top comes into view; after the
first page and each older page it asks again while its top is still
in view, so a window that the rows do not fill fills itself, and a
failed page stops this until the next scroll. A slow page whose
output queue exceeds the feed cap is disconnected and reconnects; it
does not block other pages.

Each list names its live row, the first row that holds a moving
item; for the zone that history owns the feed sends the moving
seqs, and the client finds the row that holds one.

The Inbox's threads come from the host: each thread holds its
topic's last delivered user message, its last post, each post later
than the host's read time of the topic, and its waiting prompts. The
client shows the posts that its ledger calls unread, or with none
the last post when it stands after the user message, because its
pending read report must apply before the host's answer.

The place of a send belongs to one client, with no help from the
host (user decision). The client holds the local row and the keys of
the rows that it had at the submit; the local row stands after
those, and a row with a new key goes under it. When the send's own
row arrives, the local row goes. A delivered send also keeps above
it the run that stands directly before its row in the host's order,
when the page has not shown that run under the send: the send's
delivery cut that work, which was open at the submit and had no row,
so under the send it would stand beside the next turn's run as a
second "Worked for". A run that the page already showed under the
send stays there, so no shown row moves. Another client and a reload show
the session's order. One difference to an exact place was accepted
(user decision): while a send waits, sealed work that joins a run
row that the client already had grows that row above the local row.

The stage's cost does not grow with the session. It holds the items
of the tail window only and installs a new window when the tail is
twice as long. A suffix makes one `text` record with no projection.
A flush that touches only open work projects nothing; otherwise the
stage projects only the scopes whose membership changed, each from
its last message row below the change with the index's filing, and
keeps each encoded row while its sources' revisions hold. The
stage's `verify` mode runs the plain projection beside these and
fails on a difference; the tests turn it on.

An exception while applying a record is different from a transport
failure. The page closes the feed and asks for a reload. Automatic
reconnect would apply the same bad record over partly changed state.
Transport loss has its explicit recovery path.

#### Session notices

A session notice is a message of the session and of no topic: a
`notify` of an extension that no typed command caused, a warning or
error of koa, a compaction summary, a compaction that failed or was
cancelled, and in a root a stored text with no topic. Each view has
its own list (`koa/koa-notices.ts`), and the root's list does not
hold those of its subagents (user decision). A notice is no
transcript item. The caller decides what a message is, and no filter decides it later:
`notice` of the feed lists it, `answer` gives the answer of a typed
command, and `failed` gives the end of a run. The last two are rows of a
topic; in a root with no topic they go to the list, because the Inbox
has no transcript. The `ui.notify` of an extension's typed command is
its answer until its `run` ends, and a notice after that.
The source of a notice is `koa`, `compaction` or the plain name of an
extension.

The ids count from 0 in the order of arrival, and a notice is unread
when its id is not under `read`. The list holds 100 notices and
256 KB of text, with no paging. What goes first is a read notice,
then the lowest level, then the oldest, so an unread error goes only
for other unread errors. A notice replaces an equal one (level,
source and text) and is unread, so a problem that each start tells
again is in the list once.

**On the wire** the list is the record `notices`, on `rows` and on
`events`, and not a part of `state`, which goes out whole at each
change. A record with `reset` holds the whole list; it goes out after
`unread` at each subscribe, also when the row feed resumes, and at
each load and clear. Another record adds notices, names those that
went, and tells `read`. Each load starts a new `epoch` with new ids.
The call `noticesRead` has the epoch and the id after the newest
notice that the client showed, so a notice that comes in the same
moment stays unread, and a client that kept its document over a
`/reload` cannot read notices that nobody saw. The read state belongs
to the view, so a list that is opened in one client clears the chip
of each other client.

**The store** is the document `koa.notices` in the file of the agent,
as `koa.drafts` is, and a fork starts with none. A notice and a read
show at once, and their commit is deferred by at most 1 s: at most
one write of the document in a second. The store writes what it holds
when the session closes. A crash loses the notices of the last
second. Entries in the transcript were refused, because they would
grow the session for ever and need a new index version.

Only an open session can read the document, so `attach` of
`koa/koa-view.ts` loads it before the view is ready. The load joins
the stored notices with those that came before it, such as a problem
of an extension: first the read ones, then the unread ones, so a
stored notice cannot make an early error read. The list is emptied
with the transcript at a session change, so `/new` and `/resume`
bring no notice of the old session into the next one. A session that
does not open keeps its notices in memory.

Summaries and stored texts are entries already. `through` in the
document is the newest entry that the list has seen, and a load or a
rebuild of the index adds each later one, so a crash between an entry
and its document loses no summary. In a session with no document (an
old session, a fork, an import) the newest 100 are read, so it starts
with no chip.

A save that fails ends the session as failed, as each other commit
does ("The session"). It is never a notice, and a failed view saves
no more.

### Runs, Markdown and rendering

A run is page presentation, not a feed record. It groups consecutive
thinking, output, tool, agent and job steps between visible prose or
user messages, or the compact stretches that hold such steps
("Compact work"); in a root, a post is the prose ("Topics", "The agent's
posts"). A stored note of an extension or of Koa is a step: it joins a run or
opens one, so it never splits work, and shows when the run opens (the
user's rule). A failure joins only a run that already holds work; else
it stays a row. The answer of a typed command is always a row and never
a step, so it splits the run of a turn that works (user decision).
Whitespace-only text and hidden metadata do not split a run. An
output or thinking block with no text (a model that sends only its
encrypted reasoning, or an empty text after its last post) shows while
it streams and makes no step once it ends, also after a load;
redacted thinking stays a step. A `!` command row does split a run.
The walk follows the shown rows, not the seqs: in the root view a run
joins steps over the hidden rows of another topic, and the root's
work shows in the topics that the projection files it into ("Topics",
"Where the work shows"). The feed has no hole in its seqs, so the one real gap is the
unloaded history above the lowest shown row, where the walk ends.
A run is one row of the host's projection (`project` in
`koa/rows.ts`, run by the stage), built by one walk over the shown
parts with the rules of `koa/runs.ts`. Its key
names its first work message and the stretch's original index, also
when a first block is hidden, and the live and the sealed run have
the same key, so its fold and its measured height survive every new
projection, a seal and a reset of the same epoch.

Filing can cut the work into several runs: a break at each unfiled
item, at each input and where a hidden input of another topic lies
between two shown rows. The projection then merges runs that are
adjacent rows, with nothing shown between them (a message, a notice,
a card, the unread line, an unloaded
gap), into one row (the user's rule: one "Worked for" for work with
nothing between it). Only a shown row or the unloaded gap splits: a
turn start, a hidden notice and the items of another topic do not. The merged row keeps the key of its first run;
it has the steps of all its runs in their order, and it opens with the refs of all its runs
through the one detail reader. Filing, the history and the wire do
not change.

The grouping is independent of turn boundaries. A report received
while idle can join the last run. Fold state is
page-local. `koa/steps.ts` makes the steps, with their labels and
detail text, for rendering, the work chip and find, on the page and
on the host; the page never
parses model-facing message headers to recover agent or job facts.
Find matches step labels and opens the folded run; copy takes the
steps from the model, never the run line. A folded run has no step
nodes and allocates no steps: it renders from its `Summary` alone.

A run's line, folded or open, says how long the run worked, not
which tools ran: the wall-clock span from the earliest step start
(or the item's time for a moment step) to the closing post's time.
Without a closing post, the end is the latest step or assistant item
end in the run, including the final output or thinking message's end.
A tool's start plus its duration supplies an end when needed; a
moment step uses its item's time. Thus gaps between steps count.
While live, the end is now. If the closing time has not loaded, the
last known step end supplies the end. The feed's existing timestamps
supply these times; missing timestamps are not invented. The end
looks forward only inside the run's own segment: it stops at a run
break or a later segment, and only the post that closes the run's
segment is its closing post, so a later post of other work never
stretches it. A merged row says the union of its runs' spans: an
overlap counts once, and the idle time between two runs does not
count. The host
computes the span of a sealed stretch with the same rules
(`summarize` and `combine` in `koa/runs.ts`), and the projection
applies the closing edge, so a full and a compact run give the same
line; the run row carries the result. A
run of only moment steps reads "Worked for 1s"; a run with no known
time reads "Worked". The line reads
"Worked for", in the error colour when a step of
its own turn (of any of its runs, when merged) failed (a failed tool, an errored reply) and with
"· aborted" after an abort. A tool that the user's stop
cancelled ends as a tool with an error, so it is a failed step. A notice as a step has the chevron and opens only when it
has more than its label shows; else its slot stays empty. The duration is whole
seconds rounded up, so it is never zero. The line has no tool names,
also not in its title or accessible label: the folded run does not
have them.

A sealed run's steps load when the reader opens it, through one
detail reader (`koa/page/transcript/engine.ts`). See "Lazy folded runs"
in `app/design/koa2/NOTES.md`. A click is a pending intent, not an
open state: the row keeps its whole folded look and height, with no
dots, body or spacer. After 200 ms the mark breathes (with reduced motion it holds
at 35% opacity). A second click cancels the open and keeps a
successful answer. On success the mark turns, and the steps mount,
are measured, anchored and placed in one engine frame, from the
reader's position at that frame, not at the click; a follower holds
the clicked row, not the new bottom. On failure the row stays
folded, the mark is in the error ink, and the run line gets
" · did not load" (only the words in the error ink). The next
click retries. The reader coalesces refs that are
missing or in flight, keeps answers by their immutable address
(epoch, seq, revision, part) through a collapse and a remount, drops
them at an epoch or view change and for a revised ref, and checks
the epoch, view, revision and projected owners before it applies an
answer. A row that a revision or a reset changes while open loads
again.

Running work is not in the chat: the working chip shows it ("The
chips line"). A step is in the chat once it ended, so the open work
(`openWork` in `koa/runs.ts`) goes to the chip in the feed's `work`
record, and the rows, find and copy leave it out. A segment's run enters
the chat when the segment closes (the model's prose or a post starts,
a message arrives, the turn ends or is aborted), in the frame of the
row that closed it, also when its only step still runs. A step that
ends after its segment closed joins that segment's run, never a
later one. Steps that join a folded run change only its time: a
folded run's height never changes (user decision). An open run grows
with them, which is the reader's own act, and a reader's anchor
holds the row that it reads.

The transcript writes its own DOM, but its look is the component
library's sheets ("The component library"): the engine's nodes wear
the library's classes, and `koa/page/transcript.css` holds only what
no sheet has (the row positioning, the reveal, the ending slot, the
job's output, and the parts that wait for the library). Its
text takes the library's sizes, so every line box is whole pixels.
A user message is a band with the accent bar; a run's chevron and a
`!` command's mark stand left of the text edge; code, tables, steps
and diffs have no fill or frame. A notice wraps; over three source
lines it shows three and a "Show N more lines" row. An ended `!`
command shows the clock time of its end, which the session keeps
(its start is not stored), so a reload shows the same row; a running one
shows its elapsed time.

`koa/page/markdown.ts` memoizes top-level Markdown blocks. An append
re-lexes the affected tail with enough preceding context for a token
to absorb another token. Invalid boundaries or changed reference
links cause a full lex. Unchanged blocks retain their nodes; remend
repairs only the unfinished tail. Keep current source separate from
cached blocks so slices do not retain old copies of a growing reply.

Model HTML is escaped. Only permitted absolute links become links.
A parsed detached document becomes DOM nodes; model text is not
trusted HTML. User messages use the same renderer with the explicit
quote rule used by question answers. Thinking renders as Markdown
only when opened. A closed thinking step does no Markdown work.

The reveal is presentation only. Records update the model at once;
new unfinished assistant text becomes visible by complete blocks and
whole line units. History and final text render whole. Paragraph line
boxes, list items, table rows and fence lines determine the clip.
A width change cannot leave a clip through a line. Content clipped
to zero occupies no space. Long fences fold independently of the
stream, and a streaming fence counts only the 15 lines that its fold
shows, so it never shows more than its final render.

The streaming tail grows in the usual case, so that a follower does
not see content move down. The partial render is kept a prefix of the final one:
remend closes open inline syntax, with links as text until their
address arrives. A unit enters the reveal only when later text
cannot change it: a paragraph's last line waits for the next line, a
paragraph whose last source line starts with `|` (a possible table
header) waits for the next source line, a table enters whole when it
is closed, and a fence line that could close the fence waits until
it is decided. The tail block's clip shows only complete units. A
reply that a revision makes shorter (a rewrap, or one of the four
reflows below) takes its new height in that render, and the rows
under it move up once, as an edited message does in a messenger (user
decision); no height is kept and no empty paper stands under the
text. A width or font change resets the tail's clip, and the rows
are measured again. A complete unit shows in the frame in
which it is complete: the reveal has no pacing and no grow animation
(user decision), so a fresh render (a reset, a history page, a
remount) shows as much as the live one. Remaining accepted reflows, which can make a shown reply shorter: a
setext underline under a paragraph of several
lines, a reference definition that arrives after its use, a list
that turns loose, and unmatched syntax at the message's end, which
the final render does not repair. `koa/page/reveal.ts` defines the
units.

Record application schedules a frame rather than rebuilding DOM for
every token. The frame reads the geometry for its scroll decision
before its writes, measures after them only the rows that it marked, and renders each
changed item once. Hidden pages use a timer because WebKit pauses
their animation frames. A visibility change transfers pending work between
these mechanisms; pagehide cancels it.

Every transcript view but a job's ends in one ending slot, an empty
row of the projection (`end`) of `--work-slot` (34 design px: the
22 px chips line and 6 px above and below it), always, also in the
Inbox after the last thread's reply field. At the chat's end the
chips stand on the slot's empty paper. So a turn's
start, its steps and its end never change the transcript's height.
No dots stand in the chat.

#### Waiting messages

A steer or a follow-up that the user sends while the session works
is a row of the chat at once, a `waiting` row of the host's rows
(`koa/rows.ts`), not a row of the dock. The design is
in `app/design/koa2/NOTES.md`, "A waiting message in the chat", with
the order that the user set after the demo: the chat
works like a messenger. A send stands at once directly after the
content that the page knew at the submit, and all later work and
output of the agent come under it, in the order they arrive. Several
sends stand in send order, each where it was sent; a steer and a
follow-up are not sorted. The page keeps each own send's place (the
keys of the rows that it had at the submit) in the transcript's
memory, keyed by the send's id, and shows the waiting row, and later
the delivered user row, after those rows ("The row feed"). The place
is not saved: a
reload, a reset or another epoch shows the session's order, and a
queued prompt with no known place (a reload, another client) stands
at the end (user decision). A topic that a new-topic send made
exists from that send (its `made` edit). A topic's
chat shows only its own waiting rows, a subagent's view shows its
own, and a job's view has none. A waiting row is never unread and
never a reader's anchor.

The row is the user's message in grey: the neutral band, a faint
bar, the secondary text and the media at 50%, with the word `steer`
or `follow-up` in the time's place. It has the delivered row's
padding, type and gaps, because delivery must move nothing: the
waiting row and its delivered user row have one key, the send's id,
so the same row takes the topic's band, the text colour and the time
in one frame. The delivered row shows the text and the attachments
of the send, not the content for the model, so its height does not
change. A "×" under the pointer, in the side margin, removes that
message; only that row's control waits while its request runs.

A message never has a row that holds only its time. The time of a
user message or a reply, and a waiting row's word, stands at the
right of the first line that the message shows, on that line's
baseline, and ends on the measure's edge: the first text line of a
paragraph, heading, quote or list, the first code line or table
head, a file path, or a thumbnail row's top. Only that first line is
shorter; a first code fence, table or thumbnail row ends before the
time's column as a whole, so the time never covers code. Find, copy,
quoting and the streaming reveal exclude the time.

Every date and time that koa shows, a message's time, a waiting
row's word, the widget's times and date headers, the
session picker's dates and a job's start, is in the prose face with
tabular digits, at its own size; durations stay as they are (user
decision), except a child's duration in the widget, which has the
type of the topic's time (design ruling). Each one has the exact local date and time as its
`title`, from `Intl.DateTimeFormat` in the user's locale (a date
header: the date alone). In a topic's chat the time sizes to its
text, so no row has less room than before; the Inbox has a fixed
column for its short labels (design rulings).

The page makes one id for each send (a UUID, as a messenger's client
id), also for an idle prompt, a `!` command and a built-in command
that writes a row, so a waiting row shows before any answer and the
landing ("The send") finds its row by that id, never by its text; the session side parses it once
from the prompt request. The id is the id of the input in the queue and
is stored in the entry ("The queue of the session"), so it binds the
send, never its text, place or time. The view keeps the waiting row
until the row of the entry is there, so no frame shows the message
twice or not at all. A prompt with no send id, such as one of an
extension or the task of a subagent, has no waiting row and shows only
from its entry.

A send can fail with no answer of koa, which can have the prompt. The
page then puts the text back and keeps the id with the draft
(`Resend`), also over a page reload. The same text with the same files
goes again with that id, so koa runs it once. An edit of the text or a
refusal by koa ends this, because then it is a new prompt. The id counts
only while koa has the prompt. When the prompt left the queue before it
ran, the page forgets the id. A page that did not see this sends the old
id, and koa refuses it: "This prompt was taken out of the queue. Send it
again." (`takenBack` in `koa/koa-submit.ts`). Without this the answer
would be "started" and nothing would run. A prompt that ran has an entry,
so it still counts as sent, also after an abort. The id is stored with
the draft, so a new koa process has it too.

No empty room stands in the chat for a waiting message (user
decision). A waiting row that leaves (the "×", a take-back, a
refusal, a stop) goes, and the rows under it move up; that is the
user's own act. A successful removal with “×” discards the local
row even if the queue state has not reached that view. It does not
return the prompt to the draft.

**The local row.** A send is a row of the chat in the frame after the Enter,
with no wait for the server (user decision, after a report of a delay). The
page mounts it from its own text and attachments (`present` in
`koa/page/transcript/view.ts`). It has no feed sequence. While the session
works it is the waiting row above, and in an idle session it is the
delivered user row at once, in the topic's band and ink with the local clock
as its time, because the agent takes it at once (design ruling). The local
row has the final row's geometry, so the server's row, with the same key,
takes its place and moves nothing; only the time's text and, for a new
topic, the colour can change. The page mounts a local row only when a user
row is sure to follow: a `/` text gets none and waits for the answer, and a
`!` command keeps its card. A refusal or a failed request removes the row
with no fade and gives the text and the attachments back to the draft, after
any text typed since, with the alert of that cause. The local row is never
unread, is the landing's row, and find and copy read it as the final row.

### Windowing, scrolling, find and copy

The transcript is one data flow, in `koa/page/transcript/`. Records
change the row model (`koa/row-client.ts`); `present`
(`koa/page/transcript/view.ts`) adds the client's rows to the host's
list of the scope: the local send, the "new messages" line and its
choice of `split`, the warnings, the Inbox's titles, its read choice
and reply fields, and the ending slot. A prefix sum
(`layout.ts`) gives every row its top from a map of heights; the
scroll state (`scroll.ts`) places the view over that table; the
engine (`engine.ts`) mounts the rows near the place and writes. The
DOM gives back one fact: the height of a row that was marked. No
position comes from the DOM.

The view is made at most once in a frame, and only when what it
reads changed; a `text` record changes one row's text and no list.
Every row has a key that names its source, not its place, so the
same source has the same key in every list: a selection switch, a
history page and a reset of the same epoch keep every measured
height and fold. All rows of the chat, the client's own ones
included, are rows of that one list.

The page keeps every loaded row in the model but mounts only the
rows in the view, the live tail, a focused reply field and the rows
of a drag selection. Each mounted row is positioned absolutely at
its top from the table, in row order for selection and the
accessibility tree; no box stands for an absent row. The space
between two rows is `gap` in `layout.ts`, from both rows' kinds, and
the margins that collapse through a row's edge from its content are
measured with its height. The rows in the view always mount in their
frame; the overscan of one view on each side mounts within 8 ms and
continues in the next frame. The frame that starts a send's slide
also mounts and measures the rows of the glide's height above the
view ("The slide"), before it paints. Heights live as long as the epoch. A
width or line-height change keeps them as estimates until each row
is measured again; unseen rows are estimated.

WebKit keeps scroll positions in whole pixels, while measured and
estimated heights are fractional. The list's height is the table's
total rounded up, below the last row, so a fraction that depends on
the estimates of absent rows never moves a bottom-aligned row by
part of a pixel. Rows keep their fractional tops.

A row's height is known when it is inserted, and koa measures it
then, because only layout knows the height of wrapped text. A
renderer marks its row when it changes something that can change
its height (a revised or streaming item, a reveal step, a fold, a
fence expansion), and a resize observer marks a mounted row whose
box changed otherwise (a growing reply field, a font change). The
frame measures the marked rows once, arranges the table again and
places the view before it paints. Every element whose box could
change on its own has its size before insertion. An image thumbnail reserves its scaled box from the
width and height that koa reads from the image's header when it
publishes the item (`imageInfo` in `koa/koa-image.ts`); an image
without them gets a fixed box, and a failed load keeps the box
(`app/design/koa/NOTES.md`, images). The page has no remote fonts,
embeds or asynchronous highlighting. The first rows mount after
`document.fonts.ready`.

Scrolling reads the table to find the reader's anchor; it never
measures a row.

#### The scroll contract

`koa/page/transcript/scroll.ts` is the one scroll owner for
transcripts and job logs. It is pure: `reduce` takes the queued
inputs, and `place` computes the position from the layout table. The
one write of the scroller's position is in
`koa/page/transcript/engine.ts`; `koa/scripts/lint.py` refuses any
other scroll write in `koa/page/`, except the tail of a command's
output. Browser scroll anchoring is disabled to avoid a second owner.
The page's unread state and the "new messages" line are not scroll
state: `koa/page/transcript/unread.ts` owns them. The
rules below are the contract: what the user sees, and
why.

Each frame reduces its events before it renders, so the frame mounts
the rows of the new mode, and places after it measures, with one
write. The state holds one mode: following, a reader, or a landing.
A landing is a view that koa is placing: at the end, at the first
unread message, at a saved anchor, or at the user's sent row. It
starts at the page's start, a reset, a resize, a view, session or
selection switch, a find navigation and the user's send (a reader's
reset or resize lands at its own anchor), and it writes its target in every
frame, with or without focus. Reader input cancels it. It ends in
the first frame that the page reports as settled: the view's
history is loaded, the target is resolved and
mounted, and no marked row waits for measurement. Settled
does not wait for the turn or for the reveal, so a landing ends also
in a hidden page during a streaming turn. A landing at the end ends
as following, however the view came there; one at an anchor, the
unread message or the sent row ends as a
reader, or as following when its target does not exist.

**Two modes.** A view is *following* or it has a *reader*. A
following view shows the end of the transcript. A reader's view
holds its place. The user decides the mode; koa never changes a
reader into a follower by itself.

- New output moves a following view only while the pane has focus
  and is visible. Without focus, the first growth makes the view a
  reader at the place it shows, so output never moves a pane that
  the user does not look at, and the user finds the place on return.
  Focus alone does not resume following.
- A reader becomes a follower in three ways: a scroll down that ends
  within 2 px of the scroller's end, an input down there (a wheel at
  the end makes no scroll event), and Latest. A reader that content
  brings to the bottom (a shrink, a clamp, growth) stays a reader.
- The user's send does not follow: it lands the sent row at the top
  ("The send"), and the view is then a reader.
- A follower becomes a reader on a scroll or an input up. An input
  up with no scroll range changes nothing: a transcript shorter than
  the pane has no other place to show.
- An elastic overscroll at an edge is not input: no rule reads a
  position outside the scroll range.

**Following.** Growth puts the transcript at the new bottom in the
same frame. Nothing glides: an animated follow and a streaming
layout fight each other.

**The send.** Every submit of the user (a prompt, a steer, a
follow-up, a `!` command or a built-in command that writes a row;
idle or while the session works; in any chat) puts its row at the
chat's end ("Waiting messages") and lands it at the top of the view:
the row stands at the transcript's top padding. A send from the
Inbox, from its composer or a thread's reply field, first switches
to the topic's chat and lands there ("The page" under "Topics"). A
second send
while the first is worked on lands again. The landing paints in the
row's first frame ("Painting"): the page inserts the row, measures
it, sets the room and writes the position before the browser paints;
the row is the page's own local row, so the landing needs no answer
("The local row"). A send that fails or that a command handles
without a row cancels its landing, and so does a queued send that
leaves before its delivery. Under the content an empty *room* fills
the view below the sent row while what follows it is shorter than
the view. The reply and later output fill the room, so the reader's
rows do not move, and the view does not follow past it; "↓ Latest"
shows when they grow below the fold. The room is derived from the
table in each frame; only the sent row is stored, with the view's
position, so it survives a view round trip, a reload and a reset of
the same epoch, and another epoch clears it. A send that is
cancelled leaves the previous position, room and mode as they were.

**The slide.** A sent row slides up from the editor that sent it
into its landed place (user decision). The slide is no scroll
animation: the frame of the row's first mount has the final scroll
position, room and layout as above, and the slide is only a
transform over that final layout, from one Web Animation in
`engine.ts`. The scroll state, the table, the read rule, Latest,
the unread line, the anchors and find read the landed layout in
every frame, so nothing is read because it crossed the view in
motion, and the slide never writes or delays a scroll write, so it
cannot fight the reader.

- The *tail* is the landing's lead row (the sent row) and every row
  under it. It starts fully visible directly above the editor: on
  the top edge of the chips line when a chip shows, else the band. A send from the Inbox, from a thread's reply field
  or its composer, is different: only the sent row moves, from the
  first text line of the field that sent it, read before the switch,
  and every other row stands at its place from the first frame
  (user request). Its offset is that *distance*. A
  distance under one line, a start above the landed place, or a row
  taller than the free view gives no slide: nothing moves down.
- The *earlier rows* glide with the tail (user decision) by the
  smaller of the distance and the landing's scroll change. So the
  block goes up as one when the landing moved the view far enough,
  and in a short chat the earlier rows start where they stood and
  only the gap to the tail closes. The glide never exceeds the
  scroll change, so rows cover the view's top in every frame; the
  frame mounts them. The glide shows the final layout's rows, never
  the old position: a reader far up sees a cut to the end, then the
  glide.
- The head, a stuck group name, the chips and the dock do not move; the rows pass under them and take no pointer events
  while they move. A row that mounts during the slide takes the
  current offset of its part.
- Both offsets run on one clock and one decelerating curve. The
  duration grows with the distance, from the minimum at no distance
  to the maximum at one view (user decision). The tokens
  `--send-slide-*` in `koa/page/page.css` hold the bounds and the
  curve; the formula is in `engine.ts`, because it needs the
  distance.
- One slide for one send, in the frame of the local row's first
  mount, which is the frame after the Enter (user decision, after a
  report of a delay). The server's row takes the local row's place
  and starts nothing. A send from the Inbox switches to its topic in
  that frame and slides there, from the place of the field that sent
  it, with the duration of its distance; under 8 px of distance and
  with Reduce Motion it does not move. A topic that the send mints, other than the first,
  has no earlier history, so its view requests none and shows no
  "Load earlier" row: an empty answer that removed the row after the
  switch moved the scroll and ended the slide (user report, a large
  session). No slide continues across a switch: one that went on
  from the Inbox's position painted a jump in the switch frame
  (user report). A reload, a reset, a view round trip, a landing
  that the reader cancelled, a hidden or unfocused page and Reduce
  Motion give no slide.
- The slide ends at once, every row at its landed place in the same
  frame, on reader input, Latest, a find navigation, a second send, a
  view, selection or session switch, a
  reset, a resize, a change of the font or metrics, the sent row's
  removal, a loss of focus or visibility, and a change of Reduce
  Motion. Output, a delivery, a dock height change and typing do not
  end it.

**Reader.** A reader has an anchor: a row's key, its seq and the
pixel offset of that row from the top of the view. Its position is
the row's top in the table less the offset; when the key is gone,
the first row at or after the seq takes its place. The anchor never
names the "new messages" line, a reply field or the ending slot; an
anchor on an Inbox title has no seq. Layout
changes above the anchor (older history, a remeasured row, a reveal,
a fold, a resize) keep the anchor's offset. A reader's own scroll
only captures the anchor again; koa never writes the position in
answer to a scroll, so a slow trackpad scroll of less than a pixel
is never undone. When rows enter the Inbox above a reply field
while that field has the focus and is in view, the layout change
holds the field's screen top instead, within the scroll range: the
rows above go up and the place where the user types stays (design
decision); then the anchor is captured again from the content. With
no focus, or with the field out of view, the rows above stay and the
field goes down. While the transcript has the keyboard's mark and
the marked row is at least partly in view, the marked row is the
anchor in place of the first row in the view, so the same rule
holds the marked row ("Keyboard navigation"). koa writes a reader's position only for a layout
change and for an instant placement (a restore, a navigation, a
fold toggle). A fold toggle holds its header at the same screen
position. A scrollbar jump into unmounted
space uses the table to mount the destination.

**Latest.** A click follows at once, in one write: the chip hides in
the same frame, and the view is at the end, and the chip goes in
that frame with no fade ("Painting"). Latest has no glide (user
decision); the send's slide is no scroll animation ("The slide"). The chip shows while the view is a reader and the content's end is
more than 2 px under the view's bottom; with
unread messages below the view it shows as "↓ N new". It needs no
hysteresis, because it is a part of the dock ("The chips line").

**Unread.** In a root, only a post can be unread: the visible text
of an agent's post to a topic (`countedMessage` in `koa/runs.ts`).
A user's message is never unread, on any client (user decision), and
neither is a run, an agent report, a job event or a message with no
topic. The host keeps the read state of the root's session, one for
each person on all of their clients ("The read state"): a post is unread when its time is
later than its topic's last-read time. So the unread posts of a topic
are always its newest, and a read of a post also reads the older
posts of its topic, also one that no screen showed: this is the cost
of one time for each topic, which the user chose over a flag for
each message. A read is a report of the page: when a focused
follower shows the bottom, or when a focused, visible page shows at
least min(100 px, the message's height) of the message in the view
(user decision; the message is the box from its first row's top to
its last row's bottom, from the table), after a scroll or once the
layout settles, the topic's time becomes the newest time that it
shows. So a topic whose unread posts fit on the screen is read when
it opens or when its page gets focus. "↓ Latest" needs no rule of
its own: the follower at the bottom reads the newest post of each
topic that it shows. A send reads only the shown posts of its
destination topic, never the unread replies of another topic; a
send that makes a new topic reads nothing. A post of a topic that
is not on the screen is unread until that topic shows it, and the
topics list counts it. The page applies its own report at once,
before the host's answer, so its counts and Latest never flash. A
local time holds until an `unread` record confirms it: the record no
longer lists the topic, or gives it a time at least as late. The
host's answer to `seen` only stops the page from sending that time
again, because the answer can come before the record. After the
answer, a record that changes the topic's time also ends the local
time, so a record that gives the topic an older time, as a merge
can, shows its replies again. A failed report goes again with the
next, and a 409 drops every local time.

A child's view has no host state, because a page-local count costs
less code (user decision): an agent message that arrives while the
view is a reader or without focus counts for its Latest only, until
a reading rule shows it. The count is not shared and not saved, and
a child's view has no topics, no line and no list row.

**The read state** is the host's (`koa/koa-seen.ts`): `koa.seen`
entries in the root's session file (user decision), with one floor
and one time for each topic, for each person ("Each person's marks and
drafts"). A post's time is
the one of its `koa.message` entry, so the state does not depend on
the feed's epoch: a new load, a reload and a restart keep it. The
page reports times through `seen`; the host limits a time to the
newest post of its topic, keeps only a later time, so between
clients the newest wins and no report makes a post unread, and
appends one entry only when a time moves. The feed sends the
`unread` record (`koa/koa-records.ts`) on every root stream before
the rows of each reset, and again when it changes. It
gives the count, the first unread seq and the time of the newest
unread post of each topic with unread posts, so a client counts,
lands and marks a topic read also outside its window, and its
size does not grow with the messages. A move keeps the post's time,
so the target's time decides; a read post that moves into a topic
with no unread post moves the target's time to its own, so it stays
read. A merge decides the target's time (user decision): when
neither topic has an unread post, the later of the two times; when
only the target has one, its own time; otherwise just before the
source's first unread post, when that is older than the target's
time. So every unread post stays unread, and a fully read merge
stays read. A topic has one time, so when one of the topics has
unread posts, a read post later than the resulting time becomes
unread. An old session starts read (user decision): the first
post that the host records in a session with no floor writes a floor
at the newest time of the other stored posts; with no
floor, nothing is unread. A fork keeps the read state of its source. A
read does not move the session in the resume list, whose order is the
time of the newest message.

**The "new messages" line** stands above the first unread message
that a root screen shows when the screen opens, or above the first
unread message that arrives while it shows, when none was unread.
It marks the place for the whole visit: it stays while the user
reads, also when another client reads the message, goes on a send,
and the next visit chooses it again. When
its message goes (a move, an archive), it moves to the next unread
message or goes. It is a row of its own (key `new`) before its
message, with no height and no gap of its own: `layout.ts` gives it
the middle of the gap above its message and when its message is the first row, the middle of
the transcript's constant top padding (`Spacing.lead`, 14 design px
in every view). Its coming and going changes no row's top. A reader's anchor never names it, only a content row,
so a return without the line puts the message where it stood. Child views and the Inbox have
no line.

**A selection switch** is a view switch, with one difference in its
landing: a selection with unread messages opens as a reader with its
"new messages" line at the lead; one with none opens
where it was left, at its end if it was following. The scroll
state's scope has the selection, so each topic keeps its own
position; the Inbox opens at its top ("The page" under "Topics").
When the shown topic becomes empty because its last
message was moved, the chat goes to the topic that received the
message and lands at that message. Both landings put their row at the lead, the
transcript's top padding, which is where the first row stands and
the topic's title is pinned over the
chat's top, so a row at the viewport's top would be under it. Only
these placed rows use the lead; a saved anchor is a measured offset
and restores exactly, also for a row that the user left partly
under the title.

**A view switch is atomic** ("Views" gives the prepare and the
commit). The old presentation stays until the new one is loaded and
then rendered, measured and placed in one frame. Each agent view
keeps its own position. A view
left as a reader restores its anchor without animation, loads the
anchor's history when it is absent. A view left
following opens at the end with no count.

**A reset keeps what the page knows of its transcript.** Each view's
memory keeps the epoch of that view; the reset that comes before the
page's first state gives the first view its epoch. A reset with
another epoch is a new load, whose sequences can name other
messages: it clears the saved positions of the view's session. The
unread state needs no rule: the host's record comes before the rows
of each reset, and a pending report is a time, valid in every epoch. The current reader
anchor stays, and a restoration in progress keeps its anchor without
its saved last sequence.

**A reload and a restart keep the intent.** The memory of every
view's mode and anchor is in the page's history state; `pagehide`
saves it before its last scroll update. The start of a page and a
reset are landings at the view's saved anchor, or at the end, so
only growth after the landing ends makes an unfocused view a
reader. The memory holds no unread state: after a reload, the host's
record gives it again.

**While following, nothing moves down and no blank space appears
at the bottom.** A follower's position is the content's bottom in every
frame; the scroll state keeps no height floor. This holds because the rendering of
the tail grows in the usual case ("Runs, Markdown and rendering" lists the
rules and the revision that shrinks a reply): the ending slot stays
and the caret stands inside the last line. A height change above the view (a remeasured row, a
measurement that replaces an estimate) does not move visible content:
the follower is pinned to the bottom and the reader to its anchor,
in the frame of the change. The dock covers the chat: when it grows
or shrinks, no row moves and the scroll position stays; the engine
writes the bottom padding, so only the space under the end changes,
and the space that a shrink leaves goes when the reader scrolls or
the content grows. A follower at the end stays at the end.

**A fresh render equals the live view.** A switch away and back, a
reload or a reset shows the same rows at the same places and the
same bottom space as the live view did. The scroll height can differ
while rows outside the window are estimates. Folds that the user
opened stay open over a reset of the same epoch (user decision);
another epoch forgets them.

**History.** Older history loads by itself while the top of the
transcript is in or near the view, and a reader keeps their anchor
when it arrives.

**The page does not move.** The user never scrolls the document
itself: every body child is positioned and the root hides its
overflow, so the page never rubber-bands, and a body that is taller
than the viewport for a moment (a resize) gives the host's web view
no second scrollbar. The transcript's scroller bounces at its own
edges and passes no scroll to the page.

**Rendering does not decide.** The streaming reveal ("Runs, Markdown
and rendering") only changes row heights and marks its rows; it
holds no scroll state. Each frame reduces the inputs, projects when
its input changed, mounts and updates the rows, measures the marked
rows, arranges the table and then makes one scroll decision and one
write, before paint. When the place shows a row that is not mounted
or not measured, the frame mounts and measures it and places again,
at most three times.

Native find cannot search unmounted DOM. Under Kido the page's find
hook searches its model, loads older history, opens the required folds,
mounts the match and places the selection for WebKit to highlight it.
`koa/page/find.ts` uses displayed plain text, including folded details,
not raw Markdown syntax. A changed query, view or item cancels stale
work before it moves the selection. The host runs the same pure
module (`koa/koa-main.ts` imports it) to
count the matches of each compact ref through `runs`, in batches of
bounded size and in projection order, with the page's displayed cwd,
topic labels and fence cutoff. The page sums the counts and loads
the details only of the run that holds the selected match. A miss
loads no details.

Select All copy uses the model when the selection covers the whole
transcript. It exports all loaded items without mounting every row.
For compact refs it asks `runs` for their plain text and merges it
in row order; that text is never kept as details. Because the export
can wait, the page claims the clipboard in the gesture with promised
`text/plain` and `text/html` blobs, and it reports a failure rather
than copy a part of the transcript. Cmd-O quotes the same text after
it checks that the binding, the draft, the view and the selection
are unchanged.
Transcript selections copy Markdown as `text/plain` and filtered HTML as
`text/html`. Partial selections convert the selected DOM to Markdown.
The copy excludes question controls, timestamps, topic and thread chips,
buttons, the new-messages line and run-widget chrome; step content stays.
Cmd-O quotes the same Markdown in the composer but sends nothing.
With no selection, copy and Cmd-O take the marked row ("Keyboard
navigation"). In a job view, Kido's prompt palette
receives the selection and preselects the job's owner. The native
bridge contract stays in [design-app.md](design-app.md#webview-panes).

### Composer, commands and queue

`koa/page/composer.ts` owns the CodeMirror editor and its editing
keys, including completion and IME composition. Committing a candidate
must not send a prompt. `koa/page/page.ts` owns non-editing shortcuts
whenever the composer receives keys, even with focus in the transcript.
Prompt Return sends; follow-up input queues while work runs. In the
root view this holds in every topic: a message goes to the agent at
once and steers the running turn ("Topics", "Delivery").
Kido's Command keys belong to the app.

The composer is full Markdown, the same Markdown that the transcript
renders, and it sends its document unchanged: the model receives
exactly the composer's text. Because a single newline does not make
a paragraph, Shift-Return outside a list item or a quote inserts a
paragraph break, an empty line; inside a list item or a quote it
continues the marker. In `!` mode it inserts a plain newline. The
composer must never show a gap that the sent message lacks, so one
Backspace after a paragraph break removes the whole break.

A reply field of the Inbox, when it has the focus, is the same
editor in its inline form, with no foot. It wraps and grows with its
draft up to the bottom composer's maximum height, then scrolls
inside. It is the last row of its thread, so its growth
pushes only the rows below it; the row is measured again when the
field changes height.

The composer draws what the transcript draws. An empty line, also a
quote's `>` alone, is compact, so one composer gap reads as one
transcript paragraph gap. The last line of a draft keeps its full
height even when it is empty: it is the line the user types on next,
so typing after Shift-Return moves nothing, and an empty draft's
placeholder and caret stand at full size. A
quoted line shows the transcript's bars instead of its `>` markers.
The markers stay in the document and are atomic: the caret steps
over them, and Backspace at the quoted text's start deletes them.
A hidden marker takes no width, and a selection never covers a bar
or its indent: on a quote line the highlight starts at the text, a
selected empty quote line shows the narrow mark at the text's edge,
and a copy keeps the `>` markers.
The syntax tree of the composer's own Markdown language decides
both, so `!` mode, which drops the language, has neither.

Prompt history comes from the session transcript, including user
shell commands, when browsing begins. It is not a second saved
history. A topic's composer and an Inbox reply field browse only
the prompts of that topic, by the transcript's current filing, so a
merged topic includes the prompts of the topic merged into it and a
retagged prompt belongs to its new topic (user decision). The
Inbox's top composer and the new-topic screen browse the whole
session. The `history` call takes a topic scope, and the host
filters. Up and Down browse it (user decision). In a draft of
several lines Up first moves the caret one line up; on the first
visual line it moves the caret to the line's start and then starts
the history. Down acts only while the history is browsed; else it
moves the caret one line down. An open completion and IME keep
their arrow keys. Control-P and Control-N are CodeMirror's own
line moves on macOS, with no history and no completion move (user
decision). Editing leaves history browsing; moving past its newest
entry restores the draft.

The dock is one band of the component library (`koa/page/dock.tsx`).
Above it, out of flow, stands the chips line ("The chips line"). The
band is the composer only, so it has the same height idle and
working. In the band, from the top:
a question or the exit, the alert line, the "Drop to attach" row, the attachments,
the draft and the foot (or a job's foot in its view). The page
computes one model of it from its state and renders it with a
synchronous commit, because the frame measures the dock's height
right after the write (the scroll rule reads it). Only a change of
the model's inputs renders it again; a job's tick updates only the
job's foot. The editor stays the page's node in a slot, so it keeps
its focus and its state. The band and the transcript have one text
edge. The composer uses the opaque page colour so the transcript
cannot show through it. The draft has no accent bar. Status bars
remain for the session picker, a waiting question or switch confirm,
and an error after koa exits. Under a question or the exit the draft
is at 45%.

An extension's question and the confirm of a session switch share one
host (`koa/page/question.tsx`), and only one shows at a time. The
question owns its answer while it is in flight: an extension's
question is locked until the answer arrives, and the switch confirm
still cancels, which aborts the held request. Its actions stand at
the text edge under it (Cancel first); a key's mark is faint
code-font text (`esc`, `↩`, `⌃↩`). When koa exits, the band shows the
exit (`koa/page/exit.tsx`) with its main action first.

The composer takes focus only when the document has focus and no
page control owns it. A printable key with the focus on the body
routes there; in row mode or with the focus in the widget it does
nothing ("Keyboard navigation"). The editor shows its caret when it
has focus; row mode keeps its separate mark. While an editor (Ctrl-G)
owns the draft, the
band's content is at 45% once, with no bar and no word; the editor's
name is its tooltip, and a click goes to the editor's pane. The
alert line shows three lines at most, with the whole text as its
tooltip. The dock covers the transcript's
end; the engine gives the transcript bottom padding so that the last
row can scroll above the dock ("The scroll contract"). The foot drops information by available
field width, not window width. Hidden picker cells remain available
through commands.

`koa/koa-commands.ts` intercepts the built-in commands before prompt
submission; pi's list gives their names. A known but unsupported built-in is refused, never sent
to the model. Built-ins win over same-named extension commands and
templates. The catalog is the source of the supported set and its
completion order. Built-ins do not consume draft attachments.
`/copy` is one action, and the page writes the clipboard in the
submit's gesture on both surfaces, with a `ClipboardItem` whose text
the command's answer resolves: the host's last completed reply is the
one source of the text. A web view refuses a clipboard write without
a user gesture, and a promised item keeps the gesture across the
request; `WebviewPaneTests` pins that in Kido's web view. The text is
the newest counted assistant message of the feed that the command's
topic shows: in a root, the topic's newest post. The result
is a page-local notice, not a transcript entry.

**`/messages`** opens the notices list ("The chips line") in each view
with a composer, also in the Inbox. It needs no topic and makes none,
and with no notices the list says "No notices". It is the only way to
the list when all notices are read (user decision).

**`/login` and `/logout`** (`koa/koa-login.ts`). pi's model runtime has
the login flows and stores the credential in `auth.json`; koa only
shows what a flow asks and tells. The runtime is one for the host, so
the models of a new login are in `/model` for each session at once, and
both commands work in each agent's view. For a provider with a browser
login and an API key, the user chooses.

- **Who is in the list.** `/login` lists the providers whose flow can
  help. pi makes an API key login also for a provider that an extension
  registers with its own literal key (`source` is `fallback`), such as
  pi-claude-bridge. koa leaves that login out, and `/login NAME` says
  that the provider brings its own login. `/logout` lists the stored
  credentials, and after the removal it names an environment variable,
  a `models.json` or an extension that still configures the provider.
- **Where the browser opens.** koa opens the page on its own host, which
  is right for a local pane. The dialog always has the link too, because
  the page can be on another machine than koa, and Kido.app opens only a
  link that the user clicks. There the redirect cannot reach koa's
  callback server, so the user pastes the address of the browser. A
  device code opens nothing by itself: the user must read the code
  first.
- **The dialogs.** `search`, `secret`, `browser`, `paste` and `wait` are
  cases of `Dialog` (`koa/koa-records.ts`). Only the login gets them
  (`hooks.login` in `koa/koa-view.ts`), not an extension. A browser login
  always has one open dialog, so the user can cancel it also while the
  provider does not answer.
- **The model after a login.** A login gives a model to each session of
  the host, also of another pane and of a subagent, by the choice of an
  open (`choose` in `koa/koa-session.ts`). A session whose model works
  keeps it, unless that model only stands in for a wanted one, which the
  login made usable. A session with no usable model takes the model that
  it, its `--model` or the settings name, else pi's default of the new
  provider, else that provider's first model. A choice of the user during
  the login wins. The settings do not change. The notice names the model
  that the session uses now. The notice of an open that found no model
  tells of the start, so it stays true.
- **The end.** One signal ends the login on cancellation, when the
  session or koa ends, or when `/reload` or `/restart` passes the
  group checks. It closes the dialogs and pi's callback server and
  stores nothing. A provider has
  one open login or logout in the host, because pi would let a second
  one wait without a word.

**A key goes from its field to pi in one request and nowhere else,** and
the same holds for a pasted address. The record of the dialog has no
value, so no client and no reload of the page gets it, and koa removes
the answer from an error text of a provider. A user can also type a key
after `/login`. koa does not use it, and no notice repeats an argument
that names no provider. The page stores a draft of such a command
without its argument (`storedText` in `koa/prompt.ts`), because a draft
is saved before Enter, and Control-G gives the editor the same short
text. When koa joins two drafts, it leaves such a command out: after
other text it would no longer be a command, and the draft would keep the
key. A key that the user types before the command, or after a misspelled
one, is text like any other and is saved. Completion of the argument
starts no file search, because the text would be in the arguments of a
process.

A prompt goes to `Session.submit` with the mode of its key. A command
of an extension runs at once, also while the session works. The stop
first takes back the waiting prompts of the shown topic (`queueClear`)
and then aborts, because an abort withdraws nothing ("The queue of the
session"), so a prompt that the user took back cannot start after the
abort. Reports and messages of agents stay in the queue. The abort
request names its target, a command or a turn.

`withdraw` answers with the inputs that it took. An input that the
model took in the meantime is not among them, so the page puts back
into the draft only what was really withdrawn. koa serializes removals,
take-backs and sends of a view.

A leading `!` runs a user shell command, not a model prompt or a
background job. The double form excludes it from model context.
It runs in the command supervisor, in the agent's place. Only one such
command runs at a time; it has no product deadline. Control-C
cancels it before it aborts the agent turn, in the chat that shows
it.
Attachments are refused. The command belongs to the topic in which
it was typed ("Topics", "Rows").

koa stores a supervised command in the document `koa.jobs` before it
starts, so after a reload or a crash the next koa attaches to it and the
card continues. A stored command that never started is not started
later (user decision): the user does not expect `rm -rf build` to run
days after the Enter. It gets a cancelled row that the model does not
see. A running command is a step of the working chip, with no output
("The chips line"); the chat shows it only when it ended. `recordCommand`
then stores it as the entry `koa.bash`, with its topic and its send id.
Its id makes a second store of the same command do nothing. During a run
the entry waits for the next step of the model. Until it is there, the
state keeps the completed card. The view removes the card with the send
id of the row, and the stage hides such a card until a state no longer
lists it. So the
card and its finished row never show together, and no frame shows
neither.

A completed card and a finished row have one shape: open by default,
with the output in a box of at most twelve lines that scrolls inside
and shows the end of the output. A completed card stands among the
rows at its end: it is a boundary of runs, so the steps that ended
before it form their run first, in the same frame, and later prose
goes below it. A
finished command shows its exit status but no duration.

### Keyboard navigation

The chat column (the Inbox, a topic's chat, a subagent's view) is in
one of two modes, and the DOM focus says which, so no variable
repeats it (user decision):

- **Composer mode**: an editor has the focus, the main composer's or
  a reply field's. The body with the focus, after a click in the
  chat, is the main composer for every key: a printable key and a
  paste go to it, Return sends, Up and Down focus it and browse its
  history, and Escape leaves it to row mode. Only Home, End, Page Up
  and Page Down scroll from the body. The page does not move the
  focus to the editor after a click, because that drops the click's
  text selection.
- **Row mode**: one row has the mark. Either `#items` has the focus
  and a message row or a reply row has the mark, or the main
  composer's host `#field` has the focus and the main composer is
  the marked row. A mark exists exactly while one of the two has the
  focus, so a mark never shows while an editor or the body has the
  focus. Only Escape enters row mode; a click sets no mark.

The topics widget is a region of its own, beside the two modes
("Tab"). A job view has no composer and keeps its native keys.

The mark of the rows is data of the engine
(`koa/page/transcript/engine.ts`): a row key and a seq, the shape of
the reader's anchor. It is not the DOM focus of a row, because a row
leaves the DOM when it leaves the window, and the DOM gives the
engine only heights. `#items` is a `group` with the label
"Transcript" and gets `tabindex="-1"` and `aria-activedescendant`
only while it holds the mark; a message stop and a reply row get an
id, and a reply row the name "Reply to TOPIC". `#field` gets
`tabindex="-1"`, `role="group"` and the label "Message koa, Return
edits" (in the Inbox, "New topic, Return edits") only while it is
the marked row, so the real focus makes a screen reader say it.
WebKit gives the accessibility focus to the active descendant of a
focused group, so VoiceOver reads a marked row with its own links
and headings. This is read from WebKit's source; VoiceOver itself
is checked by hand in Kido.app. A `pointerdown` in the chat clears the mark. A window
blur keeps the mode, and a window that gets the focus again gives
it back to the mark, else to the main composer. The mark shows only
while the page has the focus. No focus call scrolls; the engine is
the one scroll owner.

**Stops** (`koa/page/transcript/mark.ts`): a user's message (also a
waiting prompt and the local row of a send), a text row of the
agent, each reply row of the Inbox, and the main composer. A run, a
`!` command, a notice, the "new messages" line, a title and the
ending slot are no stops (user decision). An agent message whose
text is split by work is one stop for each text row. The main
composer is the last stop of a chat and the first stop of the Inbox;
it is the dock or the Inbox's first row, not a row of the list.

**Composer mode keys.**

- Escape closes an open completion; else it leaves to row mode with
  the mark on that composer's own row: the main composer marks
  `#field`, a reply field marks its reply row. Escape changes no
  draft and stops no work (user decisions).
- Return sends; only an editor sends.
- Up and Down browse the prompt history ("Composer, commands and
  queue"); they never leave the composer.
- Tab completes, else goes to the widget ("Tab").

**Row mode keys.**

- Up and Down move the mark one stop in row order. A move writes
  the scroll position only when the new stop is not whole in the
  view, and then by the smallest distance: the stop's top to the
  lead, or its bottom to the view's bottom edge. In a chat that edge
  is the dock's top less the chips line's slot, always, so a stop
  never lands under a chip, and the last stop of a
  following view is whole; in the Inbox the slot is 0 and the lead
  is the lower edge of the stuck thread title. A stop that is taller
  than the view scrolls first: each key shows its next part, the
  view's height less two lines, until its end is in view, and only
  then moves the mark. The walk returns a landing (an anchor and an
  alignment: `lead`, `end` or `anchor`), and the page sends the
  existing `navigate` input, so the engine still makes the one write
  and the scroll state corrects an `end` landing when a measurement
  replaces an estimate. A move has no glide.
- With the marked row wholly out of the view, an arrow takes a stop
  from the view. From the marked main composer, the arrow toward
  the rows does the same: the last stop that is whole in the view
  (in the Inbox the first), else one that is partly in view, else
  the nearest one beyond the view. The arrow away from the rows
  does nothing there.
- At the edge next to the main composer (Down on the last stop of a
  chat, Up on the first stop of the Inbox) the mark goes to the main
  composer and does not enter it. In a chat this is input down, so
  the view follows again when its end is in view.
- Home and End mark the first and the last stop. In a chat, Home is
  the first loaded message at the lead and End is the main composer,
  which follows. In the Inbox, Home is the new-topic composer and End
  the last stop, with the smallest move.
- Return on the main composer or a reply row enters that composer,
  with the caret where it was; on a marked row wholly out of the
  view, also the Inbox's composer, it does nothing. On a message of the Inbox that is in
  view it shows the message's topic, where the composer has the
  focus. On a message of a chat it does nothing (user decision).
  Return never sends.
- M on a marked message or reply row of an Inbox thread with unread
  replies reads that thread, as its "mark read" control does; else
  it does nothing (user decision).
- Escape gives the focus to the main composer, from both forms, so
  Escape and Escape again is a round trip.
- Any other printable key and a paste do nothing; no key of row mode reaches
  a composer. Space, Shift-Space, Page Up and Page Down scroll the
  view by a page and keep the mark. The page prevents them and
  scrolls itself, because WebKit sends a native Space's text input
  to the composer's editor before the focus leaves `#items`. A page
  is the visible rows' height less two lines and sends one input: in
  a chat a page down that reaches the end follows (`latest`), any
  other page is a `navigate` landing, and at an edge nothing.
- Cmd-O (Control-O in a browser) with no selection quotes a marked
  message's Markdown into the composer, and the page reports `quote`
  to the app while a message is marked. Copy with a collapsed
  selection copies a marked message as Markdown and HTML, through
  the export of a selection. The page cancels `beforecopy` in that
  case, which is WebKit's signal to enable the Copy menu item, so
  Kido.app's Copy needs no app change. A marked composer has no
  quote or copy.
- Option-Up, Control-C, Control-G, Control-Tab and Command-Shift-N
  act as in the composer. Tab goes to the widget.

The keys of the controls inside a row (links, paths, code copy,
reply options, thumbnails, "show more") stay pointer keys.

**The hold.** A marked message row is the reader's anchor while it
is at least partly in view ("The scroll contract"), so a history
page, a growing row or a fold above it does not move it on the
screen (user decision). A reply row is an anchor only when the
Inbox takes a new order ("The page"); a marked
reply row has the hold of a focused reply field. The marked main
composer needs no hold. With the mark out of view, the anchor is
the first row in the view, as without a mark. In the Inbox a mark
also holds the order of the threads; a new thread joins the end of
its day group. While the pane has no focus the mark holds nothing:
the order changes, and the first row in the view is the anchor.

**Lost rows.** A row's key names its source, so a stream, a history
page, a regroup and the delivery of a waiting prompt (its key
`s<send id>` stays) keep the mark. When the key is gone, the mark
goes to the first stop at or after its seq. A row with no seq
borrows the seq of the nearest numbered row before it, or has none
when no numbered row is before it, and then the mark goes to the
first stop after that point, or after the view's start. With no
stop, the focus returns to the main composer. A switch of
selection, view or session and a reset of another epoch clear the
mark. A mark reads nothing: the read rule applies only to what the
view shows.

**Returns to the Inbox's composer.** Every keyboard move of the
focus or the mark to the new-topic composer, also Up, Down, a paste
or a printable key on the body, lands the view at the
top only when the composer's row is not whole in the view, so the
focus is never in a field that the user cannot see, and a return
does not move a view that shows the field.

**Tab.** The chat column and the widget are koa's two Tab stops,
from both modes (user decision). In the composer, the first match wins: in `!` mode Tab
completes; an open completion takes Tab; when a completion is
possible or pending (the caret is in a token that prompt completion
reads, `fileToken` or `slashToken` in `koa/token.ts`, or a request
is open), Tab does nothing, so a fast Tab after a typed `@` never
leaves; else Tab and Shift-Tab focus the widget. The test is the
text, not the timing. From row mode, Tab goes to the widget and
clears the mark. From the widget, Tab, Shift-Tab and Escape return
to the main composer. In the narrow form Tab opens the topics popup with its
list focused. In a job view, which has no composer, Tab moves
between the widget and the page. While a dialog, a picker, the
session picker or the lightbox is open, Tab keeps its meaning
there. The title's link, chevron and archive control are no Tab
stops (user decision); the widget has their actions.

**Escape**, the first match wins: the lightbox; a dialog, a picker,
the session picker or the rename field, each with its own Escape;
the notices list and then the steps popup, which close before the
composer sees the key ("The chips line"); an open completion; the topics popup or the
path popup, which close;
the widget or row mode, which give the focus to the main composer;
else composer mode, which leaves to row mode with the mark on that
composer. Escape never stops work and never clears the draft (user
decision). **Control-D** ends koa from every screen, always (user
decision). It is a key of `ko:app` (docs/design-node-app.md,
"Control-D"), so koa has no handler for it. Kido.app's find
bar is native, so its Escape never reaches the page, and a find
navigation does not set the mark.

The designer's notes (`app/design/koa/NOTES.md`, "The keyboard's
mark") give the look: the keyboard's mark is the accent lines
everywhere, and a menu whose pointer and keyboard share one
selection keeps its fill. A marked composer has the two lines, no
bar and no caret, and a faint `↩` (user decision), so it differs at
a glance from a composer that has the focus.

### The chips line

One line of chips floats over the dock's top, out of flow, so it
moves no row when a chip shows, changes or goes: the working chip at
the left and Latest at the right (`koa/page/work-chip.tsx`,
`koa/page/work-view.tsx`; the look and the user's decisions are in
"The working chip, Latest and the dock's edge" in
`app/design/koa2/NOTES.md`). The line has no surface: the chat shows
around the chips, and only a chip takes the pointer. The chips use
the neutral band fill and a light or dark shadow, with no visible
border at rest. Each chip is a `Pill` of the component library, no
Tab stop, and a click on it
leaves the focus in the composer. The dock's model has the line
(`Dock.chips`) only in a topic view and a subagent's view, so one
rule says where it is: the Inbox (its composer is at the top) and a
job's view have no line, and so no edge and no Latest. The notices
chip is right of Latest. In the Inbox its host node moves to `#floor`
at the pane's lower edge, so the chip is in the same place there.

**The notices chip** has a circle in the colour of the highest unread
level and the count of unread notices of the view on show ("Session
notices"). It goes when all are read, and `/messages` then opens the
list. A job's view and the session picker have none. The look is in
"Session notices: a chip and a list" in `app/design/koa2/NOTES.md`,
the logic in `koa/page/notice-state.ts` and the parts in
`koa/page/notices.tsx`.

A new notice is first a chip on a line of its own over the chips'
line, out of flow, so nothing moves: for 5 s, and a warning or error
for 10 s. The time stops while the page is hidden or the pointer is
over these chips, and a notice that comes under the pointer waits, so
no chip moves there. At most three show; a fourth takes away the
oldest of the lowest level, so an info line does not hide an error.
An equal notice keeps the time of the one that shows, so a loop
cannot hold a chip for ever. The end of the time reads nothing.
A chip fades in and out by its opacity, 160 ms, and takes no click
while it goes. It goes at once when the list opens, when a newer one
pushes it out and with Reduce Motion (designer's ruling).
An unread warning or error also shows when the page connects after
it, and that of the root again at the return from a child. The page
remembers what it showed by time, source and text, because a load
gives new ids.

The list is a popup over the chip, newest at the bottom, eight rows
high at most. A click on a row opens its whole text. It closes as
the steps popup does, and it takes no focus; its rows are no stops of
the keyboard. The page tells the host that notices are read only
while the list is open and the pane is attended. The chip stays while
the list is open, also with no count, so a second click finds it and
Latest does not move.

The working chip's source is the state that runs now: the turn
(`state.turn`, with its start time and the feed length at its
`agent_start`, kept through a compaction and cleared at settle), a
running `!` command, a compaction (`WorkLine` in
`koa/page/work.ts`). It shows the dots, the turn's topics and the
elapsed time, and nothing more: no word, no step and no count of
live steps. It names the turn's topics in every root view, also the
view's own topic, so the chip is the same in each chat (designer's
ruling); two names, then "+N". A subagent's turn has no topics, and
a compaction that runs shows "compacting". A name is cut at its end,
down to 3ch; under 300 design px of line the chip drops the names
and "+N" (a container query, no measuring). The chip is hidden while
a question, the switch confirm or the exit shows. The page's clock
ticks only its time; its dots take their phase from the source's
start (`phase` in `koa/page/working.ts`); reduced motion makes them
static. Find, copy and selection do not reach it.

The turn's topics are a fact of the host, because the page's window
can start in the middle of a long turn and miss its first topics. The
page derives no set itself.

A click on the working chip opens its steps (`View.work`: the open
segment's ended and live steps in start order, with a running command as a step) in a shared Popup over the chip,
left edges equal, eight rows high at most, newest at the bottom. The
Popup's `above` anchor places it by CSS over its containing block,
so it follows a draft that grows and a resize without a measure.
The popup is transient: a second click, a pointer-down outside it
and the chip, Escape, the chip's end (the work ends or a question
shows) and a change of view close it; it never opens again by
itself. The page resolves the steps' text only while it is open. It
follows new steps and stays at its newest row unless the reader
scrolled it. It takes no focus and no arrow keys. While it is open,
Escape closes it and does nothing else: the page's capture listener
takes that Escape before the composer, the completion and row mode
(designer's ruling). A dialog or the lightbox never stands with it:
a dialog hides the chip, and a click outside closes the popup.

Latest is described under "Latest". While it shows, chat is behind
the dock, so the dock's top has the header's 1px line and 16 px
shadow turned upward (`.koa-dock-edge`, the shared
`.ko-scroll-shadow` of `webview/ui/tokens.css`, with its 120 ms fade
and its Reduce Motion rule); at the chat's end there is neither. In
the wide layout it has the header's right overhang and fade (user
request). The
edge stays on the dock's top whatever the band shows, also a
question.

### Completion and editors

`koa/koa-complete.ts` completes supported commands and agent/file
mentions. `koa/token.ts` is shared with the page. The host supplies
match positions and insertion text; the page does not duplicate the
matching rules. File queries follow `--` in fd's arguments and have
cancellation, output bounds and deadlines. Prompt completion is not
plain-path or forced Tab completion. Code spans and fences do not
complete.

In user shell mode, only Tab completes. The host asks the current
extension for `CompletionContext`, because only that extension knows
whether its runtime is ready or refused. Unavailable never means
host. `koa/koa-shell.ts` runs `koa/koa-shell.sh` in that context,
without adding a command to the transcript. The script uses the
execution environment's bash-completion, not the host's when routed.
It parses input as data and refuses constructs that could require
execution. It converts the returned byte span to UTF-16 offsets once
at the page boundary. Typing, selection and session changes cancel
pending feedback; a late reply cannot restore it.

A completion, prompt or shell, is the library's popup at the caret:
CodeMirror places it over the token's line, with its rows' text at
the token's first character, or under the line when there is no room
over it. The left edge leaves room for the list inset without losing
completion at the first character of a narrow draft. It does not move
while the token grows, and it moves with the token when the draft
wraps. The model and thinking pickers are the library's Popup with a
List, over their word in the foot: the names start at the word's x,
and the check of the value in use hangs left of them. Typing filters
the list. A word that the narrow foot hides anchors its picker at the
draft. A click on the open picker's word closes it.

Control-G opens a private draft through `koa/koa-editor.ts` and
`koa/koa-float.ts`. The editor is a child float of the koa pane, with
a terminal and the login environment. A float belongs to the koa
pane's session, not to a window, so the terminal client shows it over
every window of that session. It is always 96 by 32 cells,
in the middle of the window and a third from its top, whatever the size
and the place of the koa pane. A smaller window gets a smaller float.
Over a floating koa pane, which has no window, the same size is placed
over that float. The new float takes the
cell size of the koa pane's window or float. Its command follows the
order of pi's editor setting. The draft stays visible but locked while the
editor opens or runs. A repeated action focuses the same float.
A successful changed result replaces text only in the session that
opened it; it never sends. The open names the owner agent and a
non-empty `opener` token (400 without one). While the editor is
open, the same agent and token get the same float, and another agent
or token gets 409, so neither changes under an open editor. The
result stays in the owner's state until a page acknowledges it. A
page applies and acknowledges a result only when its `opener` is
that page's own token, into the draft that it opened the editor for,
also when it shows another view meanwhile: it applies the result at
its next state of the owner. The page keeps its token and that draft
target with the session's stored drafts, so a new document of the
same client (Kido.app releases the page on a session switch, a
reload) restores them and still applies the result. The owner's
state shows the editor (`edit`) from the open's start until its
result is published or there is none, also before the float has a
pane and while koa reads the closed file; so a state with neither
`edit` nor a result of the page's token means the editor ended
without one, and the page drops the stored target. A result with
another token is ignored and not acknowledged. A result with no `opener` comes from an
extension (`setEditorText`) and is for every client: each
page that shows the agent applies it, and the first acknowledgement
removes it. A view switch does not cancel the editor (the user's
decision); a session reset or a stop of its owner does. Failure, removal or loss of the observation
link keeps the draft. A nonzero exit is a deliberate cancel, such as
Vim's `:cq`, so it keeps the draft without a notice. The float uses on-exit retention because koa
must observe its death before removing it. An inside-runtime koa
cannot open this host draft editor.

Inline code paths use `koa/path-token.ts`. Each span must contain a
complete path, relative to the session directory or absolute, with
an optional line location. The server parses it again before acting.
An attached file's path is not parsed: its click names the
attachment by its message and index, and the server takes the path
from that agent's transcript, so a path with a space or a colon
opens as it is; the server refuses a reference to no attached file.
A click opens a separate child float on the real file; it reads no
draft back. Routed files open an editor in a runtime pane after a
runtime path check. Each click can open another editor; there is no
unsaved-change check. Path floats use the default exit policy, with
an error wrapper that keeps an editor's failed exit readable.
Browser mode and inside-runtime koa do not offer path-editor links.

A regular file opens in the editor only when it is text: empty, or
its first 8 KiB has no NUL byte and is UTF-8, where a multibyte
sequence cut at the end counts. The content decides, not the
extension. Any other regular file opens in the page's file preview
(Quick Look in Kido.app). A directory or a special file, such as a
FIFO, opens the editor without a read, so a click never blocks on
it. The click's resolution, in the host or in
the runtime, also produces the preview: the answer carries an
unguessable token for the resolved path (a host symlink's
target, with the clicked name), its context, the agent and the
session. The URL carries the originating view, and a job view is
refused. The token lives 60 s, and koa keeps at most eight. The
page reads the preview through the byte call `pathPreview`, which
takes the token and no path, so the page cannot read an arbitrary
file through it. A routed file is read through the runtime's exec
into memory, because a byte call returns a whole `File`, with no
deadline on the whole transfer; a closed request stops the exec.
The file limit is the attachment limit.

### Images, attachments and previews

`koa/koa-image.ts` recognizes image bytes; a claimed MIME type is not
trusted. Transcript images go to private files and the feed carries
references, not base64. The images of a session have no eviction
budget; the cost is temporary disk. They go when the view loads another
session. When an image cannot be written, only the request for that
image fails. URLs include epoch and
image revision because WebKit can retain decoded pixels for a URL
despite cache headers. Closed tool steps do not create image elements
until opened.

`koa/koa-attach.ts` receives copied bytes through `attach`, whose
file is an `Upload`: the runtime carries it in bounded chunks
(design-node-app.md, "The wire"). The page cannot ask it to attach
an arbitrary host path. This works for local,
remote and browser pages and avoids requiring ko to have the app's
macOS file-access grant. Folders are refused without discarding files
from the same drop. Image attachments go to the model as images only;
other files become path lines. The session, not the page, resizes images
for a model.

`ATTACHMENT_LIMITS` in `koa/koa-records.ts` is shared by both sides.
An aborted upload, or one that the runtime ends after its idle time,
releases its file and quota; a chip removed during its upload aborts
the call. The runtime runs one upload at a time, so the page sends
its uploads one after another, and its deadline is 30 s with no
progress, not a bound on the whole file. Used files
cannot be deleted or moved back to queued by a late acknowledgement.
Take-back restores queued files. The entry of a prompt keeps the typed
text and the chips apart from the text for the model; an imported prompt
has only the latter, with its path
lines and thumbnails. A thumbnail reserves its box before its image
loads ("Windowing, scrolling, find and copy").

A prompt from ko can carry images (protocol.md, section 11). The inbox
says so when it opens the message stream. koa writes the bytes through
the same store and submits them as the composer's attachments, so the
row, the resize, a reload and a take-back are those of the composer.
They do not count against the files that wait in the composer, because
the sender is another program. A refused or repeated prompt leaves no
files. ko sends no path, and koa reads none.

Each file read is a byte call of `koa/koa-files.ts` (an
attachment, an image, a step's file, a path preview, a job's log),
which the page links with `url()`, so an `<img>` or a tab loads it;
it takes no signal and has no deadline, as a page's image load has
none. The table of the attachments is of one process, so after a
reload an attachment that it does not know is read from the uploads
of the session, by its id. `koa/koa-file.ts` gives only checked regular files within
its size bound, as a `File` that the runtime serves with nosniff, a
restrictive file CSP and a disposition name with `filename*`
(design-node-app.md, "The wire"), which
Kido.app's preview reads. A file that changes after its check fails
when it is read; it is not served from the checked state. A job's
log is the exception, because a running job appends to it: its read
stops at the size of the check.
The page cannot turn a claimed image into a document on koa's origin.
Step previews name a transcript step, never a free-form path. The
host resolves the path from its own item. This lookup is host-side;
it is not a general runtime file proxy. A routed path must be visible
on the host for that preview to work.

Kido previews use the native same-origin bridge. In a browser, images open in the library's
Overlay, whose caption is the name, the size in pixels and the size
in bytes when it is known, and other files open in a tab. An image
that fails keeps its box, so the row does not change its size, and
shows "Image unavailable" at its top-left. Preview and
path-editor actions are distinct: the latter can create a runtime
editor; the former reads the file available to koa.

### Job views

`koa/koa-job-view.ts` and `koa/koa-job-log.ts` stream raw log bytes,
not transcript items. The initial tail and subsequent chunks have
absolute file offsets; earlier reads walk the file backward. The
writer flushes before a file read. Reconnect catches up from the file
and tail. The end of the job closes its feed at once, also during a
catch-up: the log keeps the last output. A different epoch resets the
view.

A job view exists only while its job runs in its owner's registry.
The page supplies an id, not a log path. Stop (`jobStop`) must name
that view's job. It requests a user stop ("Background jobs"). The
end of the job, not the stop request, sends every stream of the view
its gone record ("Views"). A transcript job card has its `open`
link only while the job runs: each agent state
names the running jobs of that agent, so an ended job's link goes
with the next state.

`koa/page/job-output.ts` decodes incrementally, keeps supported SGR
styles and strips other controls. Carriage returns replace a progress
line. Earlier ranges drop an incomplete first line and start with
default style. Text nodes, not log HTML, reach the page. Job rows use
byte offsets as scroll anchors under the same scroll owner as the
transcript.

### Reply annotations

A producer is an extension with `annotate`. koa asks it in two places and
never waits for it.

For a finished text reply (`stopReason` `stop`) of a subagent, the session
asks for each text block after the reply is stored, and stores a non-empty
answer as a `reply-annotations` entry. It does not ask in a root, because a
reply of a root's model shows no controls. A reload while a producer works
loses that answer.

For a post of a root, `post_message` asks after the post is made. The view
stores the answer as a `koa.annotations` entry with the call id of the post,
so a move or a merge of the topic does not change it, and a post that a
script makes needs no block of its own. The view drops an answer that comes
after the session changed. No producer, a failure or a dropped answer means
a post with no controls; koa's log has the failure.

The index files both entries. It accepts an annotation only for a text
that it knows: a post by its call, and a reply by its time, its block
and its length. Annotations are separate final items, so a reply
stays final when an annotation comes; the stage puts the newest on
its `text` row. In a root session a reply of the model is an `output`
step, so only posts have controls.
The producer contract remains in
[reply-annotations.md](reply-annotations.md).

`koa/page/annotations.ts` converts code-point offsets to UTF-16 once.
The Markdown renderer inserts private markers before parsing and
replaces them in text nodes afterward. Producer boundaries must not
fall inside Markdown syntax. User-provided marker characters cannot
forge controls. Question controls edit a draft; they do not send. In
a topic view they edit the composer. In the Inbox they edit, and
focus, the reply field of the thread of the answered post, and each
control shows the answer of its own topic's draft; a control below
a post's cut works after "show more".
`koa/page/answers.ts` owns quote/answer text. A blank line separates
an answer, or the draft after a quoted selection, from its quote, so
every Markdown reader, the composer, the model and pi-infer included,
ends the quote there. User rendering still does not apply CommonMark
lazy quote continuation, for quotes that the user types. Assistant Markdown
keeps its normal rule. koa supplies no annotation-producing model.

## Topics

A root session's conversation has topics, as a Zulip stream has.
Topics organise messages and work. A user's message has the topic
of the chat that sent it. A run and a step have no fixed topic
("Where the work shows"). The root tracks which subagents and jobs
belong to each topic ("Topics of work"). The chat shows one topic or
the Inbox ("The page"). A subagent's view and a job's view have no
topics of their own. They show the root's widget ("The widget in a
child's view"). `koa/koa-topics.ts` owns the
session side (the topics in memory, the agent's topic references and
the small model), `koa/runs.ts` the one rule of what a topic shows,
and `koa/page/topics.ts` the page's selection. The widget is the
library's `webview/ui/topics-list.tsx`, which `koa/page/topics.tsx`
mounts; its look is the designer's.

### Identity and entries

A topic is an id, not a name: the user makes a topic before it has a
name, and two topics can have one name. `koa/records.ts` defines the
short random ids that koa mints for new topics. A saved UUID stays
valid and continues to identify the same topic. The Inbox's
composer mints one id for each prompt or `!` command that it
submits. A built-in or registered extension
slash command does not need a topic. Any other slash input is a
prompt, including one that expands a prompt template or skill.
The composer sends slash input without an id first. If the server
refuses it because it needs a topic, the composer mints an id and
sends it again. A prompt or `!` command makes the topic when the
session does not know its id. The page's edit routes never make one.
These requests have no "new" case and their replies give no topic id.

Everything that koa knows of topics is in the root's session. A prompt
and a `!` command have their topic in their own entry, because koa
stores them with it. The rest are facts, plain entries that the model
does not see and that koa appends at any time, also inside a run:
`koa.topic` (an edit of a topic), `koa.message` (the topic of a message,
or a post), `koa.job` and `koa.agent` (the topic of a job and of a
subagent), and `koa.seen` ("The read state"). `decodeFact` in
`koa/koa-index.ts` parses them. What the types do not say:

- `koa.message` names a message by its entry's number, and a post by
  the id of its tool call. So a key never depends on a time or a place.
- A prompt from the page needs no `koa.message`, because its topic comes
  with it in one commit. Only a move of it writes one.
- The newest entry of a message wins, so a move is a second entry.
- A `ko prompt --topic TOPIC` has a chat: it is filed as a prompt of
  that topic's composer, with no small model. The topic resolves
  when the prompt is delivered, as `post_message` resolves a topic
  (id, name, old name). For an ambiguous name, a live topic comes
  before an archived one, then the newest activity and the creation
  order decide. A known archived
  topic is restored. Any other name, also an id that names no topic,
  makes a new topic with that name, named by the user, so the small
  model never renames it. koa never refuses a prompt for its topic,
  so `ko prompt` stays a plain send.
- The root stores `ko prompt` without `--topic` and agent messages
  and steers without a work topic as unfiled. Delivery does not wait
  for a topic. It starts a turn but adds no topic to the turn's set.
  The receiving root decides if the user needs a post and where it
  belongs. Only a post that names the
  input in `input_refs` files it ("The agent's posts"). If no post
  names it, it stays unfiled, also after a reload. It does not count
  for the post reminder.
- A job of the root gets its topic later than its start: at the
  `async_bash` call, when a foreground command moves to the
  background, or from the small model. The view appends `koa.job` at
  each of these, for the activity of the topic. The job's record in
  `koa.jobs` has the topic for its notices and output batches.

The index derives the rest in the commit of each fact ("The index"): a
topic's name, archived state and activity, each message's topic, and the
merges. The view has the same facts in memory (`loadTopics`,
`applyTopics`), changes them in place with each change of the index, and
reads them only once, at the load. The rules that a change can break:

- Unfiled input and plain assistant output do not create or claim
  a first topic, even in an empty session. For stored history, the
  first topic is the earliest created listed topic, resolved through
  merges. A first-topic claim saved by an older koa still counts.
  Without a name edit, a claimed topic uses the session name or,
  if there is none, the first line of its first user message. The
  default session name "koa" does not count, and the small model
  does not name a claimed topic.
- A topic exists from its `made` edit. A `dropped` edit removes a
  topic that holds no message, no `!` row and no queued prompt; the view appends it
  when a take-back or a failed send leaves such a topic of its own
  making, and the page then gives the text to the new-topic draft,
  the Inbox's composer. A later `made` of that id makes it again, with its old
  colour and name.
- A topic's colour is its place in the making order, modulo six. The
  place depends only on the order of the entries, so a merge, an
  archive, a rename and a move change no
  colour.
- A merge resolves its source to its target, and a chain to its end;
  the target keeps its name, colour and archived state. A merge of a
  source that is already merged is ignored. An archived topic can be
  read and sent to. A new message or new work in it restores it
  with the `archive` edit and no notice: the user's prompt when it
  enters the conversation (not when it is queued), the agent's post, a `spawn_agent` or `async_bash` that
  starts, or a moved job that takes it. A post also restores the
  destination when it files inputs there. A report, a notice and
  a `!` row do not restore it. The user can archive it again while the work runs.
- A topic is occupied by its messages, its `!` rows and the prompts
  queued for it (the view adds those, which are not rows),
  and its activity is the newest time of its messages and rows. A
  topic that holds a running job or a live subagent is listed, also
  with no message: the tree gives the topics of its
  live work whenever the tree changes, as it gives the queued
  prompts, so the page and the host's history index list the same
  topics. The host does not know
  which topic a client shows, so an empty topic that a client shows is
  dropped too (user decision): when the only prompt of a new topic is
  taken back, the page that showed it shows the Inbox, with the text
  in the neutral composer's draft.
  Other empty topics are hidden, not deleted. When a move empties a
  topic, the state can name the topic that received its last message.
  Hiding a topic does not free its place in creation order, so a
  message that comes back shows it again with its colour and name.

One index maps normalized names to topic ids, so a name lookup does not
scan the topics. Posts and work can use old names ("Topics of work");
the agent's edits can use only ids and current names ("The agent's edits").

### Rows

The wire carries a row's topic, resolved when the record is written.
In a subagent's feed the field is absent. The index gives the topic of
a stored row, live and after a load alike. The kinds:

- A user's message has the topic of its send or of its newest
  `koa.message`. An unfiled input keeps its seq and turn boundary as
  an `unshown` item with `starts`, but its body is not in the chat,
  Inbox or run details. It is not counted, unread or movable while
  unfiled. A first filing reveals the original input in the destination
  at its stored position. It updates that topic's history, also when
  the input is outside the current window, with no source topic to
  correct. Older stored rows without a topic or an `unfiled` mark
  keep their prior filing rules.
- A post has the topic of its entry ("The agent's posts").
- The model's item (its `output` text, its thinking and its tools)
  and a notice inside the run have no topic of their own: they are the
  root's work, which the projection files into topics by segments
  ("Where the work shows").
- A subagent's and a job's row, and the notice of a child's stop,
  shows in the topic of its work ("Topics of work"), listed or not: a
  row of a hidden topic shows when the topic is listed again. A work
  row never keeps a topic listed. An extension's notice outside a
  run is session-wide.
- A delivery for a child or a job that starts a turn has `starts` on
  its item (and the role `start` as compact work). The index
  decides it once, when it writes the row, because a page that
  holds sparse history does not have the row before it ("Where the
  work shows").
- A `!` command belongs to the topic in which it was typed: it runs
  at once, also while the session works, and its entry has the topic. From the Inbox's
  composer a command makes a new topic and names it with its
  first line.
- A row that a typed built-in command writes (`/model`, `/session`)
  belongs to the topic in which it was typed and shows in no other.
  After a move the answer uses each pane's own location ("Reload,
  restart and failure"). These rows are koa's own items, so the topic is
  on the item and lives as it does (over a new load of the session, not
  over a new process). A typed command never makes a topic; typed in
  the Inbox, its answer is a session notice.
- A failure has the topic of the newest input.
- A compaction summary has no row, and a message of the session is no
  row but a notice of the list ("Session notices").

A session-wide row shows in the session's first topic from the
session's start, because a session's startup rows stand before
its first message and a resumed session must not hide them. In a
topic that was made later it shows only from that topic's first row
on, so a new topic does not begin with the session's old runs. The
state names the first topic, because the page cannot tell it after a
merge.

### Where the work shows

The root agent's work is partitioned between topics when a chat is
projected, from the order of the rows (`fileSegments` and
`selectTopicRows` in `koa/runs.ts`, which the stage uses). The host
files the same segments one row at a time, with the same step of
`koa/runs.ts` (`fileStep`), into its history index, and the stage's
projection takes its filing from that index ("Transcript model").

- A turn is the root's work from one starting row to the next. A
  starting row is a user's message (also a steer, and a queued
  prompt when it enters the conversation), an unfiled input, or a
  delivery for a child or a job (a report, a message or steer of a child, the
  notice of its stop, a job's notice or output batch) that stands
  where no turn runs: no row before it, or the model's last step
  before it is terminal. A steer enters after the tool calls of
  a step and a follow-up after a terminal step, so the rows give the
  same answer live and after a load. An abort that leaves no aborted
  answer, as in a tool call, leaves the entry `koa.aborted`, which is
  terminal, so the next delivery starts a turn.
- A turn has a set of topics, which koa derives from its rows and does
  not store: the topic of its starting row, the topic of each delivery
  that enters it while it runs, and the topic of each post, in the
  order of first touch. A merge resolves the members, so two that
  merge become one. The root's state gives the running turn's set
  (`turn.topics`), from the host's index, because a page's window can
  start inside a long turn.
- A message cuts the work: a starting row, or a post that shows
  text. An emptied post and a delivery inside a turn cut nothing; a
  delivery inside a turn joins the segment in which it stands, and
  its own row shows in its topic.
- A segment is the work between two cuts; it never crosses a
  starting row. When posts end it, it shows in the topics of those
  posts (all the posts up to the next work row, so posts to X and Y
  show it in both): a post is the agent's own statement of where the
  work before it belongs, so a joined delivery adds nothing there.
  A segment that another starting row ends with no post shows in the topic of
  its starting row and in the topics of the deliveries that joined
  it (user decision): for a turn with no post that is the turn's
  set. With none of those topics, the work stays session-wide. This
  does not show the body of an unfiled input.
- Not chosen: all work of a turn in every topic of its set. It would
  show the work for A in B's chat after one post to B, and it would
  remove the rule that work between two posts keeps its own segments.
- One work row for each turn (the user's rule). When a turn ends, its
  work after its last post (the model's last words, also tool calls)
  joins the last closed segment before that post as its last steps,
  in time order, and shows where that segment shows; the run's time
  runs from its first step to its last. Work between two posts keeps its own
  segments. A turn whose only work is that tail gets its run row
  before the last post of the segment that the chat shows, where the
  row of a turn with earlier work stands; the post stays a plain
  message (user decision). That run row merges with a work row
  directly above it, like every run with nothing shown between. While the turn
  runs, the tail is the open segment below the post.
  `Segment.tailFrom` and `Filing.folded` record the join, and
  `Segment.span` is the whole work of a joined segment, which
  `segmentContext` gives whole to the host's window.
- The newest segment, which nothing ends yet, is open and shows in
  every chat, in the working chip's steps. So no work is filed into a later
  turn's post, and no work stays in every chat for ever.
- A starting row shows with the segment that it starts.
- A move of a message changes only the message's topic; the next
  projection gives its segments their new chats.

A topic's chat (`selectTopicRows` in `koa/runs.ts`) gives each
segment one owner: a closed segment belongs to the topic of the
first post that ends it, so a later post to another topic shows
without the steps; a segment that no post ends, and the open
segment, belong to the first of its starting row's and its joined
deliveries' topics; with none, the work is session-wide. The owner is decided before
archived topics are taken away, so work of an archived topic is
absent, never given to the next live post. In a topic's chat, runs
join across hidden rows. The projection decides only which rows
show; the items stay canonical, and the hiding of a post's call is a
step of the rendering. The Inbox shows no work ("The page" under
"Topics").

The host's segments cover all its items, not only the window, so
the end of a history page does not hide the message that ends its
last segment: the projection of a page reads its filing from the
index, which knows every item, so a run never holds work that
belongs to another topic ("The row feed"). The Inbox does not page
its history: the host's threads hold each thread's rows ("The page"
under "Topics"). A page that holds a post also holds the work of the
tail that joined that post's segment, so the run row before the post
shows also when the post ends the page. A restore, a new live topic,
a merge or a move reopens the affected history from the feed's start.
A topic's page ends at its hundredth counted message and holds its
messages and the work filed to it. When a message ends the open
segment, its work leaves every other chat: the host's rows go back
to the previous message again ("The scroll contract"). A run joins
the steps that are adjacent in the chat's own order. Find matches a
step only in the chats that show it.

`fileSegments` gives the topic that the next work joins with the
segments (`nextWork`): the last post that ends the newest segment,
else the first of its starting row and joined deliveries that has a
topic. With no such edge there is no such topic.

### Delivery

The root has no gate. A prompt of the page and every delivery for the
root go to the session at once, by the path that a subagent's view
has: with no run a prompt starts one, and while the session works a
composer message is a steer for Return and a follow-up for the
follow-up key, from any topic. The chat's topic does not change the
mode. The session has the rules of the order and of a compaction ("The
queue of the session"). A prompt that comes during a compaction waits in
the queue.

What stays in the view is the topic's life: the first send with a
new id makes the topic, and a take-back or a failed send that
leaves it with no message drops it. The first user message of a topic
that the model may name starts the small model's call.

`submit` resolves when the input is stored. So a caller knows then that
the message is not lost, and it can send the same id again after a crash
with no second message. On open, koa marks eligible waiting inputs
from an older root as unfiled before delivery. It does not change inputs
that were already delivered.

### Topics of work

For the root, `spawn_agent` and `async_bash` take a `topic`, an id or
a name, which `resolveTopicRef` in `koa/koa-topics.ts` resolves; a
subagent's schema has no such argument. The child's registry record
and the job's record hold the topic, and every delivery that the
extension makes for that child or job (a report, a message or steer
of the child, the notice of its stop, a job's notice and output
batch) carries it in its details. The transcript does not read it:
the row is a step. The topic only gives the model's context its line.

- Every child and every job started with `async_bash` in a root has
  a topic. `async_bash` requires
  the argument. `spawn_agent` requires it except with `resume_from`
  of a recorded child of this session; the schema stays one flat object, because several
  providers refuse a tool schema whose top level is not, so the rule
  is in `execute` and in the argument's description. A given topic
  replaces the record, because the agent can give a child new work.
  A resume and `message_agent` otherwise keep the recorded topic.
- For posts and work, `resolveTopicRef` takes a known id to mean
  that topic, and a merged id to mean its target. Else a
  name that exactly one topic has (compared without case, among
  every topic that is not dropped or merged, also a hidden one) is
  that topic; a name of two topics is ambiguous. Else a name that a
  topic had is an alias: the index records a topic's old name at each
  rename and a source's name at each merge, the newest wins, and the
  alias resolves to that topic, or to the target of its merges, while
  that is not dropped. A current name always wins over an alias, and
  an alias never makes a topic. The model gets no notice of it; the
  user's rename and merge notices ("The user's changes") tell it the
  old names. If nothing matches, a valid name makes a new topic:
  the view mints an id and appends the `made` edit and a name edit
  by the model. Text in the form of an id can match a name but
  cannot make a new topic. An ambiguous or unknown reference gives
  an error with the topic list, and the tool starts nothing.
  The edit tools use the stricter `existing` rule ("The agent's edits").
- A topic that only a child or a job names holds no message; it is
  listed while that work lives ("Identity and entries").
  `spawn_agent` and `async_bash` restore an archived topic when they
  start, with no notice, as a post does; a refused call restores
  nothing.
- A root's job that the `bash` tool moves to the background takes a
  topic from the running turn's set at the move: the one member of
  a set of one; with several, the first member at once, then the small
  model's choice among the members ("The small model"). With an empty
  set it uses the session's first topic, if there is one. Otherwise
  the job has no topic, but still sends its notices. A reload's move
  takes the same path. A batch or a notice carries the topic that the
  job had at delivery, if any. This is all that a load reads, so the
  choice has no record of its own.

### The agent's posts

In a root session the agent talks to the user only through the tool
`post_message(topic, message, input_refs?)`. Its plain text stays
visible only as an `output` step of a run: in a transcript that has topics, each
text block of the model's message is a block of type `output`. So each dispatch on a `text` block
reads prose only, and an `output` block is a step wherever a step is
made. A subagent's transcript has no topics: its text is prose, also
the text that a fork copied from a root, and a copied `post_message`
call is a plain tool step. Only the root has `post_message`,
`list_topics`, `archive_topic` and `rename_topic`.

A post is an item of the existing kind `assistant`, with one `text`
block and `post` naming its call, placed after the model's item. So
the page handles it as it handles prose: rendering, the reveal,
`text` records with a suffix, unread, the counted message of a history page,
find, copy and quote. Its call stays a `tool` block with `post` and
its topic. The call's `koa.message` entry holds its topic, its time
and its text, and it is the source of the post after a load. The index
makes the row of a post at its call when the answer is stored, and shows
it when the entry is there and the call did not fail. A post that a
script makes, such as a codemode
`tools.post_message`, has no `post_message` block of its own: its row
stands at the entry. The call's id joins the two, so a post never gets
two items. An entry with no text makes no item.
A post does not end the turn: the agent can post several messages,
into different topics, in one turn.

In the first post that answers an unfiled input, the agent gives its
numeric entry ID in `input_refs`, even for one input. It takes the ID
only from the `[unfiled input ID]` line, not from the message body.
The list names exactly the inputs that the post answers. The agent
answers unrelated inputs separately and omits `input_refs` from a
post that answers none of them. Inputs that need no post can stay
unfiled. An input can be filed by a later turn if it is still unfiled.
The same rules apply to a direct call and a call through `codemode`.

**The post reminder.** At the end of a root run (`onRunEnd`), koa
checks for a post after the last user message that needs one. When
the queue continues the work at once, the check waits for the end of
the last run (the document `koa.unsettled`). koa reads the entries in
order, after the last abort mark:

- Only user messages that came with a topic count, including user
  steers. koa uses the message's current topic after moves and merges.
  It skips messages in archived topics. An archive thus leaves a
  request in another live topic pending. A rename or a refused edit
  does not remove the need for a post.
- Peer input, unfiled input, reports and notices, including a cleanup
  steer, do not count. Until the first user message that counts, koa
  skips typed input that starts with `/` or `!`, but not spoken input.
- Each message that counts sets the pending topic. A stored
  `post_message` call, even one that fails, or a stored post from a
  script clears it, whatever the post's topic. Neither edit tool counts
  as a post.

If a post is still missing, koa submits a hidden reminder that names
that topic by id and current name. It starts one more run. Its id has
the answer's number, so a crash cannot send it twice. It cannot cause
another reminder by itself. koa sends none after an abort, an error
or a stop.

- **The stream.** pi-ai parses a tool call's partial arguments on each
  delta, but a partial string does not say whether it is complete: a
  prefix of a name can equal another topic's name or an old alias. So
  while the call streams, the post is only the pending "post to …"
  step, and no post item exists. The transcript resolves the `topic`
  argument only when it is complete: when a later key follows it in
  the parsed arguments (its parser adds a key only when its value
  starts, after the string before it closed), or when the call's
  arguments are complete (`toolcall_end`, or the message's end).
  A known topic then makes the post item, with the text so far, in
  its topic, and its text grows from there; the schema names `topic`
  before `message` for this, and a call that writes `message` first
  shows its post whole at the end. The post item goes out whole, with
  its topic as a load gives it, when it is placed and whenever its
  topic changes; between those, its text grows by suffix patches to an
  item that already carries the topic, so live and a reconnect place
  it the same. A post into
  a topic that the call makes shows whole at the execution, so it can
  follow a later call's post of the same message.
- **The execution.** Under the view lock, `post` checks that every
  reference is a distinct, safe integer entry ID for an input that
  is still unfiled in this session. It then resolves the destination
  ("Topics of work"). One commit makes or restores the topic as
  necessary, updates the read floor if necessary, and stores the
  post and one `koa.message` filing for each referenced input. Each
  filing records the input's time and first topic line. The items
  follow from that commit. A move of a post also changes the topic
  of its call's block, but does not move the inputs that it filed.
- **Replay.** Under the same lock, `post` first looks up its call ID.
  If the post is already committed, the call reports its saved
  destination before it checks the text or the input references or
  resolves the requested topic. It writes no entries, files no input
  again, and does not ask for reply annotations again. If the commit
  did not occur, the call can try again with the same references.
- **A failure** empties the post item: its block becomes the empty
  text block, which every consumer skips. The call shows as a failed
  step. An empty message, an ambiguous name, an unknown topic ID or
  an invalid, duplicate or already filed input reference changes no
  entry. If the commit fails, no input is filed.
- **An abort** during the stream also empties the item and appends no
  entry. The stored answer has a part of the arguments of the cut call,
  and the index does not read them.
- A post item is final when its call has a result or will not run.

**On the page.** An `output` step has the thinking step's shape,
with the word "output" in the name's place; it is one step for each
stretch of text between two tool calls, does not open by itself, and
its open body is as open thinking, with no height limit and with the
fold of a long code block as in a reply. A post is a plain message
with no mark; in its own chat its call has no step, so the post splits
the run where it stands. In every other chat the call is the step
"post to NAME", NAME in the topic's colour, and a click on NAME shows
that topic; open, it shows the text. `shownInTopic` in `koa/runs.ts`
hides the call only where the message is its display: in its topic's
chat, while the call runs or after it ended with no error. Because the
segment before a post is filed to the post's topic, the step shows
only where that segment also shows: a segment with posts to two
topics, or a failed post. A failed
post, and one that did not run, is the same step in every chat, its
name in the error colour, and open it shows the tool's error line,
then the text. A call whose topic did not resolve (an unknown id, an
ambiguous name) carries the given name instead of a topic, cleaned to
one line; its step shows that name as plain text, with no colour and
no link. A post into a topic that is not on the screen is unread until
that topic shows it.

A turn that ends with text and no post shows only its `output` step;
the page adds no hint. A post gets the question controls of
`pi-infer-questions` as a reply does: koa asks the producer for the
annotations of the post's text and stores them under the post's call
id ("Reply annotations").

### The agent's edits

`list_topics` gives one line for each listed topic: `topic ID: NAME`,
with `(archived)` after the name of an archived topic. Only the root
can use `archive_topic(topic)` and `rename_topic(topic, name)`. There
is no restore tool. A rename keeps the archive state and records the
name as the model's. Before lookup, the tool checks the new name as
the page does: after normalization, 1 to 200 characters and no
control characters.

Under the view lock, `resolveTopicRef` with `existing` checks the id
first. A known id must still name its own topic. A dropped or merged
id is an error, even if it is now another topic's name. If the text
is not a known id, even if it has the form of one, it must match
exactly one current name after normalization, without regard to case.
Archived and hidden topics count. The lookup does not use aliases
or search context lines. An unknown or ambiguous reference gives an
error with the topics and their ids. Neither edit creates a topic,
restores one or makes a hidden topic appear in the list.

Before it resolves the topic, `commitToolEdit` checks the receipt
for this tool task (`koa.tool-edit`, keyed by `api.taskId`). On the
first call, one commit stores the result and any `koa.topic` edit.
A success names the topic id. An unchanged value and a lookup error
also get receipts, but no edit. A replay returns the stored text or
error without another lookup or edit. So a replay after a crash
cannot undo a later change by the user.

Neither tool posts, sends a topic notice or asks for cleanup. Before
it archives a topic, the root must post any answer the user needs and
clean up unneeded subagents and jobs. The same rule for silence applies
as for a user's archive ("The user's changes").

### The agent's view of topics

The facts of topics are not in the model's context, so a hook of the
root (`beforeRequest` in `koa/koa-agent.ts`)
inserts a separate line before the input at each request:

- `[topic ID: NAME]` for a user message or a delivery from an agent
  or job with a topic;
- `[unfiled input ID]` for an unfiled input, where ID is the numeric
  entry ID, not a row seq or submission ID.

The topic line is made once. It is stored with the message (`line`
in the entry's data), or in the `koa.message` entry that first files
it. After filing, the next request puts the stored topic line in
place of the unfiled line. A later rename, move, archive or merge does
not change the stored line. The line has no mark for an archived topic.
A spoken message has the suffix " (spoken)" ("The spoken request").
A message with a stored person has ", from NAME" before that suffix
("Who wrote a message").
An import writes the lines with the names at its time. A fork has the
stored lines because it has the entries.

koa marks the first content block of an unfiled input with its
submission ID (`koaInput`). The hook uses that ID to find the entry,
even when several inputs have the same timestamp or other hooks add
or drop messages. For unmarked context messages it matches the
remaining entries by timestamp in order. The hook removes the marker
before the provider request, also in a subagent. A subagent gets no
topic or unfiled lines.

When the model posts or starts work under a name that is no topic now,
the topic of a line with that name gets it. "New topic" counts only in
the lines of the current run. When two topics had the name, the tool
gives an error with their ids. An id always wins.

One guideline tells the root what the lines mean, how to post and
how to edit a topic and clean up its work.

### Who wrote a message

Several people can use one ko server, and ko names the person of each
request: a page's in `Ko-Person` (`person(signal)`,
design-node-app.md, "The API"), a `ko prompt`'s in the sender of the
message. A prompt from a pane has no person.

- koa stores the person (login, display name, owner) in the entry's
  data, as at the time of the send. It does so only when the writer is
  not the owner, or when someone other than the owner wrote in the
  session before. So a session of one person has no new byte in its
  entries, rows, lines and prompt, and a message without a person is
  the owner's.
- The line for the model has `from` exactly when the entry has a
  person: `[topic ID: NAME, from Ana Lind (ana) (spoken)]`,
  `[unfiled input ID, from Ana Lind (ana)]`. The login is always there,
  so a line depends only on its entry, not on who else has the name. A
  stored line never changes.
- From the first message of a second person, one more guideline tells
  the root what `from` means, to answer the one who asked, and that a
  name is not a permission. The provider's cache misses once then.
- The state's `people` has each login that wrote in the session or waits
  in its queue, and it is absent until one of them is not the owner. An
  owner without a stored person is there with the account's login. With
  `people`, the page shows the short name in the time's cell of each
  user message and waiting message, also at the viewer's own (user
  decision). In the root view a row without a person is the owner's. In
  a subagent's view it can be the parent agent's task, so it has no
  name.

**Each person's marks and drafts.** Each person has their own read
state and their own drafts in one session. A request without a person,
or with the owner's, is the owner's. koa knows all others by login.

- A `koa.seen` entry of another person has the login in `person`. An
  entry without it is the owner's. A person starts with everything read:
  the first open of the root's feed, or the first prompt, writes a floor
  at the newest stored post. The rules of a read, a merge and a move
  apply to each person alone.
- The feed sends each client the `unread` record of its person. The
  Inbox threads are one list for all clients: a thread has each post that
  is unread for the owner or for a connected person. A client filters
  them by its own `unread` record.
- The topic records and the root's record have a label for each person
  with a floor (`labels`, protocol.md section 6), `null` at zero. `label`
  is the owner's count, and ko shows it to a person without a floor.
- The drafts of the other persons are in the document
  `koa.drafts.people`, by login. `koa.drafts` holds only the owner's.
- The queue, the dialogs, the prompt history and the notices with their
  read state are shared. Each person can answer a dialog, stop work and
  remove a waiting message. The first answer counts.
- An action on a shared thing adds a notice with the short name of the
  person, such as `Ana archived the topic "X"`: an edit of a topic, a
  moved message, a stop, an answer, and the removal of another person's
  waiting message. The model's own notice of a topic edit then has the
  full name in place of "The user". While only the owner is in the
  session, there is no such notice and the model reads "The user". A
  stop from ko's sidebar has no person, so it adds none.

A session that only the owner opened has no new entry, document or
field from this.

Limits: a subagent's model gets no names, because it gets no topic
lines. A terminal agent gets keys, so it gets no name either. A prompt
that the page has just sent shows no name until its row comes.

### The small model

`koa.topics.model` in the global settings names one small model
(`provider/id`, or `off`); the tree builds one call path for it on
the shared model runtime. Each tree reads the setting when it
starts, so `/reload` takes a change. A move to a new host cancels the
calls in progress. The setting has two uses,
each with the naming deadline, one warning for each tree on a
failure, and no call under `off`; `koa/koa-topics.ts` holds their
prompts and parsers.

A name. At the first user message of a topic with no name or only
the name of a `!` command, koa asks for a name from that message
and does not wait. A saved first-topic claim prevents the call. Only
one call can run for each topic. A rename by the user or by
`rename_topic` cancels a pending call, so its answer cannot replace
that name. A merge of the topic into another, a drop and a change of
session also cancel it. A topic with no name reads "New topic". A
failure, a timeout and an answer that cannot be used give no name.

The topic of a moved job, in a turn whose set has several members.
It reads the command and, for each member, its name and the turn's
newest row of that topic, and answers with a number of the list. It
runs after the move's handoff, so the tool call does not wait; until
the answer the job has the first member. An answer that differs
moves the job's row once; it never makes a topic or names one
outside the set. A job that ended and a session change drop the answer.
Only the move starts it, never a load.

The small model does not file inputs. An unfiled input takes no topic
from earlier exchanges with its sender.

### The user's changes

The page's calls for a name, an archive or restore, a merge and a
message's move are `topicsName`, `topicsArchive`, `topicsMerge` and
`topicsTurn` of `koa/koa-api.ts`. A change writes a `koa.topic` entry
or, for a move, a `koa.message` entry. A merge or a move also writes
read state where necessary ("The read state"). By default a merged
id acts on its target and an unknown or dropped id is refused.

**The exact topic.** Every archive and restore from the page sends
`exact: true` and the desired `archived` value. Under the view lock,
the host looks for that id in the current list, without following a
merge. If a valid id is no longer listed, for example after a merge
or a move that emptied the topic, the request succeeds without a
change. A request that changes nothing writes no edit, sends no
notice and wakes no agent.

**An archive with live work.** The user can archive a topic while the
session works. Under the same lock, the view checks the root's live
work in that topic (`liveWork` in `koa/koa-status.ts`). It counts
all open subagents, even those that have reported, and all running
jobs, including services. Nested work takes the topic of the root's
direct child. The check follows merges and skips subtrees that are
stopping, ended jobs and work in other topics.

If work remains, the view submits one hidden `koa.topic-notice` as
a steer with `wakes: true` instead of appending a notice. The session
admits the steer and stores the archive in one commit ("The session").
The notice wakes an idle root, also after a change of place, or steers
a busy root without an abort. The archive itself stops nothing. An
abort after delivery does not send the steer again.

The notice gives the name and id of each subagent, job and service,
and the owner of nested work. The root checks what must continue and
cleans up only what is no longer needed. If the topic may have
changed, it checks `list_topics` first.

Cleanup is silent. The root must not post about it, even when later
reports or notices arrive. It posts there only if work must continue
there: a post restores the topic. The steer is not a user message or
an unfiled input. It makes no chat row, unread post or post reminder.

**Passive notices.** For an archive without live work, a restore, a
rename, a merge or a move of a message from another topic (not a
post), the view uses `append` after the edit. The hidden notice
starts no run and has no row. In a run it waits for the next step.
An archive notice says to post there only with new input. A rename
gives the old name, a merge names the source by name and id, and a
move gives the first words of the message and its source.

Both kinds of `koa.topic-notice` carry the topic id in `details.topic`
and start with `[topic ID: NAME]` in their own text. A merge names its
target. The context hook adds no second line. The names stay as they
were at the change. A compaction can summarize a notice away;
`list_topics` gives the current list. Only the user's changes send
these notices, not the agent's edits, an automatic restore or a name
from the small model, a command or a post.

A move names its row by the feed's epoch and seq. A user's message,
a filed agent message with no work topic of its own, and a post
can move. The view appends a `koa.message` entry for its key with
the new topic. Each message moves alone: an answer does not follow
its question, and the steps follow their messages by the filing
rules ("Where the work shows"). A move puts one
`retopic` item in the transcript, with the one row and its new topic;
the stage restates the rows of both topics and names the move in the
`rows` record (`moved`), which the page's landing reads. A merge has
no item: the state lists each merged topic with its target, the
host's rows already carry the target, and the merged topic's scope
is gone. The page keeps the aliases for its selection and drafts.
A page that shows a merged topic goes to its target from the state
alone.

### The page

The page keeps the host's row lists of every topic and the Inbox's
threads ("The row feed"), and shows the list of the selection. The
host projects: its stage takes the filing of its index
(`koa/koa-history.ts`) and the rules of `koa/runs.ts`
(`selectTopicRows`, `shownInTopic`). Runs, the layout table, find and
copy work on the shown rows.

History is per selection. The reset's lists and the live feed hold
every topic, because the page needs every topic's rows for the marks
and a selection switch must cost no request; under a list's start
the page asks for the older rows of that topic with the `rows` call,
and the host's answer joins the list with no projection in the page.
A move or a merge reopens a topic's history, so the page asks again.

The root's selection (`RootSelection` in `koa/records.ts`) is the
Inbox (the selection `all`) or one topic; the Inbox is never a topic
id. A new session, and a session with no saved selection and no
`topic=` in its URL, opens on the Inbox. A selection switch is a view switch with no
feed reset and no request: the page draws one frame with the new
projection, the landing and one write ("The scroll contract"). From a
child's or a job's view, a topic pick returns to the root in one
frame with that topic, with no request ("Views"); a return by the
view bar keeps the root's last topic. `koa/page/topics.ts` keeps, for each session, the
selection, the topics of its last state and the aliases of merged
topics, and it is the one owner of the aliases. The Inbox stays
selected through a merge, a move, an archive and a send that makes
no topic. A selected
topic that was merged shows its target; one that was dropped shows
the Inbox. An archived topic can still be selected and read, from
its row; only the Inbox and Control-Tab leave it out.

The Inbox shows one thread for each live topic; the mockup
`app/design/koa2/inbox.html` draws its states, and
`app/design/koa2/NOTES.md` ("Inbox: All topics as threads", with
its rounds) gives the rules. The page makes, for each topic, a title row
(the name, its unread count and the time of its last activity), the
topic's last delivered user message, its unread posts, or with none
the one last post when it comes after that user message, the
topic's waiting prompts ("Waiting messages") and a one-line reply
field. The thread's candidate rows come from the host; the page's
read ledger chooses among them. Messages stand oldest first. Only posts and user messages
show: no run, step, notice or topicless row, and no chips line, no
"new messages" line and no Latest (user decisions). The user
message and a read post are cut after 3 lines and an unread post
after 6. A cut ends under the last whole line at or under that
limit, so no line is ever cut through (user decision, after a demo):
the page reads the message's line boxes, of text and of replaced
blocks, when it measures the row, and when the first box is taller
than the limit it cuts at the limit. Every cut message has a "show
more" control under its text, which opens it whole in place and
reads nothing; a message that fits has none. A find match inside a
cut opens it the same way. A time is a clock time for
today and the widget's day label and the clock time for an earlier
day, such as "17 Dec 14:32" (user decision), in a fixed column on
one line. A thread's title shows no time: its last message has one
(user decision).

The Inbox reads nothing: no scroll, focus, "show more" or find marks a
post read (user decision). A click in a thread shows its topic,
where the usual read rule applies, except a click on a reply option,
a link, "show more", a code copy control or the reply field. A send from
a thread's reply field is a send of that topic's chat: the page
switches to the topic first and the sent row slides there from the
field's place ("The slide"). A reply
option in a shown post writes the quote and the answer to that
thread's draft and focuses its field; it does not send and does not
switch.

The threads stand in the widget's order of the live topics, one
order for both (user rule): the topic's time from the state, newest
first, with the widget's day groups. So a post in the last thread
moves that thread to the top at once, also while the Inbox is shown,
unless one of the holds of the order is active (below, with the
widget). The Inbox opens at its top as a
reader; it does not follow its end and keeps no saved position. At
its top it stays there when the order changes, so the thread that
comes first is in view. While the composer is at the top edge the
scroll position stays. Scrolled further down, the row at the top
edge, also a reply row, keeps its place on the screen and the others
move around it; near the end of the page this can leave room below
the last thread. Selected text inside one thread stays selected when
that thread moves.

The host's threads hold a topic's last user message and posts also
when the reset's lists start after them, so the Inbox asks for
nothing. A topic's chat that opens on an unread post loads its own
history first.

The Inbox's composer is neutral and
makes a new topic with each send, a prompt or a `!` command, and the
view goes to that topic (the user's rule; a known slash command makes
no topic and stays). A prompt's switch is a
selection switch in the frame after the Enter, to the topic id that
the page minted (the provisional selection in `koa/page/topics.ts`), before the state
lists it: the local row ("The local row") lands in the topic's chat
as in "The send". The server picks the topic's colour from rows that the page
does not see, so until the state lists the topic its chat, its
title "New topic" and its composer have the neutral ink of the
new-topic composer, with the same geometry, and take the colour in
place (design ruling). The widget and popup show a neutral "New topic"
at the top of the live list. When the state lists the topic, the row
gets its colour and actions without moving. If the state first names
it as a merge alias, the selection and draft follow the alias. A refused send stays in the minted topic's view
with the text in its composer; when the user leaves it unlisted, the
minted id goes and the draft goes to the new-topic draft of the
Inbox. A `!` command still switches after its answer, the
topic in the state and its card (`commandTopicSend` in
`koa/page/page.ts`): its card is held out of the Inbox until then,
and a take-back, a failure or the user's own selection switch drops
the pending switch.

The new-topic composer is the first row of the Inbox, with its foot
line, and it scrolls with the threads, in the wide and the narrow
form (user decision); in a topic's chat it is the bottom dock. The
widget has one top in every view, so no row of it moves at a view
switch (user report). In the wide form the Inbox has a title line in
flow at its top, as a topic's chat has, and the composer follows it.

The name of the thread at the top stays in sight while the user
scrolls, in the wide and the narrow form alike (design ruling; user
rule for narrow: a name never crosses the head, it pushes the one
before it up and becomes the head). The title is `position: sticky`
at the pane's inset top. The rows are absolute and windowed, so no
element holds a whole thread: the title's row keeps its measured
height, and a carrier in it reaches from the title to the bottom of
the thread's reply field, from the table; the title sticks inside
the carrier. So the browser, not a script, moves the title: a
position that the page writes in its frame follows an asynchronous
scroll late, and the title would jitter. The browser also pushes the
title off when the thread ends, with its line and shadow; in the gap
before the next title nothing stands at the top. The stuck title
changes no layout; it has the opaque page fill, and its 1 px line
and a shadow under it show while it is not at its flow place, also
while it leaves. In a wide pane the line and the shadow run on past
the column's right edge into the gap before the widget, less 4 px,
and fade out there; the fill stays the column's width, and the
transcript lets a row overflow sideways only while a title is stuck
(a wide table scrolls inside the text width). In a narrow pane the
stuck title is the head: it carries the toggle of the popup and the
marks at the right, and a title that is not stuck shows its count
instead; the agent's name heads the list above the first
title in the same way. A thread's title has no underline, in flow or
stuck, and a click on it shows its topic, in both forms. The host's top inset is paper in every view:
one fixed strip with the page fill, over the pane's whole width and
under `#topics` and the popups, so no row shows above a head ("The
top inset is paper" in the notes).

In a narrow pane the chat has the pane's whole width: no measure cap
and no reserved gutter. Every band, field and head runs from edge to
edge, and the text, the times and the marks keep the side inset from
both edges (user decision; design ruling).

The Inbox's title is the agent's name after an "@": the session's
name as the terminal title shows it, "koa" when it has none, and it
follows a rename. The "@" is part of the name, in its colour and
weight (user decision; designer's ruling). A topic's chat in the
root view, wide or narrow, has the title `‹ @AGENT TOPIC` (user
decisions; the form is the designer's ruling): a word gap and the
colour part the two, with no separator. The agent's name stands on the text edge with the box that
it has in the Inbox, so it does not move at a switch, and "‹" hangs
in the inset left of it. "‹" and the name are one link, named
"Inbox", which shows the Inbox through the same action as the
widget's heading; the widget's heading stays "Inbox". A two-finger
swipe right in a topic's chat is the same action (user decision,
`koa/page/topic-swipe.ts`). WebKit gives a page no gesture phases,
so one swipe is one burst of wheel events, which a 200 ms pause
ends; the burst acts once, when its motion to the right passes
80 px and is more than twice its vertical motion. A burst that
starts vertical, in something that scrolls sideways, in the
composer or a field, or with a modifier (Control is the pinch) does
nothing, so does the rest of a burst that a view switch crosses,
and the listener never takes the wheel, so scrolling is
unchanged. Kido.app leaves WebKit's back gestures off, so nothing
else reads the swipe. The Inbox and a child's view have no swipe. The topic has
the room first: the agent's name shortens to "@", four characters and
"…", then the name goes when the topic would get less than
6ch, and only then is the topic cut. The marks at the line's right
keep their width. A chat with no title and a child's view have no
link: a child's path row is its breadcrumb. In the narrow form the
topic's name opens the topics popup, and a second click closes it: a
faint chevron follows that name, 6 px after its box: the "‹" glyph
turned down; it is part of the name's button and is never cut. In
the narrow Inbox the popup has its own button, named "Topics", in
the place of the "‹": the same glyph, "›" while the popup is closed
and "⌄" while it is open, faint while closed and in the text's ink
while open or under the pointer; there the agent's name is plain text and a thread's name has
no chevron (user decisions). Every chevron of the header is the one
"‹" glyph at the title's size, turned about its ink's centre, so a
change of state does not move it, with that centre on the middle of
the title's x-height; the left slot's forms share one centre, the
one that "‹" has (design ruling).

A topic's name in the transcript, its chat's title and a thread's
title, has an "archive" or "restore" control after it, on the name's
baseline, the widget's own control and action. Its place is reserved, so the name never
moves; it shows while the pointer is over the title row or it has
the focus, and always without hover. It is absent where the widget
offers none (a provisional topic). An
archived thread leaves the Inbox at once: the rows above it keep
their place, and when its title was stuck the next title lands at
the top; the room that this needs at the end goes only when its
removal moves no row in view. A chat that archives its own topic
stays and offers "restore".

An Inbox thread with unread replies also has a "mark read" control
on its title, after "archive" (directly after the count where the
topic has no "archive"), in the same style and with the same
visibility; its accessible name is "Mark NAME read". It reads the
whole topic through the read path of a reply that the user reads:
the page reports `seen` with the newest post time of the topic's
`unread` record, also when the page does not hold that post yet, and the thread
becomes a read thread at once, as after another client's read. The
title keeps its place, the rows below move up, and the Inbox keeps
its order; when the title was stuck, it lands at the top. It has no
undo, because the host keeps only a later read time, and there is no
"mark all read" (user decisions, "Inbox: mark a topic read" in
`app/design/koa2/NOTES.md`).

Neither a topic title nor a stuck thread title shows a bar. The
bars stay on messages. The Inbox's new-topic composer and reply
fields use the opaque page colour and have no left accent bar. While
content is behind a head, its 1 px line shows with a shadow under
it, a fixed gradient of the designer's whose opacity follows the
line (user decision, option B in "Scroll edge" in
`app/design/koa2/NOTES.md`); it changes no layout and no read area.

A draft, text, attachments and the editor's selection, belongs to
one target (`DraftTarget` in `koa/page/page.ts`): a topic, the new
topic of the Inbox's composer, or a child view. A topic's chat and
its thread's reply field share its one draft, so there are never two
writable copies. The fields are stops of row mode and no Tab stops
("Keyboard navigation"). A field at rest is a static row that shows
"Reply" or the draft; one inline editor exists and moves into the
field that takes the focus (user decision), so a reply row is never
moved in the DOM. A focused field keeps its row through a stream and
is not windowed away; when a reset removes it, the focus goes to the
composer.

A draft is never thrown away: when a topic is merged its draft is
added to the target's, when it is dropped to the new-topic draft,
and an answer that gives text back (a take-back, a failed send, an
external editor's result) goes to the draft of the target that the
request captured, resolved through the aliases at the time of the
answer. So the answer and the state can come in either order. A
send clears only the draft revision that it submitted, so text typed
while it is in flight stays. The editor that sent empties in the
frame that mounts the sent row (user decision), so the text is in
one place in every frame: for a prompt the frame after the Enter
("The local row"), for a command its answer or its row; a failure
gives the text back. The dock or the field takes its new
height in that frame, which moves no row: the dock covers the chat
and the field is in the slide's tail. A draft whose topic has a send in
flight does not move until that send ends. Sends are independent per
target: a pending send blocks only its own target, and its answer is
routed by that target, not by the chat or the field that has the
focus. An upload belongs to its target's draft: a focus change
between fields of one topic keeps it, a change of target cancels it,
and a late answer never attaches to another target.

A reply field shows its draft's attachments in its own chips row
above the text, the same row at rest and with the focus, so a focus
change moves nothing; the dock shows only the new-topic draft's. A
paste goes to the field with the focus. A drop goes to the field
under the pointer, a reply field or the dock, and takes the focus
there; elsewhere it goes to the field with the focus. While files
hover, only that target is marked: a reply field takes its focused
look and an overlaid "Drop to attach", so no row moves, and the
dock shows its row only while it is the target. A reply field is
bound by its key and its topic. The refusal of attachments to a
command stands in the field's chips row; the timed folder notice
stands in the dock, whatever field took the drop.

The widget gets facts and an order from koa and owns the rest (the
one mark of a row, the time's form, "New topic", the rename field).
koa derives the facts and stores none: queued is a prompt in the
session's queue that has the topic, and the unread count comes from the host's
record ("Unread"). A topic works while the turn's open work is filed
to it, its `!` command runs or one of its children works; it waits
while a dialog of the agent is open on it or one of its children
waits. A waiting topic's mark takes the time's slot; a working topic
has no mark of its own and shows what an idle one shows, so the
widget has no working dots (user decision). A topic that works or
waits can be archived like any other (user decision).

A topic's subagents and jobs stand under it in the widget; the
designer's notes ("Subagents and jobs under their topic" in
`app/design/topics/NOTES.md`, and "Inbox: All topics as threads" in
`app/design/koa2/NOTES.md` for the look without the rail) give the
look.
A child stands under the topic of its `spawn_agent` or `async_bash`
call; a nested child under the topic of its ancestor that the root
started; a merged topic's children under its target. Every child has
a topic, and its live work keeps that topic listed, so the widget has
no group for children with no topic. The
root's children are the sidebar records themselves: `topicProjection`
in `koa/koa-main.ts` reads the same walk as the record derivation
(`liveRecords` in `koa/koa-status.ts`), without its budget. So a
child is in the widget exactly while its record exists, with the
record's path as its id, its view's id (the id that a request's
`view` and `state.view.id` use) as the row's key, and the record's state; an ended job or a
stopped subagent leaves the widget in the same state that removes its
record. A subagent whose turn settled stays, with the state `done`.
A working child has a green circle and a running clock. A service
job keeps both while it runs, although its sidebar state is idle.
A waiting child has a warning circle and a failed child an error
circle. An idle subagent and an ended child have no circle or clock.
Their rows keep the same 6 px slot for alignment and have distinct
accessible labels, "idle" and "ended". A child's duration and
the folded "+N" have the type of the topic's time, and every status
circle (`.ko-dot`) is 6 px at each font size. The selected
topic lists its children as rows that open their views; another
topic shows marks only for children that work, wait or failed and
for running services. At each level a child with a mark, or with a
descendant that has a mark, comes first. The order within each group
is stable (`koa/page/topics.ts`). An idle subagent does not count as
working. "+ N more" folds only the rows after the sixth and after
the last child with a mark (`kidFold` in `webview/ui/topic-row.ts`).
The list opens the fold if it would hide the selected child.

**Context menus.** In the wide list and the narrow popup, a
right-click or Control-click opens a native menu with one item:
"Archive Topic" on a listed live topic, "Unarchive Topic" on an
archived topic, and "Close" on an individual subagent or job, also
the one in view. It does not select the row. The Inbox, a provisional
topic, a topic being renamed, the child dots, buttons and folds have
no such menu. Text selection works in the rename field but not on
the rows.
Without `ko.contextMenu` the page leaves the default menu alone
([Context menus](design-node-app.md#context-menus)).

The page checks the row before it opens the menu and again when the
choice comes back. It needs the same ready root view and session,
with no switch in progress. A topic must still be listed under its
own id with the same archive state. A child must still have the same
record, view id, kind and topic. A dismissal or a stale choice sends
nothing. The page ignores `stale` and `view_gone` refusals and shows
other errors only while the same root is current.

The topic choice uses the exact archive ("The user's changes").
`childClose` names the child's record path (`record`) and view id
(`child`). The host requires the current root view and session. Both
ids must match one live, closeable child in `liveRecords`, before the
sidebar's budget applies. Empty ids and missing or mismatched rows
change nothing. In particular, an empty record cannot close the pane.
A match has the same effect as a sidebar close: stop the subagent's
subtree and tell its parent, or request a user stop of the job
("Background jobs").

The order is the newest activity first, and it follows every
activity. A topic's activity is the later of the time of its newest
message and the newest start of a subagent or job that the root
agent started in it, which the session side gives as the topic's
time in the state (`Topic.at`, so the phone and the sidebar's
topics follow it too). A subagent starts at its `koa.agent` entry and a
job at its first `koa.job` entry. A start is not unread,
and an end, a state change, a step and the work of a nested child
are not activity (design ruling: a nested child keeps the topic of
its ancestor that the root started). A message's time: a user's
message from its send (also while it waits in the queue, by the
queue record's send time), a post from its start (its stream is not
new activity, and its entry keeps that start), and a notice that
belongs to that topic alone. A run's steps, a session-wide row, a
rename, an archive, a merge, a move and reading a topic are not
activity; a merge's target stands by its newest activity. A topic
with no activity has no date in the widget and sorts after topics
with activity. So every
page and a reload see one order. The heading "Inbox" is always the
first row, with no count; archived topics stay under the heading
"Archived" by the same key.

The live topics stand in groups by the local day of their activity
(`createTopicOrder` in `webview/ui/topic-row.ts`): today's topics
have no header, then "Yesterday", then a date such as "16 Dec". A
topic with no activity is in today's group. The groups follow
activity and roll at local midnight; an empty group has no header.
A topic in today's group shows its clock time, and so does a topic
in a dated group, because the header gives the day. A date row shows
"archive all" while the pointer is over it, which archives at once
each topic of its group that the archive control of one row accepts
(design ruling: one test, not two). The widget has no rail: the
names, the date headers and the headings share one left edge (user
decision).

The order follows koa's order at once, except while the user is in
the middle of something (user decision). The order holds, so that a
row never moves under the user:

- while the pointer is over the wide list, during a drag, a rename
  and while the list has the keyboard's mark;
- while the narrow form's popup is open;
- during a Control-Tab walk until Control goes up;
- while the Inbox is shown and is scrolled down from its top;
- while the Inbox is shown and a thread's reply field has the focus,
  or a completion or picker that was opened from it is open. The New
  topic composer does not hold;
- while the Inbox is shown and a message or a reply row has the
  keyboard's mark ("Keyboard navigation").

The Inbox and the widget read one order with one set of holds
(`createTopicOrder` in `webview/ui/topic-row.ts`), so a hold of one
holds both. No hold counts while the pane has no focus or the page is
hidden (user decision): the order is taken when the focus goes and
then follows each change, because the user works in another place.
When the focus returns, the holds that are still true count again,
from the order on the screen; a reply field gave its focus to the New
topic composer, so it does not. A new order marks nothing read and
keeps the drafts and the opened messages. A new row that comes
during a hold joins the end of its group, except for a provisional
topic, which takes the first live slot. When the hold ends the list
takes koa's order at once, with no animation. A day change during
a hold regroups at once: each topic goes to the group of its day,
and the groups take the new day's titles and order, but the members
of a group keep their held order.

The page has one day clock (`checkDay` in `koa/page/page.ts`). It
compares the local day on the page's one-second tick, on window focus
and when the page becomes visible, because a timer can fire late
after sleep. A new day re-renders the widget, the narrow popup, the
Inbox and every time in the transcript that omits the date for
today. Control-Tab and
Control-Shift-Tab walk the Inbox and the live topics in the order
that the list shows, from the bottom composer, a reply field or a
mark; the focus goes to the bottom composer of the destination. A
walk skips archived topics and wraps. Command-Shift-N goes from any
view, also a subagent's or a job's, to the Inbox, the destination of
the walk's "+ new topic" stop, and focuses its composer; on the
Inbox it only focuses. Control-N stays the composer's line move.
The key does nothing while a dialog, a lightbox, the model picker,
the session picker or the Control-G editor is open. Kido.app's New Agent has no
key, so the key reaches the page; a plain browser keeps it (user
decision). koa gives the focus back to the composer after a show
and after a pointer action in the widget, except a context menu.

The list is a listbox with `aria-activedescendant`, and Tab reaches
it ("Keyboard navigation"). At a keyboard focus its mark starts on
the row of the shown view; in a child's view, on the child's topic
(`initialTopicMark` in `webview/ui/topic-row.ts`). Up, Down, Home
and End move the mark and do not wrap (`nextTopicMark`), and the
list scrolls a marked row into view by the smallest distance. An
arrow key shows nothing, because a show applies its read rule.
Return shows the marked topic and gives the focus to its composer
(user decision). F2 renames. Delete and Backspace archive or
restore; after a keyboard archive the focus stays in the list and
the mark goes to the next row, so several topics archive in a
series. A keyboard rename or archive passes `source: 'keyboard'`,
and only an action with no source returns the focus. The rows of
subagents and jobs are no stops (user decision), and a printable key
does nothing. Control-Tab is the fast walk that shows each topic;
Tab with the arrows reaches every row, also archived ones, and shows
nothing until Return.

The list shows the first five archived topics in its order and folds
the rest under a "show N more" row; open, it ends with "show less".
The fold shows only when it hides two rows or more, so a sixth
archived topic never hides behind its own control. An archived topic
that is current, owns the shown child, has the mark, is in rename or
has unread replies stays shown in its place, beyond the five. The
open state is one for the page, in the order that the sidebar and the
narrow form's popup share (`createTopicOrder` in
`webview/ui/topic-row.ts`); only "show less" folds it, and a reload
folds it. A hold freezes the rows that it found shown, so an archive
under the pointer does not take its row away. The arrows go over the
shown rows and stop last on the control, which Return or Space
toggles; a drag that rests on "show N more" for 600 ms opens it.
The designer's notes (`app/design/koa2/NOTES.md`) give the look.

The working chip and a dialog of the agent show in every chat while
the session works (`state.turn`). Control-C stops in every chat,
from every region (Escape never stops, user decision), in this
order: a running `!` command that shows there; else,
while the session works, the stop of the run, which gives the queued
prompts of that chat back to its draft; else nothing. The abort
request names its target, a command or the turn. A queued prompt
is a waiting row of the chat ("Waiting messages"): a topic's chat
shows only the prompts of its topic (`QueuedPrompt.topic`), and the
Inbox shows queued prompts with a topic in that topic's thread,
before the reply field. Unfiled inputs have no waiting row there.
Delivery of a waiting row does not change the thread until the next
visit.
A take-back gives the text to the draft of that prompt's topic. At
its delivery the waiting row becomes the transcript row in place.

### The widget in a child's view

A subagent's view and a job's view keep the root's widget, the same
rows at the same places; only the chat column changes (the user's
decision). The switch stays one frame: the widget's update for the
new view is part of the switch's commit, so no frame shows the
widget without its marks or with the previous child's.

The mark follows the view, not the root's selection. The shown
child's row has the neutral strong band and bar, and no other row is
marked, also not its topic (the designer's ruling: one marked row).
The child's topic is open, also past "+ N more" when the child is
under it. A topic row or "Inbox"
returns to the root view with that topic. A click on a child row
shows that child; a click on the shown child does nothing. Its
context menu still offers "Close". Control-Tab from a
child goes to the next topic in the root view, also from a job view,
which has no composer. Rename, archive and merge name the root's view
and session; a topic row or "Inbox" returns to the root on that
topic in one frame ("The page").
In the narrow form the path row carries the title line's marks at
its right (the waiting dot, the count and "N topics"), and a click
opens the same popup with the child marked; the crumbs take the room
that is left.

The widget's data comes from the root's stream, which stays open in
a child's view ("Views"). While a child's view shows, the root's
records update the widget, the root's data and its unread record
only, never the child's chat, its drafts or its state: its listing
and merges reopen the root's coverage, and a merge canonicalizes the
root's rows. Viewing a child marks nothing of the root as seen: a
reply that arrives meanwhile is unread, and the counts go on.

### Limits

- The phone (the `ios-native` branch) shows the host's rows and
  replays `koa/testdata/rows-vectors.json` in its tests. It refuses
  a feed whose `hello` names another schema hash.
- A reconnect after a short gap gets a reset, not the missed
  records: the feed has no replay ring.
- While a send waits, its place is the client's own; the exact place
  would need a list for one subscriber on the host.
- The host's `Step` is the authority for a step's content: the cut bytes of a notice, and a tool part that is pending against one
  that did not run when both are empty, are not on the wire.
- A reply annotation accepts a `text` block only, and a root's model
  item has none, so the questions of a root's model text are not
  annotated.
- After a merge, a new send in the target replaces every pending
  record of that topic for the "own row" rule.
- The landing at a moved message needs the `rows` record that names
  the move before the state. On a reconnect the state comes first, so a page that showed
  the emptied topic shows the receiving topic with its normal
  landing: that user did not see the move happen.
- A merge and a message's move have no keys.

## Voice

Kido.app holds the voice chat; koa gives the context and takes the
spoken requests (`onVoice`, design-node-app.md, "Voice").
`koa/koa-voice.ts` holds both generators and `koa/speech.ts` the text
that a voice reads. The location of a call is the page's own: the
session file, the topic or the Inbox, and the record of a subagent or
a job. A location with another session file fails, also when the
session changes under an open stream.

**Pull.** A generator holds almost no state. It derives its answer
from the tree each time that something changed (`changeSignal`), and
sends what is new. So a rename, a merge, a move, an archive and a
rebuild need no event of their own, and an abort of the call's
signal leaves nothing behind. A stopping koa ends no stream itself:
an `end` or a `fail` would hide that the app went away, and the
closed connection tells it.

### The spoken request

A request is a send of the shown view's composer: a prompt of the
topic, a steer while the agent works, in the Inbox a new topic, in a
subagent's view a message to it. There is no confirmation (user
decision). A job's view takes none. Its text is always plain: `/`
and `!` start no command and expand no template, because a
transcript must not run one.

The message has the mark `spoken` in the data of its entry, from the
submit on: the input that waits in the store is the same data. So a
restart, a fork, a move and a new index keep the mark, and the index
has no column for it. The import takes it from the `koa.message`
entry of a pi session. A prompt that goes back into the composer is
typed text and loses it. The agent's topic
line shows it, and one guideline tells the agent that the words can
be wrong and to ask before an action that cannot be undone. The page
shows the word before the time (the designer's ruling: a word, as
koa's other small labels). In a subagent's view the page shows no
mark (accepted limit).

The request goes through the composer's own path (`sendPrompt` in
`koa/koa-main.ts`), with a new `sendId`. A refused submit is the
failure of the request. A reload or a restart closes the stream; the
prompt is in the store, so the next koa runs it one time. When koa
closes between the write of a prompt and its answer, the voice reports
a failure although the prompt runs later. A second request has another
`sendId`, so the prompt then runs two times (known limit).

### What the user hears

- A post into the request's topic is spoken once, when it is
  complete: its stored row makes it complete, for a direct
  call, a streamed one and a call from a script alike. The request's
  topic is the present topic of its message, so the listening follows
  a merge and the user's move. A post into another topic is a note
  with the topic's name. In a subagent's view, the last prose of a
  run is spoken.
- A long post is cut, and the voice says that the rest is in the chat.
  Rejected: a summary by the small model, which adds a call and a
  failure to each post.
- Two requests that listen to one topic both report each post, with
  the call's id, and the client speaks it once. The note of another
  topic has an id of its own; else it could silence the request that
  listens there.
- The stream does not end with the turn. The agent often posts that
  it started a subagent, and posts the answer in a later turn. So a
  stream ends at a settled turn when its topic has
  no subagent that owes a report and no job that runs or whose notice
  is not delivered (`owedWork`), and when the end of the run started
  no reminder or report that is still on its way (`settling`). A
  service job does not hold it, and neither does a subagent whose last
  run was stopped or failed, also after a restart (`unanswered`). koa
  has no deadline.
- A stop of the turn and a failed turn end every stream that has its
  message delivered, also with live work. A prompt that the user
  takes back ends its own; the store says so (`submissionOf`), because
  between the queue and its row a prompt is in neither. A prompt that
  stays in the queue of a settled session does not start by itself, so
  its stream says that and ends.
- A dialog is announced without its title, because an extension
  writes the title and can put a command into it. This holds for each
  kind of dialog, also `secret`. The user answers
  in the page only. A dialog of a subagent is not announced.

The close of the connection ends the listening only. It never stops
the turn and never removes the message.

### What leaves the machine

The client sends koa's texts to the provider of the voice model. So
they hold the messages of the shown view and the names of topics,
agents and jobs, and never thinking, a command, a path, tool input
or output, an attachment or a job's output. A running tool is only
its name. koa keeps the context under Kido.app's limit itself, in
bytes because that is what the limit counts, and drops the oldest
messages, because a cut at the end would take the newest. The newest
message is always there, cut if it must be. Code is "(code)" and a
table is its header, because a voice cannot read them.

Three texts need care. A forked subagent starts with a copy of its
parent's messages, so its view tells only what is newer than the
fork. A message of an imported session can have a skill's text and the
paths of attachments in it, so both are removed. A topic
that a `!` command named has the command as its name, so it is
called "New topic".

A failed turn and a refused prompt send the first line of their
error. koa does not write that text: a provider or an extension
does, so the rules above cannot cover it.

## Agent extension, subagents and jobs

### Extension boundary and identity

`koa/koa-agent.ts` is koa's own part of each agent: a durable extension
with koa's tools and hooks, and the sink that the tree and the jobs call.
It is not one of the user's extensions and does not go through their
loader. It takes pane identity, ko, browser mode and runtime facts
from `AgentHost` in `koa/koa-agents.ts`.
Shared data and helpers live in the modules that both sides use;
program modules are reached through the host interface, not imported
into the extension for side effects.

The extension has no state directory of its own and does not read
ko's socket or state directory. It imports shared data modules and
host types, not koa's program modules. Its settings use the `KO_*`
prefix; host launch controls are separate.

The host owns the tree, the inbox, the status publisher and each
agent's jobs. The extension owns the tools and the hooks of a run. Its
ko calls are asynchronous,
except synchronous process-exit cleanup. A blocking call would stop
all agents and delay inbox acknowledgements.

The root publishes session identity and name as pane variables and
conditionally removes them only while the session still owns them.
It removes the optional activity variable but does not write activity.
The host writes root status and title from the root session; koa
holds no view selection. Subagents use status records, not pane variables.
Discovery trusts ko's classified koa-agent status, not a stale variable
on a shell. Resume liveness also checks a live pane's held session id,
since a starting root can be absent from status.



koa's skills are files beside the bundle; koa writes them to `skills/` in
its state directory, because the prompt names the path and a session can
continue in another process. An agent whose tools work in a runtime gets
none of them, because it cannot read the host's files. The ko and koapp
skills are offered only inside ko, and the koa-extension skill also
outside it. A skill adds guidance, not a new tool or server route.

### Addressing and messages

An agent address is a pane plus a session identity. The local tree
supplies in-process relations. ko supplies the sender pane and pane
relation for a cross-pane message. The harness carries an in-process
sender or target in message data; the server does not interpret it.
`koa/koa-inbox.ts` validates and dispatches the pane's one stream.

Scope consists of own children, siblings, ancestors and their siblings,
plus the root agents of peer panes in the ko session. Other panes'
subagents do not list by name. An explicit pane/session address from
a received message can reach one. Report reads are restricted to own
children. `koa/agents.ts` supplies the shared discovery forms used
by tools and page completion.

`list_agents` lists every agent that has not ended. Of the ended
agents, it lists only the newest, by the last registration of each
child or peer, and gives the number of the others in a second text
block. A resume registers the agent again, so it counts as new. The registry records
ended children and peers without limit, so without the cap a long
session gives a result of megabytes. The cap applies only to the
list: address resolution reads all of discovery, so `read_report`,
`message_agent` and a resume still find an agent that the list omits.

Address resolution prefers an exact case-insensitive name, then an
exact identity, then a unique sufficiently long session prefix. Each
step prefers live agents and reports ambiguity. A full mention uses
its parenthesized identity so a reused name cannot capture it. Name
validation and prefix limits are in the extension and shared module.
Registered child names are addresses; changing a session title does
not rename its registration.

A normal message queues for the next turn; a steer can interleave
with current work. Interrupt-and-steer stores its text before it aborts
("The queue of the session"). A repeat aborts nothing, because its id
is known. Notices and job batches steer. They start a turn in an idle
receiver unless it waits after `interrupt()` ("A session in another
place"). In the root, a delivery for a child or a job carries its
work topic when it has one. An agent message or steer to the root
without a topic is unfiled ("Topics", "The agent's view of topics"). Only
user prompts enter as the user's own words; agent messages identify
their sender and relation.

**A message arrives once.** Its id is the id of its input in the
receiver's session ("The queue of the session"), so a second delivery
stores nothing. A tool makes the id from its session and its task
(`stableId`), so a tool that runs again after a crash sends the same id.
A cross-pane send keeps one id for one intent across retries. The inbox
acknowledges a message only when it is stored. Invalid or unavailable
targets are refused. During a reload ko keeps the messages, and the
new host reads them.
The extension never pastes model text into another pane.

The host dispatches user prompts by status-record address. The inbox
accepts a close only from the user, not from another pane.
koa takes no `select` message: each client
keeps its own view ("Views"), and Kido.app drives its pages through
the selection hook. The sidebar names a record alone. It uses the
same live children as `childClose`. A close of a subagent stops its
subtree and informs its parent. A close of a job waits for the stop
request to be stored, not for the job to end. An unknown record
causes a fresh publication. A stop message for the pane shuts down
the root.

### The registry and reporting

The registry of an agent's subagents and peers is the document
`koa.agents` in its own session (`AgentsDoc` in `koa/koa-contract.ts`).
For each subagent it has the name, the file, the directory, the model,
the runtime, the topic, what it owes and how it ended. A fork starts it
empty, so a copy does not own the children of its source. A change of the
document and its entry, such as `koa.agent` for a start and
the report's text, are one commit. The end of a subagent is stored
only for a real stop, so each other subagent opens again at the next
start.

The tree writes the edge `koa.edge` before the extensions are made. The
repository's git-write guard reads it. A fork has the copied entry of
its source, so the document of the same name says whether the edge is
written for this session.

A child owes a report (`owes`) from its task, from each message of its
parent and from each prompt of the user, until a report that is not
interim. The child reads this
fact through its parent; there is no duplicate child-side store.
Work includes text sent by the user in the child's page view.

A child reports the final text of a turn that ends without a tool
call, when it has work to report, no non-service job running or still
to be announced, and no live own child that owes a report. It reports
at the end of the run. It also reports at the end of a turn when
external input is queued: a message or steer from the parent, a
sibling, a peer or an agent with no relation, or a steer or follow-up
that the user typed in the child's page. The session starts the next
turn at once, so the earlier result would be lost. The next turn's
final text is a further report. A report made while work input is
still queued (the parent's, the user's or an agent's plain text) is
interim: the parent records and shows it, but it does not cover the
work, so the child still owes a report and stays live work for its
parent until a report made with no work input queued. Otherwise the
parent would end its own turn and report while the child still works
on the queued input. A sibling's or peer's message is not work for
the parent, so a report that only it released is complete. Input that the child queues for itself, such as
a job's notice or output, a child's report or a system notice,
continues its own work, so the child does not report before it. Aborted or
interrupted turns do not report. Provider errors send an error notice
instead. Empty or repeated text does not duplicate a result. While
live work holds the report, a later final text replaces the held
one.

Only a silent stop can release the held text at the end of a job
without another turn. koa checks then whether the child can report.
If the user stops the job, its owner gets an ending notice as for an
ordinary end. The child reports the result of the turn that handles
the notice, not the held text. Its parent gets the report, not the
job notice.

The id of a report is the child and the number of its answer. The parent
stores the capped notice as an input with that id, and then the report's
text with the state of the child. So a crash between the two sends the
report again and the parent sees it once. After an open a child whose
report is missing sends it (`resumed`).
`read_report` reads the stored text. Reporting does not end a child;
it stays alive until explicitly stopped or its koa ends. A child that
waits for a peer or other external event can report that wait, because
the host cannot infer unfinished work outside its own tree and jobs.

### Spawn, resume and peers

A fresh child defaults to the caller's model and thinking level.
An explicit model must be a model of a configured provider. A resumed
or copied session defaults to its own stored model and thinking level.

The host creates a child's view before it makes the extensions, so startup
dialogs can be answered. It then stores the task as the child's first input,
before the parent's document names the child. The id of the session and of
the task come from the tool's task, so a `spawn_agent` that runs again after
a crash finds the same child. The tree enforces its depth limit. A child in
the same trusted git common directory can receive a one-directory trust
grant from its spawner; for other directories the rules of `resolveTrust`
count ("Startup and the SDK boundary"). The parent's own directory needs no
git. For another one, a git that ends without an exit code, or does not end
in 10 s, gives no answer: the spawn fails, and an open again leaves the
subagent failed with "Start again". When git answers with an error other
than "not a git repository", or is not on `PATH`, the child gets no grant.
If it has no trust by pi's rules either, one warning names it and the
reason, and says that the project's extensions do not load. Subagents that
open together share one git for each directory. The grant is not stored: koa
makes it again from the trust of the open parent at each open. A tree reads
the trust of a directory once, so a withdrawn trust ends at the next start
of the tree, for the subagents too. The grant is not a security boundary
against the agent that chose the directory.

An idle session refuses a user input when no model can answer it. A
spawn then gives the reason to its caller, and a fresh or forked child
leaves no row and no file that this call made. A resumed child stays as it was; it owes no
report for the refused task. A call that durable runs again after a
start tries for 5 s, because the provider can come later. A prompt from
`ko` is refused too; its text and the reason are a notice in the view,
because the stream to ko has no text for a refusal. A message or a
report between agents is stored, and its run ends with the error.

Child files are not in the directory of the roots ("The session file").
A copied file goes to the new role's directory; a continued file stays
where it is.

Continue preserves identity, history and recorded directory. Copy
makes a fork with a new identity and requires a task.
Continue refuses a live session or a conflicting relative and keeps
an own child's registered name. The lock of the file refuses a second
koa that resumes the same session. A session of the user's pi has
another format: `resume_from` and a message to such an agent are refused
with one sentence, except a recorded peer, which starts again in its
own program.
An empty task is allowed only for a continuation and starts no turn.
A root's spawn names the topic of the child's work, and a continuation
keeps the recorded topic unless the call names another ("Topics",
"Topics of work").

A normal message to an ended own child resumes it with that message
as its next work. Steer modes cannot resume an ended child.

**A subagent that cannot open again** at a start, or that lost its
storage, stays in the tree as failed, with its row, its queue and what
it owes, and its parent gets a notice with the reason. A message to it
opens it again, and Start again in its view does the same. A new
subagent that cannot start leaves the tree, and its caller gets the
error.

A stopped
subtree is marked stopping before its close, so it accepts no new
message or spawn and sends no report. The close runs deepest first.
Stopping an ancestor is deferred until the caller's tool returns. A stop
of a failed subagent ends its commands through their run directories. It
cannot see the subagents of that agent, so the result says that their
commands can still run.

A top-level spawn creates a pane with ko's typed koa command, so the
login shell finds the program, and ko decides from the runtime where koa
runs. It has no parent edge, report obligation or subagent lifecycle. The
initial task is a pane variable that the new root consumes and removes.
It takes its spawner's browser mode. It cannot convert an existing
own child into a peer. Server-side launch and placement rules stay in
[design.md](design.md#starting-a-koa-agent).

A root outside a runtime observes peers with a non-sizing, unfocused
client stream. Changed peer facts go into its registry without
notifying the model. The page's agent rows (the `agents` of its
state, which make `@name` links) derive from each agent's scope. Each agent keeps its rows for one generation of the scope. The
generation moves when this stream applies a change of the panes that
can change a link (a placement, a death, a name, or the koa session
of a pane's status), when a child starts, stops or is replaced, and
when the root's session, name or extension changes; then the
agents with a subscribed feed derive their rows again, from a fresh
pane list. So a peer that writes its name after its spawn or resume
ended still becomes a link. A new event stream of an agent derives
its rows when their generation is old; without a live stream of the
panes it always derives them again. At most one
derivation runs for each agent; a generation that moves during it
causes one more. A failed pane query keeps the last rows and retries
with a capped backoff. The state is published only when the rows
changed.
`@` completion of an agent name, the tools and a typed lookup query
a fresh scope. A refused initial connection stops retrying;
a transport disconnect reconnects. A peer that begins and ends while
unobserved is not recorded. An inside-runtime root cannot open this
client stream. A saved ended peer can restart as a new top-level pane
through a normal message, on its saved model and recorded routed
runtime. The starting-pane record prevents duplicate starts within
one process, not between two roots.

Stopping another pane requests shutdown through its inbox and then
uses ko's pane-stop route. A target without an inbox needs explicit
force. Force is not available for an in-process child. A stop's result
is the only ending signal; it generates no child report.

### Background jobs

`koa/koa-jobs.ts` owns the tools `bash`, `async_bash`,
`list_async_bash` and `stop_async_bash`, the user's `!` commands, the
stream batches and the ending notices. Each of these commands runs in the
command supervisor (the next section). `async_bash` starts a background
job; in the root it names the topic of the job, which its notices and
output batches carry ("Topics", "Topics of work"). A `bash` call that
runs for 60 s becomes a job of the same registry; in the root the moved
job takes a topic from the running turn ("Topics of work").

**The registry** is the document `koa.jobs` of the session. A job has its
run directory, how far its output was sent, and its end. A fork starts it
empty. At an open koa attaches to each job that has no end, and sends
what is missing. A supervisor that does not answer says nothing about
its command, so koa tries for some minutes before the job counts as
lost. A lost job gives a notice that the command can still run.

- **A tool of koa runs again after an exit** (`replay: "safe"`). Its run
  directory has the number of its task, so the second run attaches to
  the command that runs or reads its end, and starts nothing. The time
  of the move to a job counts from the first start.
- A move returns a result with the output so far, not a timeout failure.
  A timeout of the call follows the job as its deadline.
- An abort stops a `bash` call. A job goes on: only its own stop and the
  end of its agent or of the pane end it. The close of a koa with the
  reasons `reload` and `lost` only detaches ("Reload, restart and
  failure").

**Who stopped the job.** Stop in the job view, Close in the topic
widget and a sidebar close of the job are explicit user stops. They
request a stop, not an abort of the owner's turn. `stop_async_bash`
and stops as part of a quit, a session change or a subtree stop are
silent. The first stop that koa stores decides which rule applies.
A repeat, a competing stop or a reload does not change it.

**The stop and the end.** koa uses one queue to attach to runs,
request stops and store ends. A separate queue delivers batches and
notices, so a slow delivery does not delay a stop.

- An end that koa has already seen wins over a new stop, even while
  koa reads the last bytes of the log, before it stores the end.
- Without contact with the run, koa stores a user stop as `pending-user`.
  If the run has ended when koa attaches, the actual end counts. If it
  still runs, koa changes `pending-user` to `user` before it sends the
  stop. With contact, koa stores `user` directly.
- `user` and `silent` count as issued stops. A silent stop has no
  pending state, even without contact. koa stores the mark before it
  sends the stop. On recovery it sends the stop again if the command
  still runs. The end counts as `stopped` even if koa finds the exit
  only after a restart. A lost run is always a failure, never `stopped`.

**The ending notice.** An ordinary end gives one notice, with the ending
and a bounded cleaned tail. A user stop gives one `ko-notice` to the
owner, not a user prompt. It names the job and log and says, "The user
stopped this job. Do not restart it unless the user asks." The tail is
in the details, not in that text. The notice carries the job's topic
if it has one. It starts a turn for an idle owner or steers a busy
one. It does not lift the wait after `interrupt()` ("A session in
another place").

Only a silent stop stores `announced` with the end and sends no
ending notice. The quit mark is separate ("Reload, restart and
failure"). For other ends the notice is an input with an id from the
job, and the job counts as announced only after that input is stored.
So a crash between the two gives no second notice and loses none.
The notices of an agent go one after the other, in the order in which
the jobs ended. Every running job and every unannounced end
remains listed; of the announced ends the newest 20 stay. Names
can be reused after a job ends; name lookup prefers a running job,
then the newest ended one.

A service is intended to keep running. It does not hold a child's
report and its status is idle, not working. It still has logs, stop
and ending notices. A moved bash call is
not a service.

**Streaming** sends cleaned whole lines in bounded batches. During work,
a due batch goes at a tool boundary; while idle, a timer delivers it.
koa stores the end of a batch before it sends it and reads the text from
the log, so a batch that is sent again has the same text and the same
id. For an ordinary end the final batch includes any partial line and
goes before the notice, without the normal throttle. A stop blocks
new batches, also one that koa is still reading. A job that ends as
`stopped` sends no final batch, also after recovery. A batch already
submitted stays submitted. Escape stripping is not a terminal emulator;
raw bytes remain in the log.

**The directories.** The directory of a `bash` call goes when its result
is stored, and that of a `!` command after its entry. The one of a job
stays, because the agent can read the log. A start removes the
directories whose command ended more than 7 days ago
(`removeOldRuns`).

### The command supervisor

A shell command outlives the koa process that started it, so a crash or
a reload stops no command. `koa/koa-job-run.ts` (`startRun`,
`attachRun`) is koa's side, and `koa/koa-supervise.ts` is the program of
a small Node process, the supervisor.

- **One supervisor for each host process,** not for each command,
  because a Node process costs about 41 MB and 50 ms. The first command
  starts it. It ends when its host is gone and its last command has
  ended; a pipe on descriptor 3 tells it that the host is gone. Its
  program goes to Node as text and imports nothing of koa, so an
  install cannot change it while it runs. For the same reason it
  decodes the exec stream of `ko api` itself.
- **The run directory is the record of a command:** `log`, `exit` (the
  end, as JSON) and `socket` (the path of the supervisor's socket, in
  `/tmp/koa-UID`, because a socket path has a limit of 104 bytes). The
  supervisor makes it under a temporary name and renames it before it
  starts the command. So two starts of one directory give one command,
  and a directory with no `exit` and no supervisor is `lost`. The
  directory's name is the session id and the task id (`runDir`),
  because a task id is unique only in its session.
- **The log** is the stdout and stderr of a host command: no pipe and no
  copy. For a runtime the supervisor writes the decoded output. It has
  no size limit, so each reader of a log reads it in ranges.
  Because the command writes the log itself, koa does not see a write
  that fails. So the supervisor reads the free space of the log's disk
  each second and at the end. Below 4 MiB, an exit becomes `failed`,
  with the exit code in its message: output can be missing. The command
  is not stopped. Two losses are not seen: a disk that is full for less
  than a second between two readings, and a write that is larger than
  the space that is left while more than 4 MiB is free. A pipe would
  show each failed write, but a command that outlives its reader would
  block or die.
- **Signals.** koa sends `stop` over the socket and never a pid. The
  supervisor signals only the group of its own child: `SIGTERM`, then
  `SIGKILL` at the end of the grace. After the leader has ended it
  probes the group, and it sends nothing after the group is gone. The
  timeout and the grace are timers of the supervisor, so they do not
  start again at a reload.
- **The end** is the end of the process that koa started. A background
  process that it leaves goes on and holds nothing, and then has no
  stop and no timeout, as with `&` in a shell.
- **A supervisor that dies** makes its runs `lost`. Its host commands
  can go on and nobody can stop them; its runtime commands end with
  their stream.

### Status records and signals

The topic, subagent and job records are derived, never written one
by one. `deriveRecords` in `koa/koa-status.ts` is a pure function from
the root's topics, the tree (each agent's view, life and dialogs)
and each agent's running jobs to the whole record set of
the `topic` and `z` subtrees.

The sidebar uses the widget's topic list and gives each non-archived
entry one idle record with its name (or "New topic") and colour. The
pane's own row is the Inbox (`app/design/sidebar/topic-rows.html`,
form 1). `addressOf` in `koa/koa-status.ts` defines its address,
`topic/<key>`, from the topic's id alone (user decision): the key is
the id, or a short form of it for a UUID. So a topic keeps its
address through an archive, a restore and a reorder. No client reads
the form of an id. The replacement's array gives the
sidebar's order (design-program-status.md, "The record set"): the
topics in the widget's order, newest activity first, without the
widget's holds, each topic followed by its children in id order, then
the `z` records. A topic whose id has no key (not a UUID, and longer
than a segment of an id) has no record. A topic
record is selectable, not promptable or closeable. No topic is
the pane's shown topic, because each client shows its own. A client maps a pick of it to its own topic
switch; the host does not resolve it to a view. The label is the
topic's count of unread replies, capped, absent at zero, whatever a
client shows. The counts come from the host's read state
("Unread"), so a label is correct also while no page is open. A
falling count is published at once; a rising count waits 300 ms,
and each rise starts the wait again, so a reply that an attentive
client reads in that time gives no label (user decision). The
page's own counts have no wait. In a page pane the root record
carries the total of the same counts over the same topics as its
label, capped the same way, so the pane row and its tab show the sum
of the topic rows; it changes with the topic labels, at the same
wait. A terminal pane's root comes from OSC 7501, which has no label,
so it shows no total (user decision). Each topic row of the root's state
carries its record id (`record`), as each child carries its own, so
the page can name the shown topic's record without the address
formula. An archived topic's row has it too, although the host
publishes no record for it: a client that asks if a topic is archived
reads `archived`, not a missing `record`.

A subagent's record is `/a/<session key>` under its parent's record,
or under its topic's record for a child of the root; a job's is
`/j/<job id>` under its agent's record, or under its own topic's
record for a root job. The session key comes from the session's id, never from its name. A child of an archived
topic or of a topic without a record goes under `z`, after the topics,
and moves back when its topic is restored. An address is resolved
only against the live entries, so a stale click after a merge, an
archive or a new session finds nothing. Every revision contains each record's ancestors by
construction: a record of a stopped or stopping agent's subtree is
not in it, so no job completion can restore that subtree. A report
does not remove an agent's record; the agent stays a live member that
can take another turn. Subagent records are selectable, closeable and
promptable; job records are selectable and closeable. With
`--ko-browser` no record is selectable: no Kido.app page of the pane
can show it. Paths encode
tree nesting, but only the harness interprets their agent/job
meaning. Root status is not part of the derivation ("Surfaces"
gives its edge); it continues to name the root while the user views
a child or log.

**The root close.** In a page pane koa owns its pane's close (the
root's `closeable`), on its own inbox. The inbox acks a user's
`close` of the empty record at once and refuses one from any other
sender; it never waits for the answer, because the client treats a
late ack as a pending close. An idle koa quits. A koa with a running
turn, an unfinished user shell command or a running job opens one
close dialog. The process owns it, not a session, so every agent and
job view shows it before its own dialogs, a page reload and a
session switch show it again, and `dialog` answers it before the
readiness checks. Close quits; Cancel removes it and keeps
everything. A second close while it is open changes nothing. While
it is open the root is blocked with the dialog's title as its
question. A process replacement drops it; a later close is a new
close. In a terminal pane the root close is refused.

The root record's message is the first line of the latest user or
assistant message with visible text, by the order of their ends; a
slash command is not such a message. In a root session the assistant
messages are the posts, not the model's `output` text. Only the end
of such a message, or a post's execution,
changes it. The state (working, idle, done, error) changes on its
own and keeps the message: an error turn sets the state, not the
message. A session switch, new session, resume or reload takes the
latest such message of the session, or the agent's name when
there is none. An open dialog's title replaces the message while the
dialog is open.

One publisher sends each revision as one `replace_subtrees` of
`topic` and `z` (protocol.md, section 6), so ko never holds a
child without its parent and a restarted koa replaces its
predecessor's rows in its first publication. Any change of a
derivation input marks a new revision. The publisher coalesces the
revisions that arrive while one is in flight, sends only the newest,
and does no I/O when the derived set equals the one ko acknowledged.
The acknowledged set is unknown from the start of each POST until its
successful response, so a lost response never hides a later revision
that returns to the earlier set. A failed revision is retried a
bounded number of times and then logged and abandoned; the next
change starts a new revision. Exit cleanup sends an empty
replacement synchronously. Publication needs only the pane identity,
also with `--ko-browser`.

The budget is pane-wide: ko's `status_record_limit` and
`status_record_byte_limit` from `GET /version`, less the root and the
pane's records outside the two subtrees. The derivation fits both
bounds with whole groups only: first each child of the root with its
whole subtree and its topic's record, then the remaining topics in
the widget's order. A group that does not fit is left out whole, and
the next is tried. Beyond the budget, children and topics are not
published; the widget still lists them. A 409 for capacity, because another
writer added records, makes the next attempt read the pane again.

A job's end removes its record. A close of the job record requests a
user stop ("Background jobs"). The request and its acknowledgement
leave the record in place. Omitting a row for the budget does not
stop the job.

A stop goes to the command supervisor ("The command supervisor"), which
first requests termination and then escalates at its deadline. The
`stop_async_bash` result distinguishes a completed stop from a request
that is still pending and from a job that had already ended. A process
that leaves its group can survive. This is an accepted limit, not a
reason to signal unverified pids. The harness does not send a
remote signal frame or search for escaped descendants.

## Host and runtime execution

Runtime placement and the exec security boundary belong to
[design-runtimes.md](design-runtimes.md#agents-in-a-runtime).
`koa/koa-env.ts` implements the harness side over
`koa/runtime-exec.ts`.

A routed koa remains on the host. Its session, credentials,
extensions, skills and prompt templates remain there. Its file tools
(`read`, `write`, `edit`, `grep`, `find`, `ls`), `bash`, the user's
`!` commands and the background jobs run in the runtime. Other
extension tools, MCP and codemode stay on the host; the runtime prompt
names that boundary instead of pretending all tools moved.

**One environment for each place.** durable's file tools take an
`ExecutionEnv`. An agent on the host gets `createHostEnv()`, an agent
in a runtime gets the env of `openEnv()`, and the tools are the same
code in both places. A host command gets the environment of its own
pane and never that of the process, because one koa process serves
several panes. durable has no `grep`, `find` and `ls`, so `openEnv()`
also gives these three as an extension. Its grep is koa's own, because
pi's tool starts the host's search program.

**A command has a supervisor.** `bash`, `!` commands and jobs do not
use the env's `exec`. `shellRun()` gives the start of a command in its
place, and `startRun` (`koa/koa-job-run.ts`) starts it in a supervisor
process on the host, which holds ko's exec stream for a command in a
runtime. The env's `exec` serves durable's own tools and short
helpers.

**Files.** Each file operation is one or more short execs of `sh`
scripts that need only POSIX tools and `stat`, `mktemp`, `sync` and
`realpath` or `readlink`. Paths are argv values, content goes over
stdin, and an exec gets nothing of the host's environment.

- A write sends the content to a temporary file in the runtime, checks
  its size and then copies it over the target. Thus an abort during
  the transfer leaves the old file whole, and links, the mode and a
  bind mount stay as they are. A rename would be atomic but would
  replace them. A kill during that last copy can cut the target.
- Large content goes in stages, one exec for each, because `ko api
  --stream` ends when too much stdin waits. A link that is lost
  between two stages can leave the temporary file.
- A small file is read whole in one exec, and the reader answers from
  memory. A larger one is read by position, and each read checks that
  the path still names the same file.
- When the output of the env's `exec` must stay whole, it goes to a
  file in the runtime, where the agent's tools can read it. The log of
  a supervised command is on the host.
- ko limits the size of an exec request. A longer command is refused
  with a sentence, and a directory is listed in pages.
- The env does not watch files.

**Paths.** The runtime cwd comes from the longest host path mapping,
then the runtime's configured directory, then a runtime probe.
Absolute paths under a mapped host prefix translate; other absolute
paths belong to the runtime. Relative paths resolve from the runtime
cwd, and `~` is the runtime's home. The mapping must agree with the
server's path rule. The tools give a resolved path back to the env, so
a runtime path that would translate a second time is written with two
leading slashes (`//h/x`), which the env takes as the runtime's own.
A record of such paths instead would make the meaning of a path depend
on the calls before it.

**Context.** The read of the runtime's directory instructions begins
when the env opens, and the first prompt waits for it. The context
keeps the global host instructions and reads the runtime's directory
instructions in pi's order. A read that fails with a known cwd is a
warning; with an unknown cwd the next use tries again. An exec can
start a down runtime; a runtime information read does not.

A missing runtime or a runtime configured for inside koa leaves the
session available but refuses each routed tool, `!` command and job. A
failed runtime can retry on the next exec. Refusal never falls back
to executing a command on the host.

The root publishes routed placement for clients under koa's identity
trust rule. The extension also writes the generic runtime variable;
clients do not use that untrusted generic variable for placement.
Messages can identify a routed sender's runtime. The server does not
interpret that message data.

An inside koa runs with its files in the runtime. Its image
needs koa and Node; ko's static layout supplies no harness.
Its children are sessions of that same process. It cannot select
another runtime for a child. A host koa can make a routed child but
cannot make an inside child in another process: that would be a pane,
not a subagent. A top-level spawn can use either placement.

Host file completion remains host-side in a routed session. Shell
completion uses the resolved execution context. Job logs, uploaded
non-image attachment paths and step-preview reads are also on the
koa host; a routed tool can read such a file only through a suitable
mapping. The page's byte upload does not transfer a file into a second
runtime filesystem.

## Kido.app and browser embedding

Kido.app embeds the page, not the Node program. It does not
bundle koa. New Agent asks ko for a typed koa command; the server's
login shell resolves the installed executable. Native pane layout,
focus, Command keys, theme injection, navigation policy, Quick Look
and hidden-view retention remain app behavior in
[design-app.md](design-app.md#webview-panes).

The app's webview sandbox treats every page as untrusted, including a
local koa. koa must not depend on general network or host file access
from the page. The page calls its own HTTP origin. `window.ko`
supplies only the app bridge and theme facts defined by
`app/App/WebviewPaneView.swift`. It is not a route to ko's API.

The page uses the app's theme properties when present and its own
light/dark fallback otherwise. The native app owns menu key routing.
The page's find and quote hooks let native actions work with a
virtualized transcript without giving the app a second transcript
model. A background page cannot use the focus bridge to select a pane.

**The selection.** The page tells the app which status record it shows
with `ko.select`, and takes the user's picks in the sidebar with one
`ko.onSelect` listener (design-node-app.md, "The selection of a page").
`reportSelection` in `koa/page/page.ts` is the one place that calls
`select`. The Inbox is the empty id, a subagent or a job is its id, and
a view with no record (a new topic that the state does not list yet, a
subagent that the root's state does not list yet, a root that starts or
shows the session picker) is `undefined`, so the app marks the pane's
row and an old record never outlives a session switch. A topic, live or archived, is always the
whole record: the id, the title, the colour and the label of its unread
replies, with the title and the count formatted as the host does
(`topicTitle` and `unreadLabel` in `koa/records.ts`). A topic's name can
be the first line of a prompt, so `topicTitle` also removes its control
characters, which neither ko nor `ko.select` takes. So an archived
topic, which the host does not publish, has a row in the sidebar while
the page shows it; for a live topic the published record wins. The page
selects again when a field changes, and never when the record is equal.

A pick is the id of a topic, a subagent or a job, or the empty id for
the Inbox. The page runs its own switch to that view, as a link in the
page does, also from a child's view; no pick sends a request that
changes a view. The app takes a `select` of the page during a pick as
the end of the pick, so the page calls none while it holds a pick or
while a switch is pending or the root's transcript is still hidden for
its placement; the listener's promise settles when the page
shows its view and has selected it. A pick of the shown record cancels a
pending switch to another view.

The page starts in `ko.selected`, which is the pick or the view that
the app loads the document for, as in a pick that came first. A pick
that comes before the page has applied a ready root state with the
root's topic rows is held; the last id wins. A held id replaces the
restore from `history.state` and the URL (user decision: the clicked
row is the only selection from the click on): a topic or the empty id
applies in the frame of the first ready root state, so that state shows
the view and not the Inbox, and a child's record opens that child. The
page restores no saved or query topic for that session, only the saved
position inside the held view. An id that the ready root state does not
list stays pending for that session: the app's status can list a record
before the page's state does. The first later root state of the session
that lists it applies it, also while a child's view is shown. A newer
pick, the user's own switch in the page and a switch to another session
cancel it, and the page then selects the view that it shows; no timer
cancels it, because a record id is not reused, so an id that never
appears never applies. A cancel by the user's own switch also ends the
restore of that session, so a later return to the root does not restore
the saved or query topic.

A released hidden webview reloads from koa. Durable session and job
state therefore belongs to the host, not the page. Folds, drafts
and scroll memories can be page-local only where losing them
on a page reload is part of the design. A live hidden page uses its
timer path to keep rendering state current without animation frames.

Browser mode runs the same server and page but has no `window.ko`,
native theme or native sandbox. Agent links within the process still
switch views; links to another pane have no native focus action.
The page supplies browser quote keys, a lightbox and fallback colors.

## Release

koa has its own Homebrew formula and release cadence. ko, ko-bin and
Kido.app do not include it. The tarball has `bin/`, `share/koa/` and
`node_modules/`, the packages that stay outside the bundle, as
`make -C koa build` makes them ("Startup and the SDK boundary"): about
18 MB, and 95 MB unpacked. The
formula installs all three into its keg, and `server.js` finds the
packages through its real path. The native files of the packages cover
each platform. The formula depends on Node, not on pi, because koa ships
its pi, and not on ko: Kido.app or a ko installation supplies that. A
remote host or runtime can unpack the same tarball into a prefix on its
PATH.

A Homebrew upgrade has one directory for each version, and `brew cleanup`
can remove the one that a running host still uses. That host then fails
when it loads a package late; `/reload` moves its panes to the new
version. `make -C koa install` keeps the build before the new one
("Reload, restart and failure").

After the commit is on origin/main with green CI, the top-level
release session runs `scripts/release.sh koa VERSION`. The script
refuses uncommitted changes in `koa/` and `webview/`, compares the prompt snapshot's tool names
with the formula's release, rebuilds `build/koa/`, packs the tarball,
creates the tag and GitHub release, and updates the tap formula.
A removed or renamed tool requires a minor version increase.
The script never upgrades the user's installation.

`--dry-run` does not publish, but still builds and packs. Do not use
it as a no-build inspection command. The release workflow and its
approval rules are in `.pi/prompts/release.md` and
[release.md](release.md). When the generated ko API changed since
koa's last release, release the matching koa with ko or Kido.app and
tell users to upgrade both. koa has no version gate or compatibility
fallback for a mismatched API.

New Agent needs a matching pair: ko starts koa as a page pane and
reads its route root and its serve stream's surface line, so ko,
Kido.app and koa release together when that boundary changes, and
users upgrade both before New Agent. For a shared pane, the launcher
runs `ko webview attach`, and koa has no fallback for a ko without
it, so ko, Kido.app, koa and kow's pins release together with this
feature. After an install, a new server hash selects a new host. The
install does not change any running process.

New panes resolve koa from the login PATH. To move existing panes, use
`/reload` once in each running koa process ("Reload, restart and
failure"). koa ships its pi, so an upgrade of the installed pi does
not change koa. A pane of
a koa before 0.8 cannot take a new koa: dev-koa.md, "Move from the old
koa", has the steps.

Undone work is tracked in `plans/koa.md`. It is not a description of
current behavior.
