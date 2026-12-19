# Koa component mockups

A mockup here is a TSX page composed of the components of
`webview/ui/`. `./build.sh NAME` builds it into
`/tmp/kido-design-mockups/koa2/` (never committed). `UI=DIR` names
the `webview/ui/` to compose from; the default is this checkout's.
The page takes `#dark`, `?only=wide|narrow` and `?show=TOPIC_ID`.
The decisions and their rationale are in `../NOTES.md`, "Inbox: All
topics as threads".

## inbox

Built from `~/Workspace/kido-inbox/webview/ui/` (branch koa-inbox),
because this checkout's HEAD has no `webview/ui/`.

Existing components used as they are: `Band`, `Chip`, `FootCells`,
`Meter`, `ToggleWords`, `TopicTitle`, `TopicsList`, the prose, time,
topic-colour and reply styles.

New components, to move into `webview/ui/` (each file is the spec):

- `inbox-thread.tsx`, `inbox-thread.css`: `InboxThread`. The thread
  title row with its count and time, the gaps between a thread's
  rows and between threads, the sticky title. Today: DOM built in
  `koa/page/transcript/row-plain.ts`, gaps in `layout.ts`'s
  `Spacing`, styles in `koa/page/page.css`.
- `message-preview.tsx`, `message-preview.css`: `MessagePreview`
  (kinds user, read, unread, waiting). The time column, the unread
  dot, the cut under the last whole line (3 or 6 lines) and "show
  more". Today: `inboxRow` in `koa/page/transcript/dom.ts` and
  `page.css`.
- `reply-field.tsx`, `reply-field.css`: `ReplyField`. `.ko-reply` is
  in `band.css`, but its markup, its chips row and its Inbox geometry
  are in Koa's page code.

Changes to existing components, shown here with page CSS until they
exist:

- `Band`: a `bar: 'neutral'` variant (the Inbox composer's gray bar;
  today `#dock[data-selection=all]` in `page.css`), and a faint bar
  for the waiting row (this mockup uses `bar="none"`).
- A component for the composer band (draft line, placeholder, foot):
  today `koa/page/dock.tsx`; the mockup's `Composer` is a stand-in
  with no editor.
- The page frame: the measure column, the widget's slot, the head's
  centreline (`--h-title: 40px`) and the pinned narrow line are rules
  of `koa/page/page.css` on ids; the mockup repeats them as `.mock-*`.

### Where each piece of the Inbox lives today (read on koa-inbox, 2026-12-19)

(a) In `webview/ui/`, used as-is: `Band`, `Chip`, `FootCells`,
`Meter`, `ToggleWords`, `TopicTitle`, `TopicsList` with
`topic-row.ts`, and the prose, time, topic-colour, unread and
`.ko-reply` styles.

(b) Koa code that is a function of plain data (by its signature; the
bodies were not all read): `timestamp` in `transcript/row-text.ts`,
`gap` and `arrange` in `transcript/layout.ts`, the row builder of
`transcript/rows.ts`, `markdown` in `markdown.ts`, `mountChips` in
`chips.tsx`, `mountDock` in `dock.tsx` (data and slots in, DOM out;
its draft slot is the editor of `composer.ts`).

(c) Presentation mixed with state, to split:
- Thread title: `plainRow`, case `title`, in
  `transcript/row-plain.ts`. Bound by `ctx.host.topicName`,
  `ctx.host.showTopic`, `ctx.mark`.
- User and waiting message: `userRow` in `row-plain.ts`. Bound by
  `ctx.item`, `ctx.host.topicColour`, `ctx.host.state().pathEditor`,
  the thumbnail loader, `ctx.host.unqueue` with `ctx.removals`, and
  `prose(ctx, ...)` with its memo.
- Reply message: `textRow` in `transcript/row-text.ts`. Bound by
  `ctx.item`, `ctx.texts`, the reveal of streaming text, annotations
  and the agent names of `host.state()`.
- Cut and "show more": `inboxRow` in `transcript/dom.ts`. Bound by
  `ctx.previewExpanded`, `ctx.expandPreview`, `ctx.mark` and
  `ctx.host.topicColour`. Its line-box walk is pure and can be one
  exported function.
- Reply field: built in `page.ts` (about lines 443-470) with the
  page's drafts, the editor, the drop state and the chips.
- The page frame: id rules in `page.css` and `page.html`.
