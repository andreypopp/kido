# Page panes: the configuration editor

Status: approved by the user (2026-12-07). Page panes are built, on
the host and in a runtime, with koa as their first user:
docs/design-webview.md, "Page panes", is the design, and
app/design/page-panes/NOTES.md the look. One unit is left: the
configuration editor, konfigure, in a page pane. It waits for
konfigure. The shapes below are proposals until the code defines
them. "(user)" marks the user's own decisions. No question is open.

## The command

`Command` (`ko_wire/src/protocol.rs`) gets a third page case:

```rust
Config,   // page; the editor of the server's configuration file
```

- `program` in `ko_server/src/panes.rs` stays the one place that
  makes an argv. `Config` gives `<its ko> shell -- konfigure --schema
  <installed share/ko/config-schema.json> <the server's config file>`
  (user), with the path that `ko_server/src/config.rs` resolved. The
  caller gives no argv.
- A `Config` with a `runtime`, or from a runtime connection, is
  `refused`: the file is the server host's.
- A new window whose first pane is a `Config` gets the default name
  `konfigure`.
- The server passes its own installed schema, so the form matches
  that server's version.
- A missing `konfigure` on the login PATH is an exit 1 of `ko shell`
  with its line: the pane goes and the failure notice shows.

## The configuration directory and `$schema`

- **First use** (user): the server creates the directory of its
  configuration file (`0700`) before it starts the pane. ko accepts
  an absent file and directory (`load` in `ko_config/src/config.rs`);
  konfigure needs the directory.
- `ko_config` accepts and ignores a top-level `$schema` string,
  which konfigure writes into a JSON file and the types'
  `deny_unknown_fields` would refuse.

## Command-, in Kido.app

- A new "Settings…" item of the app menu, Command-,. The app adds a
  float to the active session with `Command::Config` and no
  `fixed_title` (konfigure's root record gives the file path as the
  title), about 840 pt wide and 80% of the pane area high in the
  shown window's cells, centred, with its `cell_px`. The server does
  not clamp a float; the app fits it to its pane area.
  `Edit::AddFloat` (`ko_client/src/edit.rs`) names the session; it
  exists for this and has no caller yet.
- It is a normal float: not modal, movable, dockable. It gets the
  keyboard focus when its page shows.
- **Which file** (user): the configuration of the server whose
  session is active. A local session edits the local file; a remote
  session edits that server's file, and konfigure runs on that
  server.
- **One editor** (user): the app remembers the pane that it opened
  for each server instance and focuses it while it lives. A second
  client or a relaunch can open a second editor; concurrent edits
  are konfigure's to handle.
- **Pages off** (`app.webview.enabled: false`): Command-, opens the
  local file with the existing `openConfiguration` of
  `app/App/Notices.swift`, and shows only a notice for a remote
  session.

## Remote servers

A page pane on a remote server needs no new transport
(docs/design-webview.md, "Reverse transport"). Command-, in a remote
session works when that host can run the command:

- `konfigure` and Node 24 are on the login PATH of the server's
  user. An ssh host gets them from the user. A kow host
  (docs/kow.md) gets them from kow: `kow install` copies konfigure
  beside ko and koa, kow pins its release, and a kow release follows
  konfigure's (docs/release.md). Both of kow's PATH sources (the
  service's `PATH` and the login PATH of `kow/kow`) name konfigure's
  directory, as they name koa's. kow's smoke test runs `ko shell --
  konfigure --help` as the deployed user. This is a separate step,
  after konfigure has a published release.
- The remote file's `app:` key is not this Mac's: Kido.app reads
  only the local file. The float's title names the session, as every
  float's does. No other mark is planned.

## What konfigure must supply

konfigure's own plan and owner define these; this unit starts after
them:

- The SDK's page surface, and a root record with the file path as
  its title.
- **The root close:** the SDK's `close` event, a close state in the
  program that its state reports, so a page that loads again shows
  the Discard or Save card, an answer route, Cancel, and the root's
  `closeable`.
- **The draft** (user): the program owns the draft with a revision,
  apart from the delayed validation, so a close or a reload loses
  no edit and two editors do not overwrite each other silently.

## Testing

- **Unit:** the `$schema` key in `ko_config`; the `Config` argv and
  its refusals in `program`.
- **e2e:** a `config` command gives a page pane on a server whose
  configuration directory did not exist; a first save through the
  real loader, as YAML and as a `--config` file with a `.json` name.
- **App:** Command-, opens one float, and a second Command-, focuses
  it; pages off opens the file.

## When it is built

The design moves into docs/design-webview.md, docs/protocol.md
(section 7), docs/design-app.md and docs/kow.md, and this plan goes.
