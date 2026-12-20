# kodiff: follow Koa's design decisions

The user: "let's bring kodiff up to date wrt design, so it follows
same decisions we did for koa". This plan is an audit of kodiff
(`kodiff/`, docs/design-kodiff.md, `app/design/kodiff/NOTES.md`)
against the decisions of Koa's page (`koa/page/`,
docs/design-koa.md, `app/design/koa2/NOTES.md`,
`app/design/webview-ui/NOTES.md`) at `3e8d33456`, and a proposal of
units. It changes nothing in Koa.

## Three facts that change the question

1. **kodiff is not a page pane.** It runs in a terminal pane and
   shows its page with the SDK's terminal webview mode
   (docs/design-kodiff.md, lines 16-18; `kodiff/kodiff.ts:114`). A
   page pane is in its "Later" list. So each Koa decision that
   exists only in a page pane (the root status record, the root
   close, the restart from the creation command, the location in the
   URL) does not apply today. Kido.app treats the page in the same
   way for keys, theme, find and focus, so those decisions apply.
2. **kodiff has decisions of its own that the user made,** and some
   are opposite to Koa's: the comment band has no tint and its bar
   is on the gutter (NOTES.md, "How a comment looks"; "The page on
   the shared library", "Not changed"), the file header has one code
   row's height with no gap, and the regions have few surfaces. A
   sync must not reverse these without a new decision.
3. **The shared library already carries a part of the sync.**
   kodiff's shell is React islands of `webview/ui`
   (`kodiff/page/head.tsx`, `foot.tsx`, `failure.tsx`) and its slot
   markup uses the library's classes, with a check against drift
   (`kodiff/visual/markup.ts`). A library change, such as the popup
   radius, reaches kodiff with no kodiff change.

## Audit

"Follows", "differs" and "does not apply" are about the code on
`main`. Line numbers of `kodiff/page/page.css` are the file's own.

### The shared library

| Part | kodiff | Evidence |
| --- | --- | --- |
| Tokens, popup surface, cursor row, keys card, text button, band, count, checkbox, toggle words, filled button, notice line, line field | follows: imports the library's sheets | `kodiff/page/page.css:1-12` |
| `Popup`, `FilledButton`, `ToggleWord`, `ToggleWords`, `TextButton`, `LineField`, `KeysCard` | follows: the library's React components | `kodiff/page/foot.tsx:2-6`, `head.tsx:2-3`, `page.ts:444` |
| Band and text button in the diff library's slots | follows by class name, with the markup check | `kodiff/page/slotted.ts:1-16`, `kodiff/visual/markup.ts` |
| The prose font | differs: ten rules write `-apple-system,system-ui,sans-serif`, not `var(--prose)` | `page.css:27` (trees), `:63`, `:75`, `:80`, `:85`, `:108`, `:110`, `:112`, `:114`, `:118` |
| The code font | differs in name only: `var(--ko-font-family)`, not `var(--code)` | `page.css:61`, `:77`, `:98`, `:107`, `:113`, `:123` |
| Times | differs: its own `deliveryTime`, not `date-label.ts` and `.ko-time` | `kodiff/page/text.ts:1-3` |
| The fold chevron | its own copy: a CSS border chevron | `page.css:127` |
| The tree glyph, the bubble, the column arrow | its own drawings; the library has none | `page.css:57-58`, `:92`; `head.tsx:15` |
| The toast | its own `Toast` on the library's `ko-notice ko-notice-line` | `foot.tsx:11-16` |
| `Page`, `PathRow`, `Dots`, `Dot`, `Chip`, `Overlay`, `List`, `Draft`, `FootCells`, `Meter`, `TopicChevron` | not used | no import in `kodiff/page/` |

### Header

| Koa's decision | kodiff | Evidence |
| --- | --- | --- |
| The head is 40 px, `--ko-header-height`, at every font size, so its title shares the centre line of Kido.app's strip (`koa/page/page.css:49`; `b629db422`) | differs. kodiff reads no `--ko-header-height`. The tree's head is a source line at 8 px from the top with the code row's height, then the totals and the filter; the first file header is one code row at y 0 | `page.css:97-100`, `:15` (`--h-header:var(--lh-code)`), `:123` |
| The docked sidebar's first item starts where the pane's header ends (`5305277cb`) | differs. The tree's first row starts at about 71 px, the diff's first code row at 19 px; neither is at 40 px | `page.css:97-101` |
| A head with content behind it shows a line and a 16 px gradient shadow (`webview/ui/topics-list.css:142-153`; option B) | differs. The sticky file header has only the 2 px file line; the tree's head has no mark when the tree scrolls | `page.css:66-68` |
| The wide head's line and shadow fade out past the column (`koa/page/page.css:81-85`) | does not apply as built: kodiff has no measure column. It applies again if the header design gives the tree's head a shadow that ends at the column's line | - |
| No head shows a topic's bar | does not apply: kodiff has no topics. The current file's 2 px bar is in the tree's row, not in a head | - |
| The title does not move at a switch | follows: the source line is fixed; a file header's controls have fixed slots | `page.css:126`; docs/design-kodiff.md, "The file header" |
| The top inset strip has the page fill (`koa/page/page.css:50`) | differs, with no visible fault today: kodiff does not read `--ko-inset-top`, which Kido.app sets to 0 | `app/App/WebviewTheme.swift:28` |
| Room for the pane's toolbar | kodiff only: `--toolbar:207px`. A tiled pane's toolbar is 171 pt and a float's is 67 pt (docs/design-app.md, line 1837), so a floating kodiff keeps too much free | `page.css:21`, `:73`, `:123` |

The brief names the shadow "with no 1 px border". On `main` the
library draws a 1 px line and the gradient
(`webview/ui/topics-list.css:146-151`). The audit uses the code.

### Fonts, numbers, dates

| Koa's decision | kodiff | Evidence |
| --- | --- | --- |
| The code font only for code; names and arguments in the prose font (`59556b607`, `96e5579aa`) | mostly follows: counts, Viewed, the fold's text, comments and controls are prose. To decide: the source line (`HEAD~3..`, "patch from stdin") is in the code font at 600; the failure page's source too. Paths, the status letter, key marks and the `/` hint are code in Koa too | `page.css:98`, `:107`, `:123`, `:61` |
| A popup's group label and tag | same as Koa's picker, both from the library in the code font (`webview/ui/cursor-row.css`, `.ko-row-group`, `.ko-row-tag`); Koa's widget labels moved to prose (`997ffc261`). A library question, not kodiff's | `foot.tsx:37-39` |
| Tabular numerals | follows, with one gap: the comment's controls ("Lines 115-117 · sent 14:02") are not in the list | `page.css:126`, `:114` |
| Every date and time has the exact local date and time as its `title` (`webview/ui/date-label.ts`) | differs: "sent 14:02" and the foot's summary are plain text, no `<time>`, no `title` | `kodiff/page/comments.ts:47`, `page.ts:275` |
| A time that is not of today shows its date (`timestamp` in `koa/page/transcript/row-text.ts:181-188`) | differs: only the time. A review can stay open past midnight | `text.ts:1-3` |
| One time format (`en-GB`, two digits) | differs: the user's locale with `hour12:false` | `text.ts:2` |

### Popups, chevrons, controls

| Koa's decision | kodiff | Evidence |
| --- | --- | --- |
| Popups have an 8 px radius and inset rows with a rounded marked row (`b21b9036e`) | follows through the library: the Send menu, the floating tree, the tree button and the keys card. NOTES.md still says "square" and "no padding round them" | `page.html:7,16,17`; `kodiff.pick-440-light.png`; NOTES.md, lines 624-630 |
| One chevron glyph, "‹" turned about its ink's centre (`webview/ui/topics-list.css:53-61`); a run's mark is the glyph "›" | differs: the file fold is a border chevron, the Send arrow is the library's border chevron (only kodiff uses `FilledButton`), the column arrow is "⇤" and "⇥", and the tree's folder chevrons are the tree library's | `page.css:127`; `webview/ui/filled-button.css`; `head.tsx:15` |
| A control that shows on hover has a reserved place and moves no title | follows: Edit and Delete show always; the header's controls have fixed widths. kodiff has no hover-only control | `comments.ts:48-50`; `page.css:126` |
| A working agent's mark is the green dot (`319cb154c`, `webview/ui/dot.css`) | differs: the Send menu writes "working", "idle", "waiting" as a tag | `page.ts:267` |
| The agent picker: `@name`, state and activity, the kind | kodiff's Send menu is its agent picker: `@name`, a group label ("This window", "Session NAME"), the state. It has no activity text and no filter by typing | `foot.tsx:35-41` |
| The working dots while a request runs | differs: while a send is pending the button is only disabled at 45% | `page.ts:254`, `:303` |
| "↓ Latest" | does not apply: kodiff follows no growing end | - |

### Layout and motion

| Koa's decision | kodiff | Evidence |
| --- | --- | --- |
| A narrow pane gives the content its whole width | follows: under the threshold the tree floats and the diff has the pane's width | docs/design-kodiff.md, "Widths" |
| The page does not move; no rubber band (`koa/page/page.css:37`: `html,body{overflow:hidden;overscroll-behavior:none}`) | differs: no `overflow:hidden` and no `overscroll-behavior` on the root, the diff or the tree | `page.css:31`, `:46`, `:101` |
| No shifts ("Painting") | follows, and kodiff was the model for it: the anchor rules, the stability check, the toast that covers | docs/design-kodiff.md, "Nothing moves under the reader" |
| One change, one frame | follows for the islands (`flushSync`). To check in the unit: the Send menu opens after `await fetch("/agents")` | `page.ts:286`; docs/design-kodiff.md, "Agents and sending" |
| Reduce Motion | follows: kodiff has no transition and no animation | no `transition` or `animation` in `kodiff/page/` |
| Dark and light parity | follows: each visual state has both | `kodiff/visual/__Snapshots__/` |

### Composer, keys, focus

| Koa's decision | kodiff | Evidence |
| --- | --- | --- |
| The composer is a neutral 5% band; its bar is the accent while typing goes to it | differs by the user's decision for kodiff: no tint, the bar on the gutter | NOTES.md, "Not changed"; `slotted.ts:3` |
| The accent mark says where keys go, from `document.hasFocus()` and the routing, not from the DOM focus (`koa/page/page.ts:1956`) | differs: the diff's cursor lines do not change when the pane loses the focus, or when keys go to the tree or the filter. kodiff has no `focus` or `blur` listener of the window | `page.ts:489` (only `focusin`) |
| The page owns every key that does not edit text, in one listener | follows: one table and one capture listener | `kodiff/page/keys.ts`, `page.ts:625` |
| The page prevents every plain Control-C, so the program never gets the interrupt (`ea697b296`) | differs, and it loses work: kodiff binds no Control-C, so Kido.app sends it to the terminal, kodiff gets `SIGINT` and exits 0 with its comments, without the question that `q` asks | `keys.ts` (no `Control+c`); `kodiff.ts:122`; docs/design-app.md, lines 2471-2475 |
| Cmd-O quotes the selection into the composer (`__koQuoteSelection`, `koComposer`) | differs: kodiff reports no composer state, so Cmd-O opens Kido's Prompt palette with no quote | `kodiff/page/view.ts:511` (only the find hooks) |
| Control-G opens the draft in an editor float | differs: the composer is a plain `textarea` with no editor | `comments.ts:55-58` |
| Shift-Return, Markdown in the composer, quote bars | does not apply as a whole: a comment is sent as typed. Only inline code is drawn in a saved comment | `text.ts:4-7` |
| A notice wraps, shows three lines, and opens to the rest; the alert line has the whole text as its tooltip | differs: the toast is one line, cut with an ellipsis, with no tooltip and no way to read the rest. A `refused` message from ko can be long | `foot.tsx:11-16`; `webview/ui/notice-line.css` |
| A file path opens an editor float, or Quick Look for a file that is not text | differs: a file header's path and a tree row are not links; a binary file shows only "Binary file, N KB" | `kodiff/page/view.ts` (header), `kodiff.sent-1100-dark.png` |
| Find | follows: `__koFind` and `__koFindCancel` | `kodiff/page/find.ts:235-236` |
| The theme and the font from Kido.app | follows: `--ko-*` with the fallback, `ko-theme`, the paper of an unfocused pane through `--ko-bg` | `page.ts:78`; `page.css:80` |

### Other decisions from the git log

| Koa's decision | kodiff |
| --- | --- |
| The page resumes where it was (`e45cdc681`, `e8f33b26f`) | does not apply today: the review lives in the program for one run. It is a part of the page-pane port |
| The root status record with a title, a label and a count (`530ff481f`, `a8dd9ba5c`) | does not apply today (terminal pane). In a page pane the count of comments not sent is the natural label |
| The app runtime (`ko:app`, `koapp`; plans/node-app.md) | open: kodiff still has its own HTTP server and routes. plans/node-app.md owns that port |
| Copying gives Markdown (`75bfd8e44`) | follows in its own form: Copy as Markdown |
| An editor result survives a page reload (`96a9c6e85`) | does not apply until kodiff has an editor |
| The send slide (`0a2e2bc9d`) | does not apply: a saved comment replaces its composer in place, by rule |

## The main gaps, in order of cost to the user

1. Control-C closes kodiff and loses the comments.
2. The head is not Kido's 40 px strip, and nothing lines up with
   the sidebar's first item.
3. The page can rubber-band.
4. Times have no date, no tooltip and their own format.
5. The cursor does not say where keys go.
6. A long toast cannot be read.
7. Three chevron drawings, none of them Koa's glyph.
8. No Cmd-O, no Control-G, no file links: Koa's composer habits do
   not work in kodiff's composer.

## Units

Each unit changes `kodiff/` and, where named, `webview/ui/`. A unit
that changes `webview/ui/` also runs Koa's visual stage
(`scripts/checks.sh`, the row `webview/ui/*`), and a difference in a
Koa snapshot is a fault, because this plan does not change Koa.
kodiff's snapshots are recorded once, at the end of unit 4, for the
whole feature; the feature lands on a branch.

**Unit 1: keys and containment (small track; no designer).**
- Control-C: a binding for each mode that prevents the key
  (question 1 decides what it does).
- `html,body{overflow:hidden;overscroll-behavior:none}`, and
  `overscroll-behavior:contain` on the diff and the tree, as
  `koa/page/page.css:37` and `koa/page/transcript.css:1`. The unit
  checks the diff library's own scroller first, because the pins of
  `kodiff/visual/pins.ts` depend on its scroll.
- The prose and code fonts through `var(--prose)` and `var(--code)`
  in `page.css`, with no visible change.
- The top inset: a fixed strip of the page fill and
  `--ko-inset-top` in the top offsets, with no visible change at 0.
- Tests first: a page check that a plain Control-C keydown is
  `defaultPrevented` in each mode; a page check that a wheel past
  the diff's end moves no `scrollingElement`.

**Unit 2: times and notices (small track; one designer ruling).**
- `<time>` with `dateAttributes` of `webview/ui/date-label.ts`, the
  `.ko-time` look, tabular numerals, and the date for a time that is
  not of today. Koa's `timestamp` is in `koa/page/`; the unit moves
  no Koa code, so kodiff gets a small function of its own or the
  library gets one that only kodiff uses (question 6).
- The toast's whole text as its `title`, and the form that
  question 5 chooses.
- The Send menu's state as the library's dot (designer ruling), and
  the working dots or nothing while a send is pending (designer
  ruling).

**Unit 3: the head (large; designer and a mockup first).** The
designer changes `app/design/kodiff/mockup.html` and NOTES.md
before the build, with light and dark, wide, stacked and narrow,
tree as a column, hidden and floating, the failure page, and a
float's toolbar width:
- a 40 px head (`--ko-header-height`) for the tree column, with the
  source as its title on the strip's centre line, and the tree's
  first row or the filter where the header ends;
- the diff's top: question 2;
- the scroll shadow under the tree's head and, if question 2 gives
  the diff a head, under it;
- the source line's font (code or prose);
- one chevron: the fold, the Send arrow, the column arrow and the
  tree's folders (question 4);
- `--toolbar` from the pane's kind, or one value that the designer
  confirms.
The stability check, the size rules at 11, 13 and 19.5 px and the
cursor's pixel check (docs/design-kodiff.md, "Development and
checks") must pass unchanged, and a new page check compares the
head's height with `--ko-header-height` at the three sizes.

**Unit 4: the composer's habits (large; needs question 3).**
- The cursor's and the composer's accent from the key routing:
  faint when the document has no focus or keys go elsewhere
  (designer ruling for the look).
- Cmd-O: the `koComposer` state and `__koQuoteSelection`.
- Control-G: an editor float for the composer's text. This needs
  `ko` calls from the program, which only `kodiff/agents.ts` may
  make, and Koa's float rules (`koa/koa-float.ts`,
  `koa/koa-editor.ts`), which kodiff cannot import: design it as a
  second small module, or move the shared part to `webview/`. The
  planner decides and reports the shape.
- File links: the header's path opens an editor float; a binary
  file opens Quick Look through `window.ko.preview`.
Each of the three parts can leave the unit if the user says no.
Then the feature's snapshots are recorded, and the closing demo.

**Not in this plan.** The page pane port and `ko:app`
(plans/node-app.md; docs/design-kodiff.md, "Later"): the status
record, the root close, the resume. A change of the comment band's
look. Any change of Koa.

**Docs.** The manager of each unit changes docs/design-kodiff.md.
The designer corrects NOTES.md, "The page on the shared library":
its "square" and "no padding" lines are false since `b21b9036e`.

## For the designer

- The head's mockup (unit 3), with every state named there.
- The chevron: is Koa's "‹" glyph right at the fold's 12 px slot
  and in the filled button, or does the header glyph stay a
  header's glyph?
- The source line: code font or prose.
- The Send menu: a dot or a word for an agent's state; the group
  label's font (a library ruling that would also reach Koa's
  picker, so it is the designer's and the user's, not this plan's).
- The cursor without the focus: its look.
- The toast's long form.
- A pending send: dots or nothing.

## Questions for the user

1. **Control-C in kodiff.** (a) It does what Escape does in each
   mode and never closes; `q` stays the one way out. This is Koa's
   rule and the recommendation. (b) It does what `q` does: a first
   press with comments not sent asks, a second closes. (c) Keep
   today's behaviour.
2. **The diff's top.** (a) Only the tree's column gets the 40 px
   head; the first file header stays at the pane's top with one
   code row. Small, and it keeps "no wasted space". (b) The diff
   gets a 40 px head too, with the current file's path as its
   title and the scroll shadow; file headers scroll under it. This
   is Koa's stuck title, and the larger change. (c) File headers
   become 40 px. This reverses the one-row header.
3. **The composer's habits.** Which of Cmd-O, Control-G and file
   links does kodiff take: all three, a subset, or none now?
4. **The chevron.** (a) One glyph on every page, kodiff's fold and
   Send arrow included. (b) kodiff keeps its drawn chevrons, as a
   denser page. The tree library's folder chevrons are a third
   case: replace them through the library's icon option, or leave
   them.
5. **A long toast.** (a) One line with the whole text as a tooltip.
   (b) Three lines at most over the tree's list, as Koa's alert
   line, with the tooltip. (c) A click opens it to its whole text.
6. **Shared date code.** (a) kodiff gets its own small function
   with Koa's rule. (b) The rule moves into `webview/ui/` and Koa
   imports it later, in a Koa unit of its own.
7. **The comment band.** Does kodiff keep its band with no tint
   and the bar on the gutter (the decision of 2026-12-08), or take
   Koa's 5% neutral band for the composer?
8. **Order with the port.** Does this sync run before the page
   pane and `ko:app` port, or after it? Before is the
   recommendation: units 1 to 3 touch only the page, and unit 4's
   program part is small.
