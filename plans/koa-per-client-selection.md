# koa: the selection belongs to the client

The user's complaint: "Why is the current topic not per-client state
but inside the koa server? It is weird that I move between topics on
iOS and see it switching on the desktop." The user approved
per-client selection. This plan gives the design, the places that
change, the tests and the units.

## Today

koa holds one selection for the pane: an agent view, a job view, or
the root with all topics or one topic. `createTree` holds it
(`koa/koa-agents.ts:303`, `view` :331, `select` :340) and
`switchView` (`koa/koa.ts:423`) is the one writer. A client asks with
`POST /view` and follows the selection that the root's state reports
(`state.view.selection`). A sidebar click reaches the same writer
through ko's `select` message, so it works with no mounted page.
Every client of the pane thus shows one view: a topic tap on the
phone moves the desktop.

A second mode exists already: a request can name its view (`view=`
in the query or the body, `ViewAddress` in `koa/koa-feed.ts:7`). A
named request does not read or change the pane's selection. The
phone uses it for its subagent and job views, and the page uses it
for the root's widget stream in a child's view (`watchRoot`,
`koa/page/page.ts:1134`).

### Every reader of the pane's selection

Host:

- `koa/koa-agents.ts:303`, :331-343: the store, `view`, `select`.
- `koa/koa-agents.ts:128-132`, :648: `Tree.selected`, `view`,
  `select`, and their construction.
- `koa/koa-agents.ts:352`: `resolveView` gives the selection to
  `lookupTopicAddress`.
- `koa/koa-agents.ts:645`: the record publisher derives with `view()`.
- `koa/koa-agents.ts:649`: `byRecord` walks `liveRecords(root, view())`.
- `koa/koa-agents.ts:664-667`, `koa/koa-inbox.ts:73-74`: the inbox's
  `select` calls `options.select`, which is `switchView`
  (`koa/koa.ts:462`).
- `koa/koa.ts:281-283`: the external editor's facts fall back to
  `tree.selected()`.
- `koa/koa.ts:325`: `invalidateRows` refreshes the selected agent.
- `koa/koa.ts:339`, :350-354: `topicProjection` and `compose` put
  the selection into the root's state (`view.selection`), into the
  topic listing (`keep`) and into `edit` (:351).
- `koa/koa.ts:396`: `cancelEditor` only for the selected agent.
- `koa/koa.ts:405`: `retire` keeps a job feed while it is selected.
- `koa/koa.ts:423-437`: `switchView`: cancels the editor, moves the
  selected streams (`release`, `show`), publishes, retires.
- `koa/koa.ts:445-446`: a job's end moves the selection to the root.
- `koa/koa.ts:457`: an agent's stop moves the selection to the root.
- `koa/koa.ts:521`: a root start sets the selection to the root.
- `koa/koa.ts:735-750`: the `/view` route.
- `koa/koa.ts:751-772`: the job routes read `req.selection`.
- `koa/koa.ts:962`: `/editor/open` refuses an agent that is not
  selected.
- `koa/koa.ts:1001`: the metrics line reads the selected feed.
- `koa/koa.ts:1013`, :1028-1035: each request without `view` takes
  `tree.view()`; `valid` compares with it.
- `koa/koa-status.ts:28-34`: `lookupTopicAddress` resolves a topic
  that is only selected.
- `koa/koa-status.ts:60-91`: `liveRecords` writes `selected` on the
  agent (:69), job (:75) and topic (:89) records, hides the unread
  label of the selected topic (:89) and keeps the selected topic
  listed (:80-82).
- `koa/koa-status.ts:99`: `deriveRecords` passes it on.
- `koa/koa-feed.ts:7`, :31-35, :37-42: `ViewAddress`, `take` (moves
  only `selected` streams), `expire` (tells only `named` streams).
- `koa/koa-transcript.ts:187`, :758-775: `departures`, `release`,
  `show`: the move of a selected stream and its `resume`.
- `koa/koa-job-view.ts:59-66`: `release` and `show` of a job feed.
- `koa/koa-records.ts:90`: `View` carries `selection` in a root.

Page (`koa/page/`):

- `http.ts:35`: the `/view` route type.
- `page.ts:37`, :120, :169, :780-784, :999, :1056-1063: readers of
  `topics.shown()` and `state.view`.
- `page.ts:636-640`, :688, :827-866: the switch and `applyState`
  follow `record.view.selection`.
- `page.ts:78`, :836-866, :913: `restoration`, the one restoring
  `/view` request from `history.state` or the URL.
- `page.ts:164`, :984, :1086: the three `/view` requests (a job
  link, `showTopic`, a record or view link).
- `page.ts:615-697`: `canResume`, `prepareSwitch`, `commitSwitch`:
  the host moves the stream and the page commits its records.
- `page.ts:1127-1199`: the main stream (no `view`) and `watchRoot`.
- `page.ts:731`: `view_gone`.
- `page.ts:902`, :1409-1410: the editor's target and `/editor/open`.
- `topics.ts:12-29`: `state` and `show` take the host's selection.

Other clients:

- Kido.app: `app/Packages/SidebarFeed/Sources/SidebarFeed/Rows.swift:315-319`
  reads `selection == .selected` for the highlight;
  `app/App/SidebarView.swift:442-455` holds a pending pick for 1 s;
  `app/App/WindowOwner.swift:1971` sends `selectRecord`;
  `app/App/WebviewPaneView.swift:178` reports the page's location.
- iOS (branch `ios-native`, `~/Workspace/kido-ios-native`; facts
  from @ios): a topic tap posts `/view` with the root form
  (`ios/App/Koa/KoaPaneSession.swift:481-491`); the home list calls
  `selectRecord` and opens the pane (`ios/App/Store.swift:173`);
  the transcript follows the state's `root.selection`
  (`ios/App/Koa/KoaRecords.swift:556-571`); each shown view has one
  stream `/events?view=<address>` with its cursor
  (`ios/App/Koa/KoaConnection.swift:184-196`); it posts `/seen`
  (`KoaPaneSession.swift:196-212`). At launch and on a reconnect it
  sends no selection.

## Design

**The selection is client state. koa holds none.** A client is a
page document, the phone's pane session, or Kido.app for the pages
that it hosts. Each client owns what it shows, as it owns its scroll
positions and drafts. The named mode becomes the only mode: every
request and every stream names its view, and the root's topic is a
fact of the client alone.

This replaces the pane's selection; it does not add a selection for
each connection. A host map from a connection to its selection was
the alternative. It was rejected: the client must hold the selection
anyway to restore it after a reconnect or a reload, so the host's
copy is a second store; the state record is one record for all
subscribers of a feed and would need a per-subscriber part; and a
new connection identity would be necessary on each request. The
view name is that identity already.

### What is pane-wide, and why

- The feeds, their epochs and items: they are the session.
- The topics, their order, names and archive: session facts.
- The read state and the `unread` record: one for every client (the
  user's earlier decision; "The read state" in docs/design-koa.md).
  A client reports what it shows with `/seen`; the newest time wins.
- The queue, the turn, the work line and the dialogs: they belong to
  an agent.
- The status records, the root status, the title, `koa.session`,
  `koa.name`: facts of the pane. None reads a view after the change.
- The one external editor of the pane and the close dialog.
- The page's location in ko: one for the pane, read only at a
  restore; the last client that reported wins.

### The rules

1. **The wire.** A view is the root, an agent or a job. A request
   names it with `view` (as today); no `view` is the root. The
   `selected` case of `ViewAddress` goes, and with it the type: a
   request carries a view id. `POST /view` goes. No new route is
   necessary, and no connection id: a stream is a subscription of
   one feed, and a request carries all that it acts on (the view,
   the session, and the topic where the route takes one, as
   `/prompt`, `/items` and `/runs` do today).
2. **The root's topic** is not on the wire as a selection.
   `View`'s root case loses `selection`, `Selection`'s root case
   loses `root`, `resolveRoot` goes. `koa/page/topics.ts` is the
   owner in the page; a topic switch is one frame with no request.
3. **Which client an action acts on.** The client that sent it,
   through the view and the topic in its request. The composer,
   abort, queue, pickers, user shell commands and session commands
   keep their routes and scopes.
4. **Streams.** The page holds the root's stream for the life of
   the document and, while it shows a subagent or a job, one stream
   of that view. This replaces the moved stream, `watchRoot`'s
   second stream, `take`, `release`, `show` and `departures`. A
   return to the root needs no catch-up: the root's store followed
   its stream. A reconnect uses the cursor (`epoch`, `after`) and
   the `resume` record as today. A switch still shows once
   (`prepareSwitch`, `commitSwitch`): the new stream's state and
   reset collect in the pending switch.
5. **Job feeds** live while a stream is subscribed. `retire` loses
   the selected case. Several clients share one feed and its epoch.
6. **An ended view.** Every stream of an ended subagent or job gets
   `view_gone` with the root (`expire` for all). The client goes to
   the root. The host moves no one. A stream that opens for a view
   that is gone gets one `view_gone` record and ends, as a stale
   instance gets `reload`; the other routes answer 404. So the page
   has one path for an ended view, open or not.
7. **Dialogs and questions** belong to the agent, not to a view.
   Each client that shows the agent sees the dialog and can answer;
   the first answer removes it for all. A client that shows another
   view sees the record's `blocked` state in the sidebar or the
   widget. The close dialog shows in every view. This is today's
   behaviour for two pages; no code changes.
8. **The external editor.** One for the pane, as today (the float
   is one pane). Its owner is the agent that the opening request
   names; the refusal at `koa/koa.ts:962` goes, and `edit` is in the
   owner's state. The page sends a token with `/editor/open`; the
   result carries it (`state.editor.opener`), and a page applies a
   result with a token only when the token is its own. So the text
   goes to the client that asked, into the draft that it asked for
   (`editorTarget`), also after that client changed its view. A
   switch does not cancel the editor: the host does not see a
   switch. `/editor/open` requires a non-empty `opener`. While the
   editor is open, an open for the same agent with the same
   `opener` answers with the same pane; any other open is 409, so
   the owner and the token do not change under an open editor. The result
   stays in the owner's state until its opener acks it: a page
   applies it at its next state of the owner, so an opener that
   shows another view gets the text when it returns, and a page
   with another token ignores it and does not ack. A result with
   no `opener` comes from pi (`setEditorText`, a tree navigation)
   and is for every client: each page that shows the agent applies
   and acks it.
9. **An empty topic.** Today the selected topic stays listed while
   it is empty (`keep`, `koa/koa-status.ts:80-82`). The host no
   longer knows it. An empty topic is dropped; the page that showed
   it shows all topics (its rule for a dropped topic), and a
   take-back of the only prompt of a new topic gives the text to
   the neutral composer's draft (decision 2).
10. **Reconnect and reload.** The client reopens its streams with
    its own view and cursor. `history.state` and the URL restore the
    page's selection directly; the restoring `/view` request
    (`restoration`, `page.ts:913`) goes. The phone keeps its last
    shown topic in its session. From unit 4 a reload also reads
    `record=`: the document opens the subagent or job that it names
    when the root's first ready state lists that record, else the
    root with the saved topic. Until unit 4 the host kept a child's
    view through a reload, and the page did not read `record=`. The
    location is the one source; `history.state` does not hold the
    view.
11. **Seen and unread** stay one state for each topic, in the host.
    The topic record's label shows at every count above zero: the
    "absent on the shown topic" rule goes, because no topic is the
    pane's shown topic. The 300 ms wait of a rising count stays, so
    a client that reads the reply gives no label.
12. **`ko prompt`, the status records, `koa.activity`.** A prompt
    names a record or the root, never the view. The root status
    names the root "regardless of the selected view" already. koa
    does not write `koa.activity`. None assumes one view. The
    records lose only `selected`: koa writes `offered` on a
    selectable record and nothing else.

### The Kido.app sidebar

Rulings of @kido-app-design (its own, not the user's):

- A click on a record row drives only the Kido.app pages of that
  pane on this Mac, never another device or a browser page.
- The highlight is the selection of "this app's client of that
  pane". One selection for the app for each pane, shared by every
  window: each window's sidebar highlights the same record, and a
  click in a sidebar or in a page moves them together. Per-window
  highlights for one pane would read as a fault.
- Before a click or a mount, the selection is the root: no record
  row is highlighted. A click on a record of a pane that was never
  shown sets it, and the pane shows that view when it gets focus.
- The strong band and bar of the selected record and the pale tint
  of its pane and sibling records stay.
- The 1 s pending pick (`SidebarView.swift:450`) goes: it only
  bridged koa's lag, and the click now sets the app's value at once.
  No timer moves the highlight.
- The highlight never names a record that does not exist. At each
  record update, the app validates its value against the current
  records: when the picked record leaves the record set (it
  vanished, its job ended, its topic was archived), or koa refuses
  the pick, the value falls back at that event to what the page
  shows, and with no mounted page to the pane's root (no record
  highlighted).
- Topic rows exist and are selectable as agent and job rows are.

Its proposal was that koa remembers the app's selection and that the
record's `selection` field means "selected in the client that this
status feed is for". This plan changes the store, not the
behaviour: ko has one record set for a pane, the same for every
client, so a record cannot carry one client's selection. The app
holds it:

- The app keeps, for each koa pane, the record id that its client
  shows (client state, as its ko selection is). The sidebar's
  highlight reads it (`Rows.swift:315-319` no longer reads
  `.selected`).
- Page to app: the page writes the record id of its view into its
  location (`record=`, with `replaceState`, in every view), and the
  app reads it from the webview's URL, which it observes already
  (`WebviewPaneView.swift:178`). A topic's record id comes to the
  page in the state: each topic row carries its record address, as
  each child carries its record id today. `record=` with the empty
  value is the root with all topics. The page omits `record=` when
  it shows a view that has no record (a topic whose id has no key):
  the app then highlights no record of the pane, and a click on any
  row, also the pane's own, calls the hook.
- App to page: a click sets the app's value and calls the page's
  hook `window.__koSelect(id)` in each of its webviews of the pane,
  beside `__koFind` and `__koQuoteSelection`. The hook runs the
  page's own switch. With no mounted page the app keeps the value
  and calls the hook when the document has finished loading and its
  first report differs from the value. The app can call the hook
  at any time after the load: a call before the page's first ready
  state is held (the last id wins) and runs when that state is
  applied.
- The rules of the app's value (unit 2). It lives in the pane's
  `Connection`, for each server instance and pane, as one of: the
  root, a record id, or no record (an absent `record=`). No entry
  means that the app does not know the view yet; the sidebar draws
  it as the root. Its writers are a sidebar click and a webview
  whose reported record changed. After each write, every other
  webview of the pane whose reported record differs gets the hook.
  The first report of a new document takes the stored value when
  an entry exists and its record is live, else the store takes the
  page's value, so a restored page keeps its own topic. An entry
  whose record left the pane's records is removed.
  `PendingRecordPick` goes: the click sets the value, so the
  highlight is immediate without it.
- The app sends no `select` message for a koa record. With
  `--browser` koa offers no selection on its records, because no
  app page can follow a click.

### iOS

Facts and needs from @ios are under "Today". Its needs, and the
answer of this design:

- (a) The selection on the subscription and echoed in the state:
  not given. The phone keeps its own root selection (it has the
  topic in its session for drafts and the optimistic header
  already) and projects with it; it no longer reads
  `root.selection` and no longer posts `/view`.
- (b) The home list's tap: the phone opens the pane with the
  selection in its own navigation and stops calling `selectRecord`.
- (c) Dialogs on every connection: as today.
- (d) Unread and `/seen` shared: as today.
- (e) A connection id for `/view`: not necessary; `/view` goes.
- (f) The topic records are the same for every client; only
  `selected` goes.

## Tests that must fail first

Host (`koa/koa-program-*.test.ts`, `koa/koa-status.test.ts`):

- Two root streams; one client's topic change (a prompt in topic A,
  a `/items?topic=`) sends no state to the other, and no state
  carries `view.selection`. Today a `/view` changes both.
- `deriveRecords` never writes `selected`; a topic with unread
  posts has its label whatever a client shows (replaces
  `koa-status.test.ts:49-50`).
- `POST /view` answers 404.
- A job's end and an agent's stop send `view_gone` to every stream
  of that view, and a root stream gets no reset (replaces "moves
  selected and named views to the root",
  `koa-program-job-view.test.ts:99`).
- A job feed closes when its last stream closes, and the next gets
  a new epoch, with no selection in the test (replaces :156).
- `/editor/open` with `view` of a subagent opens while another
  stream shows the root; the result carries the request's token
  (`koa-program-editor.test.ts`).
- The take-back of the only prompt of a new topic drops the topic.
- A user's `select` message changes nothing (the last unit).

Page (`koa/koa-dom.test.ts`, `koa/koa-page.test.ts`):

- A topic click makes no request and commits in one frame; a state
  from the host does not change the shown topic.
- A child's row opens a stream with `view=` and keeps the root's
  stream; the return closes only the child's stream and makes no
  request.
- A reload with `history.state`, and a document with `topic=` in
  its URL, show the saved selection with no `/view` request.
- `__koSelect` with a topic's record id, a child's and the empty id
  switches the view; the location names the shown record.
- A `__koSelect` before the page's first ready state sends no
  request then, and one `/view` request after that state (unit 2).
- An editor result with another page's token changes no draft.

App (unit tests of `SidebarFeed`; the VM tests of the webview):

- The highlight follows the app's value, not a record's `selected`.
- A click calls the hook and sends no message; with no page, the
  mount applies it.

iOS: a topic tap posts nothing and a second device's state does not
change the shown topic.

## Units

The feature lands on a branch and merges whole. Each unit leaves the
branch installable when ko, koa and the app come from it.

1. **koa: the page's hook and location.** `__koSelect`, `record=`
   in the location, the record address in each topic row of the
   state. The hook calls today's `/view`. Nothing else changes.
2. **Kido.app: the sidebar drives its own pages.** The app's value
   for each pane, the highlight, the click, the pending apply. It
   needs unit 1's koa, and it adds the page's hold of an early
   `__koSelect` (`koa/page/page.ts`, with koa's checks). @kido-app-design approves the screenshots.
3. **koa: the root's topic is client state.** Rules 2, 9, 10 and
   11: no root form of `/view`, no `view.selection`, no topic in
   `Selection`, no `selected` on topic records. The phone's branch
   needs unit 5 with it.
4. **koa: every stream names its view.** Rules 1 and 4 to 8:
   `/view`, `switchView`, `tree.select`, `tree.view`, `selected`,
   `take`, `release`, `show`, `departures`, `watchRoot` and the
   `selected` address go. docs/design-koa.md "Views", "The page",
   "The widget in a child's view" and "Status records and signals"
   change with units 3 and 4.
5. **iOS** (@ios, its branch): own root selection, no `/view`, no
   `selectRecord`. It can start after unit 3's shapes are fixed.
6. **Remove the dead protocol.** With `--browser`, koa stops
   offering a selection on its records (not in unit 4: koa's
   program fixture runs with `--browser` and expects `offered`, so
   its tests change with it). koa's inbox `select` kind, which
   unit 4 left as an ack with no effect; then, if koa was the only
   program that used it, `RecordSelection` (the record's field
   becomes `selectable: bool`, beside `closeable`), the `select` message
   rule of docs/protocol.md and `ko_client_select_record`
   (`ko_client.h`, `ffi.rs`, `exports.txt`). The second part is a
   coordinated release of ko and Kido.app.

Units 3 and 4 are koa units (docs/dev-koa.md). Unit 2 follows the
app's rules, with its visual tests in the VM. No unit adds a route
or unsafe code; unit 6 removes one exported C function.

## Decisions

The user decided these, each as this plan recommended:

1. A client's selection lives in the client alone. koa holds no
   selection and no map from a connection to one.
2. An empty topic that a client shows (the only prompt of a new
   topic was taken back) is dropped. That client shows all topics,
   with the text in the neutral composer.
3. The external editor stays open through a view switch. Its text
   goes to the draft that it was opened for.
4. Kido.app has one selection for each pane, shared by all its
   windows (also the ruling of @kido-app-design).
5. The unread label shows on the row of the topic that this Mac
   shows, until the shared read state clears it.
