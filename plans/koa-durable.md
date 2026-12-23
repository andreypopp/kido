# koa on pi-durable

Status: planned, all decisions made, not started. Unit 1 starts only
when the user says so. The user decided on 2026-12-23 to try
this. It is an experiment on the branch `koa-durable`. `main` stays
installable and gets nothing before the user approves the closing
demo. This file says how koa replaces pi's `AgentSession` with
`@earendil-works/pi-durable`, in which order, and what can stop it.

**[V]** marks a fact that was run or read in the source on
2026-12-23, on version 1.11.0 of the pi packages. **[I]** marks an
inference. The throwaway programs and the copied data are in
`~/Workspace/durable-spike` (`run/`, `data/`, `review-*/`). Sessions
A, B and C are the copies of 496, 302 and 83 MB.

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
`~/Workspace/durable-spike/run/host.ts`. Images and a compaction
during a run also work [V].

`harness.close()` does not end the Claude Code child: one child and
one open signal stayed after a close inside a tool, until
`session_shutdown` came with the provider's session id [V]. So each
close of an agent sends that event first ("Lifetimes").

Not tested: a run of many hours, a rate limit, a change of the model
in a run.

## What the user uses

The counts are from the user's 2,110 session files of the last 21
days [V].

| Item | Use | Decision |
| --- | --- | --- |
| `pi-claude-bridge` | Default model, and more | Keep, unmodified, with the adapter |
| `pi-observational-memory` | About 39,600 memory entries | Keep, with a second entry point (below) |
| `pi-infer-questions` | 2,238 entries | Keep, with a small second export (below) |
| `pi-fetch`, `pi-web-search` | 194 calls | Keep, unmodified |
| `no-git-writes` | Guards subagents | Keep, unmodified. It reads `koa.edge` in the child (below) |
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
| `!` commands, `--continue`, `--session-id` | 53 `!` commands | Keep. A `!` command is an entry with its model text |
| `/export` | Not seen | Refuse. Its record stays in `CommandResult`, or the phone refuses the feed for its schema hash |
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
- a `tool_call` handler becomes a `beforeTool` hook, which also sees
  the calls of a `codemode` script [V];
- a registered provider goes to `ModelRuntime`, and the bridge's
  stream gets the adapter;
- `session_start`, `agent_start`, `session_before_compact`,
  `session_compact` and `session_shutdown` are sent with a `ctx` that
  has the model registry with `streamSimple`, the model, the cwd, a
  session id and `getBranch()` for koa's own entries. The tree events
  are accepted and never sent.

**Two session ids.** The bridge's `ctx` has the provider's session id
and each other plugin's `ctx` has koa's. With one id for all, either
the guard does not find its agent or the bridge does not end its
child [V].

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

Nothing in the owner's process may read the lock file: a `readFile`
of it releases the lock [V].

**One function opens a session file,** `openSession()` in the new
`koa/koa-store.ts`: the agent, the bare Harness of a fork and the
importer. It opens the database with a busy timeout of 200 ms and
puts koa's index into it. Lint refuses another call of durable's
storage openers in `koa/`.

**The list for `/resume`** reads the row `koa_session` of each file
with plain read-only `node:sqlite`. It never opens the file of
another agent through durable: durable's `readOnly` option opens the
database for writes, its read-only mode always fails, and a newer
durable then migrates a file that an old host still has open [V].
300 small copies took 0.7 s through durable; pi's list of 78 real
sessions takes 5.0 s [V].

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
(#12460 is open). The importer leaves out the memory records in the
compaction entries (18, 82 and 6 MB), because the ledger has each of
them with the same text [V].

### The index: koa's tables in durable's transaction

koa keeps its own tables in the session's database and writes them in
the same SQL transaction as durable's commit (user decision). They
replace the index that koa builds in memory at each open today.

**The tables.**

| Table | Columns |
| --- | --- |
| `koa_index` | One row: version, state (`complete`, `building`, `broken`), reason, `through` (the last indexed entry) |
| `koa_session` | One row for the list: id, name, cwd, parent, first line, last time |
| `koa_item` | One row for each item of the transcript: entry, part, kind, role, topic, time, call id, peer, shown, run start, and the summary of work (start, end, failed, aborted) |
| `koa_topic` | id, name, who named it, archived, dropped, merged into, read time, entry |
| `koa_seen` | One row: the time before which all is read |

The key of an item is (entry, part), because one entry can hold
several posts, and the order is by entry, not by time: old entries
can have a newer time [V]. The rows hold facts and no decision that
differs between a root and a subagent.

**How it is written.** `openSession()` gives durable a `SqliteDatabase`
whose `transaction` runs durable's work and then koa's step, on the
same handle. The step reads the entries with an id above `through`,
writes their rows and moves `through`. Durable gives out the entry ids
in the order of its commits [V, from the code and one run], so this
finds each new entry, also when one call holds several commits: 200
commits at once came in 3 transactions and were complete [V]. A
document needs no step, because no index row has its source in a
document.

- **A fault in the step cannot stop the agent.** The step runs in a
  savepoint. On an error it goes back to the savepoint and the state
  becomes `broken` with the reason, in the same transaction. Durable's
  entries commit and the turn ends as usual. Tested with a real
  Harness, an SQL constraint and a thrown error, each after a
  half-done write: nothing of the step stayed [V].
- **A rolled-back transaction leaves nothing,** in both parts. A full
  disk inside the step ends the Harness, as a full disk in durable's
  own part does, and all of that commit is gone [V].
- **An exit** before the step, before the `COMMIT` or after it: in 93
  exits over two turns the index was equal to a new build each time,
  and no open had to repair it [V].
- **The cost** is 0.01 ms for each commit, against 0.07 ms for the
  whole commit, on all three sessions [V].

**There is one repair,** the build from the entries. It runs when the
state is not `complete` or the version is another one, in pages of
500 entries, and a commit in that time is found by a later page [V].
Session B took 0.7 s with no block above 43 ms [V]. A fault in a
running agent starts it at once. An entry that also fails in the
build is left out and named in the log and in a notice, so that the
build ends [V]. After it the page gets a new epoch.

**The sources.** Each row comes from an entry, so a build loses
nothing:

| Fact | Entry |
| --- | --- |
| A topic is made, named, archived, merged, dropped | `koa.topic` |
| The topic of a prompt or a delivery | The entry itself |
| A post; a move to another topic; a late classification | `koa.message`, which names a call id or an entry id. The newest one counts |
| Read times | `koa.seen` |
| Name, cwd, parent | `koa.session`, `koa.edge` |

A merge changes the rows of topics, not of messages. A retag changes
one row. For a normal turn, a retag, a merge, a read and a fork the
live index was equal to a new build [V]. For the three sessions the
unread counts at five read times and the merges were equal to koa's
own fold [V]. One thing differs: today the first topic is made by a
rule, with pi's id of the first entry as its id. On durable koa writes
a `koa.topic` for it, and the importer adds that entry.

**What reads it.** The agent loads all rows at the open: 24,928 rows
of session B in 13 ms [V, with fewer columns]. After each commit it
applies the rows that the step wrote, so there is one code for a topic
change, not one in SQL and one in memory. `koa/koa-history.ts` and its
segments stay as they are; they built from 53,481 synthetic facts in
18 ms [V]. SQL alone cannot give the segments, because a segment can
have several topics. SQL answers directly: the unread count of each
topic (0.8 ms for B), the newest three messages of each of 12 topics
(0.2 ms) [V] and the row for `/resume`.

There are no triggers and no views on durable's tables. Durable's
rebuild of a table removed a trigger silently and failed on a view
[V]. The step reads two columns of durable's table `entries`, which is
not a public interface. So the pinned version matters, and the test
that compares the live index with a new build runs at each update.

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
2. Open the copy with `openSession()` in a bare Harness: no models,
   no plugins, no tools. Abort the copied work, background work too,
   and each input of the copied queue, also a kept one.
3. Fork the conversation at its newest entry. Store the new
   conversation's id in a document of the file, `koa.self`, because
   the agent of a forked file is not durable's root conversation. A
   fork of a fork reads the same document.
4. Close, rename to the target, and start the agent as usual.

The new conversation shares the old entries in the file, so step 3
adds no size. Topics, read times and the memory ledger are entries,
so the copy has them, and its index is complete, because each step
used `openSession()` [V]. `koa.agents` is a document with
`fork: "initial"`, so the copy does not own the source's children, as
today. A subagent does not use the topics of its rows. Durable starts the queue, the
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
writes the conversation again [V]. koa can avoid this later: after a
`session_start` with the reason `fork` and the source's provider id,
the copy wrote 11 tokens and not 30,252 [V, in one process]. Two orders are wrong, and each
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

A close of the source during step 1 waits for the copy to end: a
close truncates the `-wal` file, and during a copy of session B it
blocked the loop for 973 ms [V]. For a copy by another process the
short busy timeout limits this [I].

A fork at an earlier entry is not offered. koa has no command for it
today.

### The transcript: bodies stay in storage

Today koa projects the whole branch and keeps every body in memory
(`koa/koa-transcript.ts`). On durable an item in memory is its row of
`koa_item`. `seq` and the run numbers are counted when the rows load,
so they are final before the first frame, and no count is ever
partial. This matters for the Inbox, with which the page opens: it
needs the newest messages of each live topic, and in session B one of
them is 10,115 entries back [V].

**The async boundary.** Bodies come from storage by entry id, which is
async. Today `published`, `rowsPage`, `rowsTop`, `iterateRuns`,
`historyEntries`, `peerRows`, the topic model's inputs and the readers
of `feed.items()` (`koa/koa-view.ts`, the voice code) read
`items[seq]` at once. Each of them becomes two steps:

1. Choose the seqs from the rows, with no `await`.
2. `await bodies(seqs)`, the one function that reads storage. Then
   check the epoch and the items' revisions again, and start again if
   one changed.

The tail window and the live turn keep their bodies in memory, so a
running turn does not wait for storage. A folded run needs only the
work summary of its rows [I].

These do not change: the records of `koa/koa-records.ts`, the row
store, rows, runs, the row wire, `koa/row-client.ts`, the page and
the phone. `koa/testdata/rows-vectors.json` does not test this: its
items are made by hand and enter below the transcript. The test is a
comparison of the old and the new projection on the three sessions:
all rows, the unread counts and the Inbox.

### The agent tree

- One Harness for each agent, one model runtime and one `codemode`
  sandbox for each host. `koa/koa-agents.ts` keeps the tree and the
  depth limit.
- **State.** `koa.agent`, `koa.work`, `koa.report` and `koa.ended`
  become one document of the parent, `koa.agents`, with a report's
  text in an entry. `koa.edge` stays an entry in the child's own
  session: `no-git-writes` finds its parent there, and without it the
  unmodified guard lets a git write pass with no error [V].
- **The rows** come from `observeConversation()`. `koa/koa-view.ts`
  loses its cursor over pi's session manager.
- **Topic labels** in the model's context use the `beforeRequest`
  hook. A late label costs one cache write, as today.
- **Rules for the model** (the tools' guidance, topics, runtime,
  `AGENTS.md`, skills) are durable sections. A section must not
  contain a time or another value that changes for each request.
- **Runtimes.** Routed tools become one `ExecutionEnv` over
  `ko api`. The tools then need no routed copies.
- **Jobs** stay koa's. A job does not survive the end of its host, as
  today. Its notice says so.
- **Status, inbox, address and ko's protocol** do not change. The
  program reports `app=koa`, and `KoaStart::Resume` takes any absolute
  path [V].

**The queue.** Prompts, steers, follow-ups, peer messages, job notices
and reports are durable submissions with a request id. This replaces
`koa/koa-queue.ts`, `patchQueue` and the reads of pi's private fields.
A message from ko is acknowledged after the submission's commit, with
the message id as the request id.

Accepted is not delivered: a Stop withdraws a queued report, and a
second submission with its id returns the withdrawn one, so the report
is lost [V]. So:

- Reports, notices and peer messages are submitted with
  `onAbort: "keep"`. A user's prompt is withdrawn and goes back to
  the editor, as today.
- When an agent is idle after a Stop and has kept inputs, koa submits
  one hidden input. With `followUpMode: "all"`, the user's setting,
  one run answers all of them [V].
- `afterFailedRun` is `continue`: after a failed run the queue gets
  one more run and does not wait for the next message [V].

**Reports.** A child commits its report with an id, and the parent
submits it with that id. A child whose run ends with no text reports
that, with the reason: durable 1.11.0 settles a tool call that was cut
at the length limit as `done` (#12414) [V].

**Lifetimes.** `close()` is not a stop. A message to an agent that was
closed in a tool first finished the old turn and its queue [V].

| Event | What koa does |
| --- | --- |
| `stop_agent`, `/new`, a session switch, `/quit` | Abort the work, send `session_shutdown`, close. Nothing continues later, as today |
| `/restart`, an update | Send `session_shutdown`, close. The work continues |
| A crash, a power failure | Nothing. The work continues |

**After a restart or a crash** the root opens first. Then it opens each
child that `koa.agents` has as working, and that child its children.
A child whose file has no live task and no queued input only sends its
report, if the parent does not have it. An idle child stays closed
until a message. The parent gets one notice that names the children
that continue.

- `bash` is not repeated. Its process can still run after a crash, and
  the next call then ran beside it [V]. So the result says: "This
  command was interrupted and may still run. Check before you run it
  again."
- `spawn_agent` is `replay: "safe"`, and the child's id comes from the
  tool's task id. After an exit in the tool the repeated call has the
  same task id [V], so it finds the first child and makes no second
  one.
- Durable gives up after the fourth exit in one answer [V]. The notice
  then says that the turn ended and why.

### Observational memory

One package serves both hosts, with two entry points. Most of its
7,765 lines work on a list of entries and do not know pi: the ledger,
the workers and the rendering [V].

- `src/index.ts` stays the pi extension. A new `src/durable.ts`
  exports a function that makes the durable extension. koa gives it
  durable's API as an argument, because a package outside koa's tree
  cannot import `pi-durable` [V].
- `agent_start`, `turn_end` and `agent_settled` become
  `beforeRequest`, `afterTools` and `onRunEnd`. `recall`, `/om:status`
  and `/om:view` are registered through koa.

**The ledger stays entries,** and there is no second form of it. The
functions need the text of the `om.*` entries but only the position of
the old ones. So `getBranch()` returns a short list, which koa keeps
in memory and extends at each commit:

- each `om.*` entry, which koa finds through its row in `koa_item`;
- an empty entry at each id that a ledger entry names;
- the newest compaction and the newest full fold;
- all entries since the oldest of the last cut, the observer's
  coverage and the reflector's coverage.

On the three sessions, with number ids as durable has them, the
package's own functions gave the same summary, observations,
reflections and token counts from the short list as from all entries.
For session B it has 5,132 entries and not 53,481, and its ledger is
5.3 MB [V]. `recall` reads its source entries by id, which is a small
change in `src/tools/recall-observation.ts`.

**Ids.** The importer changes each pi id inside `om.*` data to the
durable id: coverage, sources and cuts. Without this, the memory has
no observation and no reflection after an import [V].

**Compaction.** `beforeCompact` can return a summary with no model
call [V], but it cannot move the cut and its entry holds no details:

- The hook first observes all source up to durable's cut. pi's hook
  moved the cut in 1 of 280 compactions instead [V].
- If it cannot, it returns nothing, and durable makes its own summary.
  It never declines: durable then asks again at the next requests [V].
- It writes an `om.folded` entry with the cut, the fold boundary and
  the ids of the records. The next fold needs them. An imported
  compaction gets the same entry from its details.
- `backgroundTokens` is 0. With the default, durable starts at 350,800
  tokens of a 400,000 window, before memory's trigger at 360,000; pi
  starts at 383,600 [V, from the code].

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
  lose the turn. It continues, the queue is still there, and the
  children that worked continue too.
- A large session opens at once, with correct counts from the first
  frame, and its memory is that of its rows and its window.
- `/resume` lists the sessions fast.
- One session file has one owner, and a message is not sent twice.
- A browser server runs only for the agents that use it.

Not better:

- The speed of the model, the tokens and the look of the page.
- The fixed memory of a host. A Node process with only the packages
  loaded has 119 MB [V]. koa's page server and the bridge's Claude
  Code child come on top.
- The size on disk, and jobs across a restart.
- A tool that ran at a crash is not repeated or undone. A `bash`
  command can still run. The model is told so and decides.

Worse:

- pi cannot open these sessions. The way back is a text file
  (`koa-durable --text FILE`): prompts, posts and the memory, for a
  new session on pi. `grep` and `jq` do not read the sessions.
- The subagents of an imported session stay in the old koa.
- koa and `koa-durable` cannot start each other's ended agents again.
  A message between live ones works [I].
- Any pi extension outside the closed list does not work.
- Tree navigation, `/export` and `context_edit` are gone.
- Each durable release can break the build.
- At the start of daily use, MCP and runtimes are not there yet
  (unit 8).

## Work order

Each unit is one manager's work on the branch. The code follows
`docs/code-rules.md` and the tests `docs/test-rules.md`.

**The branch stays near `main`.** In 21 days 103 of 294 koa commits
changed the nine host files that this work rewrites [V]. The branch
gets `main` before each unit. *Stop when* one such merge needs more
than one round.

**A round** is one implementer's run and one review. Each unit has a
cap of rounds. The caps are chosen limits, not estimates. At the cap,
or at a stop condition, the work stops and the top-level session asks
the user.

**Before unit 1, a baseline on pi** from the same three sessions and
from recent session files: the open time, the memory of a host, the
cache writes above 30,000 tokens for each 1,000 calls (20 to 26 today
[V]), and the turns that a restart or a crash ended. The demo compares
with these numbers.

1. **The bridge under koa's conditions.** Real koa packages and build,
   pi's loader for providers, `ModelRuntime`, the adapter with a test.
   One long run with images, a compaction in a tool, a change of the
   model, an abort at each phase and a close at each phase. *Stop
   when* the rate of cache writes is above the baseline, or a Claude
   Code child stays after its run or its agent. Cap: 3.
2. **Storage and transcript.** First `koa/koa-store.ts` with the lock,
   the index, the fork and the importer. Then the transcript on rows
   and `bodies()`. *Stop when* the comparison of the projections on
   the three sessions differs in a way that the page shows, or the
   first frame of session A takes more than 300 ms or its host more
   than 100 MB above an empty one. Cap: 8.
3. **Memory on durable** in `~/Workspace/pi-observational-memory`, from
   the installed package. *Stop when* an imported session's summary is
   not equal to pi's for the same cut, a turn reads the whole session,
   or a normal compaction needs a model call. Cap: 3.
4. **One agent in koa:** start, prompt, steer, abort, queue, model,
   thinking, `codemode`, compaction, commands, `!`, resume, topics,
   posts, the lifetimes. *Stop when* an exit at one of the phases
   loses a prompt or sends one twice. Cap: 6.
5. **The tree:** subagents, reports, peers, jobs, status, the start
   after a crash, `no-git-writes` with a refusal in a real child.
   *Stop when* an exit of the host loses a report, starts a child
   twice or leaves a working child closed. Cap: 6.
   **This is the smallest version that can be judged:** a copy of `ios`
   with topics, memory, subagents and jobs. The top-level session
   shows it to the user.
6. **Plugins:** questions, `pi-fetch` and `pi-web-search` with one real
   call each, idle compaction, skills, templates, trust. *Stop when*
   a plugin needs a second event surface like pi's. Cap: 3.
7. **Install:** the program name, the packages, `--text`, the docs. The
   import of `ios`, and when it works in real use, `ko` and
   `kido-app-design`. **The user starts daily use here,** with memory
   and plugins. *Stop when* a session cannot be read again, or the
   user goes back to pi for work that these units promise. Cap: 2.
8. **MCP and runtimes,** `koa/koa-mcp.ts` and the `ExecutionEnv`. Until
   then `chrome-devtools` is not in the list of namespaces, and a pane
   in a runtime is refused with a sentence. This unit completes the
   user's MCP decision. *Stop when* a server needs a connection for
   each agent. Cap: 4.
9. **The closing demo** and the decision: merge, continue or stop. A
   merge removes `koa-durable` as a name and moves this design to
   `docs/design-koa.md`.

**What can land on `main` first,** with no durable in it: the rows of
facts and the two-step read of unit 2, on pi's session manager. It
makes the merges smaller, because those files change most. This is a
recommendation. It needs the user's yes, because it changes `main`
before the demo.

**Tests.** Of 23,727 test lines, the files that use pi's packages or
a fixture built on them have about 20,900 [V]. 8,110 of these are
`koa/koa-dom.test.ts`, which takes one small function from the
fixture. So about 12,800 lines are at risk.

- `koa/koa-fake-provider.ts` is an HTTP server and `models.json`. It
  stays, so the program tests that drive the page's calls stay.
- `koa/koa-agent-fixture.ts` fakes pi's `ExtensionAPI`. It is
  replaced by a real Harness on memory storage with pi-ai's faux
  provider. The tests' expectations stay, their setup changes.
- `koa/koa-transcript.test.ts` builds pi entries. One builder makes
  durable entries from the same data.
- `koa/koa-pi-topics.test.ts` pins behaviour of pi in 8 tests. Three
  of them get a durable form: the order of steers, an abort in a tool,
  and a prompt during a compaction.
- New tests: an exit at each phase and a new process; the lock; one
  request id sent twice; a fork of a source that runs; the live index
  against a new build after each kind of topic change and after a
  fault; a report across a Stop.

The 15-minute limit for test updates cannot hold for units 2, 4 and
5. The top-level session must give these units their own limit.

**The import.** `koa-durable --import FILE` copies one root and gives it
a new session id, so that both panes can be open. It changes the ids
inside `om.*` and `koa.message` data and leaves the source as it is.
It uses `openSession()`, so the index is complete when it ends
(session B: 4.8 s, and 3.3 s without the index [V]).

The root's subagents are not imported (user decision). Their reports
and messages in the transcript stay as text. They are in no list, no
`@name` completion and no `read_report`. The importer writes their
names and ids into one entry, `koa.import`. A `message_agent` or a
`resume_from` to one of them is refused: "This agent stayed in the old
koa. Start a new one." Today's code starts a fresh agent under the old
name when the file is missing (`koa/koa-agent.ts:2008`). In
`koa-durable` a missing file is always an error.

**Daily use.** The branch builds a program `koa-durable` with its own
store. The user runs it by name in a pane beside the normal `koa`.
New Agent starts `koa` from the login PATH, so it stays on pi.
`/restart` and the resume command (`koa/koa-main.ts:344`) name
`koa-durable`, so it must be on the PATH. A top-level spawn starts
`ko shell -- koa-durable ...`, because only ko's own `koa` command
gets the login shell and `--runtime` (`ko_server/src/panes.rs:228`).
A top-level spawn into a runtime is refused.

## Dependencies

- All pi packages have one exact version in `koa/package.json`,
  first 1.11.0. They release together, and `ModelRuntime`, pi-ai and
  durable must agree.
- An update is its own unit, never a part of another one. Durable had
  70 breaking changes in 10 of 21 releases, 34 of them in 1.5.0
  [V, changelog]. SQLite files are migrated by the package, and an
  older version then refuses them [V]. So koa copies the store before
  the first start on a new version.
- #12181 (open): a progress write that lands after the retry of a new
  process makes a session unreadable. It needs two live processes on
  one store [I]. koa's lock prevents that, and 96 exits did not show
  it [V]. If it occurs once in daily use, that is a stop until there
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
2. The transcript on rows (unit 2). It is the largest change, and
   without it large sessions are not fast.
3. The memory port (unit 3), because the user's long sessions depend
   on it.
4. One session that cannot be read again (#12181 or another fault),
   at any time.
5. A durable release that koa needs but that costs more than the
   experiment gives.

## Decisions

1. **Session files.** Decided by the top-level session: A.
   A: one file for each agent.
   B: one for each root and its subagents: one commit for a spawn,
   but a resume elsewhere and a deletion are not possible today.
   C: one for each project: one lock for all koa hosts, and one
   damaged file costs all.
2. **Old sessions.** Decided by the user (2026-12-23): only a few are
   copied, the main sessions of the project: koa (the pane's name is
   `ko`, 341 MB), `kido-app-design` (498 MB) and `ios` (83 MB).
   `koa-durable --import FILE` copies one pi session, and the original
   is not changed. Import while the source is idle, because the two
   sessions go separate ways after the copy. Their subagents are not
   imported.
3. **`pi-coding-agent` as a library.** Decided by the top-level
   session: A. A: keep it for login, models, settings, skills and the
   loader, with imports by path that an update can break. B: write
   these parts in koa, about 3,000 lines, and the plugins need
   changes.
4. **After a crash or a restart in a turn.** Decided by the user
   (2026-12-23): the turn continues by itself, and the page shows a
   notice.
5. **The start of daily use.** Decided by the user (2026-12-23): after
   unit 7, with memory and plugins.
6. **The index.** Decided by the user (2026-12-23): koa's tables are
   written in the same transaction as durable's commit.
