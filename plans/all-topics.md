# All topics

## Scope and authority

Base: `86da42bc3`. Line references below refer to that base.
The last section of `app/design/topics/NOTES.md:517` is authoritative;
`app/design/topics/all.html` supplies the five visual states, in both
themes. Earlier proposals in the notes do not override the current
product. The copied design files land with this feature.

The root gets an all-topics selection, not another agent view or feed.
It shows live topics, consecutive groups, one copy of session-wide
rows, a reply field after each group, and a neutral bottom composer.
The new-message line returns on both root selections. Subagent and job
views keep their current behaviour. No new dependency is required.

All units land on `all-topics`, not individually on `main`. Merge the
whole feature only after the closing demo is approved. No feature flag,
old-state adapter, or second transcript engine is part of this design.

## Decisions and design clarifications

The user accepted these rules, as reported by the top-level session:

- The unread line stays during reading and clears on a send or the
  next visit.
- One draft per topic; its newest group shows it.
- Control-Tab includes all topics as its first stop.

The user rejected waiting for another topic's turn. Every message goes
at once through the existing submission path: Return steers while the
session works and prompts while idle; the explicit follow-up key keeps
its existing mode. pi remains the only queue owner. Queued rows stay in
the bottom dock, with their topic, never under a group. No topic gate,
working-topic state, or new delivery policy is required.

The designer corrected the mockup: every group's field says “Steer”
while the session works, and “Reply” while idle. The top-level session
must name this correction to the user at the demo. This follows
`docs/design-koa.md:1558`, `koa/koa.ts:539` and
`koa/koa-view.ts:269`; it does not change delivery.

The segment placement below is the designer's clarification, not a
separate user decision. It assigns work once to the message that ends
the segment, or to the starting message while the segment is open.
The steps stand inside that group's title, directly before the post,
not as a separate run before its title. The top-level session authorised
following this designer rule where its “before the group” wording differs.
Neither delivery nor shared-work placement blocks a unit.

The user selected all topics as the unsaved root default: both a new
session and a session without saved selection or `topic=` open there.
This replaces the newest-topic default. The first-row count covers live
topics, not the unread archive.

## Selection, addressing, and owners

Replace the fake fresh topic as a *selection*. Use a discriminated
`RootSelection = { type: 'all' } | { type: 'topic'; topic: TopicId }`
in `koa/records.ts`, with its parser/codec at the page and history edges.
Do not put an `all` string into a `TopicId`. The UI library has its own
selection boundary with a string id, not an import from koa.

`koa/page/topics.ts:5` remains the selection/alias owner. Change
`shown()`, `show(selection)`, `state(..., savedSelection)` and `memory()`
to this type. All stays all through a send, merge, move, or archive.
A selected merged topic resolves to its target; a dropped one goes to
all. Keep alias resolution for actual topic ids separate from selection
resolution. Drafts that lose a topic go to the new-topic draft.
Delete `newId`, `notice`, `since`, `sinceMemory`, the notice threshold
map, and the fresh-id rotation on navigation. Mint an actual new topic
id only when a new-topic prompt or `!` command is submitted.

The fold does not need a new entry: `koa/koa-topics.ts:70,132,186`
continues to own names, colours, archives, merges and message ownership.
`koa/koa-view.ts:81,232,396` keeps topic creation, naming and bash
ownership. A selection is never stored in pi's session entries.

Dispatch inventory (extend unless explicitly replaced):

- `koa/page/page.ts:31-36`: replace `activeTopic`, `freshTopic`, implicit
  `topicBody`, and string draft-key defaults with explicit selection and
  send-target dispatch. `bashHere` includes every live topic on all.
- `koa/page/page.ts:66-82,176,2506`: replace `PageMemory.topics` and
  `since`; validate the new selection and draft-key codecs. Save the
  outgoing selection under the transition cover, not the incoming one.
- `koa/page/page.ts:1825-1905`: URL writes/restore use `topic=all` or
  `topic=<id>`; parse the token before `parseTopicId`. Preserve session
  matching, memory-over-query precedence, anchors, and following intent.
  No old fresh-topic restore path. Ko/Kido store this URL opaquely.
- `koa/page/page.ts:191-208,1110-1182`: replace single-topic selection
  dispatch with the projection below; retain one item map and epoch.
- `koa/page/page.ts:1836`: `topicChanged` becomes selection change;
  use the same atomic cover, history fill and scroll placement.
- `koa/page/page.ts:1964-2022`, `koa/page/topics.tsx:9-56`: pass typed
  selection, per-topic unread and callbacks; remove minted `newId`.
  TopicsList derives all's count from non-archived input rows' unread.
  Group-title clicks use the same selection-change path.
- `webview/ui/topics-list.tsx:5,35-66`: replace the special new row with
  all topics; use a neutral selected band and a count, not topic mark
  precedence. No rename, archive, merge or drag target on this row.
  Narrow all shows “All topics”, neutral bar and aggregate count. Hide
  its title in the empty-session state. No wide pinned all title.
- `webview/ui/topic-row.ts`, `koa/page/topics.tsx:13,55`: preserve held
  order during pointer, rename, drag, popup and keyboard walks.
- `koa/page/page.ts:1990-1992`, `koa/page/page.css:53`,
  `koa/page/dock.css:16`: delete `empty-topic` and centred-dock rules.
  All's dock is neutral; its transcript has no inherited topic tint.
  Set each user band's `data-topic-colour` from its own topic.
- `koa/page/page.ts:2275-2299,2420-2476,2563-2583`: replace the single
  editor/implicit topic assumption; see unit 3 below. Control-Tab walks
  all, then live topics in the held widget order, never archived topics.
- `koa/page/page.ts:1618-1666,1915,2411`: queue take-back, stop, external
  editor answers and editor opening must carry the editor's target,
  not read whichever topic happens to be selected when an answer comes.
- `koa/page/page.ts:966,1600`, `koa/page/working.ts`: retain one working
  node and one dialog owner. On all, the dots belong to the open segment's
  group, or its session-wide work when it has no topic. Every reply field
  uses session-wide working state for Steer. Keep dialogs in the dock.

## One projection, with group boundaries

Extend `koa/runs.ts:22-68`, not the transcript producer, with
`projectRows(rows, selection, topics, filing)` returning one ordered
projection and group metadata. A useful shape is:

```ts
type Group = { topic: TopicId; first: number; last: number };
type Projection = { rows: WireItem[]; groups: Group[] };
```

Keep `fileSegments` as the one segment-filing rule. Single-topic mode
still uses `selectTopicRows` and `shownInTopic`. All mode walks the
canonical feed order once, not the concatenation of topic projections:

- Include each message of a live topic once. Exclude archived topics.
- Designer's rule: closed work goes with the topic of the message that
  ends its segment. With several closing posts, the first post owns the
  steps; a later post to another topic starts its own group without them.
  Open work goes with the topic of the message that started the segment,
  with dots only there. If neither edge has a topic, work is session-wide.
  Work assigned to an archived topic is absent, not reassigned to the
  next live post. Filtering happens after segment ownership is resolved.
- Extend `fileSegments` to return a segment record with its start and
  closing message edges as well as the existing topic filing. Both
  projections consume that record: single-topic mode keeps its current
  multi-topic filing; all uses the first closing topic, else the start.
  Do not compute a second, incompatible segment partition on the page.
- Explicit session-wide notices, outcomes and summaries always stand
  once between groups, even if a single-topic run would absorb them.
- Consecutive displayed topic rows have one group. Shared rows break
  groups; hidden archived rows do not make a visible empty group.
- Hide a successful `post_message` tool step when its visible post is
  already shown, as `shownInTopic` does; keep errors and posts whose
  destination is not shown. Never hide an unrelated tool block.
- Metadata (`retopic`, annotations) still applies to the item store,
  but makes no group, reply field, counted message or visible boundary.

“Time order” uses the transcript's chronological feed sequence, not
widget activity order; use seq as the stable order/cursor, never sort
again on a streaming timestamp. `koa/koa-transcript.ts:500-522` rebuilds
the chronological stream. Test live and rebuilt interleaved posts,
including equal timestamps. If they differ, fix that producer ordering,
not a page-only sort that breaks history cursors and run adjacency.

Extend `RunContext` (`koa/runs.ts:63`) with an explicit boundary query,
used by `ownersAt` and `invalidateRuns`. All's group edges and standalone
session-wide rows stop runs. Single-topic adjacency still joins across
hidden topics. A boundary is presentation, not a new `WireItem` kind.

`koa/page/page.ts:111,206,660,1002,1217-1460` consumes this projection
for run ownership, rendering and windowing. Titles, reply fields and the
unread line are decorations of the first/last item of a group. Keep
numeric seqs for items; do not manufacture negative seqs for UI rows.
Extend `RowId` in `koa/page/extent.ts:4` with decoration variants naming
the owning seq and role (`topic-title`, `reply`, `unread`). Extend
`rowKey`, `sameRow`, `unitRows`, lookup and measurement exhaustively.
Their measured height belongs to that item's extent; estimates include
it before mount. Prefix/title height must not count as message visibility.
A group is not one giant windowing unit: mount its ends independently.
Only runs and the focused reply field pin rows. Disposal saves the draft
and selection before destroying its editor.

`koa/page/find.ts` and `koa/page/page.ts:2061` search the same projected
messages and steps. Copy includes each message once; UI labels, drafts
and queued rows are not transcript text. A retopic/merge/archive
recomputes group boundaries and invalidates affected extents, run owners
and find, while preserving message ids and the reader's anchor.

## History and transport

Extend the existing `/items` query, not the SSE record union:
`topic=all` explicitly asks for root all-topics history; a topic id still
asks for that topic. Subagents continue without the parameter and reject
it when supplied. Bad strings remain errors.

`koa/koa-transcript.ts:224-251,601-603` parses the scope once and adds
an all case that uses the shared projection to count the last hundred
visible messages, includes whole runs and the segment edges needed to
reproduce filing, and advances `from` over raw records it scanned.
Do not stop after a hundred archived messages and report exhaustion.
The initial reset and live feed stay unfiltered. `more` means more
eligible history for that selection. Replies to `/items` retain their
current shape; boundary metadata is derived on the page.

`koa/page/transcript-history.ts:9-59` replaces optional-topic keys with
explicit history-scope keys (agent/all/topic). Keep independent coverage
for all and each topic; a sparse topic fetch cannot advance all's cursor.
Keep reset cancellation, epoch checks, buffered retopic/patch application,
anchor loading and the fill-until-viewport-is-full loop. Archive, restore,
merge and move reopen affected all coverage as well as topic coverage.
Do not infer coverage from the lowest row in the common item map.

No new feed item, block, patch, or View discriminator is needed for
all topics, groups, reply fields, or unread. Seen is page-local; there is
no new server acknowledgement route. No new ko route is needed.
The session-wide working field remains unchanged. Group placement is
presentation derived from segment edges, not a new root activity field.

Consumer audit: `kodiff/kodiff.ts:68` has its own event stream and no
Koa PageRecord/WireItem consumer in this base; no feed decoder change.
It does consume shared UI styles, so the library checks include it.
The iOS consumer is on local branch `ios-native`, not in this checkout:
`ios/App/Koa/KoaRecords.swift:7,245-307,365-441` strictly rejects unknown
record/enum discriminators; `KoaConnection.swift:191` names agent feeds.
Do not emit group/unread records to it. Its missing existing topic and
retopic support is already documented in `docs/design-koa.md:1885`;
do not call that compatible or repair it silently in this unit. This
feature adds no wire activity state or discriminator for iOS to decode.

## Shared unread state and scroll

`koa/page/scroll.ts:7,30,107-167,181-215,315-328` is the one owner.
Separate the selection scope of positions from the identity of a message:
positions/room belong to agent + session + selection; seen belongs to
agent + session + epoch + seq. Extend Scope with the selection case,
including a distinct non-root case, rather than treating missing topic
as both all and a child view.

Replace per-row read status with one message candidate:
`{ status: 'read' | 'unread' | 'own'; topic?: TopicId; rows: RowGeometry[] }`.
Geometry may stay per text block; the flag does not. A message is seen
when its complete displayed message extent is visible and the page is
focused, or under the existing focused-follow/send acknowledgement rules.
Count a candidate once, never once per block/group. A read message cannot
become unread merely because a different projection exposes a new row.
Use `countedMessage` for eligibility, retaining the current own-user rule;
the widget's reply totals use unread assistant candidates of live topics.

`koa/page/page.ts:670-678,2006-2014` supplies actual projection visibility
and derives both counts from this ledger, including messages not mounted.
Reading all acknowledges only what it shows, never an archived message.
Reading a topic changes the same flags and immediately changes all's count.
A send acknowledges its relevant shown candidates, not every topic's unseen
replies; pending sends retain the explicit destination even on all.

Extend saved memory with one serialized ledger per feed epoch, not one
copy per selection. Keep the receipt cursor and known read/own flags
there; do not reconstruct conflicting flags from per-topic `Saved.last`.
Same-epoch reset/reconnect retains the ledger; a new epoch clears it.
Agent/session switches retain the existing clear rules. Persist through
pagehide/reload consistently with saved selection and scroll intent.

Add a visit-local unread divider target in scroll state, independent of
live counts. Under the accepted lifetime rule, choose the first unread displayed message
at entry (or first new unread arrival if none), hold it while reading,
clear it on a send, and choose again on the next visit. If its message is
removed/archived, resolve to the next eligible unread message or hide it.
When it starts a group, render before the title, not between title and
message. Its height participates in the same-frame anchor correction.
Unread landing targets that decoration at the lead; no-unread landing
restores that selection's saved anchor or end. Do not add a scroll write
outside `applyScroll`. A bottom-composer send landing keeps the selection
and uses the submission's destination and boundary, not
`scope.topic === send.topic`. Designer rule: an inline reply does not
start a sent-turn landing or scroll to its new message. Add a typed send
origin (`composer` or `reply`) to submit state so own-message tracking and
acknowledgement remain shared without forcing both origins to land.

## Multiple editors and submission

Keep `koa/page/composer.ts:26` as the editor owner. Give it a presentation
case, full or inline, and `destroy()`; inline is one visual line with
horizontal overflow, no foot, Reply/Steer placeholder and topic bar.
Keep document text unchanged, including a multiline draft or paste;
Return sends except during IME/completion. Do not make a second prompt
parser. Reuse Band's tone (`webview/ui/band.css:8-17`) and add the inline
rest/focus form to the library, with its own catalogue states.

Replace implicit draft-key defaults with
`DraftTarget = { type: 'new' } | { type: 'topic'; topic: TopicId } |
{ type: 'agent'; view: string }`. Store text, attachments and editor
selection with that target. The all bottom editor always uses new;
a topic screen and its inline replies use the same topic draft.
Keep one mounted editor per group as needed, but one draft per topic.
Designer clarification of the accepted draft rule: the focused field
shows the topic's one draft, even in an older group. A click leaves focus
and scroll there, with the caret at the draft's end. On blur, the draft
shows in the newest group; the other fields show Reply/Steer. Keyboard
entry to a reply field targets the newest group. Never make two writable
copies. After an inline send, empty that field and keep its focus; do not
scroll to the new message. These focus rules are the designer's.

Refactor `send` (`koa/page/page.ts:2420`) to
`send(target, editor, mode)` and capture session, view, draft revision,
attachments, destination topic and scroll generation before await.
For new, mint an id per accepted submission; all remains selected.
Clear only the submitted draft revision, never text typed during flight.
A failure restores to the original target through current aliases;
a merge defers draft movement while that target has a pending send.
Keep per-target submission locks; sending A must not disable B or new.
`/` commands from new do not create a topic; their rows are session-wide.
`!` from new creates one using the existing host command path.

Generalize input ownership in `page.ts:247,2484-2489,2563-2605`:
keys, paste, completion, history, quote insertion, attachments, Ctrl-G,
Escape and focus restoration go to the active editor's target. Pin that
row during selection/IME and streaming regrouping; do not steal focus on
a patch. Keep the focused inline field at its group when a send creates
or extends the last group; new group placement must not move that field. Widget actions focus the destination's bottom editor. All's
bottom remains the normal Tab stop; inline fields are pointer-focusable
and do not add every group to Tab traversal. The accepted Control-Tab
rule works from either editor and preserves the topic draft.

Keep the existing queue row in `koa/page/dock.tsx:29`. All's dock shows
pi's queued prompts with their topic; a topic screen keeps its current
queue filter. Extend the dock row model with topic identity/name and pass
that destination to take-back rather than the selected view's topic.
A queued new topic has a widget row but no transcript group until its
first feed message arrives. Do not create a provisional transcript item.
Take-back verifies kind, index, text and destination as today; late answers
cannot edit a different draft. Keep the existing session-wide stop rule.

## Units, first failures, and completion

1. **Library unit (`webview/ui/` only).** Add `.ko-unread`, group-title
   and inline-reply presentation; extend TopicsList's first-row model
   as a typed case so the current caller remains installable. Update
   catalogue and component tests. Keep that temporary old case only
   until unit 3 replaces all callers; it is not a compatibility API.
2. **Projection/unread unit (`koa/` only).** Implement projection and
   history-scope types, grouping, run boundaries, shared ledger and divider.
   Current topic rendering calls the topic projection case; all is tested
   through the model/history API. Keep fresh-selection lifecycle in place
   until unit 3 replaces its callers atomically. Show the divider on topic
   screens now. Apply the designer's segment rule and accepted divider life.
3. **Page/composer unit (`koa/` only).** Wire all as the first selection,
   decorations, editors, sends, queue placement, focus, URL and restore.
   Remove fresh-topic logic and centred CSS. Use the existing delivery
   modes for every editor, with no topic-based gate or queue. Apply the
   accepted draft and Control-Tab rules.
4. **Library cleanup and closing integration.** Remove unit 1's old
   first-row case and update all library callers. Manager updates design
   docs to the agreed semantics, includes the copied mockup, and removes
   this plan when done. Finish the closing demo and record once after
   approval. Each preceding unit remains buildable on the branch.

First write and observe these failures before changing their mechanisms:

- `koa/koa-page.test.ts`: A/B/A produces three groups; a session notice
  is once between groups; work is once with its first closing post, or
  starting message while open; archives vanish. Multiple closing posts
  do not duplicate steps. Group edges stop runs. Live/rebuild agree.
- `koa/koa-transcript.test.ts`: `topic=all` is currently refused. Add
  paging across archived-only spans, run/segment edges, restore and merge;
  assert the returned cursor, contents and exhaustion, not just status.
- `koa/koa-scroll.test.ts`: reading all then a topic must not re-unread a
  message; reading a topic reduces all's count; two text blocks count
  once; hidden archives stay unread. Test both snapshot/state orders,
  same/new epoch, late own sends, held divider and decorated landings.
- `koa/koa-dom.test.ts`: two all sends make distinct topics without
  navigation; an inline send uses its topic and leaves all selected;
  failures, merges and queue take-back restore the right draft. Assert
  focus and text after a new group arrives during IME. Click an older
  field, edit, blur and send: assert one draft, no focus jump and no
  sent-turn landing for inline replies. Check history.state,
  `topic=all`, Control-Tab, Ctrl-G, commands, copy/find and child views.
- `koa/koa-program-topics.test.ts`, `koa/koa-pi-topics.test.ts`: force
  cross-topic input during work, and between queue update/message_start/
  settlement. Assert that Return still steers immediately and explicit
  follow-up keeps its mode; no topic gate. Observe actual model deliveries.
  DOM tests check queued rows in the dock, with their topic, not in groups.
- `webview/ui/topics-list.test.tsx`, `components.test.tsx`: aggregate
  first-row count, neutral selection, narrow label and held ordering.
- Raw multi-topic replay plus `koa/visual/cases.ts` and `driver.ts`:
  all five mockup states in light/dark, focused/rest reply, middle-group
  divider, long windowed history, and resize with a focused field.

Use `docs/dev-koa.md` for koa unit gates and final checks; use the library
Makefile for unit 1/4. Run named new/changed tests first, then each unit's
final verification once after review and docs edits. No snapshot recording
in intermediate units: list expected differences, but treat geometry or
unrelated differences as faults. The manager inspects every mockup state
and gets designer approval before the demo. Final recording covers the
feature once; no repeated whole-suite runs. Existing-test update work has
the repository's 15-minute limit. Plan-only check: `scripts/lint.sh docs`.

## Unit 5: topic records in the native sidebar

Run after unit 3, before unit 4's closing integration. It also depends on
`reccolor-mgr`'s record-colour unit landing on main and being merged into
all-topics first. This is a coordinated Koa/ko/client unit, not a koa-only
unit. Design: `~/Workspace/kido-design/app/design/sidebar/topic-rows.html`
form 1 (one line, a count), with the designer's rules: the shown topic has
the strong selection band, the pane row and other records the pale one; on
all topics the pane row has the strong band and no topic is marked; the
folded pane row shows no total. Publish each active, non-archived topic,
in creation order, subject to capacity: idle, no msg (one line), with its
topic colour index as its `colour`, and its unread count as the record
`label` (Koa formats it: the number, `99+` above 99). The label is absent
when the count is zero and on the topic the page shows. No running mark. Use the route-only
`RecordColour` (u8, 0..=5) supplied on StatusRecord and ProgramRecord by
that dependency; do not introduce a second colour type or OSC encoding. Publish its topic record
with its name (or `New topic`), selectable but
not promptable or closeable. No all-topics record: the pane row is all.
Only the shown topic is selected; all other topic records are offered.
When showing all or a child, no topic record is selected.

`koa/koa-status.ts:10-54` owns status ids and the whole replacement. Extend
its entry union with topic, and factor the child-topic derivation from
`koa/koa.ts:312` into this owner: use the top child's topic, resolve merges,
and use a root job's own topic, as the widget does. Keep the agent tree
inside each topic. Designer rule: display topics oldest-created first,
not in widget activity order. Encode `topic/<8-hex-creation-index>-<key>`;
derive the index from the topic fold's insertion order, including dropped
and merged entries, so archive/restore never renumbers it. Keep the actual
topic id in the address, so an old session's click cannot hit a new topic.
Child ids append `/a/<session-key>` for each agent and `/j/<job-id>` for
a job. A session key is the full 128-bit id as 22 base64url characters,
never a name or a truncated prefix. A topic key is `u` and those 22
characters for a 128-bit id (32 hex digits), else the raw id when it has
at most 23 characters (an imported pi entry id); another id gets no
record, and its children go under `z/`. The topic segment is then at most
32 bytes, within `StatusId`'s 32-byte segment, 128-byte id and depth 8
(`ko_wire/src/ids.rs:230`). Addresses decode only by matching live
entries. Names remain titles.
`agentPath` now returns this status address, not name-based ancestry;
`jobsPath`/`jobRecord` take the actual job so root jobs can have different
prefixes. Agents retain promptable/closeable; jobs retain closeable and
existing selectability. Topic rows must not inherit those capabilities.

Update every address consumer together: `koa/koa-agents.ts:264,284,580-607`
(byRecord, resolveView, prompt/close/select), `koa/koa-agent.ts:382,463`
(job lookup/owns/close), `koa/koa.ts:305-318` (job view record and widget
children), quote targets, and id-based tests. Resolve records against live
entries; do not parse an old name path or accept stale addresses after a
merge/archive. Topic archive removes only its topic record, not its live
children. Designer rule: reparent that child tree to the root, after topic
rows, with no phantom topic parent; restore moves it back. Use a `z/`
prefix for root-level child addresses so bytewise sorting puts them after
`topic/`; it replaces the absent topic prefix, not an extra nesting level
inside topic trees. Replace the `topic` and `z` subtrees atomically,
including cleanup and publisher ownership
checks; delete the old `agents`/`jobs` address codec, without aliases.

Selection becomes authoritative in the host, because a sidebar request
must work without a mounted page. Extend `Selection` in
`koa/koa-agents.ts:90` with a root case containing `RootSelection`, distinct
from a subagent case; extend all matches in `koa/koa.ts` (feedOf, sameView,
switchView, compose, route scopes). Root `View` reports that selection to
the page; unit 3's navigation consumes it and sends changes through the
existing `/view` endpoint. `id: ''` selects root/all; the topic record's
encoded id selects root/topic. The existing user-only inbox `select` message follows the same
resolver (`koa/koa-inbox.ts:73`), with no new ko route. Changing only a root
topic must bypass the current same-agent early return, publish state and
status, and leave the feed identity intact. Local saved URL selection is
restoration input, not a competing selected-record store. An archive or
merge resolves the current selection before publishing one coherent set.
Check strict iOS root-View decoding when adding the field.

Native audit: `app/Packages/SidebarFeed/Sources/SidebarFeed/Rows.swift:358-432`
already supports a selectable record with children, independent disclosure,
selected descendants through folded ancestors, and pane focus `.within`
when a record is selected. `app/App/SidebarView.swift:377` sends the empty
record on a pane-row click; `app/App/WindowOwner.swift:1902` sends ids opaquely.
No topic-specific Swift renderer or id parser is needed. The sidebar sorts
ids, not widget activity; the creation prefix supplies the designer's
order without a generic order field. `ko_tui/src/sidebar.rs`
has pane rows, not program-record rows, and parses no agent/job ids; do not
add terminal topic navigation as a hidden part of this unit.

**Capacity: latest user decision supersedes unlimited publication.** Set
`MAX_STATUS_RECORDS = 1 << 16` in `ko_wire/src/protocol.rs:483`; keep
`status_record_limit`. Add `status_record_byte_limit` to ServerVersion.
The approved budget is `MAX_STATUS_BYTES = min(MAX_BODY, MAX_MESSAGE) / 4`
(256 KiB): move
the shared WebSocket receive constant into `ko_wire::ws`, then reference
it from `ko_server/src/ws.rs:24` and the protocol budget. This leaves
768 KiB under the 1 MiB envelope for a single pane's other fields; it is
not a proof for an aggregate Welcome/Layout containing many panes.
The checked code has a 1 MiB WebSocket RECEIVE limit, a 32 MiB server
send limit and a 128 MiB client control receive limit. Keep those separate.
Retain existing aggregate envelope checks and verify multi-pane events
against their actual bounds; no new 1 MiB outbound guarantee is required.

Budget the canonical JSON encoding of the complete ProgramRecord array,
including brackets, separators, escaping, root/outside records and each
server-added `started` value. For admission/decode reserve the maximum
u64 spelling for that stamp; do not size the smaller StatusRecord body.
Enforce count and bytes at the StatusReplacement decoding boundary and in
`program_status::Set` before mutation. Capacity is the existing 409 refused
result after structural decoding, not a string match on a serde error.
Set and replacement both refuse atomically: remove oldest-record eviction.
An OSC/set overflow leaves the old set intact and reports through the
existing non-HTTP diagnostic path. Empty cleanup still works at capacity.

Koa reads both version limits, subtracts root/outside encoded cost, and
admits whole child subtrees first (agents plus their running jobs, with a
topic parent if live), then childless topics in widget priority order.
Do not publish an orphan, truncate a child tree, or let childless topics
consume a child's allowance. Admission priority and stable display order
are different. Skip an oversized subtree as a whole, then consider the
next; do not silently flatten it to fit. Re-read outside usage on a 409.
Document omitted topics/children at capacity in `docs/design-koa.md`.
A short-name idle topic with offered selection and reserved stamp is about
171 bytes with colour: roughly 1,500 topics fit before root/outside/child costs.

Audit `ko_client`, Kido.app, `ko_tui`, fuzz targets and all tests for 64,
byte lengths, capacities and event sizes. Update the fake ko, both version
responses, generated schemas/Swift, and docs. Unit 5 touches `ko_wire` and
`ko_server`: run path-selected `scripts/checks.sh` as well as Koa's checks.
State stays idle by user decision; do not implement the designer's later
waiting/working proposal. Include colour's encoded cost in admission and
check that selected and folded topic rows retain their title colour.

Tests: topic/child derivation and address round trips; idle topic parent
with working child; selected topic with children; pane click returns all;
archive/merge reparenting and stale picks; named prompts/close still reach
only their child; repeated publication/reconnect; more than 64 topics plus
children without loss when within bytes; count and byte boundary refusal;
whole-subtree admission; escaped/wide text and stamp costs; oversized set
or replacement leaves the old tree intact; aggregate multi-pane events.
Use `koa/koa-status.test.ts`, program page/agent tests, status e2e tests,
SidebarFeed package tests and named sidebar visual cases. Regenerate
schemas if capacity changes. Manager updates status/protocol/Koa docs;
record these visuals only at the whole feature's approved closing stage.
