# The session menu with remote hosts

Status: design, not started. Base: `origin/main` 1936b8c23.

Input: `app/design/sidebar/NOTES.md`, "The session menu with remote
hosts", and the mockup `app/design/sidebar/sessions-menu.html` (nine
states). The user approved that section for planning on 2026-12-05.
This plan gives the ownership model that the menu needs, the code
that it changes, the units and the risks. Section 8 holds the
user's decisions of 2026-12-05 on the questions of the first draft.
One item is open, for the designer: the look of a connected host in
an outage (D1).

Line numbers are those of the base commit.

## 1. What the user decided

- The title's menu lists the sessions of every place, in groups:
  Local, then each connected host under its resolved `user@host`.
- A recent host that is not connected is one row. A click connects
  it in place: the menu stays open, and the host becomes a group.
- Connect to Remote Host… is the last row of that group. Rename
  Session… and Close Session are the last rows of the menu.
- A click on a session switches this window to it and never opens a
  window. If another window already shows the session, that window
  comes to the front and this window does not change.
- A button on each session row opens the session in a new window.
  The mockup's state 3 keeps that button on a session that another
  window shows, so two windows can show one session.
- The + on a group header is New Session in that place. It is the
  only New Session control of the menu. Command-N makes a session
  where this window's session is.
- The remote icon is the stock `cloud` symbol.
- A remote session's title has two lines, the session over the
  resolved `user@host`. The host label before the tabs goes away.
- The menu is the app's own panel, not an `NSMenu`.
- Therefore a window is not one host's window, and a connection
  belongs to the app. This replaces "Each request creates a new
  native window" and "Each remote window has its own `SSH`" in
  docs/design-app.md, "Remote hosts".

## 2. The model today

One type, `WindowOwner` (`app/App/WindowOwner.swift`), is the window,
the transport and the client at once:

- **The host.** `let host: Host` (line 125) is immutable. About 60
  places in `app/App/` branch on `owner.host`.
- **The transport.** The owner has its own `SSH` (`ssh`, `drain`,
  `recovering`; `connectRemote` 736, `masterLost` 768), its own TLS
  identity load and probe (`connectTLS` 691) and its own local start
  (`connect` 667, `startServer` 618). Two windows to one SSH host
  have two masters and two forwards (`app/App/SSH.swift`: one
  `/tmp/ka-<12>` directory for each `SSH`).
- **The link state.** `private enum Link` (373): `down`, `refused`,
  `security`, `starting`, `mismatch`, `changed`, `connected(KoClient)`.
  It mixes facts of the server (mismatch, refusal, identity) with a
  fact of the window (its client).
- **The client.** One `KoClient` for each owner (`dial` 1160), with
  the owner id as the hello's name. `invalidate` (2075) advances the
  generation and closes the client, the `SSH`, the `SessionView`,
  the editor, the uploads and the prepared sheet together.
- **The sheets.** The mismatch sheet (`protocolMismatch` 876), the
  TLS identity and certificate sheets (`securityFailed` 719), the
  clipboard and upload questions (934, 983) and the close
  confirmation are sheets of the owner's window (`prepareAlert`).
  The refusal (`refused` 911) and every outage are the window's
  banner. A local restart tells the other local windows through the
  notification `localServerRestarted` (304).
- **The app.** `AppDelegate.owners` (`app/App/AppDelegate.swift:12`)
  is the only list. `WindowRoutes` (`app/App/RemoteIntent.swift`)
  maps every request (launch, reopen, URL, App Intent, palette,
  Connect to Local Host, notification click) to
  `AppDelegate.open(host)`, which makes one window for one host.
  `PathMonitor` gets each owner's connected client.
- **By host.** `Notifier` (`app/App/Notifications.swift`) groups
  the owners by `host` for attendance, the seen record and the
  notification entries. `WindowFrames` (`app/App/WindowFrame.swift`)
  keys a frame by host. `PromptDraft.Key` holds the host.
  `AppDelegate.pendingJumps` (38) is keyed by host. The palette's
  root lists each recent host "that has no open Kido window"
  (`paletteEntries`, `app/App/PaletteEntries.swift`).
- **By server instance.** `WindowOwner.reconcileFloats` (195) elects
  one owner for the floats of each server instance;
  `floatDropView` (213) accepts only an owner of the same instance
  and session.
- **The title.** `Sidebar.sessionTitle` and `Sidebar.showSessions`
  (`app/App/Sidebar.swift:132`, 146) pop up `SessionMenus.picker`
  (`app/App/SessionMenus.swift`). `WindowTabs.hostLabel`
  (`app/App/WindowTabs.swift:141`) draws the `user@host` label
  before the tabs.

Three facts of the code limit the design:

1. **A client is one selection.** The server keeps the session,
   window, pane, sizing and focus of each `/client` connection, and
   "a client selects only over its own connection" (docs/protocol.md,
   section 3). So each window keeps its own `KoClient`; two windows
   on one host cannot share a client.
2. **A client can attach without a window.** A hello with no
   viewport has `sizes_windows` false (`KoClient.connect`,
   `app/Packages/KoClientKit/Sources/KoClientKit/KoClient.swift:224`;
   `ko_hello` in `ko_client/include/ko_client.h`). Such a client
   gets the layout and the model and sizes nothing.
3. **SSH never prompts.** `SSH.options` has `BatchMode=yes` and
   `StrictHostKeyChecking=yes`. A password or host-key request is a
   terminal failure with the text "Establish host trust and unlock
   authentication in Terminal, then Reconnect" (`app/App/Child.swift`).
   So the designer's open item "where SSH's interactive prompts
   appear" covers only the mismatch sheet and the TLS identity and
   certificate sheets.

## 3. The new model

Two types replace the one.

**`Connection`: one for each `Host`, owned by the app.** A registry
in `AppDelegate` (a new file, `app/App/Connection.swift`) holds at
most one `Connection` for each host. A connection owns:

- The transport: the `SSH` with its `Drain` and its recovery loop,
  or the TLS identity and probe, or the local `KoServer.launch`. One
  master and one forward serve every window of an SSH host.
- The endpoint that a client dials, and the resolved identity
  (`user@host`, or the TLS server's name).
- The state of the server as the transport sees it. It is one enum
  with the cases that `Link` has today without the client:
  connecting, up (with the endpoint), down (with a `RemoteFailure`
  or a text, and whether a recovery runs), mismatch, refused,
  security, changed. Its texts stay where they are
  (`RemoteFailure.banner`, `mismatchAlert`, `securityAlert`).
- Its own `KoClient`, the **directory client**: a hello with no
  viewport, never focused, which sends no selection, no size, no
  seen record and no edit. Its model is the one source of the
  host's session list for every menu. It also answers the
  transport's events once for the host: `KO_ERR_NO_SERVER` starts
  the server (local or `SSH.ensure`), `KO_ERR_SILENT` stops the
  master, a mismatch, a refusal and a TLS failure set the state.
- The permissions "for this connection" (`clipboardPermission`,
  `uploadPermission`). They clear when the connection dials again,
  as `invalidate` clears them today.
- Its registration with `PathMonitor`.
- From unit 6, the notification entries of the host.

The Local connection exists from launch. Any other connection
exists from its first connect until Disconnect or quit (D1, D12).

A connection has no window, no view and no sheet. It reports a
state change to the app, which tells the windows that show it and
the open menu.

**`WindowOwner`: a window that shows one session of one
connection.** It keeps the window, the sidebar, the banner, the
notices and everything of one attachment: its own `KoClient`
(dialled at the connection's endpoint), the `LayoutEditor`, the
received model, the `SessionView`, the navigation phase, the
history, the reorder state and the uploads. `host` becomes the host
of its current connection and can change. A switch to a session of
another place is: `invalidate` the attachment (as today, without the
transport), take the other connection, dial, and select the session
after the first model, where `receive` selects the first session
today (`selectedFirst`). The banner hides only when the model has
the session (`ready`), so no other session shows in between.

The window's banner comes from the connection's state and the
window's own welcome. Reconnect, Start and Restart Server act on the
connection, so every window of the host follows.

The C ABI, the protocol and the server do not change. `ko_client`
stays as it is; the iOS client is not affected.

### 3.1 Each dispatch site

| Site | Today | Change |
| --- | --- | --- |
| `WindowOwner.host` (125) | immutable | the current connection's host; every `host ==` reads it |
| `Link` (373) | server state and client | server state moves to `Connection`; the owner keeps "no client" or its client |
| `connect`, `connectTLS`, `connectRemote`, `masterLost`, `startServer`, `restartServer` | owner | move to `Connection` |
| `handle(.failed)` (1287) | owner starts the server, stops the master | owner shows its banner; the connection's client acts |
| `protocolMismatch`, `securityFailed`, `refused` | owner sets `link`, opens a sheet | connection sets its state; the sheet's window follows D2 |
| `localServerRestarted` (304) | notification between local owners | deleted: one connection restarts and its windows dial again |
| `invalidate` (2075) | closes client and transport | closes the attachment only |
| `windowWillClose` (2119) | ends the transport | the connection stays (D1) |
| `AppDelegate.open` (168), `WindowRoutes` | one window for each request | connect the host, bring its most recently key window to the front, else open a window (D5) |
| `AppDelegate.route` (206), `pendingJumps` | owner of the target's host, else a new window | the windows that show the host, else a new window (D5) |
| `AppDelegate.newSession` (483) | key owner, else a Local owner | unchanged for Command-N; the header's + names its connection |
| `paletteEntries` | recent hosts with no window | recent hosts that are not connected |
| `PaletteEntry.panes` | the anchor's panes | the anchor's place only; a row of a session that another window shows acts in that window (D4) |
| `Notifier.update`, `seen`, `forget` | owners by `host`; entries of each window | attendance and the seen record stay by window; the entries move to the connection (D7, unit 6) |
| `WindowFrames.key` | by host | one key for the app; `place` cascades from any open window (D8) |
| `PromptDraft.Key`, `prunePromptDrafts`, `onClose` | drafts of `owner.host` drop at the window's close | drafts drop when the connection ends |
| `reconcileFloats` (195) | owners of one instance | unchanged rule; a window that leaves a place leaves the election, and floats with no window on their place close (D6) |
| `NavigationHistory` in the owner | one history, cleared by a fresh welcome | one history for each host that the window showed; a fresh welcome clears that host's (D9) |
| `Sidebar.sessionTitle`, `showSessions` | `NSMenu` pop-up | the title view with one or two lines; opens the panel |
| `SessionMenus.picker`, `updatePicker` | the menu | deleted; the Session menu of the menu bar stays, with the sessions of the window's place (D10) |
| `WindowTabs.hostLabel` (141, 170, 185, 189, 331) | label before the tabs | deleted with its width, tooltip and drawing |
| `SessionModel.Session.windowCount` | the picker's count | deleted with the picker |
| `window.title` in `present` (1556) and `invalidate` | `user@host / session — window` | unchanged text, from the current connection |
| `RTTDriver`, `Stress` | first owner of a host | the same, through the registry |

### 3.2 The menu panel

- One `SessionMenuPanel`, owned by `AppDelegate` as the palette's
  panel is: a borderless `NSPanel` anchored under the title of the
  window that opened it. It closes by the palette's rules (Escape,
  a click outside, another window becoming key, the app's
  deactivation) and after a session click, not after a host click.
- Its rows are a pure function of: the connections with their
  states and directory models, the recent hosts
  (`WindowRoutes.recent`), the session that each live window shows,
  and the anchor window. It has unit tests without AppKit. The row
  is a discriminated union: group header, session, host (idle,
  connecting, failed with its text), Connect to Remote Host…,
  separator, command.
- A session row's check is the anchor's session. Its window mark is
  set when another live owner shows that session of that host and
  server instance.
- The measures, the keys and the colours are those of the NOTES
  section; this plan does not repeat them.

## 4. The units

The units go to `main` in this order, each when its checks pass.
Each is whole by itself: after each, an install of `main` works.

Every unit is an app unit: the manager follows AGENTS.md, "One
manager for each unit of work", records the visual snapshots once
at the end, and updates docs/design-app.md in the same unit.

**Unit 1. A connection for each host; no change of behaviour but
one.** Extract `Connection` and the registry from `WindowOwner`
(section 3, without the directory client). A window still has one
immutable host, and each request still opens a window. A connection
lives while a window uses it and ends with the last one, so the
lifetime is today's. The one visible change: two windows to one SSH
host share one master and forward, and a local restart needs no
notification. Tests: `RemoteTests` (both), `WindowOwnerTests`,
`FileMenuTests`, the hosted `NotificationTests`; a new test that
two owners of one SSH host start one master, and that the close of
one leaves the other connected. Docs: "One ko client", "Remote
hosts" (the `SSH` paragraph, "Outage", the ownership paragraph).

**Unit 2. The panel and the title, for the window's own place.**
Replace the `NSMenu` with the panel. It has one group (Local, or
the host's `user@host` with the cloud), the + on its header, the
session rows with the check, the window mark and Open in New
Window, then Rename Session… and Close Session. A session click
follows the user's rule inside the host: it switches this window,
or brings the most recently key window that shows the session to
the front (D5). Open in New Window makes a window on the same
connection and selects the session. The remote title has two lines
and the host label before the tabs goes away. Mockup states 2, 3,
7, 8 and 9, and state 1 without its other groups. Delete
`SessionMenus.picker`, `WindowTabs.hostLabel` and
`Session.windowCount`. Docs: "Sidebar" (the toolbar paragraph),
NOTES ("One session at a time", the menu).

**Unit 3. A window shows any connected place.** Add the directory
client and make the owner's host mutable. The menu lists a group
for each connection; a session click on another place switches the
window there. The Local connection starts at launch, with the
local server when none runs (D12), so the Local group is in every
menu. The unit applies D6 (floats), D8 (one window frame), D9 (a
history for each host), D10 (the Session menu) and D13 (the last
session), and moves the prompt drafts to the connection. A remote
connection still ends with its last window, so a remote place that
no window shows becomes a recent-host row again. Mockup state 1 in
full and state 8 with two groups. Docs: "One ko client", "Remote
hosts", "Window frame", "Float windows", "Navigation history",
"Notifications".

**Unit 4. Hosts connect in the menu and stay connected.** The
recent-host rows connect in place (spinner, group, failure text,
retry), and Connect to Remote Host… is the group's last row. A
connection stays until Disconnect or quit (D1); Disconnect, in the
connected header's context menu, closes the host's windows. The
sheets of a connection that no window shows follow D2, and a
window's banner D3. The look of a connected host in an outage
waits for @kido-app-design (D1); the unit starts when that state is
in the mockup. Mockup states 4, 5 and 6. Docs: "Remote hosts",
"Version mismatch", "Refusal", "TLS servers".

**Unit 5. The entry points.** The URL, the App Intent, the
palette's Connect mode and recent-host rows, Connect to Local Host,
the Dock menu and the notification click with no window on the
host route by D5; the palette's pane rows by D4. `WindowRoutes`
keeps the launch gate and the recent list and loses the rule "one
window for each request". Docs: the entry-point paragraphs of
"Remote hosts", "Command palette", "Notifications" (Click).

**Unit 6. Notifications of a connection** (D7). The notification
entries move from the window to the connection, fed by the
directory client, so a connected host with no window notifies and
two windows do not repeat one notification. Attendance and the
seen record stay with the windows that show the host. A click
with no window on the host opens one (D5). Docs: "Notifications".

When the last unit is on `main`, the design is in
docs/design-app.md, the NOTES section says "shipped", and this plan
is deleted.

## 5. Tests that must exist

- A pure test of the menu's rows for each mockup state, and a
  visual snapshot of each state, light and dark.
- Two windows on one SSH host: one master; the outage of the master
  shows the banner in both and one recovery loop runs.
- A window that goes from Local to a remote session and back: the
  old client is closed (the server lists one client fewer), the new
  one selects the named session, and no pane view of the old host
  stays.
- The history of each host: after Local, a remote host and Local
  again, Back goes to the earlier Local pane and never to the
  remote one; a fresh welcome of one host clears only its history.
- The click on a session that another window shows moves no
  client's selection (the server's `selected` count does not grow),
  and with two such windows the most recently key one is in front.
- A mismatch of a connection with two windows: one sheet, and
  Reconnect dials for both.
- Disconnect closes each window of the host and no other, and the
  host is a recent-host row again.
- The hosted routing tests (`FileMenuTests`) for each entry point
  of D5, cold and warm. A cold URL launch opens no Local window
  and still has the Local connection.
- Unit 6: a host with no window posts for a waiting pane, and two
  windows of one host post once.

## 6. Risks

- **The size of unit 1.** `WindowOwner` has 2200 lines, and the
  generation check (`accepts`) guards every late callback. The
  split gives two generations: the connection's and the
  attachment's. A callback that checks the wrong one is a bug that
  shows only in an outage. Unit 1 changes no behaviour so that the
  existing outage tests find it.
- **One master for many windows.** Today a silent link of one
  window stops only that window's master. With one master, one
  wrong `KO_ERR_SILENT` cuts every window of the host. Only the
  directory client's report stops the master.
- **One more client for each connected host.** The directory
  client is a `/client` link (over HTTP/3, one more QUIC
  connection) and one more sign request at each TLS handshake. It
  appears in the server's client list and log under its own name.
  It never has focus and never sizes, so it changes no pane's size
  or focus (docs/protocol.md, section 3).
- **Two models of one layout.** A window's client and the
  directory client both hold the host's layout. The rule: a window
  reads its own client for everything that it shows; only the menu
  and, from unit 6, the notifications read the directory client. A
  session that the menu lists can be gone when the click arrives;
  the switch then fails with a notice and the window stays.
- **The cost of a switch between places.** A switch closes every
  view and surface of the old place and restores the new ones over
  a new client. Over SSH that is the time of an attach today. If
  it is too slow, a later unit keeps the last attachment of a
  window alive; this plan does not.
- **Connections that stay.** Each host that was connected once
  keeps a master, a forward and a client until Disconnect or quit,
  and its recovery loop has no deadline. Until the designer's
  outage state exists, such a host has no place to show its state.
- **A history for each host.** An entry is valid only for one
  server instance. The history of a host that the window does not
  show gets no model updates, so it is pruned when the window
  shows the host again, and dropped if the instance changed or the
  host was disconnected.
- **The notification baseline.** With the entries on the
  connection, the baseline is the directory client's first complete
  model, not a window's. A window that attaches later must not
  post again what the connection already acknowledged, and the
  seen record still comes from the windows' clients.
- **A sheet with no window.** The mismatch and identity sheets
  carry the only way to act (Restart Server, Pair Again). D2 shows
  them late; the connection must keep the state until a window
  asks.
- **Local at launch.** A cold launch from a URL or a Shortcut now
  starts a local ko server, which is a launchd job and outlives
  the app. A local mismatch at such a launch has no window; D2
  applies.
- **Tests.** About 17 test files read `owner.host` or `owners`.
  The 15-minute time box for test updates (AGENTS.md) applies to
  each unit; unit 1 is the one at risk.

## 7. Not in this plan

- No interactive SSH prompt. `BatchMode=yes` stays.
- No restore of remote connections at launch: "There is no remote
  restore" stays.
- No change of `ko_client`, the protocol, ko or the iOS client.
- No activity mark for a session in the menu or on the title.

## 8. Decisions

The user decided these on 2026-12-05.

**D1. A connection stays while the app runs.** Disconnect is in the
connected host's header context menu. It ends the connection and
closes every window that shows the host; the host becomes a
recent-host row. **Open, for @kido-app-design, not the user:** the
look of a connected host in an outage. The mockup has no such
state. This plan's proposal: the group stays with its last sessions
in the secondary colour and a spinner in the header's button
column; a click on a session still switches, and the window shows
the banner.

**D2. The sheets of a host that no window shows.** The mismatch
sheet and the TLS identity and certificate sheets open on a window,
never app-modal. A connect that the menu started closes the menu
and opens the sheet on the menu's window; the row keeps the short
reason in red. A connection that fails later with no window keeps
its state, shows the reason on its row or group, and opens the
sheet on the window that next clicks it.

**D3. A window whose host fails** shows today's banner with
Reconnect. The banner is the same in every window of the host, and
Reconnect acts for all of them. The title's menu still works, so
the user can go to another place. The identity sheet's Close closes
its window; the other windows of the host keep the banner.

**D4. The palette follows switch-or-focus.** A pane row of a session
that another window shows brings that window to the front and
selects the pane there. Back and Forward, Next and Previous
Session, the sidebar and a notification jump move their own window,
as today. The palette lists the panes of the anchor's place only.

**D5. An outside request never changes what an open window
shows.** One rule for the URL, the App Intent, the Connect mode,
the palette's recent-host row and Connect to Local Host: connect
the host; if a window shows a session of it, bring the most
recently key one to the front; else open a new window on its first
session. Connect to Local Host stays in the File menu, the Dock
menu and the palette with this rule. A notification click with no
window on its host opens a new window, as today. When several
windows show the session of a menu click, the most recently key
one comes to the front.

**D6. Floats close when no window shows their place,** as at a
window close today. They come back when a window shows the place
again.

**D7. A connected host with no window posts notifications.** The
entries belong to the connection (unit 6).

**D8. One window frame for the app.** `WindowFrames` has one key; a
new window cascades from any open window.

**D9. A history for each host in each window.** A window keeps a
separate Back and Forward history for each host that it showed. A
switch to another host keeps the old host's history, and a switch
back restores it. Back and Forward never cross hosts.

**D10. The Session menu of the menu bar** lists the sessions of
the key window's place only. Next and Previous Session stay in that
place and do not skip a session that another window shows.

**D11. Forget and Clear Recent Hosts** stay in the palette's
Connect mode only. The menu's host row has no context menu; the
connected header has only Disconnect.

**D12. The app connects Local at launch,** and starts the local
server when none runs, as the first Local window does today. The
launch gate still decides only whether a Local window opens.

**D13. When the last session of a place ends,** each window that
shows the place closes, as today. A window does not move to
another place by itself.
