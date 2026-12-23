# Voice chat: the card at the top right (2026-12-22; the user approved the card; the dictation capsule is not approved)

The user, after the first live trial of voice chat: "It looks not
bad, but I think we need to redesign this thing we show on the top
right. Ask designer to provide better mock-ups for this surface."

The surface was a plain strip of text and buttons. The card is built
(`app/App/VoiceCard.swift`); the dictation capsule is not.

- `index.html`: today's strip and its faults, the card on a
  maximized Kido window with six states, every state of its head
  line, and dictation. It has a Dark box; `#dark` in the address
  opens it dark, and `?only=today|card|heads|dict` shows one
  section.
- `shots/`: each section as an image, light and dark
  (`render.sh` makes them).
- `voice.js`, `voice.css`: the drawing. The sidebar and koa's page
  in the scenes are captures of the app (`img/`); only the voice
  surface is drawn.

## The user's decisions (2026-12-22)

The first mockups had three directions for the place (a bar over
the screen, the menu bar, a capsule on the pane), with the
speeches in a card on demand. The user answered:

- "let's not show much money is spent please, this is gross": the
  surface shows no money, in no part.
- "I think card at the top right was ok and I liked that we show
  both our speech and agent's speech": the surface stays a card at
  the top right of the screen, and both speeches are always in it.
- "Mute and Silence acceptable as a click on the two meters": the
  card has no Mute and Silence buttons.
- For dictation: "a glyph and click controls", not the word
  "Dictation" with key hints.
- The card as drawn (section "The card" of `index.html`,
  `shots/card-*.png`), with the two meters as the Mute and Silence
  controls: approved for the build. In the topic "Voice mode", to
  the top-level session's question "Shall I build this card,
  including the clickable meters instead of Mute and Silence
  buttons?", the user answered "Yes".
- The dictation capsule as redrawn is not approved. The top-level
  session brings it to the user when the dictation is to be built.

So the three directions are not chosen. They stay in `index.html`
behind `?only=scenes|states|all|rest|rec` and in `shots/earlier/`,
as a record.

## The faults of today's strip

1. It does not look like Kido: a box of text lines with stock
   buttons. Every other chrome of the app is a capsule or a card
   with glyphs.
2. The open microphone is only the word "Listening". Nothing shows
   sound: the user cannot see that the microphone hears them, or
   that it is muted, without reading.
3. Every line has the same weight: the state, the target, the
   time, what was said and the requests.
4. Its height follows the text, so it changes while somebody
   speaks. A long request takes four lines.
5. "Stop Listening" stands beside every request, as big as the
   session's own controls. The strip has four similar verbs: Mute,
   Silence, Stop, Stop Listening.
6. It shows the money that the session has spent (the user refused
   it).

## The card

The panel stays what it is: a floating panel that takes no
keyboard focus, over every app and every Space, at the top right
of the screen, 16 pt from the edges, and the user can move it. New
is its form.

- **Surface:** 368 pt wide (its own width, not the notice card's
  360 pt: the head line needs it), and the notice card's look: 12 pt radius, the
  pane's paper mixed 8% toward the text colour, the 0.5 pt edge of
  the capsule family, the lifted shadow. Text 12/16.
- **Head line** (26 pt): the state cell, the target, the time,
  Stop. The rules of each are under "The parts".
- **You** and **Voice**: the last words of each, with the label in
  11 pt secondary in a 40 pt column. "You" is always two lines
  high and "Voice" always three, so the card's height does not
  change while somebody speaks. The start of a longer text is cut,
  so the newest words show. The newest of the two speeches has the
  label ink; the other has the secondary ink.
- **Requests**, only while some run: a 0.5 pt line, then two lines
  for each request: the agent and the topic in 11 pt secondary
  with "Stop listening" as accent text at the right, then the
  request's text on one line with its tail cut (the whole text is
  the tooltip). The rows are in the order of their start and do
  not move. The card shows four; for more, one line "2 more"
  (11 pt secondary, one 16 pt line, 6 pt under the last request, on
  the text's left edge) stands under them, and a waiting request takes
  a row when one ends. The card's height changes only when a
  request starts or ends.
- **A problem** is one sentence in the failure colour on its own
  line under the head line, at most two lines. The card is higher
  by that line while the problem stands. It is only for a note
  that does not end the chat. A failure that ends the chat stays
  an alert, as today. "Reconnecting" is the word in the state
  cell alone, with no sentence. The line goes when a new model
  connection is live, or with the first words of the first
  utterance of the user that starts 5 s or more after the line
  appeared (so a note that comes while the user talks is not gone
  before it is read; the rule compares two instants and needs no
  timer). A new problem replaces the line. The card is then lower
  once, by the line; that is the problem's end, not a change with
  speech.
- **Stop** (⌥⌘V) is the square at the end of the head line. The
  card has no row of buttons: Mute and Silence are the two meters.

## The parts

**Two meters replace the state word.** Each is a 16 pt glyph in a
22 pt slot and four level bars (2 pt wide, 2 pt apart, 2 to 14 pt
high; a 2 pt dot is silence).

- The microphone's meter has the label ink. Its bars show the level
  of the sound that Kido sends.
- The voice's meter has the secondary ink while the voice is
  silent, and the accent while it speaks. It is the only accent in
  the head line, so "the voice speaks" shows without a word.
- The levels are true: the same input and output levels that
  `VoiceTrace` logs, from -60 dBFS (a dot) to 0 dBFS (14 pt). The
  four bars are the last four samples, 80 ms apart, the newest on
  the right, so a still picture also shows sound.
- With Reduce Motion the meter is read every 250 ms in place of
  every 80 ms. The level is information, so it stays.
- Nothing else moves: no pulse and no breathing.

So: listening is two quiet meters; "you speak" is high bars at the
microphone; "the voice speaks" is the accent meter; both are both.

**A meter is the control of its side.** A click on the microphone's
meter mutes (⌥⌘M); a click on the voice's meter silences the voice
(⌥⌘.) and has an effect only while it speaks. Each has a tooltip
with its name and its shortcut. Hover: the icon button's hover of
the capsule family (label at 12%, 8 pt radius). While the voice
does not speak, its glyph is the secondary ink at 55% and its bars
are flat at 45% (the drawing is the rule; the app's nearest tone of
`Chrome` is acceptable, a new literal is not). Muted: the glyph
with the slash, the 12% fill stays as on a pressed button, and the
bars are flat at 45%, because a muted microphone sends silence.
The card has no separate Mute and Silence buttons.

**Silenced** (added for the build, 2026-12-22; the designer's, not
approved). From Silence until the user next speaks or a spoken
result arrives, the voice's meter has the glyph with the slash
(`speaker.slash.fill`) in the label ink, and flat bars at 45%. It
has no 12% fill and no hover: the fill is the mark of a button that
a second click releases, and this state has no such click. So the
slash and the stronger glyph show the state, not a colour. A click
on the voice's meter has an effect, and the meter has a hover, only
while the voice speaks. The tooltip while silenced: "Silenced until
you speak or a result arrives". A drag that starts on a meter moves
the card and is not a click.

**The state cell has one fixed width (104 pt).** It holds the two
meters, or one word in 11 pt secondary while the chat is not live:
"Connecting", "Reconnecting", "New session" and "Closing" with a
12 pt spinner (the system's spokes, as the app's other spinners; the
drawing has a ring), "Paused" with a pause glyph. The text after the cell
never moves.

**The target** has at most two parts, 12 pt, with one space
between them and no dot; the tail is cut. The first part is the
pane's title, as its sidebar row has it; no program name is added.
- A page that shows a topic: the title in secondary ink, then the
  topic in label ink, weight 500 ("@koa reference" "Release
  checks").
- An agent with no topic: the title alone, in label ink, weight 500
  ("@Worker", "fix parser", "koa").
- A pane that is not an agent: the title alone, in secondary ink
  ("Terminal"), with its note.
So the part in label ink is where the words go, and the title
always starts at the same place.
The notes "· no spoken replies" and "· takes no requests" are 11 pt
secondary and are never cut; the name before them is cut. Without
a pane: "No pane in focus". It changes in place when the focus
moves.

**The time** of the session is always in the head line: "12:34", 11 pt
secondary, tabular digits: "0:07", "12:34", and "1:02:34" from
one hour. Its cell has two widths, with the time at the cell's
right: the width of "00:00" under one hour, and the width of
"0:00:00" from one hour. So the target's cut moves once, at one
hour, and never under it. It is empty until the session is live
for the first time. **No money**
(the user, 2026-12-22: "let's not show much money is spent
please, this is gross"): no part of the surface shows a cost.

**Size.** The card's width never changes. Its height changes only
with a request or a problem, never with speech.

**Focus.** No click on the card takes the keyboard focus
or changes the target, as today.

**The build**: the designer approved its 30
captures of the real window, light and dark, for the recording
(2026-12-23). A request's row has the name that the voice speaks
("koa · Release checks"); the pane's title in that row is a
follow-up.

## Dictation: the second reader of the microphone

For `plans/dictation.md` (asked by the
design agent of voice chat, 2026-12-22). Section "Dictation" of
`index.html` (`?only=dict`, `shots/dict-*.png`) has every state
and two scenes. The designer's proposal, not approved.

**One language: each reader of the microphone has its own surface
at the top right, and the microphone's meter is its first part.**
A voice session has the microphone and the speaker, and its two
speeches. A dictation has the microphone and the keyboard glyph,
and no speech. So the two readers do not look alike, and at each
moment only one meter on the screen is live: the reader that gets
the words.

**The dictation's capsule** (the same family, 32 pt high). The
user chose "a glyph and click controls" (2026-12-22), not the word
"Dictation" with key hints:

- The state cell (104 pt, the card's): the microphone's meter,
  then the keyboard glyph (`keyboard`) in the label ink, at the
  place of the session's speaker. The meter shows the live level,
  with the rules of the meters above. The tooltip of the glyph is
  "Dictation".
- The label of the field that gets the text, in the target's
  type: "koa · TOPIC", "Palette", "Terminal · NAME". It is fixed
  for the dictation.
- Two icon buttons at the end, in the family's 26 pt form: Cancel
  (`xmark`, secondary; tooltip "Cancel (Escape)") and Done
  (`checkmark`, label ink; tooltip "Done (Return)"). They do what
  the keys do. A click takes no keyboard focus, so the field
  keeps the keyboard (the panel cannot become the key window;
  `plans/dictation.md`, section 8, has the test). While Kido.app
  is not the active application, no dictation runs, so the
  buttons never work from another application.
- It has no time and no speech rows.
- Width: 368 pt, the card's width. The microphone, the label and
  the last button stand on the card's three edges (12 pt, 110 pt
  and 356 pt from the left), so the two align when they stack.

**Its place** is the card's place, in the same floating panel.

**The partial text** is in the field (see "The marked text"). Only
when the field cannot show it, a card under the capsule shows it:
368 pt wide, two lines, always two lines high, the start cut. It
is the optional row. With the interim engine every field shows
the marked text, so the card is the rare case.

**The ends.**

- Done (Return, the key, a typed key, the field loses the
  keyboard with the text written): the capsule goes at once.
- Cancelled (Escape): the capsule goes at once. The field shows
  its text of before; nothing more is necessary.
- Ended by silence: the two glyphs dim, the bars and the two
  buttons go, and the
  label's place says "Ended after 15 s of silence" in secondary
  for 4 s. Then the capsule goes.
- An error: one sentence in the failure colour at the label's
  place: "Kido cannot use the microphone.", "Kido has no key for
  the recognizer.", "The recognizer failed.", "The field is
  gone.". It stays for 6 s or until a click (the timing of a
  transient notice). "The recognizer failed." is also a
  connection that fails or is not open after 5 s; no words exist
  then, so no text is kept.
- The capsule has no connecting state: the meter is live from the
  first word and the audio is kept, so only the first partial
  text comes late (the plan, section 8).
- A key press where nothing takes text is not a state of the
  strip: the key beeps and nothing records.
- Words exist and the field is gone: the capsule stays with "The
  field is gone." and a close control, and the card under it
  holds the text (four lines at most, then it scrolls) with
  "Copy" as accent text. It stays until the next dictation or the
  close control; Copy does not close it.

**During a voice session.** The session's card keeps its place and
its size. Its state cell says "Held" with the pause glyph, as it
says "Paused" for a locked Mac; its target, its time, its Stop
and both speeches stay. The dictation's capsule stands 6 pt under
it. At the end the dictation's capsule goes, and the session's
meters come back.

**The marked text in koa's composer.** The partial text has the
composer's own type and ink, and a 1 px underline in the accent,
3 px under the baseline. It has no fill, and the caret stands at
its end. The final text has no underline. Kido.app gives the
underline's colour with the marked text; if the web view does not
obey it, the web view's own underline (the text's colour) is
acceptable. This is not verified; unit 1 of the plan reports
which underline it got. The palette and a terminal draw
the marked text as they draw an input method's.

**Rejected:** a capsule at the caret, as macOS's own dictation. It
moves with the text and covers the line under the caret, and a
terminal has no free place there.

## Not decided, for the build

- The glyphs are drawn for the mockup. The app uses SF Symbols:
  `mic.fill`, `mic.slash.fill`, `speaker.wave.2.fill`,
  `stop.fill`, `pause.fill`, `keyboard`, `checkmark`, `xmark`.

## The key and remote sessions (2026-12-23)

The user decided, in one day: first that the OpenAI key comes from
the ko server of the pane in focus, then that this is "too
complicated". The final decision: Kido.app keeps the key in the
Keychain of this Mac, and voice chat works only in sessions of the
local server. The designer's forms for the server's key ("Switching",
"No key", the waiting line, "waits in SESSION") are withdrawn with
it; nothing of them is built. The forms below are the build's
proposal with the designer's corrections; the user has not seen
them.

**The key.** Menu and palette: "Add OpenAI Key…" while no key is
kept, "Replace OpenAI Key…" while one is, and "Remove OpenAI Key".
The key's sheet says what OpenAI receives, and the cost with no
number (the user's "no money" rule): "OpenAI charges the key's
account for each minute, silence included."

**A remote session during a chat.** When the focus is in a pane of
a remote session, nothing goes to OpenAI, the microphone is not
heard, and the chat stays open.
- The state cell: "Paused" with the pause glyph, as for a locked
  Mac.
- The target: "Remote session", in the form of "No pane in focus"
  (the target's size, secondary ink). The pane's title does not
  show: no words go to that pane.
- One line at the problem line's place, in secondary ink, not in
  the failure colour: "Voice chat works only in local sessions."
  It is a note that does not end the chat, so it has the problem
  line's place and makes the card higher by one line. It stands
  while the focus is in a remote session and goes when the focus
  is in a local pane; the rule of 5 s and the user's speech does
  not end it.
- The time goes on. The two speeches stay as they are, both in
  secondary ink.
- A request's result is spoken at once, also in this state (the
  build, 2026-12-23), so its row needs no note.

**A start in a remote session.** A stock alert. Title: "Voice chat
works only in local sessions". Text: "Select a local session. Then
start the voice chat again." Button: "OK".

**The build of the remote state**: the
designer approved its four captures on 2026-12-23
(voice-remote/testRemote.*). Measured: the pause glyph, "Paused",
the target's start, the time and Stop stand where they stand in the
approved "Paused" card; the note line, the target and both speeches
have the one secondary ink; the card is 20 pt higher by the line.
