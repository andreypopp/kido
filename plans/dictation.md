# Dictation

The user speaks, and the words go as text to the field that has the
keyboard. The recognizer knows the terms of the shown topic, so it
writes the names that the user and the agent use. This plan is the
design until the code exists. It builds on voice chat
([design-app.md](../docs/design-app.md), "Voice chat"): the microphone,
the key in the Keychain, the voice card ("the strip" below) and the
`ko:app` voice module.

**Local sessions only.** Dictation sends sound and terms to OpenAI with
the same key as voice chat, so voice chat's rule applies until the user
decides otherwise: in a pane of a remote session no dictation starts, and
nothing of that session goes to OpenAI.

**The engine** is not fixed: the recommendation is two OpenAI
recognizers and a correcting pass (section 7), to be decided after
the user's own recordings. The design of the other sections does
not depend on it.

## 1. What it is

Dictation is a way to type. The text goes to the caret of the field
that has the keyboard; the user reads it, edits it and sends it.
Dictation never presses Return and never sends.

It is an input method, not a feature of each field: Kido.app writes
through the text input interface of the first responder
(`NSTextInputClient`), as a Japanese input method does. So one
mechanism serves every field, and a field needs no code:

- **A page field** (koa's composer first, also its reply fields, its
  question fields and kodiff's comment field): the web view is the
  client. koa's composer is CodeMirror, which handles a composition:
  its key bindings already wait outside one (`koa/page/composer.ts`).
- **The palette and Prompt mode:** their `NSTextView`.
- **A terminal pane:** `PaneView` is the client. The final text is
  one paste with no Return, so a shell runs nothing and "!" expands
  nothing.
- **No field:** when the first responder takes no text (its
  `inputContext` is nil: a page with no focused field, a list), the
  key beeps and nothing records. Kido.app asks the page nothing.

A spike (`~/Workspace/dictation-ime-spike`) proved marked text and
`insertText` from the app in a `WKWebView` and in koa's real
composer, with public API only.

**A dictation writes spaces, never a line break,** in the marked
and in the final text, in every field: a line break in either loses
text in koa's composer, and it is a Return in a terminal.

Rejected: a hook in each page (`window.__koDictate`). It needs code
in each app and each field, and the palette and a terminal need a
second path.

## 2. Start and stop

One key, with two uses (the manager chooses it with the keys of
voice chat; the designer can change it):

- **Hold:** the dictation runs while the key is down and ends at its
  release.
- **Press:** a press shorter than 300 ms starts a dictation that
  runs until the next press.

The other ends:

- **Return** ends the dictation and writes the final text. Kido.app
  takes the key before the web view: its key-down, its repeats and
  its key-up never reach the field, because a Return directly after
  the final text would send it. A second Return sends.
- **Escape**, taken in the same way, cancels: the field gets its
  text of before the start. A dictation over a selection replaces
  the selected text, so Kido.app reads that text at the start and
  inserts it again at a cancel. The undo history then holds one step
  more (the text out, the text in); that is accepted, because the
  field's text is whole and no undo loses a word.
- **The field loses the keyboard** (a click elsewhere, another pane,
  window or application, another topic or view in koa, a float that
  opens): the dictation ends. For the web view, the place is its
  `resignFirstResponder`. For a move between two fields inside one
  page, a script of Kido.app in the page listens to `focusin`,
  `focusout` and `compositionend` and reports them. Kido.app keeps
  its own state of the dictation: the web view's `hasMarkedText` and
  `markedRange` do not tell it. The words belong to the field where it
  started, so the text is written there and never to the new field.
  When the field is gone, the text stays in the strip with a Copy
  control until the next dictation.
- **koa changes the topic or the view** during a dictation: koa
  ends the composition before it changes the draft, so the partial
  text stays as plain text in the old topic's draft and never shows
  in the new topic's composer. The dictation ends; a final text that
  differs from that partial goes to the strip with Copy.
- **Sleep and screen lock** end it in the same way.
- **Silence:** 15 s with no speech ends it. A dictation that the
  user forgot must not record a room; this differs from voice chat,
  whose session shows its state all the time.
- A key that types while the dictation runs ends it first, then
  types, so typed and spoken text never mix inside a composition.

## 3. The text in the field

While the user speaks, the partial text shows in the field as marked
text (`setMarkedText`), the underlined text of an input method. Each
new partial text replaces it. At the end, one `insertText` replaces
it with the final text, which can differ (punctuation, a corrected
term). An engine that gives no partial text shows the words only in
the strip until the end.

- **Undo is one step:** the whole dictation is one insertion.
- **Place:** the text goes in at the caret or over the selection, as
  typed text does. Kido.app adds a space before it when the
  character before the caret is a letter, a digit or closing
  punctuation, and none after it.
- **koa's composer** sees typing: its Markdown styling, its growth
  and the dock's height follow as for typed text, so the transcript
  moves as it does for typing and no more.
- **koa changes three things** (`koa/page/composer.ts`), each also
  right for a real input method:
  - Its update listener calls `handlers.input()`, which saves the
    draft, at each change, so today each partial text is saved. It
    saves nothing while `view.compositionStarted`, and once at
    `compositionend`, so a cancel leaves no trace.
  - Text that came from a composition opens no completion: a spoken
    "at" or "slash" is a word. The key bindings already wait
    outside a composition; the completion's own trigger must too.
  - A composition starts a new undo group (`isolateHistory`), else
    CodeMirror joins the dictation with the typing just before it,
    and one undo removes both.

Rejected: only the final text in the field. The user then speaks
blind for a long sentence and cannot stop at the first wrong word.

## 4. The context: terms

A recognizer does not want prose; it wants a list of words and short
phrases that it must prefer. So the context of a dictation is its
own function of the `ko:app` voice module, beside `onVoice`:

```ts
// webview/app/voice.ts
// The terms of what `location` shows, most important first.
export function onTerms(terms: (location: string, signal: AbortSignal) => Promise<string[]>): void;
```

The wire is `GET /@rpc/@voice/terms?location=L` with a JSON array as
the answer; 404 with no registration. Kido.app asks once, at the
start of a dictation, with a deadline of 300 ms; the audio of that
time is kept, and a late or missing answer means no app terms.

Rejected: the text of `onVoice`'s `context`. It is prose for a model
that talks (the agent's state, cut messages), it is cut to 800 bytes,
and its stream runs only for a voice session. An app with a text
field and no voice requests can also give terms alone. The
measurements agree (section 7): a list helps a recognizer, and prose
with the list makes it worse. Only the correcting pass reads that
text.

**Who gives what.** Kido.app owns the microphone and composes the
list; a term is one line, at most 64 bytes:

1. The user's own terms, the setting `app.voice.terms` (a list in
   Kido's configuration, such as "koa", "Kido", "ko").
2. The app's terms, at most 100.
3. Kido.app's own: the names of the session, the window and the
   pane's directory.

Equal terms (without case) appear once, at their first place. A
term is one line with no `<` or `>`; Kido.app drops any other. The
list is cut to what the engine takes.

**koa's terms**, for the shown view, from the same text that voice
chat's context may hold (the shown topic's messages of the user and
the agent's posts, never tool input or output, thinking, file
content or another topic's messages):

- the topic's name, and the names of the session's other listed
  topics and of its live subagents;
- from the newest 30 messages: the text of each code span; each word
  with a capital letter or a digit inside it, or with `_`, `-`, `.`
  or `/` inside it (`VoiceSession`, `ko_client`, `gpt-live-1.2`); the
  last part of each path; each capitalized word that does not start
  a sentence.

The order is the newest mention first, then the number of mentions.
A subagent's view gives its name and the terms of its task's first
line; the Inbox gives the topic names. koa computes the list at the
call and keeps none.

**Other apps and terminals.** kodiff gives the last parts of the
diff's paths. A terminal pane gives nothing of its own: Kido.app's
names (3) and the user's terms (1) apply, and the screen's text is
never read, as in voice chat.

**What leaves the Mac.** To OpenAI: the audio of the dictation, the
term list, the recognized text, and the topic's context text of
voice chat (section 7), also when no voice session runs. Nothing
else. The first dictation says this once.

## 5. One microphone

Kido.app has one microphone and one owner of it. The owner gives the
input to one reader at a time: a voice session or a dictation.

- **A dictation starts while voice chat runs:** the session stays
  connected, its input is muted and its speech is silenced for the
  time of the dictation, and the dictation reads the open
  microphone. No dictated word reaches the voice model. At the end,
  the mute returns to what the user had set. The session's cost goes
  on.
- **Voice chat starts while a dictation runs:** the dictation ends
  first, with its text written, then the session starts.
- A running request of voice chat goes on; its result waits for the
  end of the dictation and is then spoken.

Rejected: the voice model's own transcript as the dictation. It has
no terms, and the model would answer the dictated words.

## 6. Reuse

- **From `VoiceLive`:** `DeviceAudio` (the microphone, the device and
  route changes, sleep), the level (`Floor.swift`), the credential
  closure and the trace with no words.
- **To generalise:** the microphone's ownership moves out of
  `VoiceSession` into one owner in the package. The package gets the
  protocol `Recognizer` beside `VoiceModel` (start with terms and a
  language; audio in; partial text, final text and one end out) and
  the observable `Dictation`, which holds the state, the level and
  the text and knows no field.
- **From the strip:** the panel, the level and the notices. A
  dictation is one more state of the strip (section 8).
- **iOS:** the package (`Recognizer`, `Dictation`, the audio), and
  `onTerms` through koa's schema. The insertion into a field is each
  platform's own: on iOS the client's own composer.

## 7. The engine and the language

The measurements of `voicelive` (`~/Workspace/dictation-spike`; 75
synthetic recordings with 108 spoken terms; real speech will be
worse). "Exact" is a term spelled exactly:

| Recognizer | Exact, no terms | Exact, terms | Wrong plain words | End to final | Partial text | Price for a minute |
|---|---|---|---|---|---|---|
| OpenAI `gpt-live-transcribe` | 18% | 75% | 3.8% | 1.06 s | yes | $0.017 |
| OpenAI `gpt-transcribe` | 17% | 64% | 1.8% | 0.92 s | no | $0.0045 |
| Apple `DictationTranscriber` | 0% | 47% | 11.8% | 0.32 s | yes | free |
| Apple `SpeechTranscriber` | 6% | 6% | 8.4% | 0.31 s | yes | free |

- The term list is what helps. For OpenAI the list (`keywords`)
  beats the topic as prose (`prompt`: 31% and 33%), and the list
  with the prose is worse than the list alone. So `onTerms` is the
  right contract, and no recognizer gets the `onVoice` context.
- Apple takes at most 100 short phrases, and only its
  `DictationTranscriber` reads them; it never wrote "koa".
- No recognizer put a term into a sentence that had none.
- **A local step, with no model and no delay:** when a run of
  recognized words has the letters of a term ("session view dot
  swift"), Kido.app writes the term. It raises the two OpenAI
  recognizers to 84% and 83%. It is a pure function of the package,
  for the final and the partial text.

- **A list from a program works:** the words of the topic's text
  that no dictionary has, or that have `.`, `_`, `-`, a digit or an
  inner capital, give 64%, and 81% with the local step (a list made
  by hand: 75% and 84%). koa's rule of section 4 is this without the
  dictionary, which koa does not have on every host; short plain
  names such as "ko" and "koa" come from the user's own list.
- **A correcting pass** (`gpt-6-luna`, one request after the final
  text, 0.5 to 0.7 s more, about $0.00004 for a sentence) needs the
  topic's text, not the list. With it and the local step:
  `gpt-transcribe` 93% (27 terms repaired, none broken, no plain
  word made wrong), `gpt-live-transcribe` 90% (one term broken, five
  plain words made wrong), Apple 65%. Apple's text model on the
  device is not usable: it puts the list's terms into the sentences.
- **The user's real errors** did not occur with synthetic voices, so
  no recognizer is proved against them. Given the wrong text, the
  pass with the topic's text repaired "waste mode" to "voice mode" in
  3 of 3 tries, and never "counter topic" or "R terms".

**Two properties, two engines.** No one engine has both the text
while one speaks and the best final text. So a dictation has two
readers of the same audio:

- **The eye:** the partial text, shown as marked text. It never
  stays in the field.
- **The text:** the final text, from `gpt-transcribe` over the kept
  audio with the term list, then the local step, then the
  correcting pass: 93% of the terms exact and 1.8% of the plain
  words wrong, 1.6 s after the last word.

The eye, two candidates:

| | `gpt-live-transcribe` | Apple `SpeechTranscriber` |
|---|---|---|
| Terms in the partial text | 75% with the list | 6%; it reads no list |
| Wrong plain words | 3.8% | 8.4% |
| The jump at the end | a few terms and the punctuation | most terms and each tenth word |
| Cost | $0.017 for a minute more | free |
| Leaves the Mac | the same audio and list as the text half | nothing more |
| New code | a second use of the same OpenAI connection code | a second framework, its model download and its permission, not tested with a microphone |

**Recommendation: `gpt-live-transcribe` for the eye.** The user
reads the partial text to stop at a wrong word; a partial text
with the terms wrong teaches the user not to read it, and a large
replacement at the end looks like a fault. Both halves then use one
key, one privacy statement and one kind of code. Apple's reader
stays possible behind `Recognizer` when the cost matters more.

**The cost of the hybrid.**

- **Code:** `Recognizer` stays one protocol. `Dictation` takes two
  values of it, `eye` and `text`; the same value for both is the
  single engine, so no second design exists. New are the kept audio
  of one dictation (a bound of 5 minutes ends the dictation) and the
  pass.
- **A failure of one half** never loses words. With no eye, the
  field shows nothing until the end and the strip shows the level;
  the final text comes. With no text half, or none within 4 s of
  the last word, the last partial text with the local step is
  written as the final text. With no pass, or none within 1.5 s, the
  text without it is written. Only both halves failing is the error
  "The recognizer failed."
- **The jump:** the final text replaces the marked text in one
  insertion, 1.6 s after the last word. With the recommended eye it
  changes a few terms; the field does not change its height in the
  common case.

**The correcting pass** (`gpt-6-luna`) reads three things: the raw
final text; the term list (at most 100 terms); and the topic's text,
which is the first text of `onVoice`'s `context` for the location
(at most 800 bytes, with voice chat's privacy rule). The recognizer
needs the list and the pass needs the text, so `onTerms` is not the
only context of a dictation; no new function is necessary. A pane
that gives no context text gets no pass: with the list alone the
pass failed in its test. The pass changes the final text only.

All numbers are synthetic speech. The user records about 15
sentences; the engines are fixed after that (question 1).

The language is the setting `app.voice.language` (`en-US` by
default), one language for a dictation. Another language works when
the engine has it and the user sets it; there is no detection.

## 8. What the strip shows

- that it records, and for which reader (dictation, not the voice);
- where the text goes: the app and the field ("koa · TOPIC",
  "Palette", "Terminal · NAME");
- the level of the microphone, so the user sees that it hears;
- the partial text, when the field cannot show it;
- an error (no microphone, no key, the engine failed, the field is
  gone) with the text and Copy when words exist.

The designer's form for these (not yet approved by the user) is in
`app/design/voice/NOTES.md` of the design checkout, section
"Dictation". The strip is the floating card at the top right (user
decision); a dictation is a capsule at the card's place, or under
the session's card, which says "Held" and keeps its time. No money
shows anywhere. The capsule's mark is a keyboard glyph, with two
click controls, Cancel and Done, that do what Escape and Return do
(user decision). A click on them must not end the dictation as a
lost field: the panel is nonactivating and does not become key, so
the field's window stays key and the web view does not resign. Unit
1 has a test for it, and also for a click on the session's meters
(Mute and Silence) during a dictation. The strip has no
connecting state: the meter is live from the first word, while the
connection opens (1 to 1.8 s) and the audio is kept. A connection
that fails, or that is not open after 5 s, is the error "The
recognizer failed."; no words exist then, so nothing is kept.

## 9. Units

1. **Dictation in Kido.app** (`app/`; large). The owner of the
   microphone, `Recognizer` with the chosen engine, `Dictation`, the
   key, the ends of section 2, the insertion for a page field, the
   palette and a terminal, a plain state in the strip, the user's
   and Kido.app's terms. The user can try it in koa's composer.
   Tests: the package with a scripted `Recognizer` and a
   silent `VoiceAudio` (partial and final text, each end, the mute
   and return of a voice session); `KoTests` with a fake text client
   (the space rule, one undo step, the lost field); one
   `WebviewPaneTests` case for the composition in a page, with
   Return's key-up and repeat, the cancel over a selection and the
   move between two fields. No test opens a microphone or a network
   connection. The spike did not test, so the unit tests or names
   as a risk: a real input method that is active at the same time;
   koa's reply and question fields; kodiff's comment field; a field
   in an iframe.
2. **`onTerms`, koa's terms and koa's composer** (`webview/app/`,
   `koa/`; small; beside unit 1, and merged before the user's trial
   of unit 1, which needs the composer's changes). The three changes
   of section 3 and the topic rule of section 2, each with a DOM
   test: no draft save during a composition and one at its end; no
   completion; an undo that removes only the dictation; a topic
   switch during a composition leaves the partial in the old topic's
   draft and none in the new composer. The function, the path, the schema; koa's
   extraction as a pure function with its tests (order, limit, no
   tool text); kodiff's paths.
3. **The terms and the final text in Kido.app** (`app/`; medium;
   after 1 and 2). The call for the terms with its deadline and the
   composed list; the text half over the kept audio, the local step
   and the pass with the context text. Unit 1 runs with one engine
   for both halves. Tests against `KoFakeServer` and scripted
   recognizers: each failure of one half, the deadlines, no pass
   with no context text.
4. **The strip's look** (`app/`; small), after the mockup, with its
   visual tests, recorded once at the end.
5. **Close:** the decisions move into `docs/`; the plan is deleted.

## Questions for the user

1. **The engine,** after your recordings: I recommend two readers
   at OpenAI, `gpt-live-transcribe` for the text while you speak and
   `gpt-transcribe` with the correcting pass for the final text. It
   costs about $0.02 for a minute, and the audio, the terms, the
   text and the topic's context text leave the Mac. The alternative
   for the text while you speak is Apple's recognizer on the device:
   free, but its terms are wrong until the end.
2. **The key:** hold and press on one key? I recommend both.
3. **Partial text in the field** (underlined, replaced at the end)?
   I recommend yes.
4. **Return** during a dictation only ends it, and a second Return
   sends? I recommend yes: nothing is sent unread.
5. **A terminal** in the first version, as a paste with no Return?
   I recommend yes.
6. **Your own term list** as a setting? I recommend yes; it is the
   one source that works in every pane.
