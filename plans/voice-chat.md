# Voice chat

The user talks with Kido.app. One voice session runs for the app and
follows the focus. The app of the focused pane gives the voice model
a short context and takes spoken requests; its result is spoken
later. This plan is the design until the code exists; then its
decisions move into `docs/` and the plan is deleted.

## The facts that the design rests on

- GPT-Live's delegation event (`session.delegation.created`)
  carries an id and no text or argument. So the client builds the
  request from the transcript events, and the voice model cannot
  name a target: the focus is the only router. The client gives text
  back with `session.commentary.append` (spoken, in the model's
  words) or `session.thinking.append` (known, not spoken), with the
  delegation's id or `null` for session context.
- Context is append-only. A new context is a `thinking.append` that
  says what it replaces; the old text stays in the model's history.
  The model takes 1.2 s to absorb 100 tokens and 2.4 s for 450, and
  an append over 500 tokens is lost. So context is short.
- GPT-Live costs $0.05 for each active minute, silence included.
  Standby exists only for WebRTC. The primary WebSocket takes the
  project key; Live has no short-lived client credential.
- Measured by `voicelive` (few runs, synthetic English speech): two
  delegations can be open at once, and a result with the older id
  is spoken after a newer delegation. A focus update of 90 tokens
  is absorbed in 0.7 s, and the questions after it used the new
  context. No context update caused speech or a delegation. Not
  tested: a hostile instruction in the context, other languages,
  accents and code words.
- The captions are not a complete record: after an interruption the
  model once spoke for 8 s with no transcript event. The delegation
  event can also come before the last words of the transcript, so
  the library waits until the transcript is quiet for 0.3 s.
- The library `VoiceLive` (`~/Workspace/voicelive-spike`) owns the
  session, the captions, the audio and the delegations behind the
  protocols `VoiceModel` and `VoiceAudio`. The host gives it a
  credential closure and a `Focus` (an id, a label, a context and a
  handler), settable while the session runs. It imports nothing of
  Kido, so an iOS app uses it unchanged.
- A native client already calls an app's server through the proxy
  route (`ko_client_webview_fetch`: GET and POST, a streamed
  response, local and remote). The phone reads koa's wire this way.
- A page pane's location is its view state (docs/design-webview.md,
  "The location"). koa's location names the shown topic (`topic=`)
  and the shown subagent or job (`record=`), and Kido.app already
  observes it.

## 1. The SDK

The SDK is in the server module only: one registration of `ko:app`.

```ts
// webview/app/voice.ts, exported by "ko:app" on the server side
export type VoiceUpdate =
  | { type: "say"; text: string }       // spoken, in the model's words
  | { type: "note"; text: string }      // known to the model, not spoken
  | { type: "location"; location: string }; // later requests go here
export type Voice = {
  // Each yield replaces the context of this location.
  context(location: string, signal: AbortSignal): AsyncGenerator<string>;
  // The return is the end of the request; a throw is its failure.
  request(location: string, text: string, signal: AbortSignal): AsyncGenerator<VoiceUpdate>;
};
export function onVoice(voice: Voice): void;
```

`onVoice` registers while the bundle evaluates, as `onInit` does, and
at most once. `location` is the path and query that the client
shows. `signal` is the request's signal: it finds the pane's tree
through the accessor of `onInit`, and its abort means that no client
listens for this result any more.

koa (`koa/koa-main.ts`):

```ts
onVoice({
  context: (location, signal) => view(signal).voiceContext(shown(location), signal),
  request: (location, text, signal) => view(signal).voiceRequest(shown(location), text, signal),
});
```

kodiff (`kodiff/kodiff.ts`; its page starts to write `file=`):

```ts
onVoice({
  async *context(location) { yield reviewSummary(review, fileOf(location)); },
  async *request(location, text) {
    review = addComment(review, { file: fileOf(location), place: { type: "file" }, text });
    yield { type: "say", text: "The comment is on the file." };
  },
});
```

**Why the server and not the page.** A request outlives its page: a
hidden page is released, a page reloads, and the phone has no page.
The server half lives as long as the pane. The one fact that only
the client has, the shown view, is the location of each call.
Rejected: a `window.ko.voice` bridge in the page, which ends with
the page and which the phone cannot call. An app that wants more of
its view in the context puts it into its location.

**The cases.**

- Two windows or two devices on one pane: each client process has
  its own voice session and sends its own location. The server holds
  no voice state between calls.
- A remote server and a runtime: the proxy route, as for the page.
- `/restart` or a server that ends during a request: the stream ends
  with no `end`. Kido.app says once that it lost the app, and never
  sends the request again, because the app can already have it. A
  page-only reload does not touch the server's streams.
- A pane that is not a `ko:app` app: section 5.

## 2. The transport

Kido.app calls two paths of the app's own server through the proxy
route. They belong to the `ko:app` runtime, as `/@rpc/@upload` does:

- `GET /@rpc/@voice/context?location=L`: an event stream. Each
  `data:` event is one context text as a JSON string.
- `POST /@rpc/@voice/request` with the JSON body `{ location, text }`:
  an event stream of `VoiceUpdate`, then `event: end`, or
  `event: fail` with `{ message }`.

Both answer 404 with no `onVoice`, wait for the inits and answer 503
during a stop, as a call does. They carry no build identity: the
runtime owns this wire, and Kido.app and an app have separate
releases, as with `window.__koFind`. The browser runtime gets no stub
for them. `koapp schema` adds the two paths when the app registers,
so the phone generates its client from `koa/openapi.json`. Closing
the connection is the cancel.

**New on the wire.** No route of ko, no `unsafe`, no C function, no
crate and no npm package. New are: the two runtime paths above; the
settings `app.voice` in `ko_config/src/app.rs` (the voice name;
`make schemas`); the microphone usage text of Kido.app (its hardened
runtime is off, so it needs no audio-input entitlement now); one
Keychain item.

Rejected: the request as a ko message with the result as a status
record. The message queue has no result, and the server never reads
a message's text.

## 3. The context

Kido.app composes one text and sets it as the library's focus
context; the library appends it with the words that end the earlier
one. The context at the start goes into `session.input`. The text:

    Focus: pane "TITLE", window "NAME", server NAME. App: koa.
    Takes requests: yes.
    <the app's text>

Kido.app cuts the app's text to 1000 characters (about 250 tokens,
2 s to absorb), skips a text equal to the last one, and sends at
most one text each 2 s. It opens a pane's context stream only while
a voice session is live and that pane has the focus.

koa's text, by the shown view:

- A topic: the topic's name; the agent's state (idle, working with
  the title of its current step, waiting for an answer); the number
  of queued prompts of the topic; then the newest messages of the
  topic (the user's messages and the agent's posts), newest last,
  each as plain text cut to 300 characters, as many as fit.
- The Inbox: the session's name and the listed topics with their
  unread counts, at most 10.
- A subagent's view: its name, the first line of its task, its
  state and its last reply, cut.
- A job's view: the command's title, its state and its exit code.

koa yields a new text when a message or a post of the shown view is
complete and when a run starts or ends, not for each streamed
delta.

**Privacy.** OpenAI gets the microphone audio, the context text and
the result texts. It never gets thinking, tool input or output, file
content, attachments, a job's output, the messages of a topic that
is not shown, or terminal content. A user whose koa runs on another
provider thus sends the shown topic's messages to OpenAI while voice
is on; the first start says so once.

## 4. The result of a koa request

`voiceRequest` files the text as a send of the shown view's
composer, by the path of the page's `prompt`: in a topic, a prompt
of that topic, a steer while the agent works (the mode of Return);
in the Inbox, a prompt of a new topic, and the first update is
`location` with that topic, so Kido.app sends the later requests
there while the pane still shows the Inbox; in a subagent's view, a
message to that subagent. A job's view takes no request: `fail`.

- **Posts.** Each complete post into the request's topic, from the
  message's delivery on, is one `say`. A post into another topic is
  a `note` that names the topic. In a subagent's view the `say` is
  the last prose of its run.
- **The end.** The stream ends when the turn that took the message
  settles, after koa's post reminder, with no queued prompt of the
  topic left.
- **A long turn.** A `note` with the title of the current step, at
  most one each 15 s, so the model can answer "is it done?". koa
  sets no deadline, and Kido.app sets none. A result that comes
  after the user stopped the session is not spoken. It is in its
  topic, unread, and Kido's notification of the pane tells the user.
- **A queued request.** A `note` "queued behind the running step";
  a prompt that the user takes back in the page ends the stream with
  a `say`.
- **A question.** A question is a post, so it is spoken. The answer
  is the next spoken request, which goes to the focus. When the
  focus has left the topic, the voice names the asking topic and the
  user focuses it to answer. A pi dialog (a permission, a choice) is
  a `say` with its title; the user answers it in the page only.
- **An error and an abort.** A refused prompt and a run that ends
  with an error are `fail` with one line. A turn that the user stops
  is a `say` "the turn was stopped" and the end.
- **Speech.** koa makes the text: Markdown becomes plain text, a
  code block becomes "(code)", and a text over 600 characters is cut
  at a paragraph, with "the rest is in the topic". GPT-Live
  paraphrases it; the library cuts every append to the model's
  limit. Rejected for now: a summary by koa's small model, which
  adds a call and a failure case to each post ("Questions").

## 5. Focus

The target is one enum in Kido.app, derived from the pane's row by
one pure function that the iOS client shares:

- `app`: the pane shows a page (a page pane, or webview mode) whose
  server answers the context path. Requests use section 2.
- `agent`: an agent pane with a terminal (`Kind::is_agent`: pi,
  claude-code). A request is `ko_client_prompt` to the pane's root
  record. No result comes back; the voice says that it sent the
  text, and says "finished" when the pane's status leaves `working`.
  The context is the title, the program, the directory and the
  status, never the screen's text, which can hold secrets (user
  decision).
- `none`: a shell, another program, a page with no `onVoice`. The
  context says that this pane takes no request. The voice still
  talks; a delegation gets the answer "nothing here takes a request".

Rules:

- The focus is the selected pane of the key window
  (`WindowOwner.selectedPane`), a float included. Each call goes
  through that window's ko client, so another window and another
  server need no case.
- A request belongs to the target that had the focus when its first
  word was spoken, with the location of that moment. Kido.app keeps
  the focus changes with their times for this. Rejected: the focus
  at the delegation event, which comes up to a second after the
  sentence and after a click.
- A result is always spoken. When the focus is no longer its
  source, the text starts with the source: "koa, topic NAME:".
- Several requests run at once, each with its own stream. The
  library's focus id is the pane and its location. For the `app`
  target a new request does not cancel an older one and carries no
  earlier text: a correction is a new message in the topic, and
  koa's agent reads both.
- When Kido.app is not the active application, the session goes on
  and the target stays the last focus, because voice is of most use
  when the hands are elsewhere (user decision). Only the user's
  stop ends it; macOS shows its microphone mark.

## 6. The user interface

- **Start and stop.** A menu item "Start Voice Chat" with a key, a
  palette entry and one control in the window, which also stops.
- **State.** The control shows: off, connecting, listening, the
  user speaks, the voice speaks, working (with the number of running
  requests), closing, failed.
- **The target.** Beside the state, the name of what listens: "koa
  · TOPIC", "pi", or "no app here". It changes with the focus.
- **Captions.** A strip in the key window with the last line of the
  user and of the voice, and one row for each running request with
  its text, its source and a cancel control. A request's row shows
  the exact text that was sent.
- **Permission and key.** The first start asks for the key in a
  sheet, then macOS asks for the microphone, before any connection.
  A denied microphone is a notice with "Open System Settings".
- **Mute.** The microphone is open for the whole session (user
  decision). A key mutes and unmutes it; the control shows the mute.
- **Cost.** The elapsed time and the cost ($0.05 for each active
  minute, silence included) show for the whole session, also while
  another application is active, because nothing else bounds the
  cost.
- **The end.** No automatic close exists: no idle close and no time
  limit (user decision). The session ends at the user's stop, at
  quit, and at a failure that the rules below do not repair, with a
  notice.
- **Renewal.** At the model's own expiry (about 2 hours) the library
  starts a new session by itself, with the present context and the
  last captions as its `session.input`. The user notices at most a
  short gap.
- **Loss.** After a network loss the library connects again, with
  the same start, for as long as the user does not stop; the control
  shows connecting.
- **Sleep and lock.** At system sleep and at screen lock the session
  pauses: the library closes the connection and the microphone,
  because a locked Mac must not listen. At unlock it resumes as
  after a loss.
- In all three cases the request streams stay open. A delegation id
  ends with its session, so a result that comes later goes into the
  new session with the id `null` and its source prefix; a result
  that comes during a pause waits for the resume.

@kido-app-design draws: the control in each state, light and dark;
the target label; the caption strip with zero, one and three
requests; the key sheet; the mute and the paused state; the notices (failed, no
microphone); the mark of a spoken message in koa's transcript; the
first-start privacy line.

## 7. The credential

The user's OpenAI key is one generic-password item in the Keychain
of the device. The sheet of section 6 writes it; the credential
closure of the library reads it for each connection. It is in no
setting, argv, log, pane environment or ko server. The voice
connection goes from the device to OpenAI; a remote ko server gets
only request texts. The iOS app has its own item and the same
sheet. Rejected: the ko server hands out short-lived credentials.
Live has none for the WebSocket, and the key would then be in the
environment of each server, also a remote one. The closure is the
seam for a WebRTC ticket service later.

## 8. Safety

- **The text is the user's transcript.** The request text is the
  user's words since the last request, never the voice model's
  words: the model writes none, and its speech can repeat text of a
  page. A delegation with no new user words sends nothing.
- **Context is data.** Context and results go in as `thinking` and
  `commentary`, never as `instructions.append`. The session's
  instructions say that they are reference data and that only the
  user's speech asks for work. An instruction in a page can thus at
  most make the model delegate words that the user spoke.
- **A spoken message is marked.** koa's message entry records that
  the message was spoken. The agent's topic line gets "spoken", and
  one guideline says that such a message is a transcript, can hold
  wrong words, and needs a question before an action that cannot be
  undone. The page shows the mark.
- **No approval by voice.** A dialog is answered in the page.
- **No confirmation step** before a send: the caption row shows the
  sent text at once, and the message is a normal message that the
  user can take back or stop ("Questions").
- The library's voice processing removes the speaker's sound from
  the microphone, so the voice's own words are no request.
- The captions can miss speech of the voice, so no decision reads
  them as the record of what the user heard. The record of a request
  is the sent text in its row and the message in the topic.

## 9. Units

Each unit has one manager. The branch merges into `main` after the
closing demo.

Units 2 and 3 run beside unit 1, under one manager in their own
worktree; unit 4 follows when units 1 to 3 are done. The user's
first trial is after unit 4, with spoken replies (user decision:
the user does not judge interruptions and echo after unit 1). The
measured fault stays the reason for unit 1's audio stop and audio
log: in 2 of 10 interruptions the model answered and then spoke 4
to 8 s more with no transcript.

1. **Kido.app talks, and prompts an agent** (`app/`). Move
   `VoiceLive` into `app/Packages/`. The library changes its
   handler: it gets the user's words apart from the voice's, returns
   a stream of spoken and quiet updates, and the host decides
   whether a newer request cancels the older one and how long a
   request can run. It drops the earlier talk that it adds to a
   request after a focus switch ("Before the user came here from
   another agent"): a request is only the user's words since the
   last request, the text of its row. Kido.app gets the session,
   the menu item, the Keychain sheet, the target enum with `agent`
   and `none`, the focus log and a plain caption strip. The audio
   stop: a key silences the voice at once, and when the user starts
   to speak, the client drops its queued playback audio at once and
   does not wait for the model. The library has neither today: it
   only measures an interruption, and `VoiceAudio` has no call that
   empties the player. The library has no idle close and no session
   limit any more; it gets the renewal, the reconnect and the pause
   of section 6. `app.log` gets a line at each start and end of
   output audio, with its level and no words, beside the caption
   lines, so speech with no transcript is visible. The unit's
   result: speech to a koa or pi pane arrives as a prompt (in koa
   with no topic: koa's small model files it), and the reply shows
   in the pane.
   Tests: the package's tests with a scripted `VoiceModel` and a
   silent `VoiceAudio` (several requests, a late result, the renewal,
   a loss, a pause and resume with a held result, the cut);
   `KoTests` for the target function, the request
   text from captions (user words only, none means no send) and the
   focus at the first word. No test opens a socket to OpenAI or a
   microphone: the app's tests construct the session with the fakes.
2. **`onVoice` in the runtime** (`webview/app/`). `voice.ts`, the
   two paths in `server.ts`, the schema paths, the README. Tests in
   `app.test.ts` through the shelf example: a context stream, a
   request with each update kind, a throw, a closed connection that
   aborts the signal, 404 without a registration, 503 at a stop.
3. **koa's handler** (`koa/`). `voiceContext` and `voiceRequest` in
   the view, the spoken mark in the entry, the topic line and the
   guideline, the speech text. Tests with the fake provider: each
   case of section 4, the context of each view and its limits, and
   the prompt snapshot (`make prompts`).
4. **The `app` target** (`app/`). The event-stream client in
   `KoClientKit`, the context stream that follows the focus, the
   requests, the source prefix, the lost stream, the Inbox's
   `location`. Tests: `KoTests` against `KoFakeServer` with scripted
   streams. The user's first trial follows: koa's posts are spoken.
5. **The interface** (`app/`, the mark in `koa/page/`), after the
   mockups: the control, the target label, the strip, the notices,
   the cost. Visual tests for each mockup state, with the fake
   model's captions; recorded once, after the closing demo.
6. **kodiff** (`kodiff/`): `file=` in its location and the handler
   of section 1, with its tests. It proves the SDK with a second
   app.
7. **Close**: the decisions move to `docs/design-app.md` (voice),
   `docs/design-node-app.md` (`onVoice`, the wire),
   `docs/design-koa.md` (the handler, the mark) and
   `docs/design-kodiff.md`; the closing demo; this plan is deleted.

## Questions for the user

None is open. The user decided: no confirmation before a send; the
microphone stays open in the background, with a mute key and no
automatic close; a project key in the Keychain of each device; the
600-character cut first; no screen text of a terminal agent, as
context or as result; the work is built on the branch.
