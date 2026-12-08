# Page panes: placeholders and Force Close Pane (2026-12-07; the user decided the points under "The user's decisions", the rest is the designer's)

For `plans/webview-panes.md` (Q7 and D7). `mockup.html` beside
this file has nine tiles and a Dark box. A page pane has no terminal; when its program
ends, the pane goes at once, and a program that does not start leaves no
pane.

## The placeholder

The plan changed after the first version of these notes (the
user): a page pane has no output tail and no dead state. When its
program ends, the pane goes at once; a program that does not start
leaves no pane. So the placeholder has no tail, no death line and
no Close Pane button.

One native view for every case in Kido.app: the pane's theme
background, and a column in the pane's centre, 340 pt wide at
most, text centred. Nothing in it takes keys but its one button.

- **Title**: the pane's status title, 13 pt semibold, primary.
- **Line**: 12 pt, secondary; one sentence. A failure's line is
  `systemRed`.
- **Button**: one stock small button, 12 pt under the rest.

| Case | Line | Button |
| --- | --- | --- |
| The page is not ready, first 400 ms | Nothing at all: the plain background. | |
| Not ready, from 400 ms | A 16 pt spinner alone, with no title and no text, for as long as it takes (the user). | |
| The page did not load | "The page did not load." in red, then the web view's reason in secondary. | Reload |
| Pages are off (`app.webview.enabled: false`) | "This pane shows a page, and pages are off in Kido's configuration." | Open Configuration (the existing `open()` of the file) |

**A page that was shown and stops serving** (the designer,
2026-12-08, asked by the build). The rows above are for a page
that has not loaded yet. When a page that is on the screen loses
its program's `serving` (the program ends after a close, or it
starts again), the app keeps that page on the screen, unchanged
and with no dimming, for 400 ms. In most cases the pane goes in
that time, with no animation, and the user sees no blank pane.
After the 400 ms the page gives way to the spinner on the plain
background at once, with no blank stage: the blank stage exists
only to hide a fast first load. When the program serves again,
its new page replaces the old page or the spinner, with no
animation.

When the page becomes ready, the placeholder goes with no
animation. A pane with the placeholder has the normal focus
treatment, hover toolbar and close paths.

**ko_tui.** Text only, from the pane's first cell: row 1 the title
in bold; row 2 "This pane shows a page. Open it in Kido.app." dim.
Text is cut at the pane's width. No keys but the prefix commands.

**iOS.** The same column at the system's sizes (17 pt semibold
title, 15 pt secondary line): "This pane shows a page. Open it in
Kido on a Mac." No button.

## A page program that fails (Q13, the user's decision)

The user decided: the server keeps the page program's stdout and
stderr; when the program exits with a status that is not 0, or by
a signal, the app shows the exit status and that output for the
pane that went. The presentation below is the designer's.

**The notice.** The pane area's notice card, in the Kido window
that showed the pane's ko window; when no window shows it, the
first window of that session; with no window of the session, only
app.log.

- Title: "koa exited with status 127", or "koa ended by SIGKILL".
  The name is the pane's status title, or the command's first word
  when the program set no title.
- Text, one line, secondary, cut at its end: the last line of the
  output that is not empty ("sh: koa: command not found"). With no
  output: "It wrote no output."
- Buttons: **Show Output** (not there with no output), and a close
  ×.
- It does NOT go by itself: the pane went without the user, and
  the reason must not go with it. A click on ×, or Show Output
  then Close, ends it. It is written to app.log with the output.
- Several: the cards stack, the newest lowest, three at most; more
  are counted in a line "2 more" above them, which shows them on a
  click. A pane that fails again adds a card; nothing merges.
- The notice never takes the focus. The palette has "Show Last
  Program Output" while one is there, for the keyboard.

**The output sheet** (Show Output), on that window, 560 pt wide:

- Title: the notice's title. Under it, secondary: the command line
  as started, and the time ("koa --resume · 14:02").
- The output in a scrolling box: the pane's font at 11 pt, on the
  theme background with a 0.5 pt edge and 8 pt radius, 12 to 20
  lines high as the text needs, scrolled to its end, selectable,
  wrapped. The server's cap applies; when the output was cut, a
  first line says "… the earlier output is cut" in the secondary
  tone. Control bytes are shown as text, never run.
- Buttons: Close (Return, Escape), Copy (the whole output), and
  for a local server Show ko's Log.
- Close ends the notice too.

A status of 0 shows nothing: the pane only goes. A pane that the
user closed (Close Pane, Force Close Pane) shows nothing, whatever
the status.

### Details for the build (the designer, 2026-12-08)

- **Place**: the cards use the existing anchor of the pane area's
  notices (bottom right), not the centre that the mockup's tile
  draws.
- **Width**: a failure card is as wide as its text needs, 420 pt
  at most (the other notices keep 360 pt) and never wider than
  the pane area less its margins. The title and the line are one
  line each and are cut at their end; Show Output and × keep
  their size. The cards of one stack are right-aligned.
- **"N more"**: a click shows every card in the stack, the newest
  lowest. When they are higher than the pane area, the stack
  scrolls. It stays open until three or fewer cards are left; then
  the line goes. There is no list or chooser.
- **"Show Last Program Output"** is in the palette only while a
  card WITH output is there. It opens the sheet of the newest such
  card, also when a newer card has no output. With no such card
  the entry is not there.

## Force Close Pane

- **Name**: Force Close Pane.
- **Where**:
  - The menu: the Option alternate of Close Pane (Option-Command-W),
    as the system does for Force Quit. It is there only when the
    focused pane has a `closeable` root; for another pane the
    alternate is not there and Option changes nothing.
  - The palette: "Force Close Pane", after Close Pane, for the
    same panes only.
  - Option-click on a close control (the sidebar row's, a float's,
    the tab's for a one-pane window) is a forced close for such a
    pane.
- **The question**, always asked, also when nothing seems to run,
  because the program can have a draft that the app cannot see. A
  sheet on the window (on the float for a float):
  - Title: Force close “NAME”?
  - Text: "The program gets no chance to save or to ask. Changes
    that it has not saved are lost." With child panes it goes on:
    "Its N child panes close too."
  - Buttons: Force Close (Return), Cancel (Escape).
  Then `DELETE`.
- **Close Pane while a close has no answer** (the intent is
  pending): no second message. A sheet:
  - Title: “NAME” has not answered
  - Text: "Kido asked the program to close. It can be busy, or it
    can be stuck. A forced close loses changes that it has not
    saved."
  - Buttons: Force Close (Return, the default; the user), Wait
    (Escape).
  Force Close here sends `DELETE` with no second question.
- No hint notice while a close is pending (the user).
- A program that acked and then shows its own question is not
  pending: Close Pane again is a new intent, and only Force Close
  Pane ends it without the program.
- ko_tui has no such command: its kill-pane is the forced close.

## The user's decisions (2026-12-07)

1. The wait: blank, then the spinner. No text.
2. Pages off: the button opens the configuration file.
3. Force Close Pane: the Option alternate of Close Pane
   (Option-Command-W), the palette, and Option-click on a close
   control.
4. Force Close Pane always asks.
5. When a close has no answer, the default button is Force Close.
6. No hint notice for a close with no answer.
7. A page program that fails: the app shows the exit status and
   the captured output (through the top-level session).
8. The failure notice stays until the user closes it, and the
   output is in a sheet (through the top-level session).

## Not checked

The mockup was looked at in light only. The texts of the web view's load
failures, the server log's path and the tab's close control were not
read in the code.
