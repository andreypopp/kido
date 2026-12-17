# Node apps: the port of koa and kodiff

Status: proposal. "(user)" marks the user's own decisions. The
runtime exists: docs/design-node-app.md describes `@kido/app`,
`koapp`, the transport, the checks and the measured slice. This plan
holds only what is not built.

## Goal

koa can be rewritten on this runtime with no loss of performance
(user). The rewrite is written after the user's look at a Kido.app
run of the measured slice; the headless measure was inconclusive at
its 1 ms resolution and showed no cost beyond its noise
(docs/design-node-app.md, "koa's measured slice").

## koa on this runtime

Each item names what moves and what stays. The feed logic
(`koa/koa-transcript.ts`, `koa/koa-view.ts`) does not change; only
its edge does.

- **The feed stream.** `/events` goes, with the response case of
  the subscriber, `--metrics-transport`, its meta and the
  EventSource branch of `koa/page/page.ts`; `events` of
  `koa/koa-events.ts` is the one feed. Epochs, the cursor and the page's
  backoff (`connect` in `koa/page/page.ts`) stay koa's. `view_gone`
  and koa's `reload` stay records of the feed. A job feed is the
  same with its epoch and byte offset.
- **History paging, lazy runs and the other routes.** Each route of
  `Routes` (`koa/page/http.ts`) becomes one exported function with
  the route's request and response types: `/items`, `/runs`,
  `/history`, `/prompt`, the sessions, topics, queue, dialog and job
  routes. The session binding (`sessionOf`) stays an argument. The
  access and scope table of `koa/koa.ts` becomes a wrapper that each
  function calls; a failed check throws.
- **Uploads and drops.** The upload's create, chunk route and
  progress become one function with an `Upload` argument, which
  writes the stream to the attachment store; the page's chunk loop
  (`koa/page/attach.ts`) goes, and progress comes from
  `onProgress`. Delete stays a JSON call. The limits of
  `ATTACHMENT_LIMITS` stay koa's, but for `chunkBytes`, which the
  runtime owns.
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
  How `/reload` swaps the page is a decision of the port: the
  runtime's public surface has no document swap, and its dev hook is
  not one. `/restart` stays koa's `execve`. The agent extension stays a source file that
  plain pi can load.
- **Metrics.** `--metrics` and its `flush` records stay as they are;
  they are the measure of this port.

## The command

`Command::Webview` replaces `Command::Page` when koa and kodiff move
to this runtime (user). `Command::Argv` and `Command::Shell` are not
part of this plan (user).

## Open questions

1. **The fields of `Command::Webview`.** `Command::Page` needs an
   absolute argv and does not use the login PATH. Recommendation:
   `Webview { name, args }`, which runs `<its ko> shell -- NAME`, so
   the login PATH finds the app and Node as it finds koa now; decide
   it in the plan of the move, with the `Koa` case and the `Config`
   case of plans/webview-panes.md.
2. **Sharing the launcher's Node check.** `koapp`'s launcher copies
   the Node gate of `koa/bin/koa`, which `kodiff/bin/kodiff` also
   has; one shared prefix would keep the minimum in one place.
