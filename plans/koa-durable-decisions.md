# Decisions for koa on pi-durable

This file is for the user. It lists each decision, who took it, why,
what else was possible, and how hard it is to change later. The work is
built and merges into `main` as `koa`; its design is in
[docs/design-koa.md](../docs/design-koa.md). "Open" and "Before a release"
hold what still needs you. "Today's koa" is the koa before the merge.

"The top-level session" is the agent `ko`. "The plan's author" is the
agent that wrote the plan. You can change each of their decisions.

Last change: 2026-12-24.

## Your decisions

### 1. Try koa on pi-durable now

- **Why:** you use little of pi, and durable's fast large sessions and
  its storage are what you want.
- **Else:** wait, and take only some ideas. The evaluation advised
  this.
- **To change later:** hard after the merge of 2026-12-24. The old koa is
  then only in the history of git.

### 2. Copy only three old sessions

`ko`, `kido-app-design` and `ios` are copied, without their subagents.

- **Why:** these are the main sessions of the project. For the
  subagents you said: "let's not worry about subagents please".
- **Else:** copy all sessions, or none.
- **To change later:** easy for another main session, because the
  importer takes one file. Subagents need new code.

### 3. After a crash or a restart, the turn continues by itself

The page shows a notice.

- **Why:** you chose it. The plan recommended it, because no work then
  waits for you.
- **Else:** stop and wait for your "continue".
- **To change later:** easy.

### 4. Daily use starts with memory and plugins

- **Why:** you chose it. Your long sessions depend on the memory.
- **Else:** start earlier, without them.
- **To change later:** easy. It is only an order of work.

### 5. koa's index is written together with durable's data

The index has topics, messages and read state. It is in the session's
file, and one transaction writes both.

- **Why:** the index then cannot be behind the session. A test with
  93 process exits found no difference.
- **Else:** write it just after durable's data, or build it in memory
  at each open, as today.
- **To change later:** medium. The index can be deleted and built
  again, so no data is lost, but the code that writes and reads it
  changes.

### 6. MCP stays

- **Why:** you use `chrome-devtools`.
- **Else:** leave MCP out.
- **To change later:** easy.

### 7. Reload most of the code while agents and jobs work

- **Why:** you want to add, change and remove UI and extensions with
  no stop of the work.
- **Else:** as today: `/reload` refuses while an agent works, and
  `/restart` ends the jobs.
- **To change later:** hard. All parts are built for it: no state only
  in memory, and commands outside koa's process.

### 8. A long run of the bridge is not a condition

- **Why:** "why bridge would fail, I'll test and see". You test it in
  your own use. The adapter has its own tests.
- **Else:** a run of many hours before the other work.
- **To change later:** easy.

### 9. All is finished at 10:55

- **Why:** your deadline. So the packages are built at the same time.
- **Else:** one unit after another.
- **To change later:** easy.

### 10. No feature is left out

Runtimes, MCP and the reload are in this work.

- **Why:** "Don't leave out features".
- **Else:** a smaller first version. The plan had a list of what to
  leave out when the work is late.
- **To change later:** easy.

### 11. No export, and no save in pi's format

`/export` goes away. This is the one exception from decision 10.

- **Why:** "No need for export why? Also no need to save in pi format".
- **Else:** write a session as a pi file, for `/export` and as a way
  back to pi.
- **What it means:** work that you do in the new koa cannot go back
  to pi. The originals of the three copied sessions stay as they are.
- **To change later:** medium. An exporter can be written at any time,
  because the session file keeps the data.

### 12. `pi-infer-questions` stays an optional extension

koa does not import it. It asks it through the event that it has today.

- **Why:** an import would make koa ship the package's own model, 130
  to 158 MB for each platform. You also release the package yourself.
- **Else:** a new function `annotate()` in the package, which koa
  imports and calls.
- **What it means:** without the extension, koa works and shows no
  questions.
- **To change later:** easy in the code, but koa's download gets
  larger.

## Decisions of the top-level session

### 13. One file for each agent

- **Why:** a damaged file costs one agent, and an ended agent can be
  started again from its own file.
- **Else:** one file for an agent with all its subagents, or one for
  each project.
- **What it means:** only one koa can have a session open. A second one
  waits 5 seconds and says "This session is open in another koa."
- **To change later:** hard. All session files must then be converted.

### 14. Keep pi's package as a library

koa uses it for login, models, settings, skills and the loading of
extensions. It does not use pi's agent.

- **Why:** the kinds of login and your plugins work with no change.
- **Else:** write these parts again, about 3,000 lines.
- **To change later:** medium. It can be done one part at a time.

### 15. Eight managers work at the same time

They are store, extensions, memory, runtimes, core, transcript, session
and agent. Each has its own files, and one file of types is between
them.

- **Why:** the deadline.
- **Else:** fewer managers, one after another.
- **To change later:** easy. The risk is the time when the parts come
  together.

### 21. koa has its own directories (your decision)

Settings, logins, packages and skills are in `~/.config/koa`, sessions
and logs in `~/.local/state/koa`, caches in `~/.cache/koa`. koa reads
nothing of pi and shares no login with it.

- **Why:** you use pi beside it. A change in one must not reach the other.
- **Before:** a second settings file over the one of pi.
- **What it means:** you sign in once more with `/login`, and a change of
  pi's settings or skills does not reach koa.
- **To change later:** hard. The files must move again.

### 22. What pi extensions cannot do in koa

**Replaced (2026-12-23, user):** koa runs no extension of pi but
pi-claude-bridge. New extensions have koa's own form (docs/design-koa.md,
"Extensions, memory and MCP"). What follows is the older decision.

All that works for an extension in today's koa is built, because of
decision 10. These are the exceptions. None of your plugins needs one of
them.

An extension cannot:

- move in the session tree. koa refuses it and says why: a session has
  no branches. Today's koa has none for you either. The events of such a
  move never come;
- change a finished message of the model;
- choose another place where a compaction cuts;
- change the context or ask for a compaction at the end of a turn
  (`agent_before_settle`);
- fill a new session through pi's own session object
  (`newSession({ setup })`).

With a limit:

- **An extension that reloads koa** moves the whole pane with all its
  agents, also when a subagent's extension asks for it. What the
  extension wanted to do after the reload may not run. pi also advises
  extensions to do nothing after a reload.
- **Images in an extension's message** are not shown on the page, as
  today. The model gets them, and they stay in the session file.

Small print, for who writes extensions:

- A tool that `prepareLoadout` hides keeps its line in the prompt.
- `session_shutdown` has no `targetSessionFile` for a new session and for
  a fork.
- `session_start` has no `previousSessionFile` when the session changes.
  Your Claude bridge reads that file as pi's text format, and koa's file
  is SQLite, so each fork would give an error. The price: a fork starts
  a new Claude Code session, so its first request reads the whole talk
  once.
- These give one notice each: aliases of a tool namespace,
  `structuredContent` without an `outputSchema`, a partial output that
  replaces earlier text, `ctx.ui.setTitle`, and text in
  `ctx.ui.setWidget`.

- **Why:** durable decides about messages and cuts, and a reload is a new
  process (decision 16).
- **Else:** change durable. koa then has its own copy of it to keep up
  to date.
- **What it means for you:** the memory moves the cut in pi, but in
  koa it works another way: it first reads all up to durable's
  cut.
- **To change later:** hard for messages and cuts. The images are only
  work on the page.

### 47. A topic change does not rewrite old messages for the model

Each message for the model has a line with its topic. This line stays as
it was first sent. When you rename, merge, archive or restore a topic,
the model gets one short notice that you do not see. It gets one also
when you move a message to another topic.

- **Why:** today each such change makes Claude read up to the whole talk
  again, which costs time and tokens. The notice of a move is necessary
  because the moved message keeps its old line. Without it the model
  would answer in the old chat.
- **Else:** change the old lines, as today.
- **What it means:** the model sees an old name in old messages and must
  use the notice to connect the two. When it posts under an old name,
  koa finds the topic. If two topics had that name, the model gets an
  error and must give the id.
- **To change later:** easy.

### 46. Work does not go on by itself in another place

koa stores the place of each session: the directory, and whether it works
on your Mac, with a runtime or inside one. You can open a session with
unfinished work in another place: with another runtime, or with
`--session` from another directory. Then:

- the turn ends as interrupted, and a notice names both places;
- no stored command runs again, and no request goes to the model. koa
  stops the command that still runs in the old place. Background jobs go
  on;
- your waiting prompts stay as rows in the queue above the field, and the
  notice says how to get them back. koa never sends them by itself;
- the session goes on in the new place when you write, or when another
  agent sends it a message;
- a message without a row, such as the task of a subagent that did not
  start, goes out of the queue. Its text is in the notice, and for a
  subagent the agent that started it gets the text.

A crash, a `/reload`, a `/restart` and a page that ko brings back stay in
the same place, so there the work goes on. Decision 52 is the rule for
the directory of such a page.

- **Why:** a command that was meant for a runtime must never run on your
  Mac by itself.
- **Else:** go on at once, as after each other start (decision 3). For
  the prompts: move them into the field by themselves. This needs a new
  field in the page's data, and the phone would then refuse to show koa
  until it has an update.
- **Against today:** today's koa never goes on by itself, so it needs no
  such rule.
- **Limits:** if koa ends directly after it stopped the turn and before
  it stopped the old command, that command runs to its end. A session
  from before this rule has no stored place, so with unfinished work it
  stops once, also in the same place. A `/reload` or a `/restart` does
  not stop it. The notice in the root is not stored: after a `/reload`
  its text is gone.
- **To change later:** easy.

### 52. A session works in its own directory

When ko brings a page pane back, koa takes the directory that the session
file has stored, not the one of the pane. The directory in which you
start koa counts only for the first start whose options name the session:
`--session`, `--session-id` or `--import`.

- **Start again** uses the directory of the session that failed, and its
  unfinished turn goes on.
- **A session that you choose in the list of `koa --resume`**
  works in its stored directory, also after `/reload` and `/restart`.

If the stored directory is gone, koa refuses the start, names the
directory and runs nothing. `/resume`, `/reload` and `/restart` refuse it
too, before anything stops, so your present session goes on. The list of
`--resume` refuses it and stays open.

- **Why:** a turn continues by itself (decision 3). In another directory
  its commands could change the wrong files.
- **Else:** use the directory of the pane.
- **To change later:** easy.

### 49. A second import of the same session opens the first copy

`--import` of a session that you imported before makes no second copy.
It opens the first one, and a notice names its file and the time of the
import. If the old file has changed since then, the notice also says that
its newer messages are not in the copy. To import it again, delete the
copy first.

- **Why:** two copies of one session are easy to confuse, and your new
  work would be in only one of them.
- **Else:** make a new copy each time.
- **To change later:** easy.

## Decisions of the plan's author

### 16. A reload starts a new koa process

The agents of a pane move to it together, each at the end of its
present step. After 60 seconds the move cuts what still runs. An open
dialog or editor holds the move with no limit. A second `/reload`
cancels a move that waits. `/restart` does not wait, and it moves only
its own pane. Today `/restart` ends the work of all panes of the ko
session. When the move cuts the start of a subagent, a message to an
agent or a post to you, the new process does it again, and it is done
only once.

- **Why:** Node cannot remove old code from a process. One way then
  serves koa's code, extensions, settings and the page.
- **Else:** exchange only the extensions in the same process. This
  needs less memory, but koa's own code stays old.
- **What it costs:** about 200 MB for a second process while both run,
  and MCP connections close, so a browser server loses its page.
- **To change later:** hard.

### 17. A small process watches the commands of each koa process

- **Why:** a command or a job then survives a reload, a restart and a
  crash of koa.
- **Else:** one such process for each command, or ko itself. One for
  each command costs 41 MB and 50 ms each time (measured by
  `durable-core`).
- **What it means:** if this process itself crashes, koa loses its
  running commands. A command on your Mac can then still run, and the
  agent is told so.
- **To change later:** medium.

### 18. The program is `koa` again (your decision)

During the trial it was `koa-durable`, beside today's koa. On `main`
there is one koa, the one on pi-durable. Its sessions are in
`~/.local/state/koa` (decision 21).

- **Why:** ko starts `koa` for New Agent.
- **What it means:** the old koa is gone after an update. Its sessions stay
  as files of pi, and `koa --import FILE` brings one over.
- **To change later:** easy.

### 19. An MCP server starts at its first use

The agents of one pane share it. It ends after 10 minutes without a
call.

- **Why:** few sessions use one: 18 of 2,110.
- **Else:** one server for each agent from its start, as today.
- **To change later:** easy.

### 20. Reports and messages of agents survive a Stop

Your own waiting prompts go back to the editor, as today.

- **Why:** in durable a Stop removes waiting messages, and a report was
  lost in a test.
- **Else:** durable's normal behaviour.
- **To change later:** easy.

## Decisions of the storage package

Taken by its manager, `durable-store`. These are the ones that you can
notice.

| Decision | Why | Else | To change later |
| --- | --- | --- | --- |
| 23. A fork at an earlier message hides what came after it. The file of the fork still has the hidden text and is as large as the source. Only an extension can make such a fork | durable's data stays untouched | Build a new file without the later text | Medium |
| 24. The cost that `/session` shows starts at 0 in a fork | durable's rule | Copy the cost of the source | Easy |
| 25. An answer that was cut is hidden when its second try is stored | You do not see the answer twice | Show both | Easy |
| 26. The import leaves out broken lines of an old session and tells you which | pi opens such files too | Refuse the file | Easy |

## Decisions of the extensions package

Taken by its manager, `durable-ext`. These are the ones that you can
notice. That an MCP server starts at its first use is decision 19.

| Decision | Why | Else | To change later |
| --- | --- | --- | --- |
| 27. `/model` and the thinking level change only the session, as today. koa writes no default by itself, not in your settings and not in its own file | As in today's koa | Store the choice as the new default | Easy |
| 28. koa never installs the package of an extension. If one is missing, you get a notice | pi keeps one version of each package, and an install could replace the one that your koa and pi use | Install it, as pi does | Easy |
| 30. An extension cannot store anything when its session closes. It gets a notice if it tries | koa closes the session first. The other order lost an answer at a reload | Two orders, one for a reload and one for the rest | Medium |
| 31. koa does not ask if you trust a project. A project that you have not decided on is not trusted: its own extensions, settings and MCP servers are not loaded | Today's koa does the same | A dialog on the page. That is a new feature | Easy |

For decision 31: you decide about a project with `/trust` in koa. koa has
its own `trust.json` and does not read the one of pi. A subagent in another
worktree of a trusted project is trusted as today. koa works this out
again from its parent each time the subagent opens. So a trust that you
withdraw ends at the next `/reload` or `/restart`, for the subagents
too.

To know that another directory is a worktree of the same project, koa
asks git. Today it waits 1 second, and without an answer the subagent has
no trust and nobody is told. Now:

- **git gives no answer in 10 seconds:** the start of the subagent fails.
  A subagent that opens again stays as failed, with Start again. So a
  slow disk never takes the trust away in silence.
- **git gives an error, or there is no git:** the subagent starts without
  the trust, and one warning says so.

## Decisions of the session package

Taken by its manager, `durable-session`.

### 40. koa marks an input that must wait with a word that durable does not know

Durable keeps the waiting inputs of an agent in a list. koa gives an
input that is not its turn yet the mode `held`. Durable passes over it,
until koa gives it a mode that durable knows.

- **Why:** durable gives all waiting inputs to one request. Today's koa
  follows the settings `steeringMode` and `followUpMode`, which can also
  say "one at a time". Yours both say `all`.
- **Else:** a second list in koa beside durable's. An input could then
  get lost between the two.
- **The risk:** durable does not promise this. Its version is pinned, and
  a test stores such an input and reads it back. So an update of durable
  that refuses it fails in the test, not in your session.
- **To change later:** medium. The clean way is to ask the makers of
  pi-durable for such a mode.

These are smaller:

| Decision | Why | Else | To change later |
| --- | --- | --- | --- |
| 54. When no model can answer, for example without a login, an agent that does not work refuses a prompt and says why. It does not store the prompt. Reports and messages of agents are stored, and then the run ends with the error | Nothing is lost silently: you still have your text, but another agent does not send its report again | Store all | Easy |
| 55. When an automatic compaction fails, the agent goes on without it, with a notice. If the talk is then too long for the model, the run ends with that error | As in pi | End the run with the error of the compaction | Easy |
| 56. When an answer reaches the output limit of the model inside a tool call, the model is asked again, at most twice in a row. The third time the agent stops with a notice. pi has no limit | No endless loop | No limit | Easy |
| 57. After a Stop and when a session opens, one waiting input starts first. The others follow after its answer | As today | Give all of them to the model together | Easy |

## Small changes against today's koa

Taken by the managers of the packages. Numbers 29 and 32 are not used any
more.

| Change | Why | Else | To change later |
| --- | --- | --- | --- |
| 33. The logs of commands are in the agent directory. A start of koa removes those of commands that ended more than 7 days ago | A log must survive a reload | Keep them all | Easy |
| 34. A `!` command that never started, for example because koa ended first, is not started by a later koa. Its topic shows it as cancelled, with a text that it did not run. The model does not see it | A command such as `rm -rf build` must not run days later | Start it when koa comes back | Easy |
| 35. When a new subagent cannot start, the agent that asked for it gets the error, and the subagent leaves the list. Today it stays there as failed, with Start again | The agent can then do something about it | Show a failed subagent | Easy |
| 36. New code of an extension and a changed `mcp.json` need a `/reload` or a `/restart`. Today a new session is enough | The agents share the loaded extensions, and those of a pane share the MCP servers | Load them for each session | Medium |
| 37. In a runtime, a request to the model waits at most 60 seconds for the project's `AGENTS.md` and the like. Then it goes without them, with a notice, and the next request tries again. Today it waits with no limit | A slow runtime does not stop the agent | Wait with no limit | Easy |
| 38. A tool call that a Stop cuts shows without its arguments: a stopped edit has no file path, and a stopped post has no topic and no mark that it failed. Today's koa shows the same after a reload in most cases, but keeps the arguments when the call was complete at the Stop | durable cannot tell a complete call from a cut one | Show the arguments that arrived, which can be cut | Hard without a change in durable |
| 39. A message from another agent can show for a moment without its topic and then moves into it. Today this happens only when the small model chooses the topic | The message is stored before its topic is chosen, so it cannot get lost | Choose the topic first and then store | Medium |
| 41. After `/new`, `/resume`, `/reload` and `/restart`, what you type before the new session is there goes into its field, with its files. Enter does not send in that time, so press it again. A file that you drop on the page in that moment is not taken, and only text, Backspace, Delete and Shift-Enter work | Today's koa can lose such a prompt. It gets the same fix later | Send at the first Enter | Medium |
| 42. The jobs of an agent go on when ko restarts. Today koa stops them. When you close the pane they stop, as today ("Open" has the exception) | A restart of ko must not end work | Stop them | Easy |
| 43. When a subagent's session cannot open and you stop it, the commands of its own subagents can still run. The notice says so | Only the file that cannot open has their names | Keep the names in a second place | Medium |
| 44. When koa starts again during a command and the small process that watches it (decision 17) does not answer for 10 seconds, the command can still run without a row in the job list. The agent is told to check. You may not be able to stop it from koa | koa cannot know if the command still runs | Wait longer, or start it again, which can run it twice | Medium |
| 45. `bash` that an extension switched off stays off after a `/reload`. Today a `/reload` switches it on again | A reload continues the work as it was | Switch it on, as today | Easy |
| 48. Rows that koa shows but does not store go away at a `/reload`: the output of `/session`, `/mcp` and `/om:status`, a model change and a warning. Today they stay until a `/restart` | A `/reload` is a new process that builds the page from the session file | Store them | Easy |
| 50. When a send fails without an answer from koa and you send the same text again, koa runs it once. Today it can run twice. With files there is a limit: after koa moved or crashed, the files are gone. The second try then gives an error, or goes with the text only. koa refuses a second try of a prompt that was taken out of the queue before it ran (by a remove, a Stop or a second page): "This prompt was taken out of the queue. Send it again." The text stays in the field, and the next Enter sends it as a new prompt | koa can have the prompt although the page got no answer | Give each try a new id | Easy |
| 51. When the disk has less than 4 MiB free while a command runs, a normal end of the command counts as failed, with "output can be missing" and its exit code. koa does not stop the command | The command writes its log itself, so koa cannot see that a write failed. It sees only the free space | Send the output through koa with a pipe. koa then sees each failed write, but a command that outlives koa would block or die | Medium |
| 53. A new session that nobody used leaves a file of about 170 KB. It is not in the session list, and `--continue` does not open it. Used means a message, a `!` command, a job, a topic, a name or a waiting input | koa makes the file at the start, and a pane that ko brings back names it | Delete the file when koa closes | Easy |
| 58. At a start koa shows the chat before it loads the plugins. In a large session it can then accept a prompt up to about 0.2 seconds later. This is a choice between two orders in the new koa, not a comparison with today's koa | You can read the chat 0.5 to 0.6 seconds earlier: after about 0.8 and not 1.3 seconds in a small session, and after 0.9 and not 1.5 seconds in one of 80 MB. Measured with an HTTP client, not in Kido.app | Load the plugins first and then show the chat | Easy: no stored data depends on it |

More on 36:

- A new pane is not enough either: it can join a koa process that has
  the old code.
- An extension that you add to `packages` can appear without a
  `/reload`, when an agent is the first of its pane in a directory. Do
  not count on it.
- `models.json`, settings, `AGENTS.md`, skills and prompt templates are
  read again for each new session and each new subagent, as today.

More on 51: koa reads the free space each second and at the end of the
command. So in two cases output can be lost and the command still shows
exit 0:

- The disk is full for less than a second. In a test the loss was not
  seen in 7 of 10 and in 10 of 10 runs. With 1.2 seconds it was seen
  each time (measured by `durable-store`).
- One write is larger than the space that is left, and more than 4 MiB
  is free.

## Open

**A small change in ko for jobs in a runtime?**

- **Now:** when you close a pane, koa stops its jobs. When ko restarts,
  the jobs go on, and koa finds them again. Today's koa stops them in
  both cases.
- **The gap:** when koa itself runs inside a runtime, it cannot tell a
  closed pane from a restart of ko. It then keeps the jobs. After you
  close such a pane, they run until they end or until you open the
  session again. A server job can run on without your notice.
- **Change ko:** ko remembers the panes that it removed and tells koa
  that the pane is closed. The change is small and not written. koa then
  stops the jobs there too.
- **Leave it:** nothing to build. You stop such jobs before you close
  the pane.
- **To change later:** easy.

## Before a release

The merge into `main` needs none of these. The first release of the new koa
does.

- **Decide: old versions under Homebrew and on a kow server.**
  - *The problem:* a running koa loads some of its files late. `brew cleanup`
    removes the directory of an old version, and `kow NAME install` replaces
    `/opt/koa` at once. A koa that runs from there can then fail until
    `/reload`.
  - *Leave it:* you type `/reload` in each pane after an update. This is what
    the release notes already say.
  - *Change it:* kow keeps the build before the new one, as `make install`
    does. For Homebrew the cure is a load of all files at the start, which
    makes each start slower.
- **To do with the new pin: kow installs pi no more (your decision,
  2026-12-24).** It cannot come before the pin of koa 0.8.0. The pinned koa
  0.7.17 runs on that pi, and a changed lockfile makes the next `kow` run
  remove pi from the server. In one commit with `kow/kow --pin`:
  - remove pi from `tools/package.json` and its lockfile (`claude` stays),
    and remove `files/pi-settings.json`;
  - in `ME_SH`, remove the `pi` check, link and settings file, and remove the
    old link `~/.local/bin/pi` when it points into `ko-tools`;
  - remove pi from kow's tests and from docs/kow.md, "Agents on the server".
    A server's own `~/.pi` stays.
- **To do at the release: the version is 0.8.0 (your decision),** because an
  old pane cannot take the new koa with `/reload`. The notes name docs/dev-koa.md,
  "Move from the old koa". Then `kow/kow --pin`, as at each release.

## What you must do

**On each machine that has only the old koa:** docs/dev-koa.md, "Move from
the old koa". Your Mac is migrated. The script `koa/scripts/migrate.ts` also
moves the sessions of the trial. It can go away after the last machine.

**The trial's `koa-durable` on your Mac.** It does not move to `koa` by
itself: a `/reload` there finds `koa-durable` again. After you install the
new koa:

1. `/quit` in each `koa-durable` pane.
2. `koa --continue` in the same directory. The session is there, because
   both programs use `~/.local/state/koa`.
3. `rm ~/bin/koa-durable`, and delete `~/Workspace/koa-durable-trial`.

**For pi, only if you still use these two packages there:**

1. **The memory.** The setting of your pi names the branch
   `feat/reflection-retirement`. The version for koa is on the branch
   `durable` of your GitHub, and koa brings it itself.
2. **`pi-infer-questions`.** For koa, `koa install
   npm:@andreypopp/pi-infer-questions@VERSION` needs a version with the
   entry for koa. 0.1.8 has only the one for pi.
