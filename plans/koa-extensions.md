# koa: UI extensions

Status: a plan. No unit is built. The user's direction is of
2026-12-13: an extension runs in koa's process and gives the page a
serialisable tree; page modules are the escape hatch. Three examples
of the user shape the first version: a list of the pull requests that
the chat mentions, a todo list, and a questionnaire ("Worked
examples").

A pi extension draws in koa's page: widgets beside the topics list
and at the composer, and rows in the transcript. It gives koa a tree
of plain data. The page renders the tree with the components of
`webview/ui/`. An action of a control goes back to a handler of the
extension. For what a tree cannot express, an extension gives koa a
page module.

Parts marked **[design]** need `@kido-app-design`: the look of a
slot or a component. This plan fixes no visual choice.

## What exists

- koa binds each agent's extensions with the UI context of
  `uiContext` in `koa/koa-agents.ts`, in pi's `rpc` mode. Dialogs,
  `notify`, `setStatus` and `setEditorText` work; the other UI
  methods do nothing.
- pi's renderers (`registerMessageRenderer`, `registerEntryRenderer`,
  a tool's `renderCall`) return terminal components, which render
  lines of a given width. koa cannot call them. A displayed custom
  message is the `notice` item; a custom entry shows nothing.
- `docs/reply-annotations.md` is the precedent for data that an
  extension writes and koa draws. It stays as it is.
- `plans/koa-reload-ui.md`, "Later: UI extensions", decided that an
  extension registers its page files at run time and that they join
  the page's hash and document. This plan keeps that, with one
  change: the registration is in `session_start`, not in the
  factory, because the handle is on `ctx.ui`. `session_start` runs
  after each factory run, so the reload order of that plan holds.

## The model

1. **A tree is data.** It is JSON with a closed set of node types.
   The extension makes a new tree when its state changes, as pi's
   `setWidget` is called again. koa holds no component functions and
   no hooks. The page's React reconciles the old tree with the new.
2. **An action is data.** A control names an action: a name and JSON
   arguments. The owner of the tree (a widget, a renderer) has one
   handler. No closure is in a tree, so a tree needs no handler
   table and a test compares values.
3. **Durable state is the session's.** koa keeps no file for an
   extension. A widget is state of the extension instance: the
   extension sets it again at `session_start`, from the session's
   entries. A transcript row is a function of a session entry or a
   tool call: koa renders it again in each rebuild. A tree is never
   saved.

## The extension API

The handle is `ctx.ui.koa`. koa adds it to the UI context that it
binds; pi's runner keeps own properties of that context (it copies
the context with a spread; a program test on the pinned pi holds
this). In plain pi it is absent, so `ctx.ui.koa?.setWidget(...)` is
safe everywhere and an extension imports nothing at run time. The
types are in `koa/ext.d.ts` (new), which augments pi's
`ExtensionUIContext` with `koa?: KoaUI` and ships in koa's share
tree.

An extension registers in `session_start`. koa clears every
registration and widget of an agent when it binds a session (a new
session, a resume, a fork, `/reload`), and pi then runs
`session_start` again. So a registration lives as long as the `ctx`
that its closure holds. The names follow pi's:

    interface KoaUI {
      setWidget(key: string, tree: Node | undefined, options?: {
        placement?: Placement; title?: string; topic?: string; onAction?: ActionHandler }): void;
      messages(): ChatMessage[];
      onMessage(handler: (message: ChatMessage) => void): void;
      registerToolRenderer(toolName: string, render: (call: ToolCall) => ToolView | undefined,
        options?: { row?: true; onAction?: (event: ActionEvent & { toolCallId: string }) => void | Promise<void> }): void;
      registerEntryRenderer<T>(customType: string, render: (entry: CustomEntry<T>) => Node | undefined,
        options?: { key?: (data: T) => string | undefined; onAction?: ActionHandler }): void;
      registerMessageRenderer<T>(customType: string, render: (message: CustomMessage<T>) => Node | undefined,
        options?: { onAction?: ActionHandler }): void;
      registerPageModule(module: { name: string; script: string; style?: string }): void;
    }
    type Placement = "aside" | "aboveEditor" | "belowEditor";
    type ChatMessage = { role: "user" | "agent"; topic?: string; text: string; at: number };
    type ToolCall = { toolCallId: string; args: unknown; state:
      | { type: "running"; partial?: AgentToolResult<unknown> }
      | { type: "done"; result: AgentToolResult<unknown>; error: boolean }
      | { type: "not_run" } };
    type ToolView = { tree: Node; question?: string };
    type ActionEvent = { action: string; args: Json; values: Record<string, string | boolean> };
    type ActionHandler = (event: ActionEvent) => void | Promise<void>;

- **The chat.** `messages()` gives the messages that the user sees
  in the agent's chat, oldest first: the user's messages and the
  agent's (in a root the posts, with their topic ids; in a subagent
  the visible text). It is a function of the session's branch at the
  call, through the transcript's own conversion, so it is right in
  `session_start`, before the view's rebuild. `onMessage` gets each
  new one at its end. So an extension needs no knowledge of
  `post_message`. `koa:post` stays for annotation producers, which
  need its reply key.
- **A widget's topic.** With `topic`, the page shows the widget only
  while it shows that topic. The page owns the shown topic, and two
  pages can show two topics, so koa does not filter.
- **pi's own methods**, for an extension that does not know koa:
  `ctx.ui.setWidget(key, string[], { placement })` shows the lines as
  a widget of code-font text at `aboveEditor` or `belowEditor`, ten
  lines at most (pi's limit); the factory form does nothing. The two
  `setWidget` calls share one key space. `setStatus` and the dialogs
  stay. `setFooter`, `setHeader`, `custom`, `setEditorComponent` and
  `onTerminalInput` are terminal-only and stay without effect. A
  renderer registered on `pi` is not called.
- A renderer that returns `undefined`, throws, or returns an invalid
  tree gives the default: the `notice` for a message, nothing for an
  entry, koa's plain step for a tool. A throw also goes to pi's
  extension error path, which is a notice.

## The tree

`koa/ui-tree.ts` (new) is the one owner of the format: the types,
`parseNode` (the validation at koa's edge), `treeText` and the
equality of actions. It is a pure module with no pi types, which the
Node side, the page and an author's test import.

    type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
    type Action = { name: string; args?: Json };
    type Tone = "plain" | "faint" | "accent" | "good" | "warning" | "error";
    type Node = string | ({ key?: string } & (
      | { type: "stack" | "row"; children: Node[] }
      | { type: "section"; title: string; open: boolean; children: Node[] }
      | { type: "text"; text: string; tone?: Tone; strong?: true; code?: true }
      | { type: "markdown"; text: string }
      | { type: "code"; text: string; language?: string }
      | { type: "diff"; text: string }
      | { type: "facts"; rows: [label: string, value: Node][] }
      | { type: "status"; state: "working" | "idle" | "done" | "error" | "blocked" }
      | { type: "meter"; value: number; label?: string }
      | { type: "chip"; text: string; tone?: Tone; action?: Action }
      | { type: "time"; at: number; form: "clock" | "elapsed" }
      | { type: "link"; text: string; to: { type: "url"; url: string } | { type: "path"; path: string } }
      | { type: "list"; rows: { key: string; children: Node[]; action?: Action }[] }
      | { type: "button"; label: string; action: Action; main?: true; check?: true; disabled?: true }
      | { type: "checkbox"; name: string; label: string; checked: boolean; action?: Action }
      | { type: "choice"; name: string; label?: string; options: string[]; value?: string;
          required?: true; error?: string; action?: Action }
      | { type: "field"; name: string; value: string; label?: string; kind?: "lines" | "number";
          placeholder?: string; required?: true; min?: number; max?: number; error?: string; submit?: Action }
      | { type: "element"; name: string; props: Json; actions: string[]; fallback: Node }));

- **The vocabulary is semantic.** A node names what it is, never a
  class, a size or a colour. The page maps it to a library component
  (`button` to TextButton or FilledButton, `choice` to ToggleWords or
  a Popup with a List by the number of options, `field` to
  LineField, `list` to List, `facts`, `meter`, `chip`, the dot and
  the dots, `diff` to the diff lines). **[design]** The designer owns
  the list: it approves each node, its mapping and its states in the
  catalogue, and adds what is missing (a widget's frame and title, a
  transcript card, `section`, a field of several lines, a field's
  label and error).
- **Text.** A string is plain text. `markdown` goes through
  `koa/page/markdown.ts` with the rules of model text: HTML escaped,
  only permitted absolute links, inline code paths as path links. It
  renders whole, with no reveal. No node takes HTML. A `link` to a
  URL opens as a Markdown link does; one to a path as a path link.
- **Identity.** A node's identity is its `key` among its siblings,
  else its position and type, as in React. The page keeps a node's
  local state by that identity: a fold, a field's text, a pending
  action. A named control is the user's until the extension sends
  another value for it: the page replaces its local value only when
  the node's `value` (or `checked`) differs from the tree before.
- **Forms.** `values` of an action are the current values of the
  named controls of the owner's tree. Before an action of a button
  with `check`, the page checks `required`, `min` and `max` and
  marks the controls that fail; it sends nothing then. That check is
  a convenience. The extension validates the values again and is the
  authority: it answers with a new tree whose controls carry `error`.
- **Updates.** koa sends the whole tree; there is no wire diff. A
  tree equal to the one that koa holds sends nothing, and several
  sets of one key in one turn of the loop send the newest.
- **Limits.** A tree is at most 64 KiB of JSON, 16 levels and 2000
  nodes; a view has at most 16 widgets. `setWidget` throws over a
  limit; a renderer's oversized tree gives the default row.
- **Text of a tree.** `treeText` gives the displayed plain text.
  Find, copy and the phone use it.
- **No node changes its box by itself.** No image in the first
  version (it needs its size before insertion), no remote content.
  `time` in the `elapsed` form ticks with the page's one clock.

## Actions

    type UiOwner = { type: "widget"; key: string }
                 | { type: "row"; epoch: string; seq: number }
                 | { type: "step"; epoch: string; seq: number; block: number };
    "/ui/action": {
      request: Session & { owner: UiOwner; action: Action; values: Record<string, string | boolean> };
      response: { type: "done" } | { type: "stale" } | { type: "failed"; error: string } };

- **Valid means offered now.** koa accepts an action only when the
  owner exists and its current tree holds that action (the name and
  the canonical JSON of the arguments; for an `element`, the name in
  its `actions`). Else the answer is `stale`, the handler does not
  run, and the page drops the pending mark: the new tree is on its
  way or shown. So a click in an old tree never reaches a handler,
  and the request needs no revision. The epoch guards a seq.
- **Order.** One chain for each agent runs the handlers in arrival
  order, one at a time. A handler that takes more than 30 s answers
  `failed` and the chain goes on; long work belongs outside the
  handler, with a new tree when it ends.
- **Errors.** A throw answers `failed` with its message and goes to
  pi's extension error path. **[design]** The page shows the pending
  state on the control and the failure at the owner.
- The route is session-gated and view-addressed as every route
  (`docs/design-koa.md`, "Requests and delivery"). A job view has no
  extension UI.

## Transport

The records are in `koa/koa-records.ts` and import `Node` from
`koa/ui-tree.ts`, not from pi.

    type WireWidget = { key: string; placement: Placement; title?: string; topic?: TopicId; tree: Node };
    PageRecord += { type: "widgets"; widgets: WireWidget[] }
                | { type: "widget"; key: string; widget?: WireWidget };
    Item += { kind: "ui"; topic?: TopicId; tree?: Node; question?: string; text: Text; origin:
                { type: "tool"; call: string } | { type: "entry" | "message"; customType: string } }
          | { kind: "ui_update"; row: number; tree?: Node; text: Text };
    Block["tool"] += { ui?: Node };

- **Widgets** are not in the state record, which koa sends whole on
  each change. A connection and a view switch send `widgets` (the
  whole set of the view) after the state and before the snapshot; a
  change sends `widget`. `koa/koa-ui.ts` (new) holds each view's
  widgets, renderers and action chain; `koa/koa-view.ts` makes it
  beside the dialogs and sends its updates through the buffer that
  holds UI updates during a session switch.
- **Rows** are items of the feed, so the reset, the history route and
  the reconnect cursor carry them with no new path.

## Slots

### The aside and the composer

`aside`: in a root view the widgets stand under the topics list, in
the same column (`#topics` in `koa/page/page.html`), in the order of
their first set. A subagent's view has no topics list, so its column
holds only its widgets. The column is fixed beside the transcript
and has its own scroll: a widget there never changes the
transcript's height or position. **[design]**: the frame, the title
and its fold, the share of height between topics and widgets, and
the narrow form, where the topics are a line with a popup.

`aboveEditor`, `belowEditor`: entries of the dock's model
(`koa/page/dock.tsx`), above the draft and above the foot. The dock
renders with a synchronous commit and the frame measures it, so a
widget that changes the dock's height moves the last row with it, as
a queued row does. **[design]**: its place among the dock's rows and
its height limit.

### A tool's row and a tool's step

`registerToolRenderer` draws the calls of one tool.

- Without `row`, the tree is the detail of the step: it shows where
  the step's arguments and result show when the step is open. It is
  the block's `ui`, which the block patch carries. The step's line,
  time and place in the run stay koa's.
- With `row: true`, the call also has a row of its own: a `ui` item
  after the model's item, as a `post_message` call has its post. It
  ends a run. The item is not final while the call runs, so each new
  tree is a new revision of it, and a reconnect, whose cursor is the
  last final item, gets it again. The call's end makes it final, with
  the tree of the result.
- koa calls the renderer when the call's arguments are complete, at
  each flush of a partial result (the tool's `onUpdate`), and at the
  end. So the tool changes its tree by a partial result, and the
  tree is a function of the call alone: a rebuild gives the same row
  from the saved arguments and result. A call with no result (an
  abort, a restart) is `not_run`.
- **A row that asks.** `question` says that the row waits for the
  user. While such a row is not final, the agent's status record is
  blocked with that text, as with an open dialog, and the dock's bar
  shows the waiting state. The row is a counted message
  (`countedMessage` in `koa/runs.ts`), so a reader gets "↓ 1 new" and
  the topics list its mark. Other `ui` rows are not counted: never
  unread, and not the root's status message.
- **Topics.** A `ui` row is work: the projection files it with its
  segment, so a waiting question of the open segment shows in every
  chat.

### An entry's row and a message's row

- A custom entry (`pi.appendEntry`) with an entry renderer is a `ui`
  item at the entry's position. A displayed custom message with a
  message renderer is a `ui` item in place of the `notice`; it does
  not change. A row can name a listed topic in `data.topic` or
  `details.topic`, as an extension's message does now.
- **An update is a new entry.** With `key`, the entries of one
  `customType` and one key are one row: it stands where the first
  stands and shows the newest. Each later entry is a `ui_update`
  item that names the row's seq; it is a metadata record, as
  `annotations` is, for the same reason: a final item that changed
  in place would be invisible to a reconnect cursor that had passed
  it. The page shows the tree of the highest seq among the row and
  its updates, and keeps the newest update of a row that is not
  loaded. In a reset and a history page only the newest version
  carries its `tree`, and a page that holds a row holds its newest
  update.

**[design]**: the frame of a `ui` row and its place in the rhythm.

### Scrolling and focus

The scroll contract of `docs/design-koa.md` holds with no new
mechanism, because a tree is drawn only from records.

- A row is measured at insertion. A new tree for a mounted row, a
  fold of a `section`, a field that grows with its text and the
  marks of the page's check are koa's own changes: the code that
  makes them marks the row (`dirtyExtent`), and the frame measures it
  and corrects the reader before paint. No observer watches a row.
- A new row at the end is growth: a follower follows it, a reader
  keeps its anchor.
- A row that gets shorter while the view follows (a form that
  becomes its answer) would move the rows over it down. The page
  holds a mounted row's height as its minimum until the view next
  lands (a reset, a switch); see question 5.
- **Focus.** A control takes the focus only by the user's act: a
  click, or the key that the dock shows while a row asks, which
  goes to the first control of the newest asking row **[design]**.
  koa never takes the focus from the composer by itself: the user
  can be in a draft. Inside a tree, Tab walks its controls; Return
  in a one-line field goes to the next control, and in the last one
  it does the `main` button's action. Escape gives the focus back to
  the composer; there, Escape stops the turn as now. After an action
  the focus goes back to the composer, except from a field.

## Persistence

- **Page reload, hidden-page release.** The connection sends the
  widgets and the rows again, also a row that asks. A node's local
  state (a fold, a typed field) is page-local and is lost.
- **`/reload`.** The session reload binds each agent again: koa
  clears its registrations and widgets, `session_start` (reason
  `reload`) sets them, and the refresh of each view renders the rows
  with the new renderers. Then the page step compares the document,
  which holds the page modules, and swaps it when it changed.
  `/reload` needs every agent idle, so no tool row waits then.
- **`/restart`, a restored session.** The new process binds the root;
  the extension reads its state from the session's entries and sets
  its widgets. The rows come from the rebuild. A restart ends running
  work, so a call that waited has no result: its row is `not_run`,
  and the agent can ask again.
- **Abort.** Escape stops the turn; pi aborts the tool through its
  signal, and the row ends as an error or `not_run`.
- **An extension that is gone.** Its messages are `notice` items,
  its entries show nothing and its tools' steps are koa's plain
  steps. Nothing in the session file depends on koa.

## Subagents and the phone

Each agent has its own extension instances, so each has its own
`ctx.ui.koa`, widgets and rows. The page shows those of the viewed
agent. Nothing is pane-wide.

The native client (the `ios-native` branch) decodes records strictly
and runs no page. Its contract, for the rebase that takes this
feature: it decodes `Node` as opaque JSON, so a new node type never
fails it; it shows a `ui` row as a text row of `text`, applies
`ui_update` and revisions to it, ignores `widgets`, `widget` and a
block's `ui`, and sends no action, so a question is answered at a
page. Native components and the action route are a later unit of
that branch. A page module never runs there, which is why an
`element` carries a `fallback`.

## Page modules

For what the vocabulary cannot express (a chart, a canvas), an
extension registers one bundled ES module and an optional sheet:

    koa.registerPageModule({ name: "plot", script: join(dir, "plot.js"), style: join(dir, "plot.css") });
    { type: "element", name: "plot/chart", props: { points }, actions: ["pick"], fallback: "12 points" }

- **Loading.** koa reads the files at the registration. The document
  holds the union of the modules of all live agents, each as an
  inline module script after the page's own, and the page's hash
  covers their bytes (`koa/koa-assemble.ts`). When a bind changes
  the union's bytes (a new child with another extension, a session
  switch, `/reload`), koa swaps the document and every page reloads
  with its view memory. An agent that ends removes nothing until the
  next `/reload`.
- **The page API** is one global, typed in `koa/ext.d.ts`:

      koaPage.define(name: string, element: {
        mount(host: HTMLElement, props: Json, api: {
          action(name: string, args?: Json): Promise<void>;
          resized(): void }): { update(props: Json): void; unmount(): void } }): void;

  The page mounts an element when its node mounts, calls `update` for
  a new tree and `unmount` when the row leaves the window, so an
  element holds no state that it cannot make again from its props.
  `resized` marks the element's row for measurement; an element that
  changes its box without it breaks the reader's anchor. A module
  that is absent or throws shows the node's `fallback`.
- **Versioning.** The page API has no version, as the page protocol
  has none: a module runs against the koa that serves it. A removed
  or changed member of `koa/ext.d.ts` needs a minor version of koa,
  as a removed tool does.
- **CSS.** The host of an element is a shadow root with the
  library's sheets and the module's sheet as shared constructed
  sheets and a container of class `ko-ui`. The `--ko-*` colours and
  the tokens apply inside; no rule of a module reaches the page.
- **Trust.** A page module has the page's rights: every route of
  koa's origin. That is less than its extension has, which runs in
  koa's process with the user's rights. So there is one trust
  decision, pi's: a global extension is trusted by its install, and
  a project's `.pi/extensions` loads only after project trust, which
  koa resolves for each directory (`trustByCwd` in
  `koa/koa-agents.ts`). In Kido.app the page stays in the sandbox.

## Other slots

Later, each as its own unit: a dialog with a tree (pi's `custom`, a
`Dialog` method beside `select`), completion sources
(`addAutocompleteProvider`, a host source in `koa/koa-complete.ts`),
shortcuts and context-menu actions, and sidebar records for Kido.app
(a new input of `deriveRecords`). Never: `setHeader`, `setFooter` and
`setEditorComponent`, which are terminal-only.

## Worked examples

The three files are sketches; they become fixtures of the units'
program tests and the examples of the authors' doc.

### 1. Pull requests of the chat

    export default function (pi: ExtensionAPI) {
      pi.on("session_start", (_event, ctx) => {
        const koa = ctx.ui.koa;
        if (!koa) return;
        const found = new Map<string, Set<string>>();          // topic id, or "" → PR URLs
        const facts = new Map<string, { title: string; state: string }>();
        const show = (topic: string) => koa.setWidget("prs:" + topic, {
          type: "list", rows: [...found.get(topic) ?? []].map(url => ({ key: url, children: [
            { type: "link", text: `#${url.split("/").pop()} ${facts.get(url)?.title ?? ""}`, to: { type: "url", url } },
            { type: "chip", text: facts.get(url)?.state ?? "…" }] })) },
          { placement: "aside", title: "Pull requests", topic: topic || undefined });
        const read = ({ text, topic = "" }: ChatMessage) => {
          for (const url of pullRequests(text, repo)) {          // URLs, #NN, org/name#NN
            if (!found.has(topic)) found.set(topic, new Set());
            found.get(topic)!.add(url);
            if (!facts.has(url)) void pi.exec("gh", ["pr", "view", url, "--json", "title,state"], { timeout: 10_000 })
              .then(out => { if (out.code === 0) { facts.set(url, JSON.parse(out.stdout)); show(topic); } });
          }
          if (found.has(topic)) show(topic);
        };
        koa.messages().forEach(read);
        koa.onMessage(read);
      });
    }

`messages()` rebuilds the list after a reload, a restart and a
restore; the session holds the messages, so the extension saves
nothing. Titles are in memory and are fetched again. The list is one
widget for each topic, shown with its topic; without `topic` it would
be one list of the session. Each title arrives later and sets the
tree again; the row's key keeps its identity. The page shows, under
the topics list, a titled list with a link and a state chip in each
row; a click opens the URL as a link of the transcript does.

### 2. A todo list

    export default function (pi: ExtensionAPI) {
      let todos: Todo[] = [], show = () => {};
      const save = (next: Todo[]) => { todos = next; pi.appendEntry("todos", { todos }); show(); };
      const result = () => ({ content: [{ type: "text" as const, text: JSON.stringify(todos) }], details: {} });
      pi.registerTool({ name: "todo_add", label: "Add todo", description: "Add an item to the todo list",
        parameters: Type.Object({ text: Type.String() }),
        async execute(_id, { text }) { save([...todos, { id: randomUUID(), text, done: false }]); return result(); } });
      // todo_complete(id) and todo_list() have the same shape.
      const restore = (ctx: ExtensionContext) => {
        todos = [];
        for (const entry of ctx.sessionManager.getBranch())
          if (entry.type === "custom" && entry.customType === "todos") todos = (entry.data as { todos: Todo[] }).todos;
        show();
      };
      pi.on("session_tree", (_event, ctx) => restore(ctx));
      pi.on("session_start", (_event, ctx) => {
        show = () => ctx.ui.koa?.setWidget("todos", todos.length === 0 ? undefined : { type: "stack", children: todos.map(todo => ({
          type: "checkbox", key: todo.id, name: todo.id, label: todo.text, checked: todo.done,
          action: { name: "toggle", args: todo.id } })) }, { placement: "aside", title: "Todos", onAction: ({ args }) => {
            const todo = todos.find(item => item.id === args);
            if (!todo) return;
            save(todos.map(item => item === todo ? { ...item, done: !item.done } : item));
            pi.sendMessage({ customType: "todos", display: false,
              content: `The user marked "${todo.text}" ${todo.done ? "open" : "done"}.` }, { deliverAs: "nextTurn" });
          } });
        restore(ctx);
      });
    }

The state is the newest `todos` entry of the branch, so it survives a
reload, a restart, a restore and a move in the session's tree. A
tool's run and the user's click go through the same `save`, which
sets the widget. The agent sees the user's change in two ways, both
pi's: a hidden custom message that goes with the next prompt and
starts no turn, and `todo_list`, which reads the same state. The page
shows a titled list of checkboxes under the topics list; a click
shows the box pending until the new tree arrives.

### 3. A questionnaire

    export default function (pi: ExtensionAPI) {
      const waiting = new Map<string, { schema: Schema; answer(value: unknown): void; errors(found: Errors): void }>();
      pi.registerTool({ name: "question", label: "Question", description: "Ask the user to fill in a form",
        parameters: Type.Object({ title: Type.String(), schema: Type.Any() }),
        execute: (id, { schema }, signal, onUpdate) => new Promise<AgentToolResult<unknown>>((resolve, reject) => {
          if (!supported(schema)) return reject(new Error("unsupported schema: " + unsupportedPart(schema)));
          waiting.set(id, { schema,
            answer: value => resolve({ content: [{ type: "text", text: JSON.stringify(value) }], details: { value } }),
            errors: found => onUpdate?.({ content: [], details: { errors: found } }) });
          signal?.addEventListener("abort", () => reject(new Error("The user cancelled the question")));
        }).finally(() => waiting.delete(id)) });
      pi.on("session_start", (_event, ctx) => ctx.ui.koa?.registerToolRenderer("question", ({ args, state }) => {
        const { title, schema } = args as { title: string; schema: Schema };
        if (state.type === "done" && !state.error) return { tree: answered(title, schema, state.result.details) };
        if (state.type !== "running") return { tree: { type: "text", tone: "faint", text: title + ": not answered" } };
        return { question: title, tree: form(title, schema, state.partial?.details) };
      }, { row: true, onAction: ({ toolCallId, values }) => {
        const call = waiting.get(toolCallId);
        if (!call) return;
        const { value, errors } = validate(call.schema, values);   // the full schema, e.g. typebox/value
        if (errors) call.errors(errors); else call.answer(value);
      } }));
    }

`form` walks the schema: a string is a `field`, with `enum` a
`choice`; a number is a `field` of kind `number` with `min` and
`max`; a boolean is a `checkbox`; an object is a `section` whose
controls have path names (`address.city`); an array of an enum is one
`checkbox` for each option; an array of strings is a `field` of kind
`lines`, one item in each line. `required` goes to the controls. The
tree ends in a button with `main` and `check`. Any other schema (an
array of objects, `oneOf`) is refused before the wait, so the agent
gets an error that names the part and can ask in a simpler form.
`answered` gives `facts` of the labels and the values.

What the page shows: at the tool call's place, a row with the title
and the form; the agent's record is blocked with the title. The page
checks `required` and the ranges at the submit; the extension
validates the whole schema and, on a failure, sends a partial result
whose tree marks the fields. A valid submit resolves the call: the
value is the tool's result, the row becomes the read-only answer and
is final, and the history and a rebuild show that answer from the
saved result. The wait survives a page reload (the row comes again;
typed text is lost) but not Escape or `/restart` ("Persistence").

**The other ways to ask.** pi's dialogs (`select`, `input`,
`confirm`, `editor`) stay in the dock: one value, modal for the
view, with a timeout, and no trace in the history. They are right
for a permission gate. The questionnaire is for several values and
keeps its answer in the transcript. `pi-infer-questions` marks
questions in the agent's prose; its controls edit the composer and
the answer is a user message. It needs no tool and covers prose; the
questionnaire is the agent's explicit, typed request. They share no
mechanism, and a row that asks does not use the dock's question host.

## Tests

**An author** tests plain functions: a renderer is `data → tree`, so
a test compares its value; a handler is a function of an event. The
author imports `parseNode` from the installed `koa/ui-tree.ts` to
check a tree against koa's limits, and looks at the result in
`koa --browser`. koa gives no harness beyond that.

**koa** tests the mechanism at the boundaries of `docs/dev-koa.md`:

- `koa/ui-tree.test.ts`: `parseNode` refuses each bad shape and each
  limit; `treeText`; the equality of an action.
- `koa/koa-program-ui.test.ts`, on the pinned pi with the three
  examples as fixtures: `ctx.ui.koa` reaches a handler; `messages()`
  in `session_start` and `onMessage`, with topics; the widget
  records; pi's `setWidget` lines; a bind clears and `session_start`
  sets again; the action round trip (`values`, `stale`, `failed`,
  order); the questionnaire from the form to the tool's result, with
  a bad submit, an abort and the rebuilt row.
- `koa/koa-transcript.test.ts`: the tool row's place and finality; a
  reconnect gets a row that is not final; in unit 3 the key rule.
- `koa/koa-dom.test.ts`: each slot renders its tree; a widget's
  topic; an update keeps a typed field; the page's check; the focus
  rules; a tree update marks its row; the counted asking row.
- Unit 4: a module's bytes change the document's hash; a fixture
  module mounts, updates and unmounts, and a throw shows the fallback.
- `koa/visual/`: every node in each slot, light and dark, wide and
  narrow, and a form that appears, shows errors and becomes its
  answer under a reader and under a follower. Recorded once, at the
  feature's end.

## Units

Each unit is a koa unit and leaves koa installable. Units 1 and 2
are the first version: they land on one branch and merge into `main`
whole, after the closing demo of the three examples. The designer's
notes for the slots and the nodes come before unit 1's page work.

1. **The tree, the widgets and the chat.** `koa/ui-tree.ts`,
   `koa/ext.d.ts`, `koa/koa-ui.ts`, `setWidget` with `topic`, pi's
   `setWidget` lines, `messages` and `onMessage`, the `widgets` and
   `widget` records, the page's tree renderer, the aside and the
   composer placements, `/ui/action`. Examples 1 and 2.
2. **Tool rows and forms.** `registerToolRenderer` as a step and as
   a row, the `ui` item with revisions, `question` (the blocked
   record, the counted row, the dock's state), the form controls,
   the page's check, the focus rules, the height minimum. Example 3.
3. **Entry and message rows.** The two renderers, `ui_update`, the
   key rule, history.
4. **Page modules.** `registerPageModule`, the document, `koaPage`,
   the `element` node, the shadow root, `resized`.

Each unit's manager writes the docs: a new `docs/koa-extensions.md`
for authors (the contract, with the examples) and the changed
sections of `docs/design-koa.md`. The phone's decoder is a unit of
the `ios-native` branch, after the merge.

## Open questions

1. **The handle.** `ctx.ui.koa`, which depends on pi's runner keeping
   own properties of the UI context, or a request over `pi.events`
   (as `koa:post`), which depends on nothing but reads worse?
   Recommendation: `ctx.ui.koa`, with the program test as the pin.
2. **Actions as data or as closures.** Data (`{ name, args }` and one
   handler for each owner), or functions in the tree that koa
   replaces with ids, as React's server actions? Recommendation:
   data: no handler table, `stale` is a comparison, and a row works
   after a restart.
3. **The first version** is units 1 and 2, which the three examples
   need; entry rows and page modules follow as units 3 and 4.
   Recommendation: accept; none of the examples needs them, and the
   page API of unit 4 is the part that is hardest to change later.
4. **The chat for extensions.** `messages()` and `onMessage` on the
   handle, or only `koa:post` and the extension's own walk of the
   branch for `post_message` calls? Recommendation: the two methods;
   `koa:post` stays as it is.
5. **A row that gets shorter under a follower** (a form that becomes
   its answer). Hold its height as a minimum until the next landing,
   or accept that the rows over it move down? Recommendation: the
   minimum; "A fresh render equals the live view" then names that
   space as a difference.
6. **A waiting question does not survive `/restart`,** because a
   restart ends running work; the row shows "not answered" and the
   agent asks again. A design that survives is a tool that returns
   at once and an answer that arrives as a message, which is not
   "the tool call waits". Recommendation: accept the limit.
7. **Who makes the form from the schema.** The extension, with the
   walk in the example (the plan), or a `form` node that takes a
   JSON Schema, which puts the schema's meaning into koa and the
   phone? Recommendation: the extension; a `form` node can follow
   when two extensions repeat the walk.
8. **The form's first-version subset:** strings, numbers, booleans,
   enums, nested objects, arrays of enums and of strings; no arrays
   of objects, no `oneOf`. Recommendation: accept.
9. **Focus.** koa never moves the focus from the composer to a form
   by itself; the dock shows a key that goes there. Recommendation:
   accept; the designer chooses the key and its mark.
10. **A per-topic widget** is a widget with `topic`, which the page
    filters; koa does not know the shown topic. Recommendation:
    accept.
11. **The types for authors.** `koa/ext.d.ts` and `koa/ui-tree.ts` in
    koa's share tree only, or also a types package on npm?
    Recommendation: the share tree only, for now.
12. **The phone** shows the text of a row, no widgets and cannot
    answer a form in the first version. Recommendation: accept.
