# Webview: items to borrow from pencere

Status: parked. The user decided not to implement the pencere
specification (https://pencere.dev/spec). This file keeps the items
from it that ko's webview mode can borrow. Nothing here is approved
for work. Before a unit starts, check each item against the code;
the review that found them did not read `app/App/WebviewPaneView.swift`
and ran nothing.

## Candidates

1. **A guard on entering the mode.** Any writer of OSC 7502 puts the
   pane in webview mode, for example `cat` of a file that contains the
   escape. It cannot inject a document, because the document comes
   only through the pane's serve stream, but it can show an empty page
   over the terminal. pencere opens a view only with a single-use
   token from its capability answer (spec §6.1, §14). Possible borrow:
   enter only while the pane has an open serve stream, or only from
   the pane's foreground program.
2. **Disconnect reasons to the program.** pencere tells the program
   why its view closed (spec §10.5). ko already tells a program that
   the user asked to close it: the `close` message, which the SDK
   gives as its `close` event (docs/protocol.md, section 7, "Messages";
   `webview/index.ts`). Open: whether the serve stream tells the
   program that a client detached or lost its link, as distinct from
   a page that loads again.
3. **A cache for page files.** pencere addresses bundle files by
   content and keeps them across loads (spec §8.5). The ko equivalent
   is HTTP cache headers on the proxy route, so that a remote page,
   such as koa's, does not fetch every file again on each load. Measure
   first: remote koa startup is slow, but page transfer was not shown
   to be the cause.

## Not needed

- Consent for network access (spec §12.2): ko's sandbox already
  refuses all network access.
- Locale and reduce-motion in the page context (spec §9.5): WebKit
  gives the page `navigator.language` and the
  `prefers-reduced-motion` media query.
- Control-C always to the program (spec §11.3): ko lets the page
  handle it on purpose; koa uses it to stop a command or a turn.
- Protocol versions (spec §5.4): the server and the clients ship
  from one checkout.
- Luau views, file handles and byte-exact fixtures: no use in ko.
