# Node apps: TypeScript apps on a page pane

Status: proposal, not approved. "(user)" marks the user's own
decisions. The shapes below are proposals until the code defines
them. A Rust/oxc `ko app` branch was dropped in favour of this plan.

## The idea

- An app is TypeScript. Its primary runtime is the browser: the
  entry `.ts` or `.tsx` runs in the page pane's WebKit view (user).
- A module with a top-level `"use server"` directive runs in a Node
  process, the page pane's program. The browser imports its exports
  and calls them directly; the build replaces the module with stubs
  that send each call to the server. A module that a `"use server"`
  module imports runs on the server (user).
- An export of a `"use server"` module is a function that returns a
  promise. Arguments and results are JSON values (user). The one
  other argument type is `Upload`, which carries bytes (user).
- The browser imports no `node:` module. Server code has all of Node
  and npm (user).
- Enforcement is static only: the build's syntactic checks and a type
  check. The boundary does no runtime validation of arguments or
  results (user).
- Goal: koa can be rewritten on this runtime with no loss of
  performance (user).

ko does not change. An app is a page program
(docs/design-webview.md, "Page panes"): ko starts it, gives it a
serve stream and proxies its page. ko has no knowledge of the RPC.

## Transport: plain HTTP, one request for each call

The user asked why the RPC cannot run over plain HTTP (one request
for each call, a streaming response for a stream, abort as cancel)
instead of one multiplexed WebSocket. It can, and this plan
recommends it. The facts:

- **It is koa's transport today.** koa uses finite HTTP requests (the
  routes of `Routes` in `koa/page/http.ts`, through `fetchJSON`) and
  `EventSource` streams, and no WebSocket (docs/design-koa.md,
  "Requests and delivery"). A call over HTTP has exactly the cost of
  a koa request today, so the port cannot lose performance on calls.
- **What koa holds open.** One root stream for the life of the
  document and, while it shows a subagent or a job, one stream of
  that view (`Stream` in `koa/page/page.ts`). That is at most two
  open streams for each document.
- **Kido.app's cap for each page.** `maxActiveFetches` is 6 and
  `maxPendingFetches` is 64 (`app/App/WebviewPaneView.swift`). The
  seventh fetch waits in arrival order; the 71st fails. Every `ko:`
  request counts: a call, a stream and an `<img>`. Two streams leave
  four active slots. A plain browser has the same number: six
  HTTP/1.1 connections for each host.
- **The server's cap for each pane.** `MAX_IN_FLIGHT` is 16
  (`ko_wire/src/protocol/webview.rs`), requests and page WebSockets
  together, for all clients of the pane, and the next request gets
  `429` (docs/protocol.md, section 16). Two clients that show one
  pane use at most 2 x 6 = 12. Three clients can reach 18 in a
  burst. koa has this limit today; the plan does not change it.
- **Cost of one request.** The page's fetch is a `WKURLSchemeTask`;
  the client core opens one more connection through its ko endpoint,
  or one more stream of its QUIC connection
  (docs/design-webview.md, "Reverse transport"); the server puts the
  request on the pane's serve stream as JSON messages with base64
  bodies in chunks of `EXEC_CHUNK` (64 KiB); `ko webview serve` opens
  one Unix connection to the program for each request. No hop adds a
  round trip of its own for a local server. The repository holds no
  measured number for this path; the first slice measures it.
- **Body limits.** A request body is at most `MAX_BODY`, 1 MiB
  (`ko_wire/src/http.rs`), and a request head at most `MAX_HEAD`,
  16 KiB. A response streams with no limit. koa's largest request is
  an upload chunk of 768 KiB (`ATTACHMENT_LIMITS` in
  `koa/koa-records.ts`). JSON arguments of 1 MiB are sufficient for
  every koa route.
- **Cancel exists for each request.** WebKit's `stop` cancels the
  fetch; the proxy connection closes; the program gets `cancel`
  (docs/protocol.md, section 16); `ko webview serve` closes that
  request's Unix connection; Node reports the close. Back-pressure
  also exists for each request: a slow response does not block the
  other requests of the pane.
- **A WebSocket in Kido.app is a script shim.** `WKURLSchemeHandler`
  does not see WebSockets, so the app replaces `window.WebSocket`
  (docs/design-app.md, "Webview panes"). Each message crosses as
  base64 through a script message or `evaluateJavaScript`. A message
  over 64 KiB closes the socket with 1009, so a feed reset would
  need its own fragmentation. The shim's queue has limits (1 MiB,
  256 sends), and past them the socket closes with 1006. One
  multiplexed socket would also need its own flow control and cancel
  messages for each stream, a large reset would delay every call
  behind it, and one reconnect would fail every call in flight.

One fact limits the HTTP design: an open-ended `fetch` body can hold
its last bytes in WebKit (bug 322545, pinned by `WebviewPaneTests`).
So a stream is an `EventSource`, as in koa: a GET with no body, whose
arguments are in the URL.

**Recommendation.** Plain HTTP: one POST for each call, one
`EventSource` for each stream, close as cancel. The reason: it is
the path that koa uses and that ko already bounds, cancels and
back-pressures for each request, and the alternative is slower in
Kido.app and needs a second protocol. The one condition is a budget:
a document holds at most 4 open streams (`MAX_STREAMS` in the client
runtime), which leaves 2 of the app's 6 slots for calls. The fifth
open fails at once: without the cap, a sixth stream would make every
call wait with no error. The only benefit of a WebSocket is one slot
for any number of streams; koa needs two.

**The cap that the plan needs.** None above the present ones: 6 for
each page in Kido.app and `MAX_IN_FLIGHT` 16 for each pane. The
page's cap is the one that binds: a document cannot have more than
6 requests in flight, so a higher `MAX_IN_FLIGHT` alone gives one
page nothing. The pane's cap only counts clients: 16 serves two
clients at their full burst.

Can `MAX_IN_FLIGHT` rise to hundreds (user's question)? Not without
other work, and the plan does not need it:

- Each proxied request is one connection descriptor in the server
  and one Unix socket in `ko webview serve` (and one in the
  program). ko does not raise its descriptor limit (no `setrlimit`
  in the tree), and under launchd the soft limit is 256 for the
  whole server. The cap is for each pane and the limit is for the
  server: 64 on each of four busy panes is the whole limit.
- A remote client's requests are QUIC streams through Caddy, which
  share its limit of concurrent streams for each connection (about
  100 by default) with the client's views. A stalled stream can
  hold up to its 4 MiB window.
- Hundreds therefore needs a raised descriptor limit (new `unsafe`
  in `ko_sys`, which needs approval) and a raised stream limit in
  Caddy.

A rise to 64 is a constant with no other work, and it serves ten
clients of one pane at full burst. It is safe in practice only
because each page stays at 6: the real bound on descriptors is 6
times the pages that show the pane. So the budget of each document
must stay small whatever `MAX_IN_FLIGHT` is. If an app later needs
many streams in one document, the answer is tagged records on one
stream, or then a multiplexed stream; it is not a larger cap.

## The pieces

A new package `webview/app/`, `@kido/app`, beside `@kido/webview`
(`webview/index.ts`), which it uses. It is not published to npm.

- `client.ts`: the browser runtime: `call` and `stream`, which the
  stubs use, and `RpcError`.
- `server.ts`: the Node runtime: `serve`, the dispatcher, the
  document and `RpcError`.
- `build.ts`: the esbuild plugin, the two bundles, the document
  assembly and the generated type check.
- `cli.ts`: the tool `koapp` with `build`, `dev` and `check`.
- `json.d.ts`: the `Json` type of the static check.

## The runner

**ko starts an app as a page pane.** `Command::Page { argv }`
(`ko_wire/src/protocol.rs`) starts an absolute argv with the
server's environment, and `Command::Koa` starts koa through `<its
ko> shell -- koa`, so the login PATH finds koa and Node
(docs/design.md, "Starting a koa agent"). Both exist. The first
slice adds no command and no route. When koa and kodiff move to this
runtime, `Command::Webview` replaces `Command::Page` (user); its
fields are decided in the plan of that move. `Command::Argv` and
`Command::Shell` do not change in this plan: the user handles them
later (user). In a terminal pane the same program shows
its page in webview mode, and outside a pane it uses the SDK's
browser target; `@kido/webview` already has the three cases.

**Distribution is koa's** (docs/design-koa.md, "Release"). A built
app is a launcher and a share tree with two files, the document and
the server bundle. It needs no `node_modules`: each bundle holds its
runtime and its npm packages. The launcher checks Node, as
`koa/bin/koa` does, and runs `node <share>/server.js`. An app has
its own formula or tarball; ko, ko-bin and Kido.app ship no app and
no `koapp`.

**Node comes from the PATH** of the place where the program runs:
Node 24 or later, koa's present minimum. ko ships no Node. `koapp`
with esbuild and TypeScript is a development tool; an installed app
does not need it.

**Runtimes.** The browser half always runs in the client that shows
the page. The server half is the page program, so it runs where ko
starts that program (docs/design-runtimes.md, "A page pane in a
runtime"): on the server's host, or inside the runtime when the
command names one. Inside, the image needs Node and the app, and the
program serves over the runtime listener. A koa in a runtime keeps
its `koa` setting: a routed koa stays on the host. On a remote
server the program runs on the server's host.

**The server's start.** The generated server entry imports each
`"use server"` module of the app, then calls `serve`. A request waits
until every module has been evaluated. An app that needs its own
start order names a server main (`koapp build --main FILE`), which
calls `serve` itself, as `main` of `koa/koa.ts` calls `webview` now:

```ts
serve(options?: { target?: "pane" | "browser" }): Promise<Webview>
```

`serve` makes the `node:http` server, gives it to `webview()` and
returns the SDK's `Webview`, so the surface, `status`, `end` and
`close` stay the SDK's. It answers `/@rpc/...` and serves the
document for a GET of `/` with any query, else 404. It has no raw
handler: calls, streams, uploads and byte calls carry everything
that koa serves.

## The build

One build makes both bundles, with the esbuild version that koa pins.

1. **The browser bundle.** `platform=browser`, the entry as given.
   The plugin loads each file. A file whose first statement is the
   directive `"use server"` is not bundled: the plugin returns a stub
   module, and records the file. esbuild itself refuses a `node:`
   import in a browser bundle; the plugin makes that an error with
   the import chain, and refuses `"use server"` after the first
   statement.
2. **The stub.** For each export, one line, with the module's id (its
   path from the app's root, without the extension):

   ```ts
   export const items = call("koa-feed", "items");     // export async function
   export const events = stream("koa-feed", "events"); // export async function*
   ```

   The plugin needs the export names and the kind of each: a call
   or a stream. esbuild's metafile lists the export names of an
   output, but not the kind. The plugin reads both through the
   TypeScript API (user), although TypeScript 7.0.2 has it only as
   `typescript/unstable/sync`: an exact pin of TypeScript goes with
   it. The API's `Checker` has `getExportsOfModule`,
   `getTypeOfSymbol`, `getSignaturesOfType` and
   `getReturnTypeOfSignature`, so the checker can give the kind
   from the types: a return type `Promise` is a call and
   `AsyncGenerator` is a stream. The same pass does the export rules
   of "The static checks". The first slice confirms this on one
   module; these calls are read from the declaration file, not yet
   run.
3. **The server bundle.** `platform=node`, ESM, one file. Its entry is
   generated: it imports every recorded module and the server main,
   and registers each module under its id. One bundle gives one
   instance of each module, so server modules share state. Packages
   that the app names stay external (koa: pi's SDK, which koa loads
   from the selected pi through `koa/koa-sdk.ts`).
4. **The document.** One HTML response with the script and the styles
   inline, as `koa/koa-assemble.ts` makes now, from the app's HTML
   file or a default one. The proxy's CSP permits it
   (docs/design-webview.md, "Sandbox boundary").
5. **The build identity.** The hash of the two bundles. Both hold it.
   Each call and each stream sends it, and a server with another
   identity answers `reload`. This is koa's rule "one install is one
   build" (docs/design-koa.md, "Reload, restart and failure"), in the
   runtime: there is no protocol version.

A module that both graphs import (records, pure functions) is in both
bundles, as `koa/koa-records.ts` is today. A module with state that
both import is a fault that the build cannot see; the type check
(below) refuses it only when it uses Node or the DOM.

**Dev.** `koapp dev ENTRY` builds into a build directory and runs the
server bundle with source maps and a watch of both graphs.

- A change of only the browser bundle: the server swaps its document
  and each open stream gets `reload`; the client runtime reloads the
  page. A page with no stream holds a dev-only stream for this.
- A change of the server bundle: the process replaces itself
  (`process.execve`), as koa's `/restart` does. Node's ESM cache has
  no eviction (docs/design-koa.md). The pane stays, because the
  process stays; the serve stream opens again and the client loads
  the new document. Server state is lost; an app that must keep it
  reads it from its own files, as koa reads its session.

## The static checks

**Syntactic, in the build, on every build.**

- `"use server"` is the first statement or absent.
- Each value export of a server module is `export async function
  name` (a call) or `export async function* name` (a stream). No
  default export, no `export const`, no `export *`, no re-export.
  Types and interfaces export freely.
- No `node:` import and no import of a Node built-in in the browser
  graph.
- The server graph does not import the browser entry.

**Types, with tsc.** koa checks its Node side and its page as two
projects with `tsc --build`, the page with DOM globals only
(docs/dev-koa.md, "Source layout and types"). The app check keeps
that:

- The build writes two projects from its two graphs. The server
  project is composite, has Node's types and emits declarations
  only. The browser project has the DOM library, `types: []` and a
  reference to the server project, so an import of a server module
  resolves to its declaration file. A Node global in browser code
  fails there. A Node type in a signature fails in the server
  project: it is not JSON. The browser project does not check
  declaration files (`skipLibCheck`), because the runtime's own
  server declarations name `node:http`.
- A module that both graphs import is a root of both projects, and
  tsc then gives the browser project the server project's
  declaration of it, so a Node global in such a module would pass.
  The build therefore checks the shared modules a third time,
  through the TypeScript API: one program with the browser's
  options and no reference, whose roots are the shared modules, and
  only the diagnostics of those files count. DOM use in a shared
  module fails in the server project.
- The build also writes one check file into the server project, with
  one line for each export:

  ```ts
  type _items = Call<typeof import("../koa-feed.ts").items>;
  type _events = Stream<typeof import("../koa-feed.ts").events>;
  ```

- `Json<T>` is a recursive conditional type: a primitive passes;
  `any`, `unknown`, `bigint`, `symbol` and a function do not; an
  array or tuple maps its elements; an object maps its properties,
  so an interface passes with no index signature; a property may
  be `undefined`, optional or not, because `JSON.stringify` omits
  it and the reader gets `undefined` again; an array element may
  not, because it arrives as `null`. `Date`, `Map` and a class with methods
  fail through their function properties.
- `Call<F>`: each parameter satisfies `Json`, the last may be an
  `AbortSignal`, no parameter before a signal is optional, and the
  result is `Promise<Json | void>`, or exactly `Promise<Blob>` or
  `Promise<File>` for a byte call, whose parameters are then JSON
  only. The one other accepted
  parameter type is exactly `Upload` of `@kido/app` (assignable in
  both directions, so no union and no optional), at any position.
  An `Upload` inside a JSON value fails `Json` through its method,
  and so does every other value that is not JSON. The build's pass
  over the exports reads the positions of the `Upload` parameters
  from the checker and writes them into the stub.

**When it runs.** `koapp check` runs it, with incremental state.
`koapp build` runs it and fails on an error, so no installed app
skips it. `koapp dev` runs it after each rebuild and prints the
errors, but does not stop the reload: esbuild rebuilds in
milliseconds and tsc does not. In this repository `make -C koa
typecheck` calls it on the runtime's fixture app, so CI covers it.
`koapp check` on koa's own page is the last, separable step of the
build unit: it reports the fields of koa's records that fail `Json`
and changes no record (user). When koa passes, that step removes
the page's hand-written declaration of the server module
(`koa/page/koa-events.d.ts`) and its `paths` entry; when koa fails,
it keeps the file and reports the fields (user).

The checks say nothing about a value that lies about its type (a
cast, an `any` from a library). The wire then carries what
`JSON.stringify` gives: a `Date` arrives as a string. This is the
accepted cost of no runtime validation.

## The API

A server module, `notes.ts`, and a page that uses it. The page
imports the functions and calls them; nothing else is written.

**A call.** An `async function`. One POST; the arguments and the
result are each encoded as JSON once.

```ts
"use server";
import { readFile } from "node:fs/promises";
export async function read(path: string): Promise<{ text: string }> {
  return { text: await readFile(path, "utf8") };
}
```

```ts
import { read } from "./notes.ts";
const { text } = await read("/tmp/a.md");
```

**A stream.** An `async function*`. One request that stays open, of
the document's budget of 4; each `yield` is one event, encoded as
JSON once. The server pulls the next value only when the response
takes writes.

```ts
export async function* watch(path: string): AsyncGenerator<{ text: string }> {
  for await (const _ of fsWatch(path)) yield await read(path);
}
```

```ts
for await (const { text } of watch("/tmp/a.md")) show(text);
```

**An upload.** A parameter of type `Upload` takes a `Blob` or a
`File` from the page. The bytes go in chunks of 768 KiB, each as raw
bytes with no JSON and no base64 of the runtime's: 2 requests and
one for each chunk, one after the other, so one fetch slot for the
call. The server asks for each chunk when the function reads; the
page copies one chunk at a time (`Blob.slice`). No total limit.

```ts
import type { Upload } from "@kido/app";
export async function attach(name: string, file: Upload): Promise<{ bytes: number }> {
  await pipeline(file.stream(), createWriteStream(join(dir, name)));
  return { bytes: file.size };
}
```

```ts
await attach(file.name, file);
```

**A byte call.** A function that returns `Promise<Blob>`. One GET,
with the JSON arguments in the URL; the response is the bytes, with
the blob's type and size, and no JSON. `url(fn, ...)` gives the URL
for an element, so the bytes go from the disk to WebKit's loader
and the page's script holds no copy. `await fn(...)` gives a `Blob`,
which the page then holds whole.

```ts
import { openAsBlob } from "node:fs";
export async function image(id: string): Promise<Blob> {
  return openAsBlob(pathOf(id), { type: "image/png" });
}
```

```ts
img.src = url(image, id);
const blob = await image(id);
```

**Cancel.** A function that declares an `AbortSignal` as its last
parameter can be cancelled, in any of the four forms; a `break` out
of a stream's loop also cancels. The page passes its signal, and
the server function gets the server's own signal in that
parameter, aborted when the request closes. No request is added.

```ts
export async function search(query: string, signal?: AbortSignal): Promise<string[]> {
  return grep(query, { signal });
}
```

```ts
const stop = new AbortController();
const found = search("todo", stop.signal);
stop.abort();
```

**What ko adds to each.** Every request is one proxy request of
"Transport": one fetch slot in Kido.app, one connection or QUIC
stream of the client, and one Unix connection to the program. On
the serve stream every body, in both directions, is base64 in JSON
messages of at most 64 KiB (`Data` in
`ko_wire/src/protocol/webview.rs`). That cost is ko's, equal for
koa's requests today, and no choice of this API changes it.

## The RPC wire

All paths are under `/@rpc/`, which the runtime owns.

**A call.** `POST /@rpc/MODULE/EXPORT`, `Content-Type:
application/json` (not a simple type, so a cross-origin form cannot
send it, koa's present rule), the build identity in a header, and
the arguments as one JSON array. The client refuses a body over
`MAX_BODY` before it sends. The reply is 200 with the result as
JSON, or 204 for no result. The server runs `fn(...args, signal)`.
The identity header is required: a call without it is refused, so
no request that a cross-origin form can make is a call.

**A call with an upload** (user). A server function takes bytes as
an `Upload` argument, at any position; its other arguments stay
JSON, and its result is JSON. A form is `(fields, file: Upload)`;
there is no `FormData` case.

```ts
export type Upload = { readonly name?: string; readonly type: string; readonly size: number; stream(): ReadableStream<Uint8Array> };
```

A `Blob` has these members and a `File` also has the name, so the
page passes a `Blob` or a `File` to the imported function with no
second type for the browser: the mapping is structural. The server
reads `upload.stream()`, which Node iterates with `for await`. So
`Upload` itself has no iterator; with one, a `Blob` would not be
an `Upload`.

The runtime moves the bytes in chunks of 768 KiB (`UPLOAD_CHUNK` in
the runtime; koa's present size, under `MAX_BODY` with room for
nothing else, because a chunk's body is only bytes). The requests
of one call, all under a call id that the client mints:

1. **Open.** `POST /@rpc/MODULE/EXPORT` with the JSON arguments,
   where each `Upload` position holds `{ name?, type, size }`. The
   function starts at once. The server answers when it knows what
   the function wants: `{ next: POSITION }` when the function reads
   an upload that has no chunk, or `{ done: true }` when the
   function has ended.
2. **Chunks.** `POST /@rpc/@upload/CALL/POSITION`, `Content-Type:
   application/octet-stream`, with the next slice of the blob that
   the last answer named (`Blob.slice`, then bytes: a `Blob` body
   does not reach Kido.app's scheme handler) and a flag on the last
   one. An empty upload sends one empty last chunk. The server gives
   the chunk to the waiting reader (the `ReadableStream` has no
   queue of its own) and answers as the open does: `{ next }` for
   the next read of any upload, or `{ done: true }` when the
   function has ended or every upload has its last chunk. A chunk
   for a position that no reader waits on is refused.
3. **Result.** `POST /@rpc/@upload/CALL/result` waits for the
   function and answers as a plain call does.

The server asks and the browser sends: that is the back-pressure. A
function that does not read gets no bytes, the server holds at most
the one chunk that a reader took, and a function reads its uploads
in any order. One call has one request in flight, whatever the
number of its uploads, so it uses one fetch slot beside the budget
of streams. A sequence for each upload, each with a chunk in
flight, was rejected: with the page's 6 slots, a function that
first reads an upload whose chunk waits for a slot never gets it,
because the held chunks are answered only when they are read.

The runtime has no total size limit; the app sets its own (koa:
`ATTACHMENT_LIMITS`). A byte count that differs from `size` at the
last chunk ends the stream with an error.

Cancel: the caller's signal aborts the request in flight and posts
`/@rpc/@upload/CALL/abort`. A request of the call that closes before
its answer, an abort, or 30 s with no request of the call (a page
that went) fails the streams and aborts the function's signal.

If ko's proxy later streams request bodies, the same `Upload` API
uses one request in place of the chunks, with no change for an app.

**A byte call.** `GET /@rpc/MODULE/EXPORT?a=ARGS&b=BUILD`, the
stream's URL form with the same 8 KiB limit; `url(fn, ...args)`
returns it, and `await fn(...args)` fetches it and gives
`response.blob()`. The arguments are JSON only: no `Upload`.

- The server answers with the blob's `type` as `Content-Type`, its
  `size` as `Content-Length`, and the bytes from `blob.stream()`,
  with the response's back-pressure. A blob of `fs.openAsBlob` reads
  its file as the stream is read, so a large file uses no memory of
  its size.
- A `File` result gives its name as `Content-Disposition`. Every
  byte response has `nosniff` and the sandbox CSP that `fileHeaders`
  in `koa/koa-http.ts` sets now, because the bytes can be a document
  that the user did not write.
- A single `Range` is answered with 206 from `blob.slice`, which
  costs nothing for a file blob. Whether Kido.app's scheme handler
  gives WebKit a 206 that a `<video>` accepts is not checked; the
  unit that adds a video checks it in `WebviewPaneTests`.
- An element needs the URL: the proxy's CSP has `img-src 'self'
  data:` (`ko_wire/src/http.rs`), so a `blob:` URL does not load,
  and `window.ko.preview` takes only a URL of the pane's origin.
- A byte call is a GET that an element can repeat, so the function
  must be a read with no effect. The types cannot check that. A GET
  carries no identity header: the build identity is in the URL, and
  a byte call is the one RPC path that another origin's element can
  request. It gives that origin no bytes back, but it is one more
  reason for "no effect".
- An error before the first byte is the JSON error with its status;
  an element shows its broken state.

**A stream.** `GET /@rpc/MODULE/EXPORT?a=ARGS&b=BUILD` through
`EventSource`; `ARGS` is the JSON array, percent-encoded. The client
refuses a target over 8 KiB, half of `MAX_HEAD`. The stub returns an
`AsyncIterable`; the request starts when the iteration starts.

- Each `yield` is one event: `data:` and the value as JSON.
- The generator's return is `event: end`. The client closes the
  source, so the browser does not reconnect, and the iteration ends.
- The server pulls the next value only while the response accepts
  writes, and it corks the writes of one turn, so several values
  that are ready together leave as one write, as one flush of koa's
  feed does now.
- The runtime never reconnects and keeps no cursor. A lost connection
  fails the iteration, and the app calls again with its own cursor
  as an argument. Resume is the app's protocol.

**Cancellation.** A caller passes an `AbortSignal` as the last
argument; the stub removes it from the array and binds it to the
`fetch` or to the `EventSource`. A `break` out of `for await` closes
the stream the same way. Either one closes the request, and ko
carries the close to the program ("Transport"). There the runtime
aborts the signal that it passed to the function and calls the
generator's `return`, so a `finally` in the generator runs. The
type rule on the signal's position makes `fn(...args, signal)` put
the signal in its parameter with no knowledge of the function.

**Errors.** A function that throws answers 500 with `{ message,
data? }`; in a stream the same record is `event: error`. The client
rejects with `RpcError`. `data` is JSON that the server gave with
`new RpcError(message, data)`, for a failure that the page reads
(koa's `view_gone`). No stack crosses the wire. A failure of the
transport (`429`, `502`, `503`, a lost connection, a refused size)
is an `RpcError` of another case, so a caller can retry only those.
`reload` (another build identity) is a third case; the client
runtime reloads the page.

**Server push.** A stream is the only push. The server cannot call a
browser function. An app that needs push holds one stream and sends
tagged records on it, as koa's feed does.

## koa on this runtime

Each item names what moves and what stays. The feed logic
(`koa/koa-transcript.ts`, `koa/koa-view.ts`) does not change; only
its edge does.

- **The feed stream.** `/events` becomes one stream function with
  the arguments of today's query: the view, the document's instance
  and the cursor (epoch and `after`). It yields `PageRecord` values:
  the state, then the reset or the catch-up with `resume`, then live
  records. Epochs, the cursor and the page's backoff (`connect` in
  `koa/page/page.ts`) stay koa's. The subscriber set of
  `koa/koa-feed.ts` becomes one queue for each subscriber, with the
  same 1 MiB cap past the reset; a capped subscriber's stream ends
  and the page resumes with its cursor. `view_gone` and koa's
  `reload` stay records of the feed. A job feed is the same with its
  epoch and byte offset.
- **History paging, lazy runs and the other routes.** Each route of
  `Routes` becomes one exported function with the route's request
  and response types: `/items`, `/runs`, `/history`, `/prompt`, the
  sessions, topics, queue, dialog and job routes. The session
  binding (`sessionOf`) stays an argument. The access and scope
  table of `koa/koa.ts` becomes a wrapper that each function calls;
  a failed check throws.
- **Uploads and drops.** The upload's create, chunk route and
  progress become one function with an `Upload` argument, which
  writes the stream to the attachment store; the page's chunk loop
  (`koa/page/attach.ts`) goes. Progress in the page comes from the
  stub's chunk answers (a progress callback of the client runtime).
  Delete stays a JSON call. The limits of `ATTACHMENT_LIMITS` stay
  koa's, but for `chunkBytes`, which the runtime owns.
- **Files.** `/images/`, `/path-previews/` and the step files become
  byte calls that return `openAsBlob` of the file, after the access
  checks that the routes make now; the page's `<img>` and
  `window.ko.preview` take `url(fn, ...)`. koa's raw handler goes.
- **The editor.** `/editor/open`, `/editor/path` and `/editor/ack`
  are calls. The result still arrives as state on the feed, with the
  `opener` token. The float pane is the server half's work with `ko
  api`, unchanged.
- **Host hooks.** `window.__koSelect`, `window.ko`, the find and
  quote hooks, the theme and the location (`replaceState`) are
  browser code in the entry and do not cross the boundary. The
  runtime sets no global.
- **Start, reload and restart.** koa's `main` is the server main.
  `/reload`'s page swap is the runtime's document swap; `/restart`
  stays koa's `execve`. The agent extension stays a source file that
  plain pi can load.
- **Metrics.** `--metrics` and its `flush` records stay as they are;
  they are the measure of this port.

## The first measured slice

Before any rewrite, port only koa's feed stream (the reset and the
live events) and compare it with koa's own measure.

- **Scope.** Build `client.ts`, the stream half of `server.ts`, and
  the plugin for one server module. koa keeps its HTTP server, its
  routes and its source layout; its handler gives `/@rpc/` to the
  runtime's dispatcher. The page opens the feed through the stub
  when a build flag is set, so one checkout builds both pages. No
  runner, no server bundle, no dev reload and no type check yet.
- **The measure.** `koa --metrics PATH` with `--metrics-mode applied`
  and `frame` (`koa/page/metrics.ts`): for each flush, the time from
  the server's stamp to received, applied and painted; the frame
  durations and gaps; and the feed's counters (bytes, high water,
  resets, cursors, caps).
- **The cases**, each with the scripted model
  (`koa/koa-fake-provider.ts`) at a fixed rate: a long answer that
  streams; a cold open of a long session (a large reset); a resume
  with a cursor; a switch to a subagent's view and back.
- **The places.** Headless WebKit on the browser target, which an
  agent can run. Kido.app, local and through `bench/rtt_proxy.py`,
  runs in the visual-test VM or by the user, never on the host by an
  agent.
- **Pass.** For each case, the median and the 95th percentile of
  received, applied and frame are within 5% or 1 ms of the present
  transport, whichever is larger; the bytes are equal but for the
  event framing; the caps counter does not grow. The slice also
  records the time of one call against one `fetchJSON`, which should
  be equal by construction.
- **If it fails.** The expected costs are the promise for each value
  on the client and the write for each value on the server. The
  repairs, in order: a stream of record arrays; a callback form in
  the client runtime beside `for await`. The transport does not
  change for either.

The rewrite of koa is a later plan, written after the slice passes.

## Not in this plan

- A call from the server into the browser.
- Runtime validation at the boundary, and a schema of the functions.
- Server rendering. The browser renders; the document is static.
- A change of ko, of the serve stream or of the caps.
- The loopback WebSocket bridge: deferred until an app needs it
  (user).
- Publication of `@kido/app` or `koapp` for apps outside this
  repository.

## Decisions

- Plain HTTP is the transport, with a budget of 4 open streams for
  each document (user). `MAX_IN_FLIGHT` does not move in this plan.
- Bytes cross the RPC as an `Upload` argument, in chunks with
  back-pressure and no total limit (user): "A call with an upload".
  The streamed proxy body in ko is not part of this plan.
- A function that returns `Promise<Blob>` is a byte call with
  `url(fn, ...args)` (user's delegation): "A byte call". `serve` has no raw
  handler.
- The build reads the exports through the TypeScript API (user),
  not through a second parser.
- `Command::Webview` replaces `Command::Page` when koa and kodiff
  move to this runtime; `Command::Argv` and `Command::Shell` are not
  part of this plan (user).
- The names are `@kido/app`, `webview/app/` and `koapp` (user).
- `koapp dev` does not stop a reload on a type error; `koapp build`
  and CI stop (user).
- The slice passes within 5% or 1 ms at the median and the 95th
  percentile (user).

- `url(fn, ...args)` of `@kido/app` gives a byte call's URL; there
  is no `fn.url` (user). The page imports the server function's
  type, which has no `url` member, and the plan has no type mapping.
  The helper's type takes the function's own parameters:
  `url<A extends unknown[]>(fn: (...args: A) => Promise<Blob>, ...args: A): string`.
- The units after the slice are bytes, build and dev. Bytes and
  build run in parallel from one preparatory commit that fixes
  their shared shapes (the export kinds of the build, the registry
  with its `bytes` map, the `Upload` type); build merges second
  (user).

## Open questions

1. **The fields of `Command::Webview`.** `Command::Page` needs an
   absolute argv and does not use the login PATH. Recommendation:
   `Webview { name, args }`, which runs `<its ko> shell -- NAME`, so
   the login PATH finds the app and Node as it finds koa now; decide
   it in the plan of the move, with the `Koa` case and the `Config`
   case of plans/webview-panes.md.
