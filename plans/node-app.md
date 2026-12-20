# Node apps: the command

Status: approved by the user (2026-12-20); this is unit 4 of the
kodiff port, on its own branch after the port merges (user). koa and
kodiff run on `ko:app` (docs/design-node-app.md, docs/design-koa.md,
docs/design-kodiff.md). This plan holds only what is not built.

## The command

`Command::Webview` replaces `Command::Page`
(`ko_wire/src/protocol.rs`) (user). `Command::Argv` and
`Command::Shell` are not part of this plan (user). A page pane of
kodiff needs Node and kodiff from the login PATH, and
`Command::Page` takes an absolute argv and the server's environment,
so it finds neither in a server that Kido.app started.

The fields:

```rust
Webview { name: String, args: Vec<String> }
```

- On the host the program is `<its ko> shell -- NAME ARGS...`, the
  form that `Command::Koa` has today; one function makes both. In a
  runtime it is the page command through the runtime's shell
  (`PageCommand::Shell`), so `--direct` and `PageCommand::Direct` go.
- `name` is a command word: a name of the login PATH or an absolute
  path, so a test keeps its fixture path. It is not empty and holds
  no NUL.
- `Command::Koa` stays a typed case: it has its own fields and the
  routing to the host. A saved `page` command is invalid after the
  change and its pane is not restored.

The places that dispatch on the command: `ko_wire/src/protocol.rs`
(the enum), `ko_server/src/panes.rs` (`program`),
`ko_server/src/state/runtime_ops.rs` (`birth`),
`ko_server/src/layout.rs` (the
default window name), `ko_server/src/saved.rs` (`validate`),
`ko_server/src/runtime/pane.rs` (`--direct`), `ko/src/runtime.rs` and
`ko_shell/src/enter.rs` (`PageCommand`), `koa/testdata/fake_ko`, the
generated schemas, 61 uses in nine files of `ko_e2e/tests/e2e/` and
seven in the app's tests.

## The unit

It changes ko, Kido.app's tests, koa's fake and the schemas.
Tests: unit tests of `program` for the argv on the
host and in a runtime and for the refusals; the e2e and app tests
change their command and must pass with no new wait. A release of
it moves ko, Kido.app and koa's pins together.

Risk: each page pane starts through a login shell, in 61 e2e uses.

The docs at the end: docs/protocol.md and docs/design-webview.md (the
command), and the "Later" item of docs/design-kodiff.md. This plan
goes then.
