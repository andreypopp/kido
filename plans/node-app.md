# Node apps: the port of kodiff, and the command

Status: proposal. "(user)" marks the user's own decisions. The
runtime exists, and koa runs on it: docs/design-node-app.md describes
`ko:app`, `koapp`, the transport, the build, the cache, watch and the
checks, and docs/design-koa.md describes koa's start, reload and
restart on it. This plan holds only what is not built.

## kodiff

kodiff uses the webview SDK (`webview/index.ts`) and not the
runtime (docs/design-kodiff.md). plans/kodiff-port.md is the design
of its port; it also answers the two questions below.

## The command

`Command::Webview` replaces `Command::Page`
(`ko_wire/src/protocol.rs`) when koa and kodiff move to this runtime
(user). `Command::Argv` and `Command::Shell` are not part of this
plan (user).

## Open questions

1. **The fields of `Command::Webview`.** `Command::Page` needs an
   absolute argv and does not use the login PATH. Recommendation:
   `Webview { name, args }`, which runs `<its ko> shell -- NAME`, so
   the login PATH finds the app and Node as it finds koa now; decide
   it in the plan of the move, with the `Koa` case and the `Config`
   case of plans/webview-panes.md.
2. **Sharing the launcher's Node check.** The launcher that `koapp
   build` writes (`webview/app/build.ts`) has the Node gate that
   `kodiff/bin/kodiff` also has; one shared prefix would keep the
   minimum in one place.
