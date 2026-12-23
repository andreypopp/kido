# koa on pi-durable

Status: in work. The deadline of the user is 10:55 on 2026-12-23. This
plan is frozen, and the packages below start from it at the same time.
It is an experiment on the branch `koa-durable`. `main` stays
installable and gets nothing before the user approves the closing
demo. This file says how koa replaces pi's `AgentSession` with
`@earendil-works/pi-durable`, how the work is cut, and what can stop
it.

**[V]** marks a fact that was run or read in the source on
2026-12-23, on version 1.11.0 of the pi packages. **[I]** marks an
inference; the package that needs it proves it first. The throwaway
programs and the copied data are in `~/Workspace/durable-spike`
(`run/`, `data/`, `review-*/`). Sessions A, B and C are the copies of
496, 302 and 83 MB.

## Work packages

Each package is one manager, one worktree and one branch. It writes only
the files that it owns, and it reads each other file. A test file
belongs to the owner of the file that it tests. For a change in a file
of another package, in a file that no package owns, or in the
contract, it asks the top-level session.

**First, one commit on `koa-durable`** by the top-level session. Each
package that is not started begins there, and the started ones rebase
onto it:

- `koa/koa-contract.ts` ("The contract"). Only the top-level session
  changes this file.
- `koa/package.json` with `pi-coding-agent`, `pi-codemode` and
  `pi-agent-core` 1.11.0 as dependencies too. No package changes this
  file later.

| Package | Owns | Done when |
| --- | --- | --- |
| `durable-store` (started) | new `koa/koa-store.ts`, `koa/koa-index.ts`, `koa/koa-fork.ts`, `koa/koa-import.ts` | On A, B and C the live index is equal to a new build after a turn, retag, merge, fork and an exit; unread counts are equal to koa's fold |
| `durable-ext` (started) | new `koa/koa-extensions.ts`, `koa/koa-models.ts`, `koa/koa-bridge.ts`, `koa/koa-context.ts`, `koa/koa-mcp.ts`; `koa/koa-sdk.ts` | The adapter's tests pass ("The bridge"); `no-git-writes` refuses in a child; one real call each of `pi-fetch`, `pi-web-search` and `chrome-devtools` from a script |
| `durable-memory` (started) | `src/durable.ts` and small changes in `~/Workspace/om-durable` | On A, B and C the summary is equal to pi's for the same cut, with no model call |
| `durable-env` (started) | new `koa/koa-env.ts`; `koa/runtime-exec.ts` | Each file tool, `bash`, `grep`, `find` and `ls` work in a runtime of a test ko server |
| `durable-core` | new `koa/koa-job-run.ts`, `koa/koa-supervise.ts`, `koa/koa-generation.ts`; `koa/koa-job-log.ts`; `webview/app/host.ts`, `app.ts`, `lifecycle.ts`, `server.ts`, `build.ts` | A command runs once across the exit of its koa; a tree with a job, a command and a bridge turn moves to a new host ("Reload") |
| `durable-transcript` | `koa/koa-transcript.ts`, `koa/koa-history.ts`, `koa/koa-view.ts`, `koa/koa-topics.ts`, `koa/koa-seen.ts`, `koa/koa-run-feed.ts`, `koa/koa-feed.ts`, `koa/koa-job-view.ts`, `koa/koa-queue.ts` (deleted) | Rows, unread counts and Inbox of A, B and C are equal to those of `main` |
| `durable-agent` | The three parts below | An exit at each phase loses no prompt or report, sends none twice, starts no child twice and leaves no working child closed |

`durable-agent` is the largest package. Its three parts have separate
files and the contract between them, so three implementers work at the
same time, or a second manager takes part 1:

1. **Session** (`durable-session`): new `koa/koa-session.ts`,
   `koa/koa-live.ts` (durable's views as pi's events),
   `koa/koa-tools.ts` (`read`, `edit`, `write`, `grep`, `find`, `ls`,
   `codemode` and the prompt), `koa/koa-session-fixture.ts`.
2. **Tree:** new `koa/koa-jobs.ts` (`bash`, `async_bash` and one job
   registry); `koa/koa-agents.ts`, `koa/koa-agent.ts`,
   `koa/koa-status.ts`, `koa/koa-inbox.ts`, `koa/koa-delivery.ts`,
   `koa/agents.ts`, `koa/koa-agent-fixture.ts`.
3. **Program:** `koa/koa-main.ts`, `koa/koa-commands.ts`,
   `koa/koa-complete.ts`, `koa/koa-shell.ts`, `koa/koa-attach.ts`,
   `koa/koa-child.ts`, `koa/koa-program-fixture.ts`,
   `koa/koa-shared-fixture.ts`, `koa/Makefile`, `koa/scripts/`, and
   `stop()` in `koa/page/page.ts`.

**Who uses what.** `durable-store`, `durable-ext`, `durable-memory`,
`durable-env` and `durable-core` need only the types.
`durable-transcript` uses `Store` and `Session`: it first compares with
rows that it makes from `data/*.jsonl` with today's code, then with the
store. `durable-agent` uses all: until a package is in, it works with a
small fake of its contract type, on durable's memory storage and
pi-ai's faux provider.

**What `durable-transcript` and `durable-agent` change between them,**
beside the contract:

- `Agent.session` is a contract `Session`, or `undefined` before the
  start. `Agent.runtime`, `torn`, `unsubscribe`, `submitPrompt`,
  `clearPrompts`, `queuedMessages`, `wasQueued` and `emittingSettled`
  go away. `Delivery` becomes `Input`.
- `AgentView` gets `attach(session): Promise<void>` and
  `detach(): void` in place of `refresh`, `resetSession` and the
  cursor. The queue is `session.queued`.
- Each function of `AgentView` or its `feed` that adds an entry or
  reads a body keeps its name and arguments and returns a `Promise`:
  `post`, `annotatePost`, `fileJob`, `nameTopic`, `mergeTopic`,
  `moveMessage`, `archiveTopic`, `acceptSeen`, `dropEmptyTopic`,
  `openRows`, `rowsPage`, `rowsTop`, `historyEntries`, `workDetails`,
  `iterateRuns` (an async iterator), `lastAssistantText`,
  `lastPeerTopic`, `peerContext`, `recentTopicMessages`. The others
  stay synchronous.
- `Tree` gets `drain()` and `close(reason)`. The other names stay.

**Merges.** The top-level session merges a package when it is done, in
any order. `durable-transcript` and `durable-agent` change existing
files, so the branch builds again only when both are in: they are one
merge. The times are limits from the deadline, not estimates:

| Limit | State |
| --- | --- |
| 05:30 | The four started packages and `durable-core` are in |
| 07:30 | `durable-transcript` and `durable-agent` are in. A copy of `ios` opens, answers through the bridge and has topics, memory, a subagent and a job |
| 09:00 | Reload, MCP and a routed pane work in the whole program. `ko` and `kido-app-design` are imported |
| 10:00 | No new code. Demo to the user, then only faults |

**No feature of today's koa is left out** except `/export` (user
decisions 9 and 10). When a package is late at its limit, the
top-level session tells the user which feature is late. It does not
remove it from the plan. `/restart` works before `/reload` does,
because it is the same move with a cut.

**When to ask the user** and not to continue: rows differ from `main` in
a way that the page shows; the first frame of A takes more than
300 ms; memory needs a model call for a normal compaction; an exit
loses a prompt or a report; a session cannot be read again.

**Tests.** Of 23,727 test lines, about 12,800 are at risk [V]. The
15-minute limit for test updates cannot hold for
`durable-transcript` and `durable-agent`; their briefs give no limit
but the times above. `koa/koa-fake-provider.ts` is an HTTP server and stays, so the
program tests keep their expectations. `koa/koa-pi-topics.test.ts`
pins pi: the order of steers, an abort in a tool and a prompt during a
compaction move to part 1 of `durable-agent`. `koa/testdata/rows-vectors.json` enters
below the transcript, so it does not test it.

`main` of the repository is merged into the branch once, before
07:30. Nobody moves code from this branch to `main` today.

## The contract

The types are in [koa/koa-contract.ts](../koa/koa-contract.ts), and only
there. Rules that the types do not show:

- **The order of events.** An `entry` event comes after its
  `message_end` and after the `follow()` change of its commit. Between
  these two there is no fixed order. So a reader keeps a change until
  the `entry` event of `change.entry`. Then comes `queue`. `live` is the
  same object as in `message_end`. A user message comes only as an
  `entry`.
- `append()`, `commit()`, `submit()` and each setter resolve after the
  commit and after its events. So a caller reads its own write.
- One action of the user is one `commit()`: a post to a new topic, a
  merge with its read time. Text for the model is a separate
  `append()`. In a run it waits for the next step, so a tool never
  waits for it.
- `Input.id` is durable's request id, and for a message from ko it is
  the message id. Each input is submitted with `onAbort: "keep"`. Its
  `InputData` is the data of its entry (durable's `entry` option).
- **A Stop** of the page calls `queueClear` first, for its topic, and
  then `abort`. A run for the rest of the queue follows, as today.
- `SessionEntry` is pi's shape, made from durable's entries. Its `id`
  is durable's number as a string. `Store.entries()` drops an id that
  is not in the file.
- After `rebuilt` a reader loads all rows again. The index gives no
  epoch; the feed makes a new one at each load.
- The order at an open is `Plugins.bind()`, `Harness.open()`,
  `Bound.start()`. Then the caller subscribes and calls
  `harness.resume()`. `start()` sends `session_start`.
- The order at a close, for each reason:
  1. the abort, but not for `reload` and `lost`;
  2. `Memory.shutdown()`, which ends its model calls and its writes, in
     at most 2 s. A compaction that it was asked for waits, and the next
     process asks again;
  3. `Harness.close()`;
  4. `Bound.shutdown()`, which sends `session_shutdown`. Before step 3 it
     ended a live answer with an error, and the next process did not
     continue it [V]. A plugin cannot write an entry in it; none of the
     user's plugins does [V, from their code].
- The session compacts after the submit, before the first model request,
  when it was idle for long. So the prompt is already in the file.
- Settings are read only through `sdk.settings()`. koa never writes the
  user's `settings.json`. `/model` and the thinking level change only the
  session, as today, and koa writes no default by itself.
  The blocks of the plugins are always read from the user's file.
- `drain()` stops the agent before its next model request or tool, and
  accepts inputs into the queue. `holds()` names what it waits for.
- `StartRun` with a `runtime` runs `argv` there. The supervisor is one
  text that Node gets, with no import from koa, so it does not depend on
  koa's files after an update. It reads ko's exec stream itself.
- `Run.stop()` signals only through the supervisor's socket. No pid
  comes from a file.
- The ids of a run directory and of a child come from the session id
  and the task id. The task id alone is a number in each file, and two
  children had the same one [V].

## Design

The work changes `koa/` in place. Code that calls `AgentSession` is
deleted.

### What stays from pi

koa gets its own `node_modules` in its share tree, with exact
versions. It does not load the installed pi, so `brew upgrade pi`
cannot break it.

- `@earendil-works/pi-durable` is the harness: the loop, tools,
  storage, compaction, queue and views.
- `@earendil-works/pi-coding-agent` is a **library** for the user's
  files: `ModelRuntime` (`auth.json`, `models.json`, providers),
  settings, skills, templates, context files, trust, and the
  extension loader. No `AgentSession` is made. `ModelRuntime`
  satisfies durable's `Models` type with no change of `auth.json` [V].
  Some modules are not in the package's exports, so koa imports them
  by path, as `koa/koa-sdk.ts` does today. `checkPiVersion` goes away.
- pi's loader loads the plugins from where the user's pi has them [V],
  except the packages that koa's own settings name ("Program, install
  and import").

### What the user uses

The counts are from the user's 2,110 session files of the last 21
days [V].

| Item | Use | Decision |
| --- | --- | --- |
| `pi-claude-bridge` | Default model, and more | Keep, unmodified, with the adapter |
| `pi-observational-memory` | About 39,600 memory entries | Keep, with a second entry point |
| `pi-infer-questions` | 2,238 entries | Keep, unmodified, over the event of `docs/reply-annotations.md` (user decision) |
| `pi-fetch`, `pi-web-search` | 194 calls | Keep, unmodified |
| `no-git-writes` | Guards subagents | Keep, unmodified. It reads `koa.edge` in the child |
| `pi-idle-compact` | Before an idle prompt | Build again in the session, after the submit |
| `pi-minimalist` | Terminal drawing only | Not loaded. koa has no terminal UI |
| MCP (`chrome-devtools`) | 18 sessions | Keep (user decision), connected lazily |
| `codemode` | 11,271 calls | Keep, from `@earendil-works/pi-durable/codemode` |
| `bash`, `read`, `edit`, `write` | 107,636 calls | `read`, `edit`, `write` from `@earendil-works/pi-durable/tools`; `bash` is koa's, on a supervisor |
| `grep`, `find`, `ls` | No calls | Keep, from pi's definitions, and routed ("Runtimes") |
| Skills (`simplify`, `ko`, `rex`) | 542 reads of the first two | Keep, with pi's `loadSkills` |
| `AGENTS.md` | Each session | Keep, with pi's `loadProjectContextFiles` |
| Prompt templates (`.pi/prompts/`) | Rare | Keep, with pi's loader. The cost is small |
| Models, thinking levels | 2,122 and 2,115 changes | Keep, as `configure()` of the conversation |
| `/compact`, `/reload`, `/restart`, `/name`, `/resume`, `/new`, `/session`, `/copy` | The page's commands | Keep |
| `!` commands, `--continue`, `--session-id` | 53 `!` commands | Keep. A `!` command is an entry with its model text |
| `/export` | Not seen | Drop (user decision) |
| Images | 7,878 | Keep. They stay as base64 in the entries, as in pi |
| Project trust | `defaultProjectTrust: ask` | Keep, with pi's `ProjectTrustStore` and the same `trust.json`. As today, koa does not ask: an undecided project is not trusted |
| Login | Several providers | Keep, the same `auth.json`. No new login |
| Tree navigation (branches) | 2 of 2,110 sessions | koa has none today. The importer takes the active branch |
| `context_edit` | 181 entries | koa has no code for it. The importer puts the replacement in the model's text [I] |

### The bridge

All runs used the installed bridge 0.13.3, unmodified, with Haiku. It
works for: tool calls with cache reads, an exit in a tool and in an
answer, an abort, a steer, a compaction (also in a run), images, a
changed system prompt, a parent and a child at the same time, and an
MCP tool from a script [V].

**The adapter** (`koa/koa-bridge.ts`, about 15 lines, from
`run/host.ts`). Durable gives each request an abort signal that it
aborts when the request's phase ends. The bridge reads this as a
user's abort and starts a new Claude Code child for each round [V].
So koa wraps the stream function: one signal for each run; a real
abort goes through only while a stream is live; `onRunEnd` ends the
signal.

`harness.close()` does not end the child. `session_shutdown` with the
*provider's* session id does [V].

Its tests: the signals; one child for each run; no child after a close
at each phase; a cache read on each normal round. A long run is not a
gate (user decision). A fault that the user finds is repaired like
each other fault.

### Extensions: pi's interface on durable

pi's loader (`core/extensions/loader.ts`) gives an extension's tools,
handlers and providers as maps, without a session [V].
`koa/koa-extensions.ts` connects them:

- a tool becomes a durable tool; a provider goes to `ModelRuntime`;
- a `tool_call` handler becomes a `beforeTool` hook, which also sees
  the calls of a `codemode` script [V];
- pi's events and methods that work in today's koa work here too, also
  those that none of the user's plugins uses (user decision 9). The
  exceptions are below;
- the `ctx` has the model registry with `streamSimple`, the model, the
  cwd, a session id, the dialogs, a `mode` that is not `tui`, and
  `getEntries()` and `getBranch()`;
- `appendEntry`, flags and commands work. The terminal renderers
  (`registerMarkdownTransformer`, `registerEntryRenderer`,
  `registerToolRenderer`) are accepted and do nothing.

**Reply questions.** `pi-infer-questions` stays an optional extension,
unmodified (user decision). It needs more than the other plugins
[V, from its code]:

- `message_end` with the assistant message, for the text replies. Its
  answer is the entry `reply-annotations`.
- `before_agent_start`, where it adds its guide to `promptGuidelines`.
  The guide goes into a section of the system prompt that does not
  change between requests.
- The event `annotate-markdown` on `pi.events`, for the posts.
  `Plugins.annotate()` sends it, and `undefined` means that no
  extension answers. `koa/koa-agent.ts` calls it for each post and
  stores the answer with `annotatePost()`.
- `getBranch()` with the recent assistant messages, not only koa's own
  entries. The plugin builds its replies again from the branch after
  each entry. Without them it drops the questions of a second text
  block with no error.

**Two session ids.** The bridge's `ctx` has the provider's id and each
other plugin's `ctx` has koa's. With one id for all, either the guard
does not find its agent or the bridge does not end its child [V].

**What cannot work** (all of it is in decision 22 of
[koa-durable-decisions.md](koa-durable-decisions.md)):

- `ctx.navigateTree()` is refused with its reason: a session has no
  branches. A handler of a tree event is accepted and never called.
- A changed message in `message_end`, another cut of a compaction, a
  `context_edit` or a compaction draft from `agent_before_settle`, and
  `newSession({ setup })`.

koa gives a notice that names what an extension asked for and does not
get. Two things work with a limit:

- `ctx.reload()` moves the whole tree ("Reload"), also when a child's
  plugin calls it. The process ends after the move, so code after the
  call may not run.
- The images of a plugin's message reach the model and stay in the file,
  but the page does not show them, as today.

### Storage: one SQLite file for each agent

`~/.pi/agent/koa-durable/sessions/<cwd>/<session id>.sqlite` for a
root, `.../agents/<cwd>/` for a subagent. pi's own sessions are not
touched. A file for each agent keeps `resume_from`, a message to an
ended agent and a deletion simple, and a damaged file costs one agent.
40 open Harnesses add 3 MB [V].

**The lock.** `OpenStore` opens a small lock database beside the file
and holds `BEGIN EXCLUSIVE` on it. A process that dies releases it at
once [V]. Nothing in the owner's process may read the lock file: a
`readFile` of it releases the lock [V].

**One function opens a session file,** `openStore()`: the agent, the
bare Harness of a fork and the importer. Its busy timeout is 200 ms.
Lint refuses another call of durable's storage openers in `koa/`.

**The list for `/resume`** reads the row `koa_session` with read-only
`node:sqlite`. durable's `readOnly` option opens the file for writes
and can migrate it below another host [V].

**Backup** uses `VACUUM INTO`, because the newest commits are in the
`-wal` file.

Measurements on copies [V]:

| | 496 MB, 26,084 entries | 302 MB, 53,481 entries | 83 MB, 18,975 entries |
| --- | --- | --- | --- |
| pi: open | 544 ms | 498 ms | 110 ms |
| pi: memory of the process | 820 MB | 740 MB | 329 MB |
| durable: open and first 50 entries | 11 ms | 7 ms | 7 ms |
| durable: memory of the process | 45 MB | 42 MB | 42 MB |
| durable: the model's context | 34 ms | 6 ms | 6 ms |
| durable: read all entries once | 1,010 ms | 941 ms | 270 ms |
| Import in the spike, without the index | 2.9 s | 2.8 s | 0.7 s |
| Size after the import | 500 MB | 307 MB | 84 MB |

The files do not get smaller, and nothing prunes them (#12460). The
importer leaves out the memory records in the compaction entries,
because the ledger has each of them [V].

### The index: koa's tables in durable's transaction

User decision: koa's tables are written in the same SQL transaction as
durable's commit. The code to start from is `run/ixlib.ts`.

| Table | Columns |
| --- | --- |
| `koa_index` | One row: version, epoch (empty, nothing reads it), state (`complete`, `building`, `broken`), reason, `through` (the last indexed entry) |
| `koa_session` | One row: `SessionRow` without the file |
| `koa_item` | One row for each item: `ItemRow`, with the key (entry, part) |
| `koa_topic` | `TopicRow` |
| `koa_seen` | One row: the time before which all is read |

`openStore()` gives durable a `SqliteDatabase` whose `transaction` runs
durable's work and then koa's step on the same handle. The step reads
the entries above `through`, writes their rows and moves `through`.
Entry ids come in commit order, so no entry is missed; 200 parallel
commits were complete [V].

- **A fault in the step cannot stop the agent.** The step runs in a
  savepoint. On an error it goes back to it and the state becomes
  `broken`, in the same transaction. Durable's entries commit [V].
- **A full disk** ends the Harness, as in durable's own part. SQLite
  has then removed the savepoint; the handler accepts this [V].
- **An exit** at any point: in 93 exits the index was equal to a new
  build and needed no repair [V].
- **The cost** is 0.01 ms of the 0.07 ms of a commit [V].

**There is one repair,** the build from the entries, in pages of 500,
when the state is not `complete` or the version is another one. B took
0.7 s with no block above 43 ms [V]. An entry that fails is left out,
and a notice gives the number of these entries and the file.

**Each row comes from an entry:**

| Fact | Entry |
| --- | --- |
| A topic is made, named, archived, merged, dropped | `koa.topic` |
| The topic of a prompt or a delivery | The entry itself |
| A post; a move; a late classification | `koa.message`, with a call id or an entry id. The newest one counts |
| Read times | `koa.seen` |
| Name, cwd, parent | `koa.session`, `koa.edge` |

A merge changes rows of topics, not of messages. Today the first topic
is made by a rule. On durable koa writes a `koa.topic` for it at the
first message, and the importer adds that entry. With it the unread
counts and merges of A, B and C were equal to koa's fold [V].

There are no triggers and no views on durable's tables: a rebuild
removed a trigger silently and failed on a view [V].

### Forks

`ForkSession` serves `koa --fork`, New Agent, and `spawn_agent` with
`fork`. The steps, on a temporary name beside the target:

1. `VACUUM INTO` from a read-only connection in a worker thread.
2. Open the copy with `openStore()` in a bare Harness with **no
   plugins**. Abort the copied work, background work too, and each
   queued input.
3. Fork the conversation at its newest entry. Store its id in the
   document `koa.self`. The provider's session id is then new.
4. Close, rename to the target, start the agent as usual.

The source is not disturbed, also in the middle of its turn, and the
copy runs neither its turn nor its queue [V]. For A it is 2.3 s for
the copy, with no commit of the source above 14 ms, and 12 ms for the
rest [V]. pi blocks all agents for 3.0 s today. Two wrong orders get a
test:

- A plain copy that is opened continues the source's turn in the
  source's Claude Code session [V].
- An abort in step 2 with the plugins loaded ends the source's Claude
  Code child [V].

A close of the source waits for the end of step 1, because a close
truncates the `-wal` file and blocked the loop for 973 ms [V].

koa has no command of its own for a fork at an earlier entry, as today.
A plugin's `ctx.fork()` needs one: `at` of `ForkSession` cuts there. The
copy hides the later entries, but its file still has them and is as large
as the source. `ForkSession` does not write `koa.edge`: who starts a
subagent from a fork writes it, or `no-git-writes` does not guard the
child.

### The transcript: bodies stay in storage

An item in memory is its row of `koa_item`: 24,928 rows of B load in
13 ms [V]. `seq` and the run numbers are counted at the load, so the
first frame is final. The Inbox needs this: in B the newest message of
one live topic is 10,115 entries back [V]. `koa/koa-history.ts` and
its segments stay.

**The async boundary.** Each function that reads `items[seq]` for a
body becomes two steps:

1. Choose the seqs from the rows, with no `await`.
2. `await store.entries(...)` in one function `bodies(seqs)`. Then
   check the epoch and the revisions of the items, and start again if
   one changed.

The tail window and the live turn keep their bodies in memory. A
folded run needs only its row's work summary [I].

These do not change: `koa/koa-records.ts`, the row store, rows, runs,
the row wire, `koa/row-client.ts`, the page and the phone.

### The agent tree

- One Harness for each agent; one `ModelRuntime` and one `codemode`
  sandbox for each host. The depth limit stays.
- **State.** `AgentsDoc` is one document of the parent, `koa.agents`,
  with `fork: "initial"`, so a copy owns no children. A report's text
  is an entry. `koa.edge` stays an entry in the child: without it
  `no-git-writes` lets a git write pass with no error [V].
- **Topic labels** use the `beforeRequest` hook. A label stays as it was
  first sent, and a rename, merge, archive or restore of a topic and a
  move of a message give one notice, so the prompt cache stays
  (decision 47). **Rules for the model**
  are durable sections, with no time or other changing value.
- **Status, inbox, address and ko's protocol** do not change. The
  program reports `app=koa`, which gives the pane its status [I].

**Accepted is not delivered:** a Stop withdraws a queued report, and a
second submission with its id returns the withdrawn one [V]. So:

- All inputs are kept. `withdraw()` takes back a user's prompt, for the
  "×" and for a Stop.
- After an abort the session starts one run for what is still in the
  queue, also when only prompts of other topics are left, as today.
  Durable's `continue` submission does this with no hidden message [I].
- `afterFailedRun` is `continue` [V].
- A child commits its report with an id, and the parent submits it
  with that id. Only then the child is marked as reported. A child whose run ends with no text reports that, with
  the reason (#12414) [V].

**Lifetimes.** `Harness.close()` is not a stop: an agent that was closed
in a tool first finished its old turn at the next open [V].

| Event | What koa does |
| --- | --- |
| `stop_agent`, `/new`, a session switch, `/quit` | Abort, close, `session_shutdown`. Nothing continues |
| `/reload`, `/restart`, an update | Close, `session_shutdown`. The work continues |
| The link to the pane ends | koa asks ko for the pane, and then for ko's `instance`. The pane is gone and the instance is the one of koa's start: as for `/quit`, and the jobs stop. Else: `lost`, as for `/reload`. In a runtime koa cannot tell, so it is always `lost` |
| A crash, a power failure | Nothing. The work continues |

A missing pane alone is not enough: a restarted ko also does not know its
panes until a client opens the session. The order of the two questions
matters, or a restart between them looks like a close [I]. `durable-env`
measured ko's answers on a real server [V].

**At a start** the root opens first, then each child that has not
ended, and that child its children. A child that waits for its job or
its own child has no live task, so "working" is not the test [V]. A
child sends its report only when it has no running job and no child
that owes a report. `OpenStore` can answer `busy` for a moment after a
move, so the start waits a short time and tries again.
The parent gets one notice with the names of the children that
continue. The agent tools, such as `spawn_agent`, `message_agent` and
`post_message`, are `replay: "safe"`, and their ids are the same after an
exit. One that a reload cuts runs again in the next koa, and its work is
done once [V]. Durable gives up after
the fourth exit in one answer [V]; the notice then says so.

**In another place** (decision 46): each session stores its place. When a
session with unfinished work opens in another one, its turn ends as
interrupted with a notice, and nothing starts until the user writes or an
agent sends a message. Waiting prompts stay in the queue, where the user
takes them back or removes them. The mechanism is in
[design-koa.md](../docs/design-koa.md#a-session-in-another-place).
After a restart of ko, a page pane takes the directory that the session
file has stored (decision 52). The launch directory stays when
`--session`, `--session-id` or `--import` names that session. If the
directory is gone, koa refuses the start, and also `/resume`, `/reload`
and `/restart`, before anything stops.

**Commands and jobs.** Each koa host starts one small supervisor process
for the commands of `bash` and `async_bash`. One for each command would
cost 41 MB and 50 ms [V, by `durable-core`]. It owns the children, their
exit files and a socket for signals, and each command writes directly
into its log. It ends when its host is gone and its last command has
ended. So a command and a job survive the end of koa, and the next koa
attaches; the spike did this with one supervisor for each command [V].

`StartRun` claims the run directory with one `mkdir` before it starts
the command: without this, a second start after 5 to 30 ms ran the
command again [V]. The supervisor keeps the timeout. `JobsDoc` has what
a new koa needs of a job, also how much of its stream is delivered.

`lost` means that the supervisor is gone, after a reboot or a crash of
it. After a crash of it a command on the host can still run, and nobody
can stop it. So the tool's result says: "This command was interrupted
and may still run. Check before you run it again." A command in a
runtime ends with the supervisor, which holds ko's exec stream [I].

### Reload

User requirement: most of the code is reloaded while subagents and jobs
run, and only a small core stays.

**One mechanism for all:** koa's code, the page, extensions, MCP config
and settings. A reload is a new host process, a *generation*. The core
that stays is the supervisor of the running commands, ko, and the
pane's stub. No agent logic is in the core.

Why not modules in the same process: Node cannot unload a module, and
an old extension keeps its timers and its patches. Durable can install
and uninstall an extension in a live registry [V], which would save
the second process, but only for extensions, and it would be a second
way with its own faults.

**The steps of `/reload`:**

1. `start()` starts generation N+1. A check process loads the packages,
   plugins and config, and checks that it can read the format of the
   open files. A problem ends the reload here: N keeps its agents and
   shows the reason. The check process keeps the new host alive until
   the first tree joins, for at most 5 minutes, because a host with no
   tree ends after 10 s [I].
2. The move waits until no dialog and no external editor is open. All
   agents still work in this time.
3. The tree drains: each agent stops before its next step, also one that
   opens in this time. The limit is 60 s. A model answer took 4.6 s at
   p50 and 44 s at p99 [V]. A dialog that opens now is one more thing to
   wait for, and the limit ends it.
4. N closes the whole tree with the reason `reload`, writes N+1 into
   `~/.local/state/koa-durable/generation`, and sends the `restart`
   record to this pane's stub only. The stub joins the host of N+1.
   Today `restart()` moves all trees of a host; `durable-core` adds the
   form for one tree.
5. N+1 opens the tree, as at a start. N ends when its last tree is
   gone.

The launcher reads that file, so a new pane then also starts on N+1. A
cancelled reload writes nothing.

A tree has one move at a time. The user can cancel it until step 4, and
`/restart` in that time calls `cut()` on it.

**A tree moves as a whole,** so a parent and its child are never in two
generations, and no protocol between them is new. Trees of other panes
stay on N until their own `/reload`. The generation id belongs to
the app layer (`ctx.generation.id`), not to a variable in
`--ko-shared`.

The spike moved a running agent on the bridge between two processes:
a job and a command ran once, their results arrived, the new process
opened after 14 to 68 ms, and the Claude Code cache stayed (16,196
tokens read, 141 written) [V].

| Running thing | What happens |
| --- | --- |
| Model answer | Waits for its end. At 60 s it is cut and requested again [V] |
| `bash`, jobs | Not stopped. N+1 attaches [V]. The stream of a job goes on from its place in the log, and a command in a runtime is not tried yet [I] |
| `codemode` script | Starts again from its journal. Finished calls are not repeated, a running command is attached [V] |
| MCP call | Waits. At 60 s it ends as interrupted. The connection ends in each case, so a browser server loses its page [I] |
| Compaction, a fork | Waits. A cut compaction starts again [I] |
| Dialog, external editor | Holds the reload with no limit, and the agents work on. The notice names it, and `/restart` cuts it |
| Queue, reports, topics, read times | In the file. Nothing to do |
| Message from another pane | ko sends it again, and the id prevents a double [I] |
| Small-model call (topic names) | Cancelled |
| Page | Loads again, with its place and drafts, as at `/reload` today [I] |
| Phone | Gets a new `hello` and epoch, and reads its window again [I] |
| Uploads not sent, a voice request | Lost, as at `/restart` today. The user repeats it |

- **`/restart`** is the same with a limit of 0 s and no dialog hold.
- **An extension's data** that the new version does not know stays as
  entries. The new version ignores it.
- **A new durable version** migrates the files, and N cannot open them
  again. So N+1 copies each file of the tree first (`VACUUM INTO`).
  Other trees are not affected, because no file has two generations.
- **A tool that runs again** gets its stored arguments with no new check.
  So new code accepts the old form.
- **A fault after step 4** is a crash of the start: the pane shows the
  reason, the files have the work, and `koa-durable --session FILE`
  with a repaired version continues it.
- **Memory:** a second generation with the packages and the bridge is
  about 200 MB before its first agent, and 40 idle agents of C's size
  add 92 MB and open in 280 ms [V]. The Claude Code children (280 to 350 MB each [V]) are not
  doubled, because N ends each before N+1 starts it [I].
- **What needs more than `/reload`:** an update of ko or its stub. A
  running command keeps its old supervisor until it ends.

**What each package must do from the start,** so that this works: no
state only in memory; no agent holds another agent's object, only its
id; a tool that can run again is `replay: "safe"` and uses the session
id with the task id; each wait can be cut. The ko skill is in koa's
share tree and uploads are beside the session file, not in a directory
of the process: a new path costs a cache write for each agent, and a
queued prompt names its upload.

### Observational memory

One package serves both hosts. `src/index.ts` stays the pi extension.
The default export of `src/durable.ts` is `Memory` of the contract. A
field `koa.extensions` in the package's `package.json`, beside `pi`,
names the built file. koa takes the path from there, finds it as
`Plugins.memory` and does not load the package's pi extension. It gets
durable's API as an argument, because a package outside koa's tree
cannot import `pi-durable` [V]. `agent_start`, `turn_end` and
`agent_settled` become `beforeRequest`, `afterTools` and `onRunEnd`.

**The ledger stays entries.** `getBranch()` returns a short list, which
the adapter keeps. Before each use it reads the entries that are new
since its last read:

- each `om.*` entry, and an empty entry at each id that one names;
- the newest compaction and the newest full fold;
- all entries since the oldest of the last cut, the observer's
  coverage and the reflector's coverage.

On A, B and C the package's own functions gave the same summary,
observations, reflections and token counts from it. For B it has 5,132
entries and not 53,481 [V]. `recall` reads its sources with
`entries()`.

**Ids.** The importer changes each pi id in `om.*` data to the durable
id. Without this the memory is empty after an import [V].

**Compaction.** `beforeCompact` can return a summary with no model call
[V], but it cannot move the cut:

- The hook first observes all source up to durable's cut.
- If it cannot, it returns nothing, and durable makes its own summary.
  It never declines: durable then asks again at each request [V].
- It writes an `om.folded` entry with the cut, the fold boundary and
  the ids of the records. An imported compaction gets the same entry.
- `backgroundTokens` is 0. The default starts before memory's trigger
  [V, from the code].

### MCP

`LoadMcp` reads `~/.pi/agent/mcp.json` and a trusted project's
`.pi/mcp.json`. Each server is a code-mode namespace,
`mcp__chrome_devtools`, as today.

- **A server starts at its first use.** Its tool list is stored by its
  config. A server with no stored list is `pending`, and `api()` or a
  call starts it. 18 of 2,110 sessions called one [V].
- One connection serves one agent tree, because a browser server has
  state. It ends after 10 minutes without a call.
- OAuth and resources stay as in pi: the parts are in
  `@earendil-works/pi-mcp`, and pi's `dist/extensions/mcp/` shows how
  they are used. The user's one server needs neither [V], so they come
  after the first call works.

### Runtimes

`OpenEnv` gives durable's `ExecutionEnv` over `ko api`, so durable's own
file tools work in a runtime with no copies [I]. `grep`, `find` and
`ls` are not in durable: `koa/koa-env.ts` moves koa's routed ones, and
on the host koa uses pi's definitions. `bash`, `!` commands and jobs
use `StartRun` with the runtime. Sessions, credentials, extensions, MCP
and `codemode` stay on the host, as today.

### Program, install and import

The branch builds `koa-durable`, with its own store. The user runs it
by name beside the normal `koa`, and it must be on the PATH, because
`/restart` and the resume command (`koa/koa-main.ts:344`) name it. New
Agent starts `koa`, on pi. A top-level spawn starts
`ko shell -- koa-durable ...`, because only ko's own `koa` command gets
the login shell (`ko_server/src/panes.rs:228`); for a runtime koa adds
`--runtime NAME` itself [I]. An ended agent of pi's koa (a `.jsonl`
file) is started again with `koa` [I].

**koa's own settings** (decision of the top-level session).
`~/.pi/agent/koa-durable/settings.json` is optional and lies over the
user's `settings.json`: a key in it replaces the user's key. So the
trial has its own versions of two packages, and today's koa and pi keep
theirs. `durable-ext` builds it. The trial's file is
[koa-durable-settings.json](koa-durable-settings.json). The user copies
it, because nothing is written to `~/.pi` before the user approves.

- `packages` replaces the user's list as a whole, so the bridge must be
  in it, or the default model is missing.
- A different version of an npm package must be a local path. pi keeps
  one version of each npm package, in `~/.pi/agent/npm`. With
  `npm:@andreypopp/pi-infer-questions@0.1.8` here, pi's loader would
  replace the 0.1.7 that today's koa uses [V, from the code].
- `om-durable` must be built: its `koa.extensions` names a built file.
- koa installs no package. A missing one gives a notice.

`koa-durable --import FILE` copies one root with a new session id. A
second import of the same session opens the first copy and says so
(decision 49). The importer
changes the ids in `om.*` and `koa.message` data and leaves the source
as it is. B takes 5 to 13 s, by the load of the machine, and the import
of A used at most 481 MB of memory [V, by `durable-store`]. A line that
is not valid is left out, and the user gets a notice with these lines
(`left`). Subagents are not imported (user
decision): the importer writes their names and ids into one entry
`koa.import`, and a `message_agent` or `resume_from` to one is refused:
"This agent stayed in the old koa. Start a new one." A missing file is
always an error, never a fresh agent under the old name.

**No export** (user decision): no `/export`, no text file and no pi
file. The command and its help go from `koa/koa-commands.ts`. Its
member of `CommandResult` in `koa/koa-records.ts` stays and is never
sent: without it the schema hash changes, and the phone refuses the
feed. It goes when the phone gets its next schema change.

## What the user sees

Better:

- A crash, a restart or an update in a turn does not lose the turn,
  the queue, the children or the jobs.
- `/reload` loads new koa code, extensions, MCP config and page while
  agents work.
- A large session opens at once, with correct counts, and its memory
  is that of its rows and its window. `/resume` lists fast.
- One session file has one owner, and a message is not sent twice.
- A browser server runs only for the agents that use it.

Not better: the speed of the model, the tokens, the look of the page,
the size on disk, and the fixed memory of a host.

Worse:

- There is no way back to pi with a session. pi, `grep` and `jq` cannot
  read these files. An imported session's original stays as it was at
  the import.
- `/export` is gone.
- The subagents of an imported session stay in the old koa. The old koa
  cannot start an ended agent of `koa-durable`.
- A pi extension cannot change a finished message or the cut of a
  compaction, and a few smaller things ("Extensions"). The
  user's plugins work without this. `pi-minimalist` is not loaded: it
  only draws in a terminal.
- Each durable release can break the build.

## Dependencies

- All pi packages have one exact version. An update is its own unit:
  durable had 70 breaking changes in 10 of 21 releases [V, changelog].
- #12181 (open): a progress write after the retry of a new process
  makes a session unreadable. It needs two live processes on one store
  [I]; koa's lock prevents that, and 96 exits did not show it [V]. If
  it occurs in daily use, that is a stop.
- #12508 (open): `(doc.x ??= {})[k] = v` in a commit is lost. koa's
  lint refuses this form.
- koa stores the mode `held` in durable's inbox, which durable's types do
  not name (decision 40). A test stores such an input and reads it back.
  It must pass at each update of durable.
- #12460 (open): no pruning. koa does not fork a package.

## Decisions

By the user, on 2026-12-23:

1. Only the main sessions `ko` (341 MB), `kido-app-design` (498 MB) and
   `ios` (83 MB) are copied. Their subagents are not.
2. After a crash or a restart the turn continues by itself, and the
   page shows a notice.
3. Daily use starts with memory and plugins.
4. koa's index is written in durable's transaction.
5. MCP stays.
6. Most of the code can be reloaded while agents and jobs run.
7. A long run of the bridge is no stop condition and no gate for other
   work: "why bridge would fail, I'll test and see". The adapter has
   its tests. Hours of use are the user's own trial, and a fault that
   appears is repaired like each other fault.
8. All is finished at 10:55.
9. No feature of today's koa is left out: runtimes, MCP and the reload
   while agents work are in this work.
10. No export and no save in pi's format: "no need for export why? Also
    no need to save in pi format". `/export` is the one exception from
    decision 9.

By the top-level session: one SQLite file for each agent;
`pi-coding-agent` as a library.
