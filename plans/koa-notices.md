# koa: session notices, a chip and a list

Status: plan, not built. The design is the section "Session notices: a chip
and a list" of `~/Workspace/kido-design/app/design/koa2/NOTES.md`, with
`mockups/notices.tsx` and `mockups/notices.css` there.

All file and line references are from commit `4dcea4e85`, and were **read**.
Nothing was **run**: the tests of the units prove the behaviour.

## The decisions that this plan builds on

The user decided, 2026-12-25 (NOTES.md, "Decided by the user"): a new notice
is a chip on its own line over the chips' line; the small chip has the circle
and the count, and goes when all is read; `/messages` opens the list; the list
is a popup; each view has its own list; and info notices, compaction
summaries, warnings and errors show only in the list, never as a topic row or
as a step of a "Worked for" run.

Not decided; the plan assumes it (question 1): the answer to a typed command,
a `!` result and the error that ends a topic's own turn stay in the topic.

## The model

Today three different things use one pipeline of "notice rows": messages of
the session, answers to typed commands, and the error of a turn. The plan
gives each one its own type.

| Thing | Type | Where it lives | Where it shows |
| --- | --- | --- | --- |
| Notice | `Notice`, new | `koa/koa-notices.ts`, new; not a transcript item | the list |
| Answer | item `command`, exists | transcript, in memory | row in its topic |
| Failure | item `failure`, new | transcript, in memory | the turn that it ended |

The item kind `notify` and the item kind `summary` go away. So no filter
decides later what is a notice: the caller decides, because it calls one of
three functions of the feed.

```
feed.notice(text, level, source = 'koa')
feed.answer(result, topic, sendId): boolean   // true: it is a row
feed.failed(text, topic)
```

`answer` is the one place with the rule for a missing topic. In a root with no
topic (a command typed in the Inbox) it calls `notice` and returns false. In a
subagent it always makes a row, because that view is one chat. The prompt
route returns this boolean as `row` (`koa/koa-main.ts:884-922`), because the
page keeps the place of a send until its row comes
(`koa/page/page.ts:1928-1939`).

`CommandResult` (`koa/koa-records.ts:21`) gets `{ type: 'text', level, text }`
for the answers that are only text, and loses `compaction`.

## Every source, today and after

"Row" is a row or a step of a run, as the fold rules decide today. All levels
stay as they are, unless the table says other.

| Source | Level | Today | New place |
| --- | --- | --- | --- |
| `ui.notify` of an extension, with no typed command, also the memory extension (`koa/koa-view.ts:565`) | its own | session-wide row | list, source: the extension's name |
| `ui.notify` in the run of an extension's typed command (`koa/koa-main.ts:925`) | its own | session-wide row | answer in the topic (question 3) |
| Error of that command (`koa/koa-main.ts:925`) | error | row in the topic | answer |
| `/mcp`: status, sign-in, sign-out, reconnect (`koa/koa-mcp.ts:264-341`) | its own | session-wide row | answer: it is an extension's typed command |
| MCP connection errors (`koa/koa-agents.ts:315`, `:791`) | error, warning | session-wide row | list |
| Plugin and `models.json` problems, `loaded.notices` (`koa/koa-agents.ts:192`, `:411`, `:617`, `:719`, `:835`) | error, warning | session-wide row | list |
| Trust and package warnings (`koa/koa-context.ts:16`, `koa/koa-plugins.ts:15`, `:23`) | warning | session-wide row | list |
| Extension that does not start or close (`koa/koa-native.ts:77`, `:86`) | warning, error | session-wide row | list, source: the extension's name |
| Retry, delivery and extension task errors (`koa/koa-session.ts:432`, `:445`, `:804`, `:958`, `:971`, `:1009`) | error | session-wide row | list |
| Model choice, editor, float and naming warnings (`koa/koa-session.ts:993`, `koa/koa-editor.ts`, `koa/koa-float.ts`, `koa/koa-agents.ts:906`) | warning | session-wide row | list |
| Session opened, agent moved, agents that still stop (`koa/koa-agents.ts:484-487`, `:694`, `:833`) | info, warning | session-wide row | list |
| Entries that koa cannot read (`koa/koa-view.ts:493`) | warning | session-wide row | list |
| Compaction summary, stored (`koa/koa-index.ts:375`) | neutral | session-wide step | list, source `compaction`, text `compacted · SUMMARY` |
| Branch summary, stored (`koa/koa-index.ts:197`) | neutral | session-wide step | list, source `koa`, text `branch · SUMMARY` |
| Compaction failed or cancelled (`koa/koa-view.ts:213`), also of a typed `/compact` | error, neutral | card in its topic | list, source `compaction` (question 2) |
| Compaction that runs (`koa/koa-view.ts:405`) | – | live row and Working chip | Working chip only |
| Custom message with `display` and no topic, in a root (item `notice`, `koa/koa-index.ts:201`): `koa.append(type, data, text)` of an extension, a `system` message with no topic | neutral | step in every topic | list, source: `koa` for koa's own type, else its type |
| The same with a topic, and each one in a subagent, such as a child that failed or was stopped (`koa/koa-agent.ts:742`) | neutral | step or row | no change: input of the model in its chat |
| Import notes (`koa/koa-agents.ts:776`, `:780`) | warning | session-wide row | list |
| Failed `/reload`, `/restart`, and "reload cancelled" (`koa/koa-main.ts:536-556`) | error, info | the composer's error line, later a row | list |
| "the reload waits for a dialog" (`koa/koa-main.ts:551`) | info, new: warning | the same | list |
| "reloaded", "restarted" (`koa/koa-main.ts:589`) | info | row in the topic | answer |
| Typed command: refused, `/name`, `/model`, `/thinking`, `/session`, `/login`, `/logout`, `/trust` (`koa/koa-main.ts:886-905`, `:531`, `koa/koa-view.ts:588`) | its own | row or step in the topic | answer |
| Any of these with no topic in a root | its own | session-wide row | list, source `koa`; `/session` as text lines |
| `!` command that cannot run (`koa/koa-main.ts:631`) | error | row in the topic | answer |
| `!` result | – | row | no change |
| "@x matches no agent" (`koa/koa-main.ts:673`) | warning | row in the topic | answer |
| Prompt that koa did not take (`koa/koa-agents.ts:933`) | error | session-wide row | list |
| The output limit stopped the agent (`koa/koa-session.ts:70`) | warning | session-wide row | `failure` in the topic of the newest input |
| An empty topic that stays (`koa/koa-submit.ts:47`), problems of the pi bridge (`koa/koa-bridge.ts:97`), problems in the session and the tree (`koa/koa-session.ts:358`, `:367`, `:398`, `:636`, `:733`; `koa/koa-agents.ts:262`, `:332`, `:428`, `:455`, `:626`, `:797`; `koa/koa-agent.ts:294`) | its own | session-wide row | list |
| Error of an answer of the model | error | step or row at its answer | no change |
| Run failure with no such answer (`koa/koa-view.ts:417`) | error | row or step, topic of the newest input | `failure` item, same topic; with no topic in a root: list |
| Job ending, subagent report, a child's stop (`koa/koa-agent.ts:740`, `:803`, `koa/koa-jobs.ts:309`) | – | rows and steps | no change: input of the model, with or without a topic |
| `koa.topic-notice` (`koa/koa-view.ts:601`) | – | no row | no change |
| Text in place of a stored item whose body is lost (`koa/koa-item.ts:170`) | neutral | row in the place of the item | no change; it is that item |

A difference from NOTES.md: an item `agent` or `job` with no topic does not go
to the list, because the filing rules use it as work (`isWork`,
`koa/runs.ts:13`). An item `notice` is no such work, so in a root it goes. In a
subagent's view it stays: it is the text that the agent acts on.

`/compact` answers with `row: false`, because no row comes
(`koa/koa-main.ts:907`). The `ui` of an extension's command answers in the topic
only until its `run()` settles; after that its `notify` goes to the list.

The output limit needs a way to `failed`: the session gets `stopped(text)`
beside `ui`, and the view gives it to `feed.failed`, as it does at line 417.

**A turn that a failed compaction ends.** Today the compaction card shows the
reason, and `koa/koa-view.ts:417` adds no error. The card goes, so the condition
`!failed.compaction` becomes "a turn was open" (`agentTurn`, read before line
410 clears it). The topic then shows the `failure`, and the list shows the
failed compaction. A manual `/compact` has no turn and gives only the notice.

## Runs after the notices leave

`koa/runs.ts` loses the special cases that the notices needed:

- `parts()` (line 219): the kinds `summary`, `digest` and `notify` go. The
  `aside` part goes. A `notice` item (input of the model) is a `step`, as
  `agent` and `job` are.
- `isInfoLine` (line 152) and its two uses (`koa/runs.ts:161`,
  `koa/rows.ts:297`) go. So does the rule for a run of only quiet notices
  (`koa/rows.ts:298`).
- `liveSource` (line 260) loses the running compaction. So does `movingItem`
  (`koa/rows.ts:31`).
- `placeInTopic` loses its `fresh` parameter: no caller passes it.

**An answer is a row, and never a step.** `command` yields a `boundary`, as a
`!` row does. Today an answer joins a run that has work
(`koa/runs.ts:293`), and the page must then say that a command "has a message
in the work of this chat". The cost: a command typed in the middle of a turn
splits that topic's work into two "Worked for" rows, with the answer between.

`openWork` (`koa/runs.ts:269`) skips a `command`. It reads the items of all
topics (`koa/row-stage.ts:255`), so a boundary there would end the open work of
topic A when the user types `/model` in topic B, or when "reloaded" comes into
a turn that continues.

**A failure joins the work that it ended**, as the error of an answer does
(a `notice` part). With no work before it, it is a row.

**A stored notice leaves a hole that nothing sees.** A summary, and in a root
an item `notice` with no topic, keeps its slot in the transcript, because a gap
in the sequence reads as an unloaded part (`koa/rows.ts:254`). Its wire item
becomes `{ kind: 'unshown' }`: `filingRole` gives `inert`, `topicMembership`
gives `none`, `parts` gives nothing, and `project` skips it as `annotations`
(`koa/rows.ts:329`). So a compaction in the middle of a turn leaves one
"Worked for" row, not two.

**The time of a finished run.** A notice is no source of a run any more, so it
cannot give it a time. This closes the postponed fix: today a late warning or
error stretches a run, because `isInfoLine` excludes only `info`. A `failure`
still counts, and it comes at the real end of the turn.

**More to delete.** `Digest`, `bodyRange` and `rowRange` of a summary
(`koa/koa-run-feed.ts:28`, `:53`), `runOnly` of a digest
(`koa/row-stage.ts:64`) and the fast path for one new wide notice
(`koa/row-stage.ts:300`). The paging stream of wide rows
(`koa/koa-history.ts:307`) stays: a job with no topic can be wide.

## Where the notices live

`koa/koa-notices.ts`, one per transcript (root and each subagent):

```
Notice = { id: number; at: number; level?: 'warning' | 'error';
           source: string; text: Text }
createNotices(send) → { add, load, read, clear, snapshot }
```

- `id` counts from 0 in the order of arrival. `read` is one number: a notice
  is unread when `id >= read`. `epoch` names one count; each `load` starts a
  new one.
- `text` uses `capText`, 16 KB (`koa/koa-item.ts:12`). The row says how much of
  a longer summary is cut.
- Bounds: 100 notices and 256 KB of text, with no paging. What goes first: read
  notices, then the lowest level, then the oldest. So an unread error goes only
  for other unread errors.
- A notice replaces an equal one (level, source, text), read or not, and is
  unread. So a problem that each start tells again is in the list once. The
  number of repeats is lost.

### Persistence

Unread notices survive `/reload` and `/restart` (question 4): each starts a new
host process, so the list needs a store. This is **the document `koa.notices`**
in the agent's session, declared as `koa.drafts` is (`koa/koa-drafts.ts:10`:
conversation, `latest`, `initial`, so a fork starts empty):

```
{ through: number; read: number; notices: Omit<Notice, 'id'>[] }
```

- **Save.** `add` and `read` show at once and commit the document with
  `persistence: { kind: 'deferred', withinMs: 1000 }`. pi-durable 1.11.0, the
  pinned version, defers a commit that only changes an existing document with
  `latest` and `initial`, as this one; the one that makes it is immediate. It
  stores the held changes within 1 s and at the close of the session, so koa
  needs no writer and no flush of its own.
- **Load.** `view.attach` (`koa/koa-view.ts:525`) reads it, because only then
  the session is open. Notices before that (trust, plugins, the wait for a
  store) show from memory. `load` joins both: the read ones first, then the
  unread ones, each by time, with new ids and a new epoch. So a stored notice
  cannot make an early error read. A session that does not open keeps its
  notices in memory.
- **Clear.** `install(rows, false)` (`koa/koa-transcript.ts:784`), also from
  `feed.clear()`, empties the list, starts a new epoch and lets go of the
  session. So `/new` and `/resume` bring no old notice into the new session,
  and a child that starts again (`koa/koa-agents.ts:699`) loads each one once.
- **Stored notices** (summaries, and custom messages with no topic in a root)
  are entries, and `through` is the newest entry that the list has seen. A
  newer one is added with its text, live or at the load. With no document (an
  old session, a fork, an import) those of the session are added as read, so it
  starts with no chip.

**What is lost.** A crash loses the notices and the reads of the last second,
but no stored notice: `through` is lost with them, so the load adds it again.
What comes after the close of the storage is lost too. A document is no entry,
so the index and its `VERSION` do not change.

**A full disk.** A store that fails ends the session as failed
(`storage_failed`, `koa/koa-session.ts:430`), as each other commit does. So a
notice, or the opening of the list, can end a session on a full disk up to a
second later. The view shows the failure; a failed save is never a notice.

**Cost.** At most one write of the whole document in a second, while notices
come or are read: a few KB as a rule, 256 KB at most. A summary is stored twice,
as an entry and in the list.

Refused: **entries** with an edit of `koa.seen` (`koa/koa-seen.ts:6`), because
they grow the session for ever and need a new index version; and **carrying the
list across the move**, because a crash or a resume has no move.

**Read state is shared**, as the topics' is: a list opened on the Mac also
clears the chip on the phone. **A notice during a session switch** waits in the
queue of `koa/koa-view.ts:151-154` and goes to the new session, as now.

## The wire

The choice: **one new record of `PageRecord`**, on the feed that each client
already has. `state` is sent whole at each change, so it would send all notices
again; a second feed has its own order and its own reconnect.

```
{ type: 'notices'; epoch: string; reset: boolean; read: number;
  notices: Notice[]; gone: number[] }
```

- `reset: true` holds the whole list. It goes out after `unread` at each
  subscribe (`openEvents`, `openRows` with `reset` and with `resume`:
  `koa/koa-transcript.ts:890-912`) and after a load.
- `reset: false` adds the new notices and tells `read`. `gone` has the ids that
  the bounds or an equal notice removed.
- `epoch` changes with each load. The page keeps its document over a `/reload`
  with the same session id, so without it an old `before` could read notices
  that nobody saw.
- The record is for the view of its feed, so the page holds two lists.

The other changes of the wire:

| Change | Kind |
| --- | --- |
| Route `noticesRead { sessionId, view?, epoch, before }`: read becomes the larger of the old value and `before`, at most the next id; another epoch changes nothing | new route |
| `CommandAction` gets `{ type: 'messages' }` for `/messages` | new case |
| `CommandResult` loses `compaction`, gets `text` | changed |
| `NoticeData.name` loses `notify`, `branch`, `compacted`; its content loses `summary` | less |
| `/reload` and `/restart` do not answer with a `warning` action | behaviour |

`before` is the id after the newest notice that the client showed, so a notice
that comes at the same moment stays unread. The route follows `seen`
(`koa/koa-api.ts:36`, `koa/koa-main.ts:797`), but with the scope of a view. It
is a route of koa's own server and not of ko; the manager still sends its
shape to the top-level session before unit 1.

`koa/openapi.json` gets a new hash. `koa/testdata/rows-vectors.json` changes:
the vector "wide notice after a folded post" goes, and "top extends the run in
a scope with no cut" uses a job in place of a digest. An `unshown` item needs
one new vector: "a compaction inside a turn keeps one run".

## The phone: tell its owner before unit 1

Read from the branch `ios-native`; not changed here.

1. **A phone of today stops.** It accepts only its own schema hash
   (`ios/App/Koa/KoaConnection.swift:84-93`) and says "Update Kido to open
   this conversation."
2. **A phone with only a new generated schema breaks.** `KoaRecord` sends each
   unknown type to `RowRecord` (`ios/App/Koa/KoaRecords.swift:357`), so the
   first `notices` record is a decode error. `KoaRecord` is written by hand,
   so the generator does not add the case. `KoaAction` needs the case
   `messages` too.
3. **A phone that decodes `notices` and draws nothing loses:** all warnings
   and errors of extensions, MCP, trust and plugins; each compaction summary,
   failure and cancellation; a failed `/reload` and `/restart` (today a
   `warning` action); and the result of a command with no topic.
4. **It keeps:** the answers to typed commands with a topic, `!` results, the
   error of a turn, and `state.compaction` for its working capsule.

The smallest correct phone change: decode the two cases, hold the list for
each view and epoch, apply `gone`, show the circle and the count, open a sheet,
call `noticesRead` with the epoch while the sheet is in view. The fresh capsule
can come later. The phone also takes the new
`rows-vectors.json` (`ios/project.yml:75`). Units 1 to 3 change the hash more
than once, so the phone builds against unit 3, and the three units go into one
koa release (question 5).

## The page

### Parts

| File | Content |
| --- | --- |
| `koa/page/notices.tsx`, new | `NoticesChip`, `FreshChip`, `NoticeRow` from the mockup, and `mountNotices(host, actions)` as `mountWork` (`koa/page/work-view.tsx:18`) |
| `koa/page/dock.css` | the rules of `mockups/notices.css`, without form C (`koa-foot-*`), `data-tight` and the fresh rules in `.koa-chips` (form A) |
| `koa/page/dock.tsx` | a slot `notices` in `.koa-chips`, right of `LatestChip` |
| `koa/page/page.html` | `<div id="floor">` at the lower edge of the pane, for the Inbox |
| `koa/page/page.ts` | the record, the two lists, the host's place, `/messages`, Escape |

`mountNotices` has one host element. The page puts it into the dock's slot
when `dockChips()` is true (`koa/page/page.ts:365`), and into `#floor` in the
Inbox. A job view and the session picker have no chip.

### A new notice

- Fresh is each new notice of a `reset: false` record for the view on show, and
  each unread warning or error that this page has not shown yet. The page keeps
  what it showed by time, source and text, and not by id, because a load gives
  new ids. So a warning of the start shows also when the page connects after
  it, and shows once when `load` follows (`koa/koa-agents.ts:399`); an unread
  error shows again in a new document, and that of the root at the return from
  a child.
- A notice equal to one in the stack takes its place and keeps its timer, so a
  loop cannot hold a chip for ever.
- The stack is absolute, over the chips' line, so nothing moves.
- Info shows for 5 s, a warning and an error for 10 s. The timers stop while
  the pointer is over the stack and while `document.hidden`, and go on with the
  time that was left. During a pointer hold a new notice waits, so no chip
  moves under the pointer.
- The open list clears the stack and holds it empty.
- At most three chips, the newest lowest. A fourth takes away the oldest one
  of the lowest level, so an info line does not hide an error.
- The end of the time does not read a notice: the small chip counts it from
  its arrival. A click opens the list with that notice open.
- The stack has `role="status"`, an error `role="alert"`. A chip fades, but not
  with Reduce Motion.

### The list

- The popup is `Popup` with `anchor="above"` (`webview/ui/popup.tsx`): 440 px
  or the pane less its insets, eight rows, then it scrolls. The newest is
  lowest and in view at the open.
- Its height is at most what the pane has over the dock, as for
  `.koa-chip-steps` (`koa/page/dock.css:104`).
- `noticesRead` goes out when the list is open and `attended()`
  (`koa/page/page.ts:207`): at the open, for each notice and `reset` record that
  comes then, and when the pane gets attention again.
- The chip stays while the list is open: the circle with the highest level at
  the open, and no count when all is read. It goes when the list closes. So the
  second click finds it, and Latest does not move into its place before.
- A click on a row opens or closes its whole text. The text can be selected; a
  click that ends a selection changes nothing, as in the Inbox
  (`koa/page/page.ts:1255`).
- A second click on the chip, a click outside, Escape and a change of view
  close it. With no notices, `/messages` shows "No notices".

### Keys and `/messages`

- `messages` joins `SUPPORTED` (`koa/koa-commands.ts:6`). It works in each view
  with a composer and needs no topic.
- The list takes no focus, and its rows are no stops of row mode.
- Escape closes the list in the capture handler that closes the steps popup
  (`koa/page/page.ts:1990`), before all other uses of Escape.

### The other places

- **Find** finds no notices any more. **Kido.app's sidebar** does not change:
  its count, and that of the voice agent, comes from the unread posts of the
  topics (`koa/koa-status.ts:79`, `koa/koa-voice.ts:139`).
- **The Working chip while koa compacts.** Today the page finds this by the
  live compaction row (`koa/page/page.ts:371`). New: `state.compaction` is
  `running`, also after steps of the same turn. The page refuses a send in that
  time (`koa/page/page.ts:1744`), so the chip must say why.

## The composer's error line and `/reload`

The error line (`koa/page/dock.tsx:55`) stays for what only the page knows: a
lost connection, a send that failed, a copy result, "Reloading…", an editor
that does not open. A notice of the host needs a host, so these cannot go into
the list.

A failed `/reload` or `/restart` leaves it. `moveTree` calls `feed.notice` for
each problem, and the call of the command ends at once. This deletes:

- the answer that waits: `MOVE_ANSWER_MS` and the promise
  (`koa/koa-main.ts:101`, `:914-920`);
- `openMoves` (`koa/page/page.ts:771-787`, `:1894-1896`) and `refused`
  (`:1931-1932`, `:1941`), with the text "has a message in the work of this
  chat".

The handling of a lost connection (`koa/page/page.ts:1959`) stays.

**An error is never hidden** (the designer's decision `e083b056`, known only
from the brief). A failed `/reload` shows for 10 s. After that a red circle
with a count stays in the root's topics and Inbox until the user opens the
list, also after the next `/reload`. A child's view does not show it. "the
reload waits for a dialog" becomes a warning, because the user must end that
state.

## Units

One manager, three units in this order, one release (question 5). The rows go
last, so a notice always has a place.

### Unit 1: the host has the list

Files: `koa/koa-notices.ts` and `koa/koa-notices.test.ts` (new),
`koa/koa-transcript.ts`, `koa/koa-view.ts`, `koa/koa-records.ts`,
`koa/koa-api.ts`, `koa/koa-main.ts`, `koa/koa-native.ts` (the source name),
`koa/openapi.json`. Tests that fail before:

- a `ui.notify` is in the record of its view with the name of its extension,
  and that of a subagent is not in the root's;
- an error before `attach` in a session with a stored summary: the error is
  unread and the summary read (finding H1);
- an unread error is unread in a new process on the same session, and a read
  one is read; an equal one of the new start is in the list once; a fork has no
  unread one;
- `/new` and `/resume` show and store no notice of the old session, and a child
  that starts again has each notice once;
- a summary that was stored without its document commit comes at the next load;
- a save that fails gives the failed view and no notice;
- `noticesRead` of another epoch changes nothing; the right one tells a second
  subscriber;
- the bounds drop a read notice before an unread error, and a resume of the
  feed sends the list.

### Unit 2: the page shows it

Files: `koa/page/notices.tsx` (new), `koa/page/dock.tsx`,
`koa/page/dock.css`, `koa/page/page.html`, `koa/page/page.ts`,
`koa/koa-commands.ts`, `koa/koa-main.ts`, `koa/koa-records.ts`,
`koa/openapi.json`, `koa/koa-dom.test.ts`, `koa/visual/cases.ts`,
`koa/testdata/scenarios/notices.ts`. DOM tests that fail before, on the test
clock:

- a warning is fresh for 10 s and an info for 5 s, a hidden document and the
  pointer hold them, no chip moves in a hold, and the small chip stays;
- an unread warning in the first record of the page is fresh, an info is not
  (P3), and a `reset` of a new epoch does not show it twice;
- an equal notice keeps the first timer;
- a `reset` while the list is open sends `noticesRead` with the new epoch;
- a list that is open and not attended sends no `noticesRead` until it is (P3);
- the chip stays while the list is open, and its second click closes the list
  (P2);
- a selection of text does not close its row;
- a fourth fresh notice keeps the error;
- the list opens by each chip and by `/messages`, sends `noticesRead`, and
  Escape closes it first;
- a child's view shows the child's list, and the return shows the root's.

New captures in the fixture `Notices` (`koa/visual/cases.ts:95`): `fresh`
(three levels, with Working and Latest) and `list` in both modes;
`chip-warning`, `chip-neutral`, `list-open`, `inbox-chip` and `child-chip` in
light; `narrow-fresh`, `narrow-list` and `short-list` as geometry. The driver
holds the timer of the fresh chips, as `WorkLine` holds `clock`
(`koa/visual/driver.ts:3523`). Geometry: the composer and the last row have
equal boxes with and without fresh chips.

### Unit 3: the rows leave the topics

Files: `koa/runs.ts`, `koa/rows.ts`, `koa/row-stage.ts`, `koa/row-store.ts`,
`koa/row-wire.ts`, `koa/steps.ts`, `koa/koa-run-feed.ts`,
`koa/koa-history.ts`, `koa/koa-item.ts`, `koa/koa-transcript.ts`,
`koa/koa-view.ts`, `koa/koa-main.ts`, `koa/koa-agents.ts`,
`koa/koa-commands.ts`, `koa/koa-records.ts`, `koa/page/page.ts`,
`koa/page/find.ts`, `koa/page/transcript/row-plain.ts`,
`koa/page/transcript/row-run.ts`, `koa/page/transcript/view.ts`,
`koa/openapi.json`, `koa/testdata/` (vectors, reference projections,
scenarios), `koa/koa-session.ts` and the tests. Tests that fail before:

- a warning, an info line and a compaction inside a turn give one "Worked
  for" row with only the work, live and after a load;
- a warning an hour after a run does not change its time;
- a typed command after work is a row of its own;
- `/model` in topic B leaves the open work of topic A whole, and so does
  "reloaded" in a turn that continues (H2);
- a `system` message stays a step in a subagent's view (H3); a
  `koa.append(type, data, text)` in a root is in the list and in no topic;
- an extension command that notifies after its `run()` gives a notice;
- a compaction after tool steps of a turn gives the word "compacting" on the
  chip (P1); the captures `mixed` and `compaction` of `WorkLine` are recorded
  again;
- the output limit gives a `failure` in its topic;
- a command typed in the Inbox gives a notice and `row: false`, and the page
  keeps no place for it;
- a turn that a failed compaction ends shows its error in the topic; a failed
  manual `/compact` does not;
- a failed `/reload` is a notice, and the composer has no error line.

Tests that go or change with their rule: `koa/koa-dom.test.ts` lines 2551,
2967-3008, 3881, 5187-5325, 7855-7873; `koa/koa-page.test.ts` lines 514, 1195,
1200; `koa/koa-transcript.test.ts` lines 906, 1088, 1488;
`koa/koa-row-stage.test.ts:116`; `koa/koa-program-reload.test.ts` lines 90,
150-172, 399; `koa/koa-program-editor.test.ts:350`; and `waitNotice` of the
program tests, which reads the new record. The four old captures of `Notices`
go. `CommandsNarrow` loses its compaction cards and is recorded again.

### Checks and documents

At the end of each unit, once: `make -C koa schema`, then `make -C koa check`.
Unit 2 adds `make -C koa visual ONLY=Notices` and unit 3 adds `make -C koa
verify`. Unit 3 writes the vectors with `KOA_UPDATE_VECTORS=1` and reads
their diff.

`docs/design-koa.md` changes with the behaviour. Unit 1: a new section
"Session notices" after "The row feed". Unit 2: "Composer, commands and
queue", "Keyboard navigation", the chips' line and "Page". Unit 3: "Compact
work and digests", "The row feed", "Runs, Markdown and rendering", "Reload,
restart and failure" (lines 831-842), "Topics" (lines 3583-3612) and "Limits".
`koa/skills/koa-extension/SKILL.md` lines 85 and 143-146 say where
`ui.notify` shows. Then this plan is deleted.

## Open decisions for the user

1. Should the answer to a typed command, a `!` result and the error that ends
   a turn stay in their topic? Recommended: yes. They belong to that work.
   Cost: an answer that comes during a turn of that topic, also "reloaded" and
   a late `/login` or `/mcp` answer, splits its "Worked for" row in two.
2. Should the result of a typed `/compact` go to the list? Recommended: yes.
   A compaction is of the whole session, not of one topic.
3. Should the messages of an extension's typed command show in the topic where
   it was typed? Recommended: yes, as koa's own commands do.
4. Should notices and their read mark be stored in the session, or stay in
   memory as today? Recommended: stored. Cost: a document in each session, and
   at most one write in a second while notices come. In memory costs no write,
   but a `/reload` or a `/restart` loses an unread error, and today's
   compaction summaries must come back from the entries by another path.
5. Should koa wait with this release until the phone draws the list?
   Recommended: yes. An old phone cannot open a conversation of the new koa.
