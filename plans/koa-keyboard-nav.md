# koa: keyboard navigation, the two modes

Status: a redesign after the closing demo of `koa-keynav`
(2026-12-20). Units 1 to 3 are built on the branch, at `dae21148c`,
and docs/design-koa.md, "Keyboard navigation", holds their design.
This plan gives only what changes. Nothing of it is built. The user
decided every question ("The user's model"); none is open.

## The demo's faults

1. Inbox: with the focus not on a composer, the arrows scroll and do
   not go over the items.
2. Inbox: the arrows cannot reach the reply fields.
3. Inbox: Space types a space into the composer while the focus is
   on an item.

Fault 1 comes from a third state of the built design: the body with
no focus (after a click in the chat), where the arrows scroll. The
redesign removes that state: the body is composer mode ("The two
modes"). Fault 3 has its own cause, found by a trace in WebKit:
the keydown of Space targets `#items`, and WebKit then sends
`beforeinput` with the space to the composer's editable content,
before it moves the focus there. So the native Space types into
the editor and takes the focus. The page must prevent the key.

## The user's model (2026-12-20)

"On inbox we should have exactly 2 modalities: focus on some
composer; focus on some row (composer including composer as well)."

- At the start the focus is on the main composer: the new-topic
  composer in the Inbox, the topic's composer in a topic's chat.
- Escape leaves the composer; then the arrows go over the rows.
- A composer, the main one and each reply field, is a row in row
  mode; Return on it enters that composer.
- Return on another row acts on it: in the Inbox as a click on the
  message does (it shows the topic); elsewhere mostly nothing.
- Escape outside a composer gives the focus to the main composer.

The user's answers on the conflicts (2026-12-20):

- Return on a plain message in a topic's chat does nothing.
- Up and Down in a composer do what they did before the branch: they
  move through the prompt history. Only Escape leaves a composer; Up
  on the first line does not.
- Tab to the topics widget stays.
- Control-P and Control-N go: no history and no completion move on
  them.
- Space in row mode scrolls a page and keeps the mark.
- Page Up and Page Down scroll a page and keep the mark.
- Escape in a chat's main composer marks the composer's own row.
- A click in the chat (a message, empty space, a selection) keeps
  composer mode: typing goes to the main composer, as before the
  branch, and a text selection still works. Only Escape enters row
  mode. The body with no focus is no state of its own.

## Design

### The two modes

The chat column (the Inbox, a topic's chat, a subagent's view) is in
one of two modes, and the DOM focus says which:

- **Composer mode**: an editor has the focus, the main composer's or
  a reply field's.
- **Row mode**: one row has the mark.

Composer mode has one more form: the body has the focus, after a
click in the chat. The page does not give the focus to the editor
there, because that drops the text selection of the click. The body
is the main composer for every key: a printable key and a paste go
to it, Return sends, Up and Down are its history, Escape leaves it
to row mode with the mark on the main composer, and the band's bar
is on. Only Page Up, Page Down, Home and End scroll from the body,
as they scroll nothing else. So no key shows a difference between
the body and the main composer's editor, and only Escape enters row
mode.

Row mode has two forms of focus, with the same keys:

- `#items` has the focus and a message row or a reply row has the
  mark (as built).
- The main composer's host `#field` has the focus, not its editor:
  the main composer is the marked row. This is real focus, so no
  variable holds it, and it needs no row in the table: the dock is
  no row of the list in any view.
A mark exists exactly while the focus is on `#items` or `#field`:
the page checks this after each action that sets a mark, so a mark
never shows while an editor or the body has the focus.

The topics widget stays a region of its own, outside the chat column
("The widget").

A job view has no composer and keeps its native keys.

### Keys in composer mode

- Escape: closes an open completion, as now; else it leaves to row
  mode with the mark on that composer's own row. From the main
  composer the focus goes to `#field`; from a reply field to
  `#items` with the mark on the field's reply row. Escape changes no
  draft and stops no work (as the branch's last two commits decided).
- Return sends, as now. Only an editor sends: Return never sends
  from row mode.
- Up and Down: the prompt history, as before the branch (the user's
  answer). On the first visual line Up moves the caret to the line's
  start and then starts the history; Down acts only while the
  history is browsed. They never leave the composer.
- Control-P and Control-N give up the history and are again
  CodeMirror's Emacs line moves on macOS, and the completion's
  Control-P and Control-N go too (the user's decision).
- Tab: completion, else the widget, as built.

### Keys in row mode

- **Up and Down** go over the stops in row order and do not scroll
  the view by themselves. The stops are the user's messages, the
  agent's text rows, each reply row, and the main composer. The main
  composer is the first stop of the Inbox and the last stop of a
  chat. With the mark out of the view,
  the arrow takes a stop from the view by the entry rule, as built.
  From the marked main composer, the arrow toward the rows also uses
  the entry rule, so it takes the last whole stop that the view
  shows, not the last row of the transcript. The arrow away from the
  rows does nothing there.
- At the edge next to the main composer (Down on the last stop of a
  chat, Up on the first stop of the Inbox) the mark goes to the main
  composer. It does not enter it. In a chat with the content's end
  in view this follows again, as built. In the Inbox the view lands
  at the top when the composer's row is not whole in the view, as
  built.
- **Return** on the main composer or a reply row enters that
  composer, with the caret where it was. On a message row: in the
  Inbox it shows the topic; in a chat it does nothing. With the marked row out of the view,
  nothing.
- **Escape** gives the focus to the main composer, from both forms
  of row mode. So Escape in the main composer and Escape again is a
  round trip.
- **A printable key** does nothing and is prevented. No key of row
  mode reaches a composer. A paste goes nowhere.
- **Space and Shift-Space** scroll the view by a page, keep the
  mark and never type.
- **Page Up and Page Down** scroll the view by a page and keep the
  mark. The page prevents these four keys, because WebKit's own
  handling of Space reaches the editor, and scrolls through the
  engine: the engine takes the row at the view's top plus or minus
  one view less two lines from the table and lands there with the
  existing `navigate` input. A page down in a chat that reaches the
  end sends `latest` and no navigation, so it follows again. One
  key sends one scroll input, with nothing deferred. When the mark leaves the view, the next arrow takes a stop
  from the view.
- **Home and End** mark the first and the last stop. In a chat, Home
  is the first loaded message at the lead and End is the main
  composer, which follows. In the Inbox, Home is the new-topic
  composer, with the landing at the top, and End is the last
  thread's reply row.
- Control-C, Control-G, Option-Up, Control-Tab, the quote key and
  copy: as built. Quote and copy act on a marked message, not on a
  marked composer.
- Tab goes to the widget, as built.

### Pointer

- A click in an editor is composer mode.
- A click in the chat is composer mode, of the main composer: the
  mark is cleared and the focus is the body ("The two modes"). A
  click sets no mark.
- A pointer action of the widget returns the focus to the main
  composer, as now.
- A window that gets the focus again keeps its mode: the mark, else
  the main composer, as built.

### The hold

Decision 6 stands. A marked message row is the reader's anchor, as
built. A reply row is never an anchor (`decoration` in
`koa/page/transcript/rows.ts`), so a marked reply row uses the hold
that a focused reply field has: the engine holds the screen top of
the reply row that is focused or marked. The marked main composer
needs no hold: it is the dock, or the Inbox's first row.

### The widget and the popup

Tab stays the key between the chat column and the widget, from both
modes (the user's answer); Tab, Shift-Tab and Escape in the widget
go to the main composer. In the narrow form Tab opens the topics
popup with its list focused, and Tab or Escape closes it. A popup
that the pointer opened closes on Escape first, as now, before the
mode's Escape acts. Control-Tab acts in both modes.

### The look

- A composer in composer mode: the band's accent bar and the caret,
  as now.
- A marked composer: the mark of a row and no bar and no caret. The
  main composer takes the mark on its band; a reply row on the
  field at rest. The mark must differ from the focused look at a
  glance, because Return and typing mean different things in the
  two states.
- The band's bar is off in row mode and on with the focus on the
  body. It says where typing goes.
- The designer (`@kido-app-design`) rules the look and draws: the
  marked main composer in a chat and in the Inbox, a marked reply
  row with and without a draft, each light and dark. A hint of the
  key, such as the question's faint `↩`, is the designer's choice.

### Screen readers

- `#items` keeps `role="group"`, the label and
  `aria-activedescendant`. A reply row gets an id, as the message
  stops have, and a name: "Reply to TOPIC".
- The main composer's host gets `tabindex="-1"` only while it is the
  marked row, `role="group"` and the label "Message koa, Return
  edits"; in the Inbox, "New topic, Return edits". Real focus on it
  makes a screen reader say it.
- Open risk, as before: VoiceOver with `aria-activedescendant` on a
  group in WebKit is checked by hand.

## Earlier decisions against the new model

| Earlier decision | Result |
| --- | --- |
| 1. Up on the first visual line leaves the composer (and Down in the Inbox) | Replaced by Escape (the user's answer). |
| 2, 3. Stops are only message rows | Extended: the reply rows and the main composer are stops too. |
| Later 2. Reply fields are no stops; the answer to a thread is Return, then type in the topic | Replaced for the first part. Both paths now exist: Return on a message shows the topic; Return on the reply row writes in the Inbox. |
| 4. History on Control-P and Control-N | Replaced: Up and Down have the history again, and the Control keys go (the user's decisions). |
| 5. A printable key on a mark does nothing | Holds, in row mode. The body is composer mode, where typing goes to the main composer (the user's decision). |
| 6. A marked row holds its place | Holds; a marked reply row uses the reply field's hold. |
| 7, 8. Tab goes to the widget; the title's controls are no Tab stops | Hold (the user's answer); the widget is a region beside the two modes. |
| 9. The first Escape from a mark only returns to the composer | Holds. It is now always the main composer. |
| 10, 11. Return in the widget; child rows are no stops | Hold. |
| 12. Return on a plain message does nothing | Holds (the user's answer). |
| Built: Down on the last stop of a chat enters the composer | Replaced: it marks the composer; Return enters. |
| Built: Escape in a composer does nothing | Replaced: it leaves to row mode. |
| Older rule: a printable key outside a field goes to the composer; Return on the body sends | Holds (the user's decision). The arrows on the body are the composer's history and no longer scroll. |
| Later: a return to the Inbox's composer lands at the top only when it is not whole in view | Holds, also for the mark on that composer. |

## Changes

Lines are of `dae21148c`.

**Unit 4: the two modes.** One koa unit.

- `koa/page/transcript/mark.ts:7`: `isMarkStop` also takes
  `row.kind === 'reply'`. `walkMark` is unchanged: a reply row is a
  stop like another.
- `koa/page/transcript/engine.ts:314`: a reply row gets its id.
  `:497`: the held reply key is the focused field or, in row mode,
  the marked reply row; `capture` (`:411`) gives no mark anchor for
  a reply row. `:974`: `setMark` gets a second form that marks a row
  by its key (Escape from a reply field). `:992`: `activateMark`
  returns a union, not a topic: `{ type: 'topic'; topic }` for a
  message of the Inbox, `{ type: 'reply'; key; topic }` for a reply
  row, nothing else.
- `koa/page/composer.ts:28`: the handler becomes `leave(): boolean`
  with no direction. `:61` to `:65` and `:140`, `:141`: the arrows'
  `leave` binding goes, and `ArrowUp` and `ArrowDown` bind `navigate`
  again. `:138`, `:139` and `koa/page/complete.ts:183`, `:184`: the
  `Ctrl-p` and `Ctrl-n` bindings go. The editor's returned record
  gets `history(direction)`, which runs `navigate`, for the arrows
  on the body. A binding `{ key: 'Escape', run: leave }` comes after the
  completion's Escape of `koa/page/complete.ts:188`, so an open
  completion closes first.
- `koa/page/page.ts`:
  - `:420`: `#field` is focusable only while it is the marked row.
    New `mainMarked()`: the active element is `fieldHost`. New
    `rowMode()`: the active element is `#items` or `fieldHost`. It
    replaces `rowsActive()` (`:1968`) in the key listener.
    `draftActive()` (`:1986`) still counts the body.
  - `:450`, `:465`: `leave` of the main editor focuses `#field`;
    `leave` of the reply editor marks its reply row and focuses
    `#items`. `leaveDraft` (`:470`) loses its direction.
  - `:2116`: Escape returns to the main composer in both forms of
    row mode; on the body it focuses `#field`, as the main editor's
    `leave` does.
  - `:2119` to `:2136`: the branch runs for `rowMode()`. With the
    mark on `#field` the
    arrow toward the rows calls `setMark`, the other does nothing.
    A failed move at the composer's edge focuses `#field` and does
    not enter the editor. Return acts on the union of
    `activateMark`: show the topic, or `activateInput` with
    `inline.focus()` as `:511` does; on `#field` it focuses
    `bottomEditor`. `:2135`: every printable key is prevented.
    Space, Shift-Space, Page Up and Page Down are prevented too and
    call a new `page(direction)` of the engine, which is the one
    scroll owner.
  - `:2138`: the arrows, Home and End are no reader input in row
    mode; Page Up, Page Down and Space go through `page`. Up and Down on the
    body are no reader input either: they focus `bottomEditor` and
    call its `history`.
  - `:2157`, `:2160`: Return and a printable key on the body stay
    as they are.
  - `:1987`: `composerReceivesKeys` is false in row mode, so the bar
    is off.
  - `:470`, `:2019`: after a mark is set, the active element is
    `#items`; when it is not, the mark is cleared.
- `koa/page/transcript.css:33`, `koa/page/dock.css:10`: the mark on
  a reply row and on `#field:focus`, by the designer's rule.

**Unit 5: the look and the snapshots**, after the designer's states:
the visual fixture and the one recording of the feature.

**Docs**, by the manager: docs/design-koa.md, "Keyboard navigation"
(the two modes replace the three regions), "Composer, commands and
queue" (printable keys, Return, Escape, the bar), "The page" under
"Topics" (reply rows as stops).

## Tests

Failing first, in `koa/koa-dom.test.ts`, on the real page:

1. Fault 1. In the Inbox, after a click on empty space of the chat,
   Up and Down feed no reader input and write no scroll position;
   Up asks for the history. Then Escape marks the new-topic
   composer, and Down marks the first whole stop. Now: the arrows
   scroll, and Escape marks nothing.
2. Fault 2. In the Inbox, Down from the last message of a thread
   marks that thread's reply row; Return focuses the inline editor
   with that thread's draft target. Now: the mark is on the next
   thread's message.
3. Fault 3. With a mark on a message, on a reply row (entered by
   Escape from its field) and on the main composer, Space and a
   letter leave every draft unchanged, and the active element is
   `#items` or `#field` before and after. The trace is in "The demo's
   faults"; the visual driver repeats the case with real key
   presses in WebKit, because the DOM test has no native input.

Then, in the same file:

- Escape in the main composer focuses `#field` and not the editor;
  Return enters it; Escape in row mode enters it. A draft is the
  same before and after.
- Escape with an open completion only closes it.
- Escape in a reply field marks its reply row; Escape again focuses
  the main composer.
- Return on a marked message sends no prompt. After a click in the
  chat, a letter types into the main composer and the selection of
  a drag stays until that key.
- A chat: Down on the last message marks `#field` and the editor
  has no focus; Up from `#field` marks the last whole message in
  the view.
- Up in an empty main composer asks for the history, shows the
  newest entry and keeps the editor's focus; Down restores the
  draft. Control-P asks for no history.
- Tab from `#field` focuses the widget's list.

Pure, `koa/koa-scroll.test.ts`: `walkMark` stops on a reply row and
skips a title; a marked reply row gives no anchor.

Visual, the fixture `KeyboardNav` (`koa/visual/cases.ts:46`,
`koa/visual/driver.ts:1882`): the designer's states, and geometry:
the screen top of a marked reply row stays when a thread above it
grows; no scroll write when the mark goes from the last message to
the composer in a following chat. The existing captures that Up
enters are driven by Escape and Up. Recorded once, at the end.
