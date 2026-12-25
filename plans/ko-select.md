# ko-select: the selection of a page is an API of `window.ko`

Status: plan, not built. Base: origin/main 4dcea4e85. Every claim
was read in the code or the docs. Nothing was built or run.

## The request

The user does not want `record=` in the page's URL and the app's
call of `window.__koSelect`. The user wants `window.ko.onSelect`,
`select(RecordId | Record)` and `selected`, from the webview SDK,
with a generic record. The need: an archived topic of a koa pane
must have a sidebar row while the pane's page shows it. That is
client state, so koa's host cannot publish the row; the page does.

## The API

In `webview/app/client.ts`, which is `ko:app` in the browser bundle:

```ts
type Wire = components["schemas"]["ProgramRecord"];  // webview/ko-api.d.ts:1697-1736, generated
type Refused = "app" | "started" | "selectable" | "closeable" | "promptable";
type Display<R> = R extends { state: "idle" } ? Omit<R, Refused | "state"> & { state?: "idle" }
  : R extends unknown ? Omit<R, Refused> : never;
/** A status record id of the pane. The empty id is the root record. */
export type RecordId = Wire["id"];
/** The display part of a status record: id, state (kind, progress), title, msg, colour, label. */
export type ShownRecord = Display<Wire>;
export type Selection = {
  readonly selected: ShownRecord | undefined;
  select(target: RecordId | ShownRecord | undefined): void;
  onSelect(listener: (selected: ShownRecord) => void | Promise<void>): () => void;
};
export const ko: Selection;
declare global { interface Window { ko?: Ko } }  // Ko: Selection and pane, theme, cell, preview, focus
```

- `selected` is `undefined` when the view has no record. The root is
  `{ id: "" }`. At the start of a document and after a pick it is
  `{ id }`. After the page's own `select` it is the page's record.
- `select(id)` and `select(record)` say: the page shows this record
  now. `select(undefined)` says: the view has no record (koa: a
  subagent that the root state does not list yet). The user's text
  has no such case, but a page must remove its mark.
- `select` is synchronous and returns nothing. It sets `selected` and
  tells the app. It throws `TypeError` for a refused field and for a
  field outside the limits of a server record: the id form; title
  192, `msg` 2048 and label 16 UTF-8 bytes, not empty, no control
  character; colour 0 to 5; progress 0 to 100
  (`ko_wire/src/ids.rs:230-243`; `ko_wire/src/protocol.rs:634-680`).
- The record is the display part of a status record, with the names
  and limits of the route (protocol.md, section 6). No second record
  form exists. An absent `state` is idle. A page does not give:
  - `closeable`, `promptable`: they promise the program's action on
    an id that the server does not have (`close`, `POST /prompt`);
  - `app`: it names the owner of the pane, which no page decides;
  - `started`: a fact of the server's set (design-program-status.md,
    "The record set"), so a supplied row has no clock;
  - `selectable`: the selection implies it.
- `onSelect` returns the function that removes the listener. The
  listeners run only for a pick of the app, never for the page's own
  `select`. `selected` has the new record before they run. A pick is
  complete when the promises of all listeners have settled; an error
  goes to `reportError` and counts as settled. A pick with no
  listener is refused: a page that takes picks adds its listener
  before any `await` of its module.
- In Kido.app the functions are those of `window.ko`, which the app
  sets in every page at document start, so a plain page has them
  without the SDK. `ko` of `ko:app` is `window.ko` when that has
  `select`, else an object with local state. The SDK sets no
  `window.ko`: that is the pages' test for the app. `ko` resolves at
  its first use: `client.ts` also loads in Node tests.

**"Modify the current record (by id)."** The narrowest meaning: a
supplied record draws a row only while the pane has no server record
with that id. A server record with the id always wins, whole, also
when it arrives later: a page's change of it is a second source. A
second `select(record)` with the same id replaces the page's own
record, so its label stays live. A page gives only the one record
that it shows, and no children.

## Who owns what

The page says what it shows, and the app keeps what the page said
last. A pick is the app's request to the page; the page's answer is
the selection.

- `WebviewPaneView` has one selection (`ShownRecord?`; nil is "no
  value") and one serial, the count of the picks that it got. Two
  events write the selection: a `select` message of the page, and the
  value that `__koPick` returns.
- `WindowOwner` holds one pick for the window, as today, and marks
  the pane with it (`WindowOwner.swift:1866-1875`) until the pick
  ends: at the return of `__koPick`, at a message of the page with
  the pick's serial, at a newer pick, at its limit (below), at
  another place or server instance, or when the pane goes. Then the
  view's selection marks. No mark state is necessary.
- The app drops a message with a serial older than the held pick's:
  the page sent it before it saw the pick. Each other message of the
  current document counts.
- `Connection.wanted` stays the memory of the place. It keeps only
  the id of each new selection of a view that the user opened, and
  not "no record". The memory, a seed and a pick carry an id only:
  the page of a new document supplies the fields again ("Commit of a
  new document").
- `ShownRecord` in `Rows.swift` gets the case
  `supplied(SuppliedRecord)`. Its one private field is a
  `KoSchema.ProgramRecord`, from one failable parser: the generated
  decoder of a server record (`KoModel/KoSchema.swift:2260-2277`),
  then the id and text limits, which that decoder does not hold (it
  holds the colour and the progress to 100, `:2435`, `:2667`), and the
  refusal of the five fields. It sets `selectable`.

## The transport

No part uses the WebSocket shim and its 64 KiB limit: a record is at
most 128 bytes of id, 192 of title, 2048 of `msg` and 16 of label.

- **Document start.** One more user script, for the main frame only.
  It carries the document's generation, the serial and the seed (the
  id that this document starts in), and defines `selected`, `select`,
  `onSelect` and `window.__koPick` in one closure. The app writes the
  scripts at the start of each navigation, as today
  (`WebviewPaneView.swift:810-818`), and for a pick that comes while
  a document loads, not for a `select`.
- **Page to app.** The handler `koSelect` replaces `koRecord`. The
  body is `{ document, after, selected }`: the generation, the serial
  and the record as JSON text, or null. The guards: not stopped,
  main frame, allowed URL, equal generation, the serial rule, and a
  record that the parser accepts. A message counts in every phase of
  the document and from a hidden page, also without the key window.
  The app checks and applies a message when it gets it. A record
  that is equal in every field changes nothing; a changed label is a
  change. Only the sidebar's update waits: one for each turn of the
  main queue (today it renders at once, `SidebarView.swift:587`). A
  refused record writes one line to `app.log` for each document.
- **App to page.** `callAsyncJavaScript("return await
  window.__koPick(document, serial, id)")`. The app sets `__koPick`
  and the app calls it, as `window.__koSocketEvent`. The function
  drops another generation. For a serial that the document has, it
  runs no listener: the document started in that pick, or the call
  is a second one. Else it takes the serial and, when a listener
  exists, sets `selected` to `{ id }` and waits for the listeners. A
  `selected` of that id stays as it is, with the page's fields, and
  the listeners run also then: a click on the shown record cancels a
  switch that the page started (today the hook always runs,
  `:779-782`, `koa/page/page.ts:1290-1297`). With no listener, a
  `selected` that the page did not give itself becomes `undefined`:
  the page refused the pick or the seed. Then the function returns
  `selected`. WebKit waits for the promise, so the return
  is the end of the pick and the new selection, with no second
  message. Today a call that finds no hook also gives the mark back
  (`:793-796`, `WindowOwner.swift:1400`). The app logs each call.
- **A page that does not run.** WebKit refuses a script while a page
  is paused, and the call fails at once. A held pick then waits for
  an event: `PagePause` reports that the page runs (`changed`,
  `:122-125`), or a message of the page arrives. Then the app calls
  again; a serial that the document has runs no listener, so a
  second call is safe. 1 s after the first call that failed, a pick
  that no call delivered ends: `app.log` gets a line, and the mark
  goes back to the selection. A call in flight has no such limit.
  The time does not start at the click: `whenRunning` runs its body
  at its own 1 s limit (`PagePause.swift:9`), and the pick would end
  as its call starts. Only a click uses `whenRunning`: it ends an
  agent's pause (`:269-273`), so the calls at a finish and at a first
  show do not.

## The cases

- **Pick before load.** The view's serial increases, the seed is the
  pick's id, and the document starts with `selected` equal to
  `{ id }`. The page reads it, as koa reads `initialRecord` today.
- **The finish of a document.** The app calls `__koPick` with the
  serial and the seed, when the document has one. One rule covers
  three cases. A document that started in the seed runs no listener
  and returns what it shows; a page with no listener returns nothing,
  so a seed or a pick that the page does not take keeps no mark. A
  pick that came while the document loaded runs the listeners. A
  document that lost the race between the scripts and its commit
  (`:821-832`) gets the serial and the pick.
- **Pick on a finished page.** Each click is a pick with a new
  serial, and the app calls `__koPick`, also for the id of the
  selection or of the held pick. A pick of the selection's id keeps
  the mark and the supplied fields, and needs no cover, as today
  (`:767-770`). Else a page that is not on the screen is covered with
  the pane's paper, as today, until the pick ends, at most 1 s. koa
  settles its promise from the commit of its switch, which has a
  timer path in a hidden page.
- **A later pick replaces.** It has the next serial. The app ignores
  the return of an older serial, and the cover moves. The listeners
  run again; the page cancels its older work.
- **The page answers otherwise.** A page that cannot show the pick
  or the seed, or whose user goes to another view, calls `select`
  with what it shows. That is the selection, and the pick ends. A
  page calls no `select` between a pick or a seed and the end of its
  switch, else the mark goes back to the old row (koa: `locationHeld`,
  `koa/page/page.ts:840-842`, keeps this hold).
- **Another window's page.** Two windows of one place hold two
  views, each with its own selection, serial and supplied record. A
  message changes only its window's mark and the place's memory,
  which is one for both and only seeds a view.
- **Commit of a new document**, also after the end of the web
  content process. The selection stays, with its supplied fields, so
  the row and the mark do not go and come back at a reload. The
  fields end at the first of: a `select` of the new document; a
  finish call that returns no record or another id; 1 s after the
  finish; a pane with no root record. So a page that holds the id and
  shows another view (koa, for an id that its session does not list)
  keeps an old row for 1 s at most. Today the pane row takes the mark
  until the finish. The selection goes with the view, as today; a
  kept hidden page has it.
- **`/reload` and `/restart` of koa** are one move
  (design-koa.md:823-824): the stub replaces its process
  (`ko_shell/src/attach.rs:502-509`), so the serve stream closes and
  opens, and `serving` is false between. The app keeps the loaded
  page for 400 ms, then shows a spinner, and loads the page again
  when `serving` is true (design-app.md:2648-2652,
  `WebviewPaneView.swift:494-512`). So `serving` false does not end
  the fields: the row and the mark stay while the spinner shows.
  Whether the old host removes the root record of a terminal pane at
  this move was not examined; if it does, the row goes for that time.
- **A page that lives only for an inspection** gets no seed. Its
  selection reaches no sidebar and no memory (`presented`, as today).
  At its first show, the place's memory is a pick with no cover, sent
  at once or at the finish of its document (today `:741-756`).

## The selection after a load, without the URL

The seed of a document is the first of: the pick that the window
holds for the pane; the id of the view's selection; the place's
memory. The app takes a seed that is not a pick as the selection.

- Reload Page, koa's `/reload` and `/restart`, the end of the web
  process: the view stays, so the page starts in the view's own
  selection. Today it gets the place's memory, which can be another
  window's view. A released hidden page, a place switch and a
  reconnect make a new view, which starts in the place's memory.
- A relaunch of the app, a restored session: no seed. The page
  restores from its own location and calls `select`.
- A click on the pane row of a pane with no loaded page picks the
  root, so the page starts in the Inbox, as today.
- A seed can name a record that the page does not have: the memory
  lives as long as its pane (`Connection.swift:360-364`). koa holds
  such an id for the session and selects nothing
  (`koa/page/page.ts:1283-1289`). The id has no fields and names no
  record, so the pane row has the mark.

koa keeps its own restore, for a relaunch of the app and for
`--ko-browser`. The root's selection stays in `topic=`. The child
view moves from `record=` to `view=` with the view's id, the name
that koa's requests already use. The app reads no parameter, but
the voice sends the spoken words to the page's location
(`app/App/Voice.swift:325`, `:391`). Today only a change of
`record=` makes koa write the location at once; any other write
waits 500 ms (`koa/page/page.ts:870-875`). So koa writes at once
when `topic=` or `view=` changes, before its `select`.

## The supplied record

- **The row.** `sidebarRows` adds the supplied record to the pane's
  records when the pane's `ShownRecord` is `supplied` and no server
  record has its id (`Rows.swift:362-381`). Nothing stores it: it
  follows from the selection and the snapshot. The code of a server
  record (`recordRows`, `:389-405`) then draws it, nests it by its
  id, marks it and shows its path: one draw path. It is the last of
  its siblings. Its row identity is that of a server record with the
  id, so a restore or an archive changes the row's content, not the
  row. It is always a leaf: only server records are parents, so a
  supplied `topic` or `z` takes no row under it (`:371-381`).
  `markedRecord` (`:365`) accepts `supplied` too. The row exists only
  while the pane has a root record: at its exit koa clears the
  records of a terminal pane (`koa/koa-main.ts:425`), and ko those of
  a pane that ends (`ko_server/src/state.rs:1427`).
- **State.** A supplied done or error makes no outcome, pane mark or
  notification: the server makes those from its set
  (design-program-status.md, "Reduction"). It draws quiet when the
  pane's outcome is seen, by the rule of a server record
  (`records_seen`, `Rows.swift:401`), and has no acknowledgement of
  its own. In a koa pane a supplied working row draws as a job
  (`:392`), because it is not promptable.
- **koa's calls.** For a topic view the page always gives the record,
  `{ id: row.record, title, colour, label }`, with the title cut and
  the unread count formatted as the host does (`koa/koa-status.ts:47`,
  `:88`), and again when one of them changes. The page has the
  count: the host's `unread` record has every topic, and
  `topicUnread()` adds the page's own reads, but drops an archived
  topic (`koa/page/page.ts:1136-1156`); it must keep the shown one.
  For the Inbox the page gives `""`, for a child its id.
- **Life.** The row goes with the selection and with the view (a
  release, a closed pane); a new view starts in the id, and its page
  supplies the record again. When the topic is restored, the server
  record arrives with the same id and draws the row. When the shown
  topic is archived, the page's record draws it.
- **Children** of an archived topic stay under `z`. The other answer
  makes a supplied row a parent, whose fold needs an id that
  `sidebarRowIDs` does not have (`SidebarView.swift:441-447`).

## The id of a topic's record

The user decided: the id is `topic/<key>`, from the topic's id
alone, the same for a live and an archived topic. The key is the id
as it is, or `u` and `statusKey` for a UUID
(`koa/koa-status.ts:14-18`, `:23`). Today the id has the topic's
place in the order of creation before the key, and an archived topic
has none (`:19-25`, `koa/koa-topics.ts:102-105`), so its row of the
root state has no `record` (`koa/koa-main.ts:403`).

- `addressOf` reads no place. It gives no id only for a dropped or
  merged topic and for an id with no key. `liveTopicPosition` goes;
  `addressOf` is its one caller. The place stays in `koa-topics.ts`,
  for the colour. A key can be 32 characters, the limit of a segment
  (`ko_wire/src/ids.rs:231`), where today it is 23.
- Two tests of the archive state move to the callers. `liveRecords`
  (`:82-84`) omits an archived topic only because it has no address:
  it must test `archived`. `prefix` (`:33-36`) must test it too, so
  the children stay under `z` (`koa/koa-status.test.ts:80-81`).
- The host puts `record` on every topic row of the root state, also
  an archived one, from `addressOf` (`koa/koa-main.ts:403` reads the
  published records today). The page makes no id. No type changes:
  `Topic.record` is optional (`koa/koa-records.ts:6`,
  `koa/openapi.json:7317-7324`), so the schema hash stays.

Nothing needs the place. I examined:

- **The order.** The replacement's array gives it: the topics by
  activity, each with its children in id order (`:122-124`). A
  child's id starts with its topic's, in any form. ko's bytewise
  order is for an OSC `set` only (design-program-status.md).
- **The app.** No Swift code reads the form of an id; it nests by
  `/` only. `Connection.wanted` lives in memory. A running app gives
  a remembered id of the old form as a seed after the update: it
  names no record, koa holds it, and the pane row has the mark until
  the next pick. No compatibility code.
- **The voice** reads `topic=` and, for a child, `record=`
  (`koa/koa-voice.ts:51-53`), which becomes `view=`. **The phone**
  does not read `record` (`ios-native:ios/App/Koa/KoaRecords.swift`).
  Tell @ios: the ids are opaque and change once, and an archived
  topic now has `record`, so the phone must test `archived`, not a
  missing `record`.
- **Literals of the old form** take the new form:
  `koa/koa-status.test.ts`, `koa/visual/driver.ts:4142`, and two
  examples that no code parses, `ko_wire/src/ids.rs:475` and
  `app/VisualTests/SidebarNavigationTests.swift:504-507`.

## Security

- A page is untrusted. It draws at most one row, under its own pane,
  in the window of its own view. A frame, another document and a
  page that the user did not open reach nothing. `select` moves no
  focus and selects no pane, window or session.
- The row has the display fields of a server record, within its
  limits: what the pane's program can already publish by the route.
  Its state draws on its own row and in the fold summary of its
  parents, and changes no pane status, tab mark, outcome,
  notification or server record.
- A flood of `select` costs one parse for each message and one
  sidebar update for each turn of the main queue.

## Page inspection, the voice, two versions

- ko reads no `record=` (grep of the Rust crates), and the report of
  `ko page` has no record (`WebviewPaneView.swift:232-241`).
- `VoicePage` takes the view's selection in place of the location,
  and not a held pick, which the page does not show yet.
  `VoiceTarget` takes the title of a supplied record when no server
  record has the id. A change of the selection is a page move for
  the voice. koa's `placeOf` reads `view=`.
- koa and Kido.app have their own releases, and no compatibility
  code exists. An older koa under the new app has no `select` and no
  listener: no record row has the mark, and a click on one is
  refused. The new koa under an older app uses local state: the old
  app marks no row, and a pick does nothing. The page works in both.

## What is deleted

- `record=` as a report (`koa/page/page.ts:848-875`), with
  `ShownRecord(location:)` (`SidebarFeed/Rows.swift:321-328`) and the
  read of the record at a finish and at a URL change
  (`WebviewPaneView.swift:374-380`, `:758-763`). The location stays.
- `window.ko.initialRecord` (`:936-939`), `window.__koSelect`
  (`:786-797`, `koa/page/page.ts:310-322`), `window.ko.reportRecord`
  with `__koReportRecord` and the handler `koRecord` (`:1054-1061`).
- `RecordPick.Delivery` and `PendingRecordPick.Mark`, the three mark
  states (`WindowOwner.swift:360-374`, `:1368-1403`).
- The `Window.ko` type of `koa/page/preview.ts:4` (kodiff reads
  `window.ko` with `Reflect.get` and does not change), and
  `liveTopicPosition`. koa's hold of its report while a pick is held
  or its switch is pending stays.

## Units

The feature lands on one branch (docs/agent-workflow.md). Unit A is
first; it changes `webview/app/`, so it is not a koa unit. Unit B
can start in parallel with the toy page; its last check needs A.

### A. The SDK and koa (`webview/app/`, `koa/`)

- `webview/app/client.ts`: the types, `ko`, the `Window.ko` type.
  `webview/app/README.md`, `koa/skills/ko-app/SKILL.md`: the API, the
  listener before any `await`, no row without a root record.
- `koa/koa-topics.ts`, `koa/koa-status.ts`, `koa/koa-main.ts`: "The
  id of a topic's record"; `unreadLabel` in a module that the page
  also imports. `ko_wire/src/ids.rs:475`: the literal.
- `koa/page/page.ts`, `koa/page/preview.ts`, `koa/koa-voice.ts`:
  `ko.select` at each change of the shown record but not during a
  held pick or a pending switch, one `onSelect` listener, the start
  in `ko.selected`, `view=`, the location at once.
- One fake of the app's bridge, with a function that picks, for
  `koa/koa-dom.test.ts` and `koa/visual/` (`driver.ts:1567`, `:4143`).
- Tests that fail before:
  - `webview/app/app.test.ts`: `ko` has local state with no
    `window.ko`, and is the app's with one; `select` throws for each
    refused field and each limit.
  - `koa/koa-status.test.ts`: the ids have the form `topic/<key>`; an
    archive and a restore do not change a topic's id; an archived
    topic has no record, and its children are under `z` (:80-81
    stays); the id with no key (:84-88) has 33 hex digits, because
    its 24 characters now have a key.
    `koa/koa-program-topics.test.ts`: the row of an archived topic
    has its `record`.
  - `koa/koa-dom.test.ts`: each view calls `select` with its record
    and writes no `record=`; a shown archived topic is selected with
    its id, title, colour and unread label, and a new post changes
    the label; a pick switches the view and its promise settles when
    the view shows; a pick of the shown topic cancels a switch to a
    child; a held pick's cancel selects the shown view; the
    page starts in `ko.selected`; an unlisted seed selects nothing; a
    child view restores from `view=`; a title change during a held
    pick or a pending switch calls no `select`; a topic switch writes
    `topic=` before its `select`, with no wait. The tests of lines
    1546-1850 and koa's voice tests take the new form.
- Checks: `make -C webview/app test`, `make -C koa check`, the named
  fixtures of `make -C koa visual`, then `scripts/checks.sh`.
  `make -C koa schema` must change nothing.
- Docs: design-koa.md, "Views", "Status records and signals",
  "Kido.app and browser embedding"; design-node-app.md, "The API".

### B. Kido.app (`app/`)

- `SidebarFeed/Rows.swift`: `ShownRecord.supplied`, the parser, the
  added record in `sidebarRows`. `SidebarFeed/VoiceTarget.swift`.
- `App/WebviewPaneView.swift`, `App/WebviewTheme.swift`: the script,
  `koSelect`, `__koPick`, the selection, the serial, the seed, the
  cover. `VisualTests/WebviewToy.swift:245-250`: the toy's page.
  `VisualTests/SidebarNavigationTests.swift:504-507`: the literals.
- `App/WindowOwner.swift`, `App/Connection.swift`, `App/Voice.swift`,
  `App/PaneView.swift`, `App/SessionView.swift`: the pick without
  mark states, the memory, the voice's shown record.
- Tests that fail before:
  - `swift test` of SidebarFeed, `ShownRecordTests`: a supplied
    record is a row while no server record has its id, else the
    server record wins; it is the last sibling, has only the select
    action, and is a leaf also with the id `topic`; no root record,
    no row; a supplied blocked record with a message and a label
    gives the row of an equal server record; a supplied done is quiet
    when the pane is seen; the parser refuses each limit and each of
    the five fields. `VoiceTargetTests`.
  - VM, `VisualTests/WebviewPaneTests`, new:
    `testASuppliedRecordHasARowWhileItsPageSelectsIt` (a reload
    keeps the row and the mark; a document that selects nothing
    loses the row 1 s after its finish, with an injected limit),
    `testASelectFromBeforeAPickIsDropped`,
    `testAPickWithNoListenerLeavesTheMarkWithThePage` (a finished
    page, and a pick before the load),
    `testEachPickRunsTheListeners` (the held id and the selected id;
    the supplied row stays),
    `testTheMemoryOfAPlaceKeepsNoSuppliedFields`,
    `testSelectsOfOneTurnUpdateTheSidebarOnce` (it calls the receive
    function N times in one turn; a changed label passes). The
    present tests of the pick keep their names and take the new form:
    the return ends the cover, a document starts in its pick, a
    reload keeps the id, a released page starts in the seed.
  - VM, `KoTests/PageInspectorTests`:
    `testALoadForAnInspectionKeepsThePanesLocation` (also a first
    show while the page loads), `testTheUsersActionsEndAPause`, and
    new `testAPickThatAPauseRefusesArrivesWhenThePageRuns` (with
    `visualHoldsProbe`, not with time). `KoTests/VoiceTests`:
    `testKoaAnswersASpokenRequest` needs unit A.
- Checks: `make lint`, `swift test` in the package, the named VM
  tests, then `scripts/checks.sh`. No test records a snapshot.
- Docs: design-app.md: "Sidebar", the six paragraphs from "The shown
  record is client state" (lines 3221-3307); "Hidden pages"; "Webview
  panes"; "Voice chat"; the known limit at lines 2805-2806.

## Decisions

The user decided: the record is generic; the id is `topic/<key>`, on
every topic row. Open, each with the recommendation:

1. Is "modify the current record" correct as: a server record with
   the id wins, and a page changes no published record? Yes.
2. Should the children of a shown archived topic stay under `z`, or
   nest under its row (a change in koa and in the app)? `z`.
3. Is the type name `ShownRecord` correct in place of `Record`,
   which is a type of TypeScript itself? Yes.
4. May the mark and a supplied row stay during a reload, where today
   the pane row has the mark? Yes.
