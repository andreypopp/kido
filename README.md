# Kido

A terminal server for coding agents. It supports pi and Claude Code.

Website: <https://kido.tools>

Kido runs `ko`, its server and command-line client. ko holds the
terminal of every terminal pane, collects the status of every agent and shell,
and runs agents as subagents of each other. Kido.app is the native
macOS client. koa is Kido's own agent harness, built on pi's packages: it
shows its session as a page in a pane and has subagents, messages between
agents, background commands and a memory. It needs no installed pi. kodiff is a review page for a diff: comments on its lines
go to an agent as one prompt. koapp is a tool of its own: it builds and runs
TypeScript apps whose page shows in a pane.

## Install

```sh
brew install andreypopp/tap/ko
```

Kido.app, the macOS client:

```sh
brew install --cask andreypopp/tap/kido-app
```

koa, the agent harness (Node 24 or later):

```sh
brew install andreypopp/tap/koa
```

[docs/dev-koa.md](docs/dev-koa.md#build-install-and-run) has its first
start, and the [move from the old koa](docs/dev-koa.md#move-from-the-old-koa)
for a user of a koa before 0.8.

kodiff, the review page for a diff (Node 24 or later):

```sh
brew install andreypopp/tap/kodiff
```

In a Kido.app pane, `kodiff` shows the uncommitted changes,
`kodiff main...feature` a range, and `git diff | kodiff` a patch
([docs/design-kodiff.md](docs/design-kodiff.md)).

koapp, the tool that builds and runs a TypeScript app in a pane (Node 24
or later):

```sh
brew install andreypopp/tap/koapp
```

Every shell that ko starts (a Kido.app pane, `ko shell`, a runtime
pane, `ko ssh` to a host with ko) completes `ko` in zsh and bash, with
the live pane ids, runtime names and `ko api` paths, and needs no
change to your dotfiles; zsh needs your own `compinit`. Homebrew also
installs the completions for your other shells. To add them by hand
elsewhere:

```sh
echo 'source <(COMPLETE=zsh ko)' >> ~/.zshrc    # after compinit
echo 'source <(COMPLETE=bash ko)' >> ~/.bashrc
```

## Use

Start ko from a plain terminal:

```sh
ko
```

`ko` connects to your server, and starts one if none runs. It shows one
window at a time, with every pane in a list grouped by session, and one
status mark for each pane: a running agent or command, a waiting
agent, an unseen success, an unseen failure. The mark clears when you
visit the pane.

The keys are tmux's defaults under the prefix `C-a`, in every
terminal. A status line at the bottom shows the session, its windows
(`*` the shown one, `-` the last one) and the pending prefix.

| key | action |
|-----|--------|
| `C-a C-a` | send `C-a` to the pane |
| `C-a d` | detach |
| `C-a ?` | show the keys; any key closes the list |
| `C-a r` | redraw the screen |
| `C-a c` | add a window to the shown pane's session |
| `C-a n` / `p` | show the next / previous window |
| `C-a 0` to `9` | show the window at that position in the session |
| `C-a Tab` | show the last window |
| `C-a )` / `(` | show the next / previous session |
| `C-a L` | show the last session |
| `C-a ,` / `$` | rename the window / session |
| `C-a &` | kill the window, after `y` |
| `C-a x` | kill the pane, after `y` |
| `C-a %` / `"` | split the pane left and right / top and bottom; the new pane is selected |
| `C-a z` | zoom the pane, or end the zoom |
| `C-a o` / `;` | select the next pane of the window, then the session's floats / the pane selected before |
| `C-a` arrow, `h` `j` `k` `l`, `C-h` `C-j` `C-k` `C-l` | select the pane on that side (r) |
| `C-a C-`arrow / `M-`arrow | move the pane's divider by 1 / 5 cells (r) |
| `C-a {` / `}` | swap the pane with the previous / next pane |
| `C-a E` | give the panes of the split equal sizes |
| `C-a *` | float the pane over the session's windows, or dock a float on the right of the window's active pane |
| `C-a !` | move the pane into a new window after the shown one |
| `C-a R` | resize mode: `h` `j` `k` `l` or arrows move the pane's divider by 1, `H` `J` `K` `L` or Shift+arrows by 5, `=` equal sizes, `z` zoom; `Enter`, `Escape` or `q` leaves; while the list has focus, `h` or `Left` narrows the list by 1 and `l` or `Right` widens it by 1, `H` `L` or Shift+arrows by 5, and leaving returns focus to the list |
| `C-a s` or `w` | choose a pane from the list with `Up`, `Down`, `Enter`; `Escape` leaves |
| `C-a C-s` | show or hide the list; focus stays where it is, and a hide while the list has focus returns focus to the pane |
| `C-a h`, `C-h` or `Left` on a pane at the left edge | move focus into the shown list (r): `j` `k` or `Up` `Down` move the cursor over the panes, `Enter` shows that pane, `Escape` or `C-a l`, `C-l` or `Right` returns to the pane; other keys do nothing |
| `C-a e` | open the pane's scrollback in `$PAGER` |
| `C-a [` | enter copy mode on the active pane |
| `C-a PageUp` | enter copy mode one page up |
| `C-a ]` | paste the copy buffer into the active pane |
| `Ctrl+D` on an exited pane | remove it |
| click a row | show that pane |
| drag a divider | move it |
| drag the list's right border | change the list's width, from 10 columns to half the screen |

A key marked (r) repeats: for 500 ms after it, another key marked (r)
acts without the prefix, and each one restarts the 500 ms. Without
the prefix, `h` `j` `k` `l` and `C-h` `C-j` `C-k` `C-l` go to the
program. `C-a l` selects the pane on the right, so the last window
is `C-a Tab`.

The terminal client shows the window's splits and zoom, and the
session's floats over it, as Kido.app does, and both edit the same
layout. A click in a pane selects it, a drag on a divider moves it,
and the wheel scrolls the pane under the pointer.

Copy mode uses vi keys over the pane's whole history. The pane's
output stops on the screen until you leave, and the pane's top right
shows `[offset/history]`.

| key in copy mode | action |
|-----|--------|
| `h` `j` `k` `l`, arrows | move the cursor |
| `w` `b` `e`, `W` `B` `E` | move by word |
| `0` `^` `$` | start, first non-blank, end of the line |
| `H` `M` `L` | top, middle, bottom of the screen |
| `g` / `G` | top / bottom of the history |
| `C-b` `PageUp` / `C-f` `PageDown` | one page up / down |
| `C-u` / `C-d` | half a page up / down |
| `C-y` / `C-e` | scroll one line up / down |
| `f` `F` `t` `T` and a character | jump in the line; `;` again, `,` reverse |
| `Space` or `v` | begin a selection |
| `V` | select whole lines |
| `C-v` | toggle a rectangle selection |
| `o` | go to the other end of the selection |
| `/` / `?` and a text, `Enter` | search forward / backward in the history |
| `n` / `N` | the next match in the search's direction / the reverse one |
| `Escape` | stop a running search, else clear the selection, or leave with none |
| `Enter` or `y` | copy the selection to the clipboard and the copy buffer, and leave |
| `q` | leave |
| `C-a` | leave, then take a prefix key |

A search moves the cursor to the start of the next match and wraps at
the ends of the history. `Enter` on an empty prompt repeats the last
search. ASCII letters match in either case; other letters match only
in their own case. Every match on the screen has a yellow background,
and the match under the cursor is bold.

In copy mode a click places the cursor, a drag selects, a double
click selects a word, a triple click a line, and the wheel scrolls;
the pane gets no mouse event.

`ko HOST` attaches to a ko server on another machine over ssh, and
reconnects when the connection drops. When no server runs there, it
starts one, on the first connect and on each reconnect. `ko` must be
on the PATH of non-interactive ssh commands on HOST.

Every pane runs your login shell with a shell integration, so shell
panes show a running command, a green `✓` for the last command's
success and a red mark for a failure, until you visit the pane. Kido
overrides `ssh` to add the same integration on the remote side.

## Agents

The OSC 7501 root app `koa`, `pi` or `claude-code` identifies agent
panes. koa, pi and Claude Code show native running, waiting, done and
idle status.
Claude Code runs unmodified, without a shim or settings.
`CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1` also disables its native
status.

See [docs/design-koa.md](docs/design-koa.md) for koa's page, browser mode, agent tools and runtime requirements.

`ko prompt` sends
text from stdin to the one other agent that shows with your pane
(the tiled panes of its window and the session's floats; from a
float, the whole session), over its message stream or as a paste for
a native agent. Use `--target PANE` to send to another live agent
pane in your session, and `--image FILE` to add pictures for a koa
agent.

In a ko pane, Neovim loads ko's plugin: `:KSend` sends a prompt, with
the selected lines, to an agent, and `:KAdd` collects prompts for
`:KSubmit`. When the window has no single other agent, it asks which
agent to use and remembers it; `:KSetAgent` changes it
(docs/design.md, "The Neovim plugin").

`ko --help` lists the commands: the server, `ko api` for one request
to the server, `ko prompt`, `ko panes`, `ko layout`,
`ko shell`, `ko ssh`, `ko webview`, with which a program in a pane
shows its own HTML page in Kido.app, and `ko page`, with which an
agent takes a picture of such a page and debugs it
(docs/design-webview.md).

`koapp` builds and starts a TypeScript app whose page shows in a
pane and calls its own Node functions; see
[webview/app/README.md](webview/app/README.md) and
<https://kido.tools/docs/koapp-getting-started/>. A program that does
not use koapp shows a page with `ko webview` or the Node SDK in
`webview/index.ts`; see <https://kido.tools/docs/apps/>.

## Development

ko is a Rust cargo workspace. It needs:

- git
- rustup from Homebrew (`brew install rustup`, then
  `$(brew --prefix rustup)/bin/rustup toolchain install`, which reads
  `rust-toolchain.toml`). The Makefile finds that cargo itself.
- zig at the release of `scripts/install-zig.sh`, on PATH
- make and `tic`; a C compiler only for `make build-bench`
- Node and npm for koa, kodiff and the TypeScript lint; see
  [docs/dev-koa.md](docs/dev-koa.md) for koa's workflow and
  [docs/design-kodiff.md](docs/design-kodiff.md) for kodiff's

```sh
git clone --recurse-submodules https://github.com/andreypopp/kido.git && cd kido
make build   # the installed layout under build/ko/
make build-linux  # the static Linux ko under build/ko/share/ko/linux/<arch>/
make install    # binary to $PREFIX/bin (default ~/.local), shared files to $PREFIX/share/ko
make verify     # the whole verification: build, the static Linux ko, lint, unit tests, e2e, the pi extension's suite, Verus
```

The other targets:

    make checks  the checks of the paths that a unit changed (scripts/checks.sh); DRY=1 prints the plan
    make verus   cargo verus verify on the crates of scripts/verus.sh with the pinned Verus release, downloaded once into build/verus/
    make build-linux  the static Linux ko (LINUX_ARCHS, default the host's); check-static checks it
    make test  ko's cargo tests and the loom models, without the e2e suite
    make e2e E2E=name  the e2e suite against build/ko/bin/ko
    make cargo ARGS='test -p ko_server'  one cargo command, with --locked added after the subcommand, for iterating on one package
    make fmt     cargo fmt on the workspace
    make lint    cargo fmt --check, clippy and scripts/lint.sh
    make build-fake-ko  the fake ko of the TypeScript suite
    make bindgen  regenerate ko_vt_sys/src/bindings.rs
    make probe BYTES=N  ko-bench throughput: the server's ring reader under ko-pane, N bytes of bench/streams (default 1 GiB); not part of verify
    make build-bench  the C helpers of bench/ in build/bench/, after build
    make prompts regenerate koa's prompt fixture
    make schemas regenerate share/ko/openapi.json, share/ko/client-model.json, share/ko/config-schema.json and webview/ko-api.d.ts through scripts/lint.sh --update-schemas
    make api-docs  one static HTML page of share/ko/openapi.json (Redocly) in build/ko-api.html; not part of verify
    make fuzz TARGET=ring TIME=600  one time-boxed fuzz run; no TARGET lists the targets
    make miri    Miri on ko's modules without sockets or FFI (scripts/miri.sh)
    make ci-like ARGS=...  a CPU/memory-capped Linux container (docs/verification.md, "Reproducing a CI-only failure")
    make website the website's dev server at http://localhost:4321 (website/README.md)

docs/build.md describes the build and the layout; docs/verification.md
describes the checks.

The first build compiles libghostty-vt and the crates in a few
minutes. Kido.app is in `app/` (docs/design-app.md). CI verifies every push to
`main` and every pull request on Linux and macOS.

Ask your coding agent for help. Kido is designed for development with a
coding agent.
