# koa: `/reload` reloads the page

Status: units 1 and 2 are built; their design is in docs/design-koa.md
("Reload, restart and failure", "One document, one instance",
"Views"). Two items are open, below.

## Open

### WKWebView keeps `history.state`

A probe in Playwright's WebKit showed that `history.state` survives
`location.reload()`. Whether WKWebView keeps it across a reload on the
pane's custom scheme is not checked. If it does not, the fallback is
a route of koa's own HTTP server that holds one memory record per
instance in the program; decide then.

### Drafts of views that are gone

A draft of a view that no longer exists is not dropped when the page
reads the memory, because the page has no full list of views: job
views are missing from it.

## Later: UI extensions

UI extensions are not part of this work. One decision is made: an
extension registers its page files (a browser ES module, a style
sheet) at run time, from its factory. koa does not find them as
static files beside the extension. The design of the registration,
the page API and the fault isolation is a later plan. It builds on
these properties of the built design (docs/design-koa.md,
"Reload, restart and failure"): the page identity covers every byte
of the document, so registered files join it; the page comparison
runs after the session reloads, which runs the factories and their
registrations again; the swap is one function of `koa/koa.ts` with no
argument about its cause; and view memory survives the reload.

No new ko route and no C export: all of it is koa's own HTTP server
and document.
