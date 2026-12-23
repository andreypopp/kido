# Parity of koa on pi-durable with today's koa

This file compares the new code of the branch with
[docs/design-koa.md](../docs/design-koa.md), section by section. The plan
is [koa-durable.md](koa-durable.md). Delete this file when the design moves
into `docs/`.

State of the worktree: 2026-12-23, about 03:15.

## How to read the table

**State:** *same*: the user and the model see no difference. *Changed*:
different, with the reason below. *Gap*: something of today is missing and
must come back or needs a decision. A feature that is gone on purpose is in
"Gone".

**Proof:** how sure the state is.

- **run**: the test passed on the new code in this worktree.
- **owner**: the test is in the worktree of its owner, or its owner says that
  it passes. It did not run for this file.
- **scene**: kd-program ran the real program in a pane of a scratch ko
  server. The script is not in the repository.
- **name**: the test exists and its name fits. It did not run for this file.
- **source**: the source files are equal to those of `main`.

The visual tests (`koa/visual/`) and the tests in Kido.app did not run for
this file. A line number is the line of the section in the document. Code and
tests are in `koa/`; `.test.ts` is left out.

## The sections

### Program and session

| Section | Code, owner | Test | State | Proof |
| --- | --- | --- | --- | --- |
| Ownership, 29 | `koa-main.ts` (kd-program), `koa-agents.ts` (kd-tree), `koa-session.ts` (durable-session), `koa-supervise.ts` (durable-core) | `koa-shared`, `koa-tree` | changed | run |
| Startup and the SDK boundary, 78 | `koa-main.ts`, `koa-sdk.ts` (durable-ext) | `koa-program-lifecycle`, `koa-program-restore`; `koa-sdk` | changed | restore, sdk: owner; lifecycle: name |
| Binding and readiness, 139 | `koa-agents.ts` `openAgent()`, `koa-plugins.ts`, `koa-context.ts` (durable-ext) | `koa-program-session`, `koa-program-agents`; `koa-plugins`, `koa-bridge`, `koa-context` | changed | name; ext: owner |
| Session changes, 190 | `koa-agents.ts` `replace()`, `page/sessions.tsx` | `koa-tree-host`, `koa-program-host`, `koa-program-session`, `koa-tree-wait`, `koa-tree-failed`, `koa-dom`, `koa-sessions` | same | tree, program: run; dom: name |
| Reload, restart and failure, 237 | `koa-generation.ts` (durable-core), `koa-reload.ts`, `koa-main.ts` `moveTree()`, `koa-agents.ts` `drain()`, `close()` | `koa-generation`, `koa-reload`, `koa-tree`, `koa-tree-wait`, `koa-program-reload` | changed | run, scene; program: name |

### Page and transport

| Section | Code, owner | Test | State | Proof |
| --- | --- | --- | --- | --- |
| The webview SDK, 362 | `webview/index.ts` | `koa-webview-sdk` | same | source |
| The component library, 421 | `webview/ui/` | `koa-build`, visual `Catalogue` | same | source |
| Painting, 471 | `page/` | `koa/visual/driver.ts` | same | source |
| Surfaces, 517 | `koa-main.ts` | `koa-program-page`, `koa-program-restore` | same; the resume command has the new program name | name |
| One document, one process, 559 | `webview/app/` (durable-core), `koa-events.ts` | `koa-shared`, `koa-page-schema`, `webview/app/shared.test.ts` | changed: a host for each generation | shared: run; others: name |
| Requests and delivery, 613 | `koa-api.ts`, `koa-calls.ts`, `koa-files.ts`, `koa-program.ts` | `koa-program-transcript`, `koa-page` | same | source; page: run |
| Views, 659 | `page/page.ts`, `koa-agents.ts` `resolveView()` | `koa-dom`, `koa-program-agents` | same | dom: run |
| Transcript model, 865 | `koa-transcript.ts`, `koa-item.ts`, `koa-view.ts` (durable-transcript), `koa-store.ts`, `koa-index.ts` (durable-store) | `koa-transcript`, `koa-view`; `koa-store` | changed | owner |
| Compact work and digests, 920 | `koa-run-feed.ts`, `koa-history.ts`, `steps.ts` | `koa-transcript`, `koa-page` | same | owner; page: run |
| The row feed, 1045 | `row-stage.ts`, `row-store.ts`, `rows.ts`, `row-wire.ts`, `row-client.ts` | `koa-row-stage`, `koa-row-wire`, `koa-row-harness` | same | source; stage: owner |
| Runs, Markdown and rendering, 1188 | `runs.ts`, `page/markdown.ts`, `page/reveal.ts` | `koa-dom`, `koa-page` | same | source, run |
| Waiting messages, 1383 | `koa-session.ts` (queue), `koa-submit.ts`, `rows.ts` | `koa-dom`, `koa-submit`, `koa-stop` | changed in the host, same on the page | run |
| Windowing, scrolling, find and copy, 1479; the scroll contract, 1541 | `page/transcript/`, `page/find.ts`, `koa-seen.ts` | `koa-scroll`, `koa-dom`, `koa-unread`; `koa-program-seen`, `koa-seen` | same | scroll, dom, unread: run; seen: name, owner |
| Composer, commands and queue, 1919 | `page/composer.ts`, `koa-commands.ts`, `koa-user-bash.ts`, `koa-jobs.ts` `command()` | `koa-dom`, `koa-program-commands`, `koa-program-real`, `koa-user-bash`, `koa-stop` | changed | dom, user-bash, stop: run; program: name |
| Keyboard navigation, 2097 | `page/transcript/mark.ts`, `page/page.ts` | `koa-dom`, `koa-scroll` | same | source; dom: run |
| The chips line, 2289 | `page/work-chip.tsx`, `page/work-view.tsx` | `koa-dom` | same | source, run |
| Completion and editors, 2356 | `koa-complete.ts`, `koa-shell.ts`, `koa-editor.ts`, `koa-float.ts` | `koa-complete`, `koa-shell`, `koa-editor`, `koa-program-editor` | same, and new: the arguments of a command complete | run |
| Images, attachments and previews, 2462 | `koa-image.ts`, `koa-attach.ts`, `koa-file.ts`, `koa-path-preview.ts` | `koa-image`, `koa-attach`, `koa-path-preview` | changed: the place of the uploads | run |
| Job views, 2519 | `koa-job-view.ts`, `koa-job-log.ts`, `page/job-output.ts` | `koa-job-log`, `koa-job-output`; `koa-job-view`, `koa-program-job-view` | same | log, output: run; view: owner |
| Reply annotations, 2544 | `koa-session.ts` `annotate()`, `koa-view.ts`, `page/annotations.ts` | `koa-program-annotations`, `koa-transcript` | same | owner |

### Topics

| Section | Code, owner | Test | State | Proof |
| --- | --- | --- | --- | --- |
| Identity and entries, 2596 | `koa-index.ts`, `koa-topics.ts` | `koa-topics`, `koa-store`, `koa-program-topics` | changed inside, same for the user | owner; program: name |
| Rows, 2727 | `koa-item.ts`, `koa-transcript.ts` | `koa-transcript`, `koa-program-message-topics` | same | owner; program: name |
| Where the work shows, 2786 | `runs.ts`, `koa-history.ts` | `koa-page`, `koa-transcript` | same | page: run; transcript: owner |
| Delivery, 2888 | `koa-session.ts` `submit()`, `koa-agent.ts` sink | `koa-session`, `koa-agent-inbound` | changed inside | session: run; inbound: owner |
| Topics of work, 2920 | `koa-agent.ts`, `koa-view.ts` `workTopic()`, `jobTopic()` | `koa-agent-topics`, `koa-agent-bash` | same | topics: run; bash: owner |
| The agent's posts, 2969 | `koa-agent.ts` `remind()`, `koa-view.ts` `post()` | `koa-agent-topics`, `koa-tree-wait`, `koa-program-reminders`, `koa-transcript` | same, with one difference (changed 12) | topics, tree: run; others: owner |
| The agent's view of topics, 3075 | `koa-agent.ts` `label()` | `koa-agent-topics`, `koa-program-topics` | same | topics: run |
| The small model, 3097 | `koa-topics.ts`, `koa-view.ts` | `koa-peer-topic`, `koa-program-topic-model`, `koa-program-message-topics` | same; a reload is a new process, which reads the setting | peer: run; others: name |
| The user's changes, 3173 | `koa-view.ts` | `koa-view`, `koa-program-topics` | same | owner; name |
| The page, 3219 | `page/topics.ts`, `page/topics.tsx` | `koa-dom`, `koa-page` | same | source, run |
| The widget in a child's view, 3653 | `page/page.ts` | `koa-dom` | same | run |
| Limits, 3685 | `koa-records.ts`, `openapi.json` | `koa-page-schema` | same: the schema did not change, so the phone still connects | source |

### Agents, jobs, runtimes and release

| Section | Code, owner | Test | State | Proof |
| --- | --- | --- | --- | --- |
| Extension boundary and identity, 3710 | `koa-agent.ts` (kd-tree), `koa-reload.ts` `writeSkill()` | `koa-agent-identity` | changed: the place of the ko skill | owner |
| Addressing and messages, 3752 | `koa-agent.ts`, `agents.ts`, `koa-inbox.ts` | `koa-agent-addressing`, `koa-agent-inbound`, `koa-inbox`, `agents` | same | inbox, agents: run; others: owner |
| The registry and reporting, 3811 | `koa-agent.ts` (document `koa.agents`), `writeEdge()` | `koa-agent-report`, `koa-tree`, `koa-tree-wait` | changed inside, same for the model | tree: run; report: owner |
| Spawn, resume and peers, 3863 | `koa-agents.ts` `spawn()`, `koa-agent.ts`, `koa-fork.ts` (durable-store) | `koa-agent-spawn`, `koa-agent-peers`, `koa-agent-ending`, `koa-tree-wait`, `koa-fork`, `koa-program-agents` (depth) | changed | spawn, tree, fork: run; others: owner, name |
| Background jobs, 3941 | `koa-jobs.ts` (kd-jobs), `koa-job-run.ts`, `koa-supervise.ts` (durable-core) | `koa-jobs`, `koa-job-run`, `koa-agent-bash` | changed | run |
| Status records and signals, 4000 | `koa-status.ts` (kd-tree), `koa-main.ts` (root close) | `koa-status`, `koa-agent-job-records`, `koa-program-page` | records same; signals changed | owner, name |
| Host and runtime execution, 4132 | `koa-env.ts`, `runtime-exec.ts` (durable-env), `koa-agents.ts` | `koa-env`, `koa-agent-runtime`, `koa-tree-wait` | same, with one difference (changed 18) | runtime, tree: run; env: owner |
| Kido.app and browser embedding, 4188 | `page/page.ts` | `koa-dom` (selection hook), `WebviewPaneTests` | same | dom: run |
| Release, 4258 | `Makefile`, `scripts/install.ts`, `scripts/packages.ts` (kd-program) | `koa-build` | **gap** | name |

## Gaps

**The release scripts do not know the new layout.** koa has its own packages
beside `server.js`, and `scripts/release.sh` and `kow/kow` must ship them. The
name of the program is also open. Both are in "Before a release" of the
decisions. They do not stop the trial.

## Changed, with the reason

1. **A crash, a reload or a restart does not end the work.** The turn, the
   queue, the subagents and the jobs continue. After a crash the model gets
   one line that names the subagents that continue. Reason: user decisions 3
   and 7.
2. **`/reload` starts a new koa process** and loads new program code too. It
   does not refuse when an agent works. It waits for an open dialog or
   editor, then at most 60 s for the agents. A second `/reload` cancels it.
   Reason: Node cannot unload code (decision 16).
3. **`/restart` moves only its own pane** and continues the work. Today it
   ends the work of all panes of the ko session. The session keeps its name
   and model; today `/restart` applies `--name` and `--model` again. After
   `/reload` they are kept too, as today. Reason: decision 16.
4. **koa has its own copy of the pi packages.** It does not search for the
   installed pi and does not check its version. Reason: `brew upgrade pi`
   cannot break koa.
5. **A session is a SQLite file** in the agent directory, below
   `koa-durable/`. A lock lets only one koa open it: another one waits 5 s
   and then says "This session is open in another koa." Reason: storage of
   durable, decision 13. `--import FILE` copies an old pi session.
6. **The transcript comes from rows of an index in the session file,** not
   from a walk over the branch. Topics have the entry id as key, not a
   timestamp. Reason: a large session opens fast (decision 5).
7. **A Stop takes back the prompts of the chat before the abort,** not after
   it. Reports and messages of agents stay in the queue. Reason: decision 20.
8. **A small process owns each command.** A foreground command is not moved
   to a job by a reload: the next koa attaches to it. A log has all output
   from the start of the command, so the text about cut earlier output is
   gone. Logs are in the run directory below the agent directory, and a start
   removes ended runs that are older than 7 days. A `!` command also continues over a
   reload. Reason: decision 17.
9. **A lost command** (the small process crashed, or the Mac restarted)
    ends as failed with "This command was interrupted and may still run.
    Check before you run it again." The old text about processes that left
    the group is gone.
10. **A refused notice of a job goes again** at the next start or at the next
    end of a job, not at the next settle.
11. **The reminder to post reads the session file,** not a flag in memory, so
    it also comes after a crash or a reload.
12. **An MCP server starts at its first use,** and the agents of a pane share
    it. Reason: decision 19.
13. **Uploads and the ko skill are not in a temporary directory of the
    process.** Reason: a queued prompt and the model's prompt name these
    paths, and both must hold after a reload.
14. **The runtime's sentence in the prompt names only the tools that the
    agent has.** Today it also names `ls`, `find` and `grep` when they are
    not offered. Reason: a fault of today.
15. **A message to another pane has an id that comes from the task,** so a
    tool call that runs again sends the same message, not a second one. A
    peer with a new session file starts again with
    `--session FILE`; one with an old pi file uses `koa`.
16. **An extension of pi does not run any more,** except
    pi-claude-bridge (`plans/koa-extensions.md`). Before that decision, an
    extension could not change a finished message or the cut of a
    compaction, and these parts had limits:
    - `agent_before_settle` gives no `context_edit` and no compaction draft;
    - `newSession({ setup })` gets no `SessionManager` of pi;
    - `ctx.reload()` moves the whole pane, so code after the call may not run;
    - the page shows only the text of a plugin's message. An image in it
      reaches the model.

    `registerShortcut` has no effect today either. New is only the problem
    that koa shows at the load.
17. **A model request waits at most 60 s for the context files of a runtime,**
    then goes without them with a notice, and the next request asks again.
    Today it waits without a limit, and a known directory gets one try.
    While the read fails, the prompt has the directory of the host. That
    part is a fault; durable-session has it.
18. **A change of a plugin applies after `/reload`,** not at `/new`, at a
    switch or in a new subagent. This is the code of a plugin and the
    `packages` list, and also `mcp.json`. Today each session loads the
    plugins again. Reason: the agents of a pane share the loaded plugins. The
    first agent in a directory that the pane has not used reads the list
    again, but a plugin file that koa has loaded before keeps its old code.
    Test: `koa-tree-wait`, "/new keeps the plugins that the pane loaded".
    No change: each session, also of a subagent, reads `models.json`, the
    settings, the context files, the skills and the templates. A broken
    `models.json` gives its warning once for each new session of the pane,
    below the line "new session".
    Test: `koa-tree-wait`, "each session reads models.json again and keeps the
    providers of the plugins".
19. **With `--name` at the start, `/name` also changes the name on the page,**
    and the new name stays after `/reload` and `/restart`. Today koa stores
    the new name but shows the name of the start. Test:
    `koa/koa-program-reload.test.ts`, "/restart runs koa on PATH even while
    a job runs".
20. **A `/reload` or a `/restart` without a topic that cannot start** gives its
    text as the answer above the composer. Today nothing shows there.
21. **A new subagent that cannot start gives its error to the agent that
    spawned it,** and leaves the list. Today it stays in the list as failed,
    with Start again. As today, a subagent that cannot open after a start or a
    `/reload` stays as failed with Start again. New is that a message to it or
    a `resume_from` also tries the start, and that the notice to the agent that
    spawned it ends with "message it to try again, or stop_agent to end it".
    The same applies when no model can answer the task: the agent that
    spawned or resumed the subagent gets the reason. A new or forked subagent
    leaves no row and no file, and a resumed one stays as it was.
    Tests: `koa-tree-failed`, `koa-agent-refused`.
22. No longer true: it was about the prompts that an extension of pi
    queued.
23. **The time of a chat that has only a job is the time of the `koa.job`
    entry,** not the start of the command. For a command that moved to a job
    this is up to about a minute later.
24. **When ko restarts, the jobs of a pane go on.** Today koa stops them.
    Reason: the table of lifetimes in the plan. When the pane is closed, they
    stop, as today. Test: `koa-shared`, "a pane that closes stops its job" and
    "a lost link to ko leaves the job of its pane running".
25. **A known limit: a koa that runs in a runtime cannot ask ko if its pane is
    gone.** So its jobs go on after the pane is closed, and the user must stop
    them. ko has accepted this.
26. **A known limit: the jobs of the subagents of a failed subagent go on**
    after a stop or a quit. The names of these subagents are only in the
    session file that cannot open. koa stops the jobs of the failed subagent
    itself. The notices of a failed start and of a stop say: "Commands of its
    own subagents can still run." Test: `koa-tree-failed`.
27. **A known limit: a command whose supervisor does not answer can still run
    without a row in the job list.** This occurs when koa starts again during a
    `bash` or `async_bash` call and the supervisor does not answer for 10 s.
    The call then ends with "This command was interrupted and may still run.
    Check before you run it again." If the command was not a job before, the
    user cannot stop it from koa, and koa gives no notice when it ends.
28. **A known limit: `/reload` does not see each change in a package that is a
    git checkout.** If only an ignored file changed, and a tracked entry
    imports it (for example a generated `src/x.ts`), the pane can join a host
    that another pane started before the change. It then runs the old code. A
    second `/reload` gets a new id, and so the new code. koa sees a change of
    an entry file that is itself ignored (a built `dist/`), and of its
    directory.
29. **Rows that are not stored go away at a `/reload`:** the output of
    `/session` and `/mcp`, and the row of a model change. Today they stay until
    `/restart`. Reason: `/reload` starts a new process, and these rows are only
    in memory.
30. **An answer that ends at the output limit in a tool call is asked again at
    most twice in a row.** The third one ends the run with a notice. pi has no
    limit. Reason: no endless loop. Test: `koa-session`.
31. **A known limit: the text of an old `ko prompt` without a topic is only in
    a notice.** This occurs when a root opens in another place before the
    prompt started. The prompt has no row in the queue, so koa puts its text
    into the notice and withdraws it. The notice is not stored: after a
    `/reload` the text is gone. For a subagent the text is stored in the
    session of its parent. Test: `koa-tree-place`.
32. **A slow git does not take the trust of a subagent.** Today koa waits 1 s,
    and then the subagent has no trust, with no warning. Now it waits 10 s,
    and then the spawn fails, or the subagent that opens again stays as failed
    with Start again. An error of git, or no git, gives no trust and one
    warning. Test: `koa-agent-trust`.
33. **A known limit: a stop that koa's own end cuts can leave subagents of the
    stopped subagent as not ended.** This occurs when koa ends during the stop
    of a subagent that has several subagents. The stopped one does not come
    back, and they do not either. But when somebody resumes it, they open
    again and continue.
34. **Unsent text and chosen files are in the session's file** and no longer
    in the page's `localStorage`, so they are there again after an end of koa.
    Reason: user decision (docs/design-koa.md, "Drafts live in the session").
35. **Control-D ends koa from every screen**, also with unsent text. The key
    belongs to `ko:app`. Reason: user decision.

## Gone, with the reason

- **`/export`.** User decision 11.
- **Extensions of pi,** with `/llama`, virtual models and MCP servers that an
  extension registers. User decision (`plans/koa-extensions.md`, section 7).
- **Navigation in the session tree by an extension**, `navigateTree`. A
  session has no branches (decision 22). koa never sends the events
  `session_before_tree` and `session_tree`, and gives no notice about them.
  That belongs on the list of decisions. durable-ext searched the user's
  plugins: only the bridge uses a name of this list, and it only listens to
  `session_before_tree`.
- **The subagents of an imported session.** User decision 2. A message to one
  gets "This agent stayed in the old koa. Start a new one."
- **Code with no use now:** the walk and fold of the branch, `koa-queue.ts`,
  the private fields of pi, the ring of accepted message ids (the session
  drops a repeated id), and the move of a foreground command at a reload.

## No test found

How this was searched: all test names of `koa/*.test.ts` and of the new tests
in the worktrees of durable-ext, durable-session and durable-transcript were
read against the document, and the text of the tests was searched for some
behaviours. A behaviour that a test checks under another name can be in this
list by mistake.

- A real kill of koa while a job runs. The tests of a job close with `lost`.
  Real exits are tested for a command (`koa-job-run`) and for a subagent
  (`koa-tree`).
- The notices to the user about a routed or failed runtime. `koa-tree-wait`
  has only the case of an unknown runtime.
- A runtime of a real ko server in this worktree. durable-env ran one.
- `/reload` with a page in a real pane, two reloads one after the other, and
  a routed agent over a reload. kd-program has a scene for them.
- VoiceOver, as today: a check by hand.

## Tests

**Red or not usable here now**

- `koa-jobs`: "an abort ends ! while its runtime starts, and the command never
  runs" failed in one run at about 02:55 and passed in the next one. Nobody
  has read the cause. It belongs to kd-jobs.

**Deleted, or to delete**

- `koa-agent-async-bash`, `koa-agent-reload`: `koa-jobs` has these cases.
- `koa-agent-delivery`: it tested only a private field of pi.
- `koa-pi-topics`: it pins pi's agent, which koa does not use now. It does not
  compile. `koa-session`, `koa-live` and `koa-stop` have the rules for a
  steer, an abort in a tool and a prompt in a compaction.
- `koa-agent-topics`: "delayed parent delivery" (`koa-agent-report` has it)
  and "warm child lookups" (its counts are gone).
- `koa-agent-runtime`: the tool, path and exec cases (`koa-env` has them).
- `koa-program-topics`: the part of a test in which a plugin cancels a switch.
  `koa-tree-host` and `koa-program-session` have the cancelled switch.
- `koa-program-message-topics`: the deadline of the classifier, and a topic
  that is only in the queue. They used a fake of pi's session. `koa-view`
  has both cases on the real session, in the next version of
  durable-transcript.
- `koa-program-real`: `/export`. `koa-program-seen`: restore and navigation of
  the tree. `koa-program-lifecycle`: a missing pi; it is now a missing
  session file. `koa-child`: the search for pi.
