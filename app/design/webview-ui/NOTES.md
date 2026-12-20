# The webview component library (catalogue, first version, 2026-12-10)

The user (2026-12-10): "let's use React, you are the chief of
React component library for webview". One React library gives the
parts of every webview page: koa, kodiff, konfigure and the pages
after them. The design agent owns this catalogue: the list of
components, their states and their sizes. The code's structure
(the package, the build) is the top-level session's.

This file is a catalogue, not a new design. Each entry names the
note that holds its rule. Where an entry and its note differ, the
note is right and this file has a fault.

- koa: `../koa2/NOTES.md`
- kodiff: `../kodiff/NOTES.md`
- konfigure: `../konfigure/NOTES.md` (on the `konfigure` branch)

## The rules that every component keeps

1. **Fewer surfaces.** Space, alignment and type divide a page. A
   fill is only for what is a fill by its nature: a diff's tints,
   an image, a band, the marked row of a popup, the one filled
   button. (kodiff, "Fewer surfaces"; koa2, "The rule, from
   kodiff".)
2. **One floating surface**: Popup. Nothing else has a shadow.
3. **One cursor look**: 1 px accent lines above and below a row,
   drawn inside it. No cursor has a fill. (kodiff, "The cursor".)
4. **Nothing moves**: a state change does not change a size. A
   weight change is not a state (bold moves text). Marks have
   fixed slots.
5. **Scaled chrome**: one design px is the terminal font size /
   13; each size is `round(calc(var(--px) * N), 1px)`. No plain
   `em` for chrome. (kodiff, the font-scaled rule.)
6. **The host's theme**: colours come only from the `--ko-*`
   properties and the tones below. No colour literal in a
   component.
7. **Keys first**: each component works without a pointer, and
   says its role and state to a screen reader.
8. **No hint lines** in popups and lists (the user, koa2).

## Tokens

| Token | Value | Use |
| --- | --- | --- |
| `--px` | font size / 13 | every size |
| prose font | the system's | text |
| code font | `--ko-font-family` | code, paths, times, counts |
| text | `--ko-fg` | |
| page | `--ko-bg` | |
| secondary | 65% text over page | second-rank text |
| faint | 45% | times, hints, off states |
| line | 18% | the few lines; a popup's edge |
| strong line | 30% | kodiff's line between files |
| neutral band | 5% | koa's composer band |
| marked fill | 8% | a popup's marked row |
| accent | `--ko-color-4` | the focus, links, fills |
| action | the accent in light; 70% accent with 30% text in dark (`--action`) | the main text action, for a contrast of 4.5 |
| on accent | white (`--on-accent`), the one colour literal | text on the filled button |
| radii | 6 for a filled control (`--r-control`), 4 for a key chip (`--r-chip`), 8 for a popup surface (`--r-popup`), scaled | |
| accent band | 9% accent over page | koa's user message |
| ok, error, warning | `--ko-color-2`, `-1`, `-3` | added, deleted and failed, a question and a warning |
| text edge | 24 (20 under 560) | where text starts |
| mark column | 12 left of the text edge | chevrons, "!" |
| measure | 720 | prose pages |

## Components

Each entry: what it is; its states; who uses it.

### Frame

- **Page**: the pane's page. It sets the tokens, the text edge,
  the mark column and the measure; it has the top inset of the
  host. koa, konfigure. kodiff has its own two-column frame.
- **PathRow**: one text row at the page's top, 26 high, on the
  page's colour, with the line under it: names divided by "›",
  the last at 600, the others in the secondary tone and
  clickable. koa (a subagent's view, a job's view, Sessions).
- **Band**: a row or a block with a tint from the pane's left
  edge, and a 2 px bar at that edge. Props: the tint (accent or
  neutral), the bar's colour or none, the width (the measure or
  the pane). koa: the user message (accent tint, accent bar); the
  composer's band (neutral; the bar by state: accent with the
  focus, orange for a question, red after an exit, none). kodiff:
  a comment (no tint, accent bar).

### Text controls

- **TextButton**: an action as text. States: rest (secondary
  tone, or the text colour), main (the action colour at 600 from the start,
  never by state), danger (the error colour), hover (the text
  colour), off (faint). koa, kodiff, konfigure.
- **FilledButton**: the one filled action of a page (accent fill,
  white text, 6 radius), with an optional arrow part that
  opens a Popup. kodiff (Send). A page has at most one.
- **Toggle words**: two or more words in a row; the one in use is
  the text colour, the others the secondary tone; no weight
  change. kodiff (Split | Stacked, Wrap), koa (the sessions'
  scope).
- **Link**: accent text with a 1 px underline at 35%; full on
  hover.
- **Option** (in prose): accent text with a 1 px underline at 45%;
  full on hover; 2 px when chosen. koa (questions in a reply).
- **Checkbox**: the native one. kodiff (Viewed), konfigure.

### Rows and lists

- **CursorRow**: a row that can be the keyboard's place: the two
  accent lines when it is. Variant "marked fill" inside a Popup
  (8% fill, no lines).
- **List**: rows with ↑ ↓, Home, End, typing to filter (the
  filter is given by the caller). Variants: from the top; from
  the bottom as fzf (the best match lowest). koa (Sessions, a
  dialog's options), kodiff (the tree is `@pierre/trees`, not
  this), konfigure (map entries).
- **RunLine**: a line with a chevron in the mark column, a
  summary that cuts at its end, and a time at the right in the
  code font; opens to its children at a 16 indent, with no line.
  koa (runs, steps, compaction, agent and job rows).
- **NoticeLine**: one text line with a time: secondary, warning or
  error tone. koa.
- **Chip**: a small picture or a glyph, a name, a detail in the
  faint tone, and "×"; no frame. koa (attachments).
- **Count**: a number in the accent colour, with no pill. kodiff
  (comments in the tree), koa ("↓ N new").

### Input

- **LineField**: one line of text with a 1 px line under it: 18%
  at rest, accent with the focus, error colour when wrong; no
  box. kodiff (the filter), koa (a dialog's answer), konfigure
  (a value in edit mode).
- **Draft**: the multi-line editor (CodeMirror), wrapped. It has
  no surface of its own; its Band gives it. koa.
- **FootCells**: a row of cells in the code font at 10, divided
  by 16 of space; a cell can have a fixed width so that a change
  of its text moves nothing. koa (status, model, context,
  directory), kodiff (the tree's foot).
- **Meter**: a 44 × 4 bar with its part filled. koa (context).

### Floating

- **Popup**: the page's colour, the 1 px line, a shadow, square
  corners, no padding round its rows. It stands at an anchor (a
  token of text, a word, a button): its bottom 4 over the
  anchor's line, its rows' text at the anchor's x; under the
  anchor when there is no room over it; 8 inside the pane. Rows
  are CursorRows with the marked fill. koa (completion, the
  pickers), kodiff (the Send menu, the floating tree's surface),
  konfigure (a long variant's list).
  Square on every page (the user, 2026-12-10).
  In a light theme, the Popup has a shadow. In a dark theme it has
  no shadow and uses the strong line (30%) for its edge (the user,
  2026-12-11).
- **Overlay**: a view over the whole pane on the page's colour at
  94%. koa (an open image), kodiff (the keys card's back).
- **KeysCard**: the list of keys in columns. kodiff.

### Content

- **Prose**: rendered Markdown in the look of koa 2: code with no
  chip and no fill, tables with no lines, quotes with a 2 px bar.
  koa (replies, user messages, comments' text in kodiff).
- **CodeBlock**: the code font at a 16 indent, with "Show N more
  lines" as a text row over 15 lines.
- **DiffLines**: a small diff with its tints and no frame (a
  step's edit). kodiff's own diff is `@pierre/diffs`.
- **Image**: its own surface, 4 radius, no frame; "name ·
  removed" as text when it is gone.
- **Dots**: the three working dots.

## Not components of the library

They are wrapped by a page and keep their own code: koa's
streaming transcript and its scroll state; CodeMirror;
`@pierre/diffs` and `@pierre/trees`. The library gives them the
tokens.

## The code's structure (the top-level session, 2026-12-10)

- The package is `webview/ui/`, beside the SDK.
- Each program bundles it with its own esbuild at build time; an
  installed program needs no `node_modules`.
- React 19: `react` and `react-dom` only, one exact pinned
  version. No Preact, no component framework.
- The library is unit 0 of the koa 2 work (koa2-mgr), with koa 2
  as its first user. kodiff and konfigure move after koa 2's
  first units land, in units of their own agents.
- koa2-mgr asks for a catalogue entry before it builds a
  component that is not listed here.

## The user's decisions (2026-12-10)

1. One Popup shape for all pages, including kodiff's menus, floating
   tree and keys card. The corners use the popup radius.
2. konfigure takes the library's look as it is. Its own
   differences (the bottom action bar, the cards for questions,
   its fields) are designed again on the library's components
   before its unit starts; that design is not made yet.
3. koa 2 first, kodiff and konfigure after it.

## Not done

No mockup page for the catalogue yet. The entries are from the
three notes as the designer remembers and read them today; the
konfigure notes were not read again for this file.

## Styles, not components (agreed with the build, 2026-12-10)

Prose, CodeBlock, Option, Dots, RunLine, NoticeLine, DiffLines and
Image are CSS of the library that a page's own DOM wears: koa's
transcript writes its DOM itself. The entries for the parts that
the build's inventory added are in `../koa2/NOTES.md`, "Rulings on
the build's inventory", until this catalogue takes them in.
