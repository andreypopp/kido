# koa on pi-durable

Status: planned, not started. The user decided on 2026-12-23 to try
this. It is an experiment on the branch `koa-durable`. `main` stays
installable and gets nothing before the user approves the closing
demo. This file says how koa replaces pi's `AgentSession` with
`@earendil-works/pi-durable`, in which order, and what can stop it.

**[V]** marks a fact that was run or read in the source on
2026-12-23, on version 1.11.0 of the pi packages. **[I]** marks an
inference. The throwaway programs and the copied data are in
`~/Workspace/durable-spike` (`run/`, `data/`).

## Result of the spike

The first question was whether `pi-claude-bridge` works on durable,
because the user's default model, memory, web search and topic names
use it. The answer is **yes, with one adapter**. All runs used the
installed bridge 0.13.3, unmodified, with `claude-haiku-5-5` and
SQLite storage.

| Case | Result |
| --- | --- |
| A turn with two tool calls [V] | Works. One Claude Code query, cache read on each request, 3.8 s |
| Exit of the process inside a tool, then a new process [V] | The run continues. The model gets "Tool lookup was interrupted and may have partially run" and calls it again. The same request id sends nothing twice |
| Exit inside a streamed answer, then a new process [V] | The partial answer stays as an aborted entry, and a retry gives the full answer |
| Abort inside a tool, then a new prompt [V] | The Claude Code child ends, and the next turn is correct |
| A steer inside a tool [V] | The answer obeys it |
| A manual compaction, then a turn [V] | Works. The bridge rebuilds its Claude Code session |
| A changed system prompt [V] | Works. The bridge rebuilds its session, which costs a part of the cache |
| Two conversations at the same time, a parent and its child [V] | Work, each with its own Claude Code session |
| An MCP tool from a `codemode` script, on a server that connects 4 s after the start [V] | Works. The script waits for the server |

**The adapter.** Durable gives each model request an abort signal
that it aborts when the request's phase ends. The bridge reads this
as a user's abort and ends its Claude Code child after each tool
round. The turn still works, but each round starts a new child [V].
So koa wraps the bridge's stream function: one signal for each run,
a real abort goes through only while a stream is live, and the
`onRunEnd` hook ends the signal. This is about 15 lines, in
`~/Workspace/durable-spike/run/host.ts`.

Not tested: a run of many hours, a rate limit, a background
compaction during a tool, images through the bridge.

## What the user uses

The counts are from the user's 2,110 session files of the last 21
days [V].

| Item | Use | Decision |
| --- | --- | --- |
| `pi-claude-bridge` | Default model, and more | Keep, unmodified, with the adapter |
| `pi-observational-memory` | About 39,600 memory entries | Keep, with a second entry point (below) |
| `pi-infer-questions` | 2,238 entries | Keep, with a small second export (below) |
| `pi-fetch`, `pi-web-search` | 194 calls | Keep, unmodified |
| `no-git-writes` | Guards subagents | Keep, unmodified |
| `pi-idle-compact` | Before an idle prompt | Build again in koa, as a few lines before the submit |
| `pi-minimalist` | Terminal drawing only | Drop. koa has no terminal UI |
| MCP (`chrome-devtools`) | 18 sessions | Keep (user decision), connected lazily (below) |
| `codemode` | 11,271 calls | Keep, from `@earendil-works/pi-durable/codemode` |
| `bash`, `read`, `edit`, `write` | 107,636 calls | Keep, from `@earendil-works/pi-durable/tools` |
| `grep`, `find`, `ls` | No calls | Drop, with koa's routed copies |
| Skills (`simplify`, `ko`, `rex`) | 542 reads of the first two | Keep, with pi's `loadSkills` |
| `AGENTS.md` | Each session | Keep, with pi's `loadProjectContextFiles` |
| Prompt templates (`.pi/prompts/`) | Rare | Keep, with pi's loader. The cost is small |
| Models, thinking levels | 2,122 and 2,115 changes | Keep, as `configure()` of the conversation |
| `/compact`, `/reload`, `/restart`, `/name`, `/resume`, `/new`, `/session`, `/copy` | The page's commands | Keep |
| `/export` | Not seen | Drop. It is pi's HTML code on pi's session tree |
| Images | 7,878 | Keep. They stay as base64 in the entries, as in pi |
| Project trust | `defaultProjectTrust: ask` | Keep, with pi's `ProjectTrustStore` and the same `trust.json` |
| Login | Several providers | Keep, the same `auth.json`. No new login |
| Tree navigation (branches) | 2 of 2,110 sessions | Drop |
| `context_edit` | 181 entries | Drop. An import keeps the original text |

## Design

The work changes `koa/` in place. There is no second harness beside
the first: on the branch, code that calls `AgentSession` is deleted.

### Packages and what stays from pi

koa gets its own `node_modules` in its share tree, with exact
versions. It does not load the installed pi, so `brew upgrade pi`
cannot break it and the user's plain `pi` keeps its version. Two
packages are in it for two purposes:

- `@earendil-works/pi-durable` is the harness: the loop, tools,
  storage, compaction, queue and views.
- `@earendil-works/pi-coding-agent` is a **library** for the user's
  files: `ModelRuntime` (`auth.json`, `models.json`, providers),
  settings, skills, templates, context files, trust, and the
  extension loader. No `AgentSession` is made.

`ModelRuntime` satisfies durable's `Models` type and gave the user's
models and the `models.json` overrides, with no change of `auth.json`
[V]. A rewrite of these parts is about 3,000 lines of login and model
code [I], for a gain of about 60 MB for each host. The modules are not in
the package's exports, so koa imports them by path, as
`koa/koa-sdk.ts` does today. `koa/koa-sdk.ts` keeps this role and
loses the search for the installed pi and `checkPiVersion`.

### Extensions: a small host for named events

pi's own loader (`core/extensions/loader.ts`) gives an extension's
tools, handlers and providers as plain maps, without a session. The
bridge, `pi-fetch`, `pi-web-search` and `no-git-writes` load through
it unmodified [V]; of these, only the bridge also ran. A new
file `koa/koa-extensions.ts` connects these maps to durable:

- a registered tool becomes a durable tool;
- a `tool_call` handler becomes a `beforeTool` hook;
- a registered provider goes to `ModelRuntime`, and the bridge's
  stream gets the adapter;
- `session_start`, `agent_start`, `session_before_compact`,
  `session_compact` and `session_shutdown` are sent with a `ctx` that
  has the model registry, the model, the cwd, the session id and
  `getBranch()` for koa's own entries. The tree events are accepted
  and never sent, because koa has no tree navigation.

This is a closed list, not parity with pi. An extension that
registers another event or calls another method gets a notice that
names it. koa's own tools (`koa/koa-agent.ts`) are written for
durable directly and do not use this file.

### Storage: one SQLite file for each agent

Each root and each subagent has one file:
`~/.pi/agent/koa-durable/sessions/<cwd>/<session id>.sqlite`, and
`.../agents/<cwd>/` for subagents. This is a store apart from
`~/.pi/agent/sessions`, so the experiment cannot damage a pi session.

Reasons for a file for each agent, not one for a tree or a project:

- `resume_from`, `message_agent` to an ended agent and a deletion
  work on one file, as today. Durable cannot move or delete one
  conversation of a store (#12568, #11026 are open).
- A damaged file costs one agent. Storage has no lock between
  processes [V, README], and one file has one owner.
- It costs little: 40 open Harnesses add 3 MB [V].

What this gives up: a subagent's spawn and its parent's entry are not
one commit. koa makes both idempotent instead, with durable request
ids ("The agent tree").

**The lock.** koa opens a small lock database beside the session file
and holds `BEGIN EXCLUSIVE` on it for the life of the agent. A second
process gets "database is locked", and a process that dies releases
it at once [V]. This is new: today two processes can open one file.

**The list for `/resume`** opens each file read-only and reads its
`koa.session` document (name, first message, cwd). A read-only
Harness works beside a live writer and refuses writes [V]. 300 small
copies took 0.7 s; pi's list of 78 real sessions takes 5.0 s [V]. The
time does not depend on the size of a file [I].

**Backup.** A copy of a live file must use SQLite (`VACUUM INTO`),
because the newest commits are in the `-wal` file. A power failure
can lose the newest commit (`synchronous=NORMAL`) [V, README].

Measurements on copies of three real sessions [V]:

| | 496 MB, 26,084 entries | 302 MB, 53,481 entries | 83 MB, 18,975 entries |
| --- | --- | --- | --- |
| pi: open | 544 ms | 498 ms | 110 ms |
| pi: memory of the process | 820 MB | 740 MB | 329 MB |
| durable: open and first 50 entries | 11 ms | 7 ms | 7 ms |
| durable: memory of the process | 45 MB | 42 MB | 42 MB |
| durable: the model's context | 34 ms | 6 ms | 6 ms |
| durable: read all entries once | 1,010 ms | 941 ms | 270 ms |
| Import | 2.9 s | 2.8 s | 0.7 s |
| Size after the import | 500 MB | 307 MB | 84 MB |

SQLite does not make the files smaller, and nothing prunes them
(#12460 is open).

### Forks

A fork is a copy of the file, and then durable's own fork inside the
copy. One function in `koa/koa-agents.ts` does it for each way in:

| Way in | Source | The copy |
| --- | --- | --- |
| `koa --fork=FILE`, New Agent (`KoaStart::Fork`), a top-level spawn with `fork` | The named file, also one that another process has open | A root in `sessions/`, made by the new koa |
| `spawn_agent` with `fork` | The caller's own file, in the middle of its turn | A subagent in `agents/` |
| `spawn_agent` with `resume_from` and `fork` | The file of that session, live or ended | A subagent, or a root with `toplevel` |

The steps, on a temporary name beside the target:

1. `VACUUM INTO` from a read-only connection, in a worker thread. It
   takes no lock of koa and gives one consistent state of the source.
2. Open the copy in a bare Harness: no models, no plugins, no tools.
   Abort the copied work, background work too. This also withdraws
   the copied queue.
3. Fork the conversation at its newest entry. Store the new
   conversation's id in a document of the file, `koa.self`, because
   the agent of a forked file is not durable's root conversation. A
   fork of a fork reads the same document.
4. Close, rename to the target, and start the agent as usual.

The new conversation shares the old entries in the file, so step 3
adds no size. Each document says what a fork gets: `koa.topics`, the
read state and the memory ledger are copied (`fork: "current"`);
`koa.agents` starts empty (`fork: "initial"`), so the copy does not
own the source's children, as today. Durable starts the queue, the
live state, the usage and the provider's session id fresh [V].

**A source in the middle of a turn** is not disturbed. In the copy an
open tool call gets the result "was aborted", and a partial answer
stays as an aborted entry. Then the task arrives as a message from
the parent. Verified for a fork from inside the source's own tool,
and from another process during a streamed answer with a queued
prompt: the source finished its turn and its queue, and the copy ran
neither [V].

**The bridge's Claude Code session.** The bridge keys it by the
provider's session id. The new conversation has a new id, so the
bridge imports the history into a new Claude Code session [V]. The
copy's first request reads only the system prompt from the cache and
writes the conversation again [V]. Two orders are wrong, and each
gets a test:

- A plain copy that is just opened keeps the source's id and its
  running turn. It continued the source's turn and wrote into the
  source's Claude Code session [V].
- An abort in step 2 with the plugins loaded reaches the adapter
  under the source's id and ends the source's Claude Code child [V].

Cost for the 496 MB session [V]: 2.3 s for the copy, in which the
source made 348 commits, the slowest in 14 ms; 12 ms for steps 2 and
3; 499 MB on disk; the model's context is equal to the source's. pi
needs 3.0 s for the same fork today, writes the same size, and blocks
all agents of the host in that time. Forks are rare: 17 of 4,060
spawns [V].

A fork at an earlier entry is not offered. koa has no command for it
today.

### The transcript: the gain is not free

Durable opens a large session fast, but koa today projects the whole
branch and keeps every body in memory (`koa/koa-transcript.ts`). If
that stays, koa loses the gain: the open reads all entries and the
memory is the session's size again. So this is a part of the work:

- An item in memory becomes **facts**: its entry id, seq, kind,
  topic, role, times and tool states. `koa/koa-history.ts` already
  holds only such facts. The facts of 53,482 entries need about 11 MB
  of heap [V, with a simplified record].
- Bodies come from storage by entry id when a window, a run's details,
  a find or a copy needs them. The tail window keeps its bodies.
- The host sends the tail window first and builds the index behind
  it, 100 entries at a time. For the 302 MB session this took 0.94 s,
  and the longest block of the loop was 30 ms [V]. Until it ends, a
  topic's older messages and unread counts are not complete, and
the page must not show a wrong count in that time.

The topic fold (`koa/koa-topics.ts`) is needed for the first frame.
Its small state moves from entries to a document, `koa.topics`: the
names, colours, archive state, merges and aliases. The topic of each
message stays with its entry.

These do not change: the records of `koa/koa-records.ts`, the row
store, rows, runs, the row wire, `koa/row-client.ts`, the page and
the phone. `koa/testdata/rows-vectors.json` must pass with no edit.
That file is the test of this rule.

### The agent tree

- One Harness for each agent, one model runtime and one `codemode`
  sandbox for each host. `koa/koa-agents.ts` keeps the tree, the depth
  limit and the lifetimes.
- **Queue.** Prompts, steers, follow-ups, peer messages, job notices
  and reports are durable submissions with a request id. This
  replaces `koa/koa-queue.ts`, `patchQueue` and the reads of pi's
  private fields. Take-back uses the inputs that durable withdraws.
- **Messages from ko** are acknowledged after the submission's
  commit, with the message id as the request id. A repeat after a
  crash is not delivered twice.
- **Reports.** A child commits its report with its id. The parent
  submits it with that id. After a crash the child sends it again if
  the parent did not take it.
- **State.** `koa.edge`, `koa.agent`, `koa.work`, `koa.report` and
  `koa.ended` become one document of the parent, `koa.agents`, with
  the report's text in an entry. The read state is a document.
- **The rows** come from `observeConversation()`. `koa/koa-view.ts`
  loses its cursor over pi's session manager.
- **Topic labels** in the model's context use the `beforeRequest`
  hook, which replaces pi's `context` event. A rename still changes
  old labels and so a part of the cache, as today.
- **Rules for the model** (the tools' guidance, topics, runtime,
  `AGENTS.md`, skills) are durable sections. A section must not
  contain a time or another value that changes for each request.
- **Runtimes.** Routed tools become one `ExecutionEnv` over
  `ko api`. The tools then need no routed copies.
- **Jobs** stay koa's. A job is a process, and it does not survive
  the end of its host, as today. Its notice says so.
- **Status, inbox, address and ko's protocol** do not change. The
  program reports `app=koa`, so ko and Kido.app need no change, and
  `KoaStart::Resume` takes any absolute path [V].

### Observational memory

One package serves both hosts, with two entry points. A copy would
split the user's fork. Most of its 7,765 lines work on a list of
entries and do not know pi: the ledger, the workers and the
rendering [V].

- `src/index.ts` stays the pi extension.
- A new `src/durable.ts` gives a durable extension. It passes the
  conversation to the same functions as a list of entries.
- `agent_start`, `turn_end` and `agent_settled` become
  `beforeRequest`, `afterTools` and `onRunEnd`.
- `session_before_compact` becomes `beforeCompact`, which can return
  a summary with no model call [V].
- `pi.appendEntry` becomes an entry of the same kind with no model
  text, so an imported session keeps its memory.
- The tool `recall`, `/om:status` and `/om:view` are registered
  through koa.

The ledger needs all memory entries, and a store has no filter by
kind [V]. So the adapter keeps the folded ledger in a document and
reads only later entries. Reading a 500 MB session at each turn is
not acceptable.

### Reply questions

`pi-infer-questions` gets an exported function `annotate(markdown)`.
koa calls it for each post and reply, and stores the answer. The
entry and event contract of `docs/reply-annotations.md` then has one
part, the function.

### MCP

koa reads `~/.pi/agent/mcp.json` and a trusted project's
`.pi/mcp.json`, with the config reader of `@earendil-works/pi-mcp`.
koa writes about one file, `koa/koa-mcp.ts`: connections, the
declaration of tools and the errors.

- Each server is a code-mode namespace, `mcp__chrome_devtools`, as
  today. Its tools are for scripts only.
- **A server starts at its first use,** not at the session's start.
  Today each agent starts each server, about 88 MB for
  `chrome-devtools` (from the task, not measured here), but only 18
  of 2,110 sessions called it [V].
- The first start stores the server's tool list by its config, so
  that later sessions show the names without a connection. A server
  with no stored list is declared `pending`, and `api()` or a call
  starts it.
- One connection serves one agent tree, root and subagents. Two trees
  do not share one, because a browser server has state (the selected
  page). The connection ends after 10 minutes without a call.
- Not in the first version: OAuth, resources and prompts. The user's
  one server is stdio and needs none [V].

## What the user sees

Better:

- A crash, a restart or an update in the middle of a turn does not
  lose the turn. It continues, and the queue is still there.
- A large session opens at once, and its memory is that of its
  window.
- `/resume` lists the sessions fast.
- One session file has one owner, and a message is not sent twice.
- A browser server runs only for the agents that use it.

Not better:

- The speed of the model, the tokens and the look of the page.
- The fixed memory of a host. A Node process with only the packages
  loaded has 119 MB [V]. koa's page server and the bridge's Claude
  Code child come on top.
- The size on disk, and jobs across a restart.
- A tool that ran at a crash is not repeated or undone. The model
  gets an error and decides.

Worse:

- pi cannot open these sessions, and there is no way back to a pi
  file. `grep` and `jq` do not read them.
- Any pi extension outside the closed list does not work.
- Tree navigation, `/export` and `context_edit` are gone.
- Each durable release can break the build.

## Work order

Each unit is one manager's work on the branch. The first three units
answer what can stop the experiment. Units 1 to 3 change no page
code.

The code follows `docs/code-rules.md` and the tests
`docs/test-rules.md`. Both files are on `main`; the branch gets them
with its next merge of `main`, before unit 1.

1. **The bridge under koa's conditions.** Real koa packages and
   build, the adapter in its final form with a test, and one long run
   with images, a background compaction and an abort at each phase.
   *Stop when* the cache is lost on normal turns, or a Claude Code
   child stays after its run.
2. **The transcript as facts,** on imported copies of the three
   sessions: the projection from durable entries, the index behind
   the tail, bodies from storage. *Stop when* `rows-vectors.json`
   needs a change, or the first window of the 496 MB session takes
   more than 300 ms or its host more than 100 MB above an empty one.
3. **Memory on durable** in `~/Workspace/pi-observational-memory`:
   `src/durable.ts`, a compaction with its summary, and a resume of
   the imported session with its memory. *Stop when* a turn must read
   the whole session, or both hosts cannot use one core.
4. **One agent in koa:** start, prompt, steer, abort, queue, model,
   thinking, compaction, commands, resume, the lock, restart in the
   middle of a turn. Topics and posts.
5. **The tree:** subagents, reports, peers, jobs, runtimes, status.
6. **Plugins and MCP:** `koa/koa-extensions.ts`, `koa/koa-mcp.ts`,
   questions, idle compaction, skills, templates, trust.
7. **Import,** the program name, the install, and the docs. The user
   starts daily use here.
8. **The closing demo** and the decision: merge, continue or stop.
   A merge removes `koa-durable` as a name and moves this design to
   `docs/design-koa.md`.

**Tests.** Of 23,727 test lines, the files that use pi's packages or
a fixture built on them have about 20,900 [V]. The fixtures decide
the cost:

- `koa/koa-fake-provider.ts` is an HTTP server and `models.json`. It
  stays, so the program tests that drive the page's calls stay.
- `koa/koa-agent-fixture.ts` fakes pi's `ExtensionAPI`. It is
  replaced by a real Harness on memory storage with pi-ai's faux
  provider. The tests' expectations stay, their setup changes.
- `koa/koa-transcript.test.ts` builds pi entries. One builder makes
  durable entries from the same data.
- `koa/koa-pi-topics.test.ts` pins behaviour of pi. It is deleted.
- New tests: an exit at each phase and a new process, the lock,
  one request id sent twice, and a fork of a source that runs.

The 15-minute limit for test updates cannot hold for units 2, 4 and
5. The top-level session must give these units their own limit.

**Daily use.** The branch builds a program `koa-durable` with its own
store. The user runs it by name in a pane beside the normal `koa`.
New Agent and a peer's spawn start `koa` from the login PATH, so they
stay on pi until the user changes the PATH. The resume command that
koa reports (`koa/koa-main.ts:344`) must name `koa-durable`.
A top-level spawn from `koa-durable` starts `koa-durable`, with an
absolute page command.

## Dependencies

- All pi packages have one exact version in `koa/package.json`,
  first 1.11.0. They release together, and `ModelRuntime`, pi-ai and
  durable must agree.
- An update is its own unit, never a part of another one. Durable had
  70 breaking changes in 10 of 21 releases, 34 of them in 1.5.0
  [V, changelog]. SQLite files are migrated by the package [V]; koa
  copies the store before the first start on a new version. An older
  version may not open a migrated file [I].
- #12181 (open): a progress write that lands after the retry of a new
  process makes a session unreadable. It needs two live processes on
  one store [I]. koa's lock prevents that, and the exit test did not
  show it. If it occurs once in daily use, that is a stop until there
  is a fix.
- #12508 (open): `(doc.x ??= {})[k] = v` in a commit is lost. koa's
  lint refuses this form in `koa/`.
- #12460 and #11026 (open): no pruning and no deletion of a
  conversation. A file for each agent makes the second one not
  needed.
- #12644 (open): a normal compaction does not use the prompt cache.
  With observational memory there is no such request.

koa does not fork a package. If a fix is needed before upstream has
it, that is a question for the user.

## What can stop the experiment

In the order in which the work finds it:

1. The bridge in long runs (unit 1). The short cases pass.
2. The facts index (unit 2). It is the largest change, and without it
   large sessions are not fast.
3. The memory port (unit 3), because the user's long sessions depend
   on it.
4. One session that cannot be read again (#12181 or another fault),
   at any time.
5. A durable release that koa needs but that costs more than the
   experiment gives.

## Decisions for the user

1. **Session files.** Decided by the top-level session: A.
   A: one file for each agent.
   B: one for each root and its subagents: one commit for a spawn,
   but a resume elsewhere and a deletion are not possible today.
   C: one for each project: one lock for all koa hosts, and one
   damaged file costs all.
2. **Old sessions.** A: `koa-durable --import FILE` copies one pi
   session when the user wants it, about 100 lines, and the original
   is not changed (recommended). B: no import. C: import all, 8.6 GB,
   of which most is never opened.
3. **`pi-coding-agent` as a library.** Decided by the top-level
   session: A. A: keep it for login, models, settings, skills and the
   loader, with imports by path that an update can break. B: write
   these parts in koa, about 3,000 lines, and the plugins need
   changes.
4. **After a crash or a restart in a turn.** A: the turn continues by
   itself, and the page shows a notice (recommended). B: koa waits,
   and the user presses Continue. B is safer after a tool with side
   effects, but a subagent then waits for a person.
5. **The start of daily use.** A: after unit 7, with memory and
   plugins (recommended). B: after unit 4, one agent with durable's
   own compaction and no subagents: earlier experience, but
   those sessions have no memory of their first part.
