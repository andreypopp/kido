# Developing Kido

[README.md](README.md) describes Kido and its installation. This file
holds the rules for every agent in this repository and says which
files each role reads. The docs hold the mechanisms and the
inventories. Before you change a mechanism, read its file; the code
comments and this file do not repeat it.

## What to read first

Your brief names your role. Before you start, read the files of your
role, also when the brief does not name them. The top-level session reads them again after a compaction of
its context.

| Role | Files |
| --- | --- |
| Top-level session | [docs/agent-workflow.md](docs/agent-workflow.md) |
| Manager | [docs/agent-workflow.md](docs/agent-workflow.md), [docs/code-rules.md](docs/code-rules.md), [docs/test-rules.md](docs/test-rules.md), [docs/review.md](docs/review.md) |
| Planner, implementer | [docs/code-rules.md](docs/code-rules.md), [docs/test-rules.md](docs/test-rules.md) |
| Reviewer | [docs/code-rules.md](docs/code-rules.md), [docs/test-rules.md](docs/test-rules.md), [docs/review.md](docs/review.md) |
| Investigator, or who runs a test | [docs/test-rules.md](docs/test-rules.md) |

An agent that changes only prose needs none of them. Read also the
file of the mechanism that you work on:

- [docs/design-ko.md](docs/design-ko.md): the server `ko`.
- [docs/protocol.md](docs/protocol.md): the protocol's behaviour.
- [docs/design.md](docs/design.md): the agent features and the
  boundary between ko and its pi extension.
- [docs/design-program-status.md](docs/design-program-status.md):
  pane classification and status.
- [docs/design-runtimes.md](docs/design-runtimes.md): runtimes.
- [docs/design-webview.md](docs/design-webview.md): webview mode
  and page panes.
- [docs/design-koa.md](docs/design-koa.md): koa, its page, agent
  extension, subagents, jobs and release.
- [docs/dev-koa.md](docs/dev-koa.md): koa's build, checks, fakes,
  replay and the page's visual checks.
- [docs/design-node-app.md](docs/design-node-app.md): `ko:app` and
  `koapp`, TypeScript apps on a page pane.
- [docs/design-kodiff.md](docs/design-kodiff.md): kodiff, the
  review page for a diff.
- [docs/design-app.md](docs/design-app.md): Kido.app;
  [docs/known-issues-app.md](docs/known-issues-app.md): its known
  issues.
- [docs/kow.md](docs/kow.md): kow, the deployment of one remote ko
  server.
- [docs/build.md](docs/build.md): the crates, the toolchain, the
  platforms, the installed layout, the Ghostty fork, the source trees.
- [docs/verification.md](docs/verification.md): `make verify`, lint,
  the e2e harness, loom, Verus, fuzzing, Miri, CI and ci-like.
- [docs/release.md](docs/release.md): the release mechanics.
- [docs/reply-annotations.md](docs/reply-annotations.md): the
  contract between an extension that annotates a reply and koa.
- [docs/accepting-contributions-workflow.md](docs/accepting-contributions-workflow.md):
  the steps for a contributor's PR.

Work in progress has a plan in `plans/`, one markdown file per plan.
When the work is complete, its agreed design moves into `docs/` and
the plan is deleted.

## Communication

Always use ASD-STE100: when you communicate with the user, in commit
messages and descriptions, in PR titles and descriptions, and in code
comments.

## Rules for every agent

These rules apply to every agent in this repo: the top-level session,
the manager of a unit of work, and the implementers, investigators
and reviewers that a manager spawns. A brief names your role and does
not repeat these rules. Your role limits what you do: an implementer,
an investigator or a reviewer does its task itself, spawns no
subagents and makes no git writes. A reviewer is read-only. A manager
delegates as its brief says and does not write code.

- **No git writes.** Only the top-level session makes them. Every
  other agent: do not commit, push, reset, add, checkout or stash.
  Leave work uncommitted. Nobody uses `git stash`. In a subagent
  (its session has its own `koa.edge` entry),
  `.koa/extensions/no-git-writes.ts` guards the commands in koa. In plain
  pi, `.pi/extensions/no-git-writes` refuses only `sleep` and signal
  commands. The one
  exception is the Ghostty fork stack: `git -C` with the absolute
  path of a worktree's `third_party/ghostty` may rebase and commit
  there, but never push or tag.
- **Other agents' uncommitted changes are expected.** Work runs in
  parallel. The brief identifies your files. Do not revert, clean or
  fix anything outside those files. Report it instead.
- **You are inside the user's live ko server.** Every command runs
  against the pane's own server unless `--server` names another. `ko
  kill-server` without `--server DIR` and your own scratch directory
  kills the user's server. Start every test server on its own state
  directory under `/tmp`. Never touch the running demo or the user's
  servers.
- **Stay in your worktree.** Agents start in the worktree of their
  unit (docs/agent-workflow.md, "Worktrees") and stay there. A unit
  that runs app targets first runs `make build` under
  `scripts/quiet-limit 600`.
- **Every wait has a deadline.** Do not poll without a deadline in
  code or your shell. A build or test run that can take more than 10
  seconds runs through `async_bash` under `scripts/quiet-limit 60 --
  <command>`, which ends the command and exits 124 when it prints
  nothing for 60 seconds. Two builds do not print progress and have a
  longer limit: the cold GhosttyKit build,
  `app/scripts/build-ghosttykit.sh`, runs under
  `scripts/quiet-limit 600`, and the compile step of the
  `ko_app_broker` tests, `cargo test -p ko_app_broker --no-run`, runs
  under `scripts/quiet-limit 120`. Run those tests after it, under the
  usual limit. Read the run's log while it runs, and stop it with
  `stop_async_bash` when it is stuck. While a background run works, end your turn; do
  not block on `sleep`. Continue when its notice arrives.
- **No signal to a pid from untrusted input.** No code, test, fuzzer
  or script gives a pid from fuzzed, synthetic or untrusted input to
  a signal call. A signal goes only through the one signal module of
  its language (docs/code-rules.md, "Signals"), whose types refuse such
  pids. A test checks the validation. It never sends a signal to
  prove it. When you change a fuzz target or a kill path, use grep to
  examine the kill paths.
- **A koa unit** changes only `koa/`. Its manager and implementers
  follow `docs/dev-koa.md` for building, testing and verification,
  and run only the checks that it names. The rules that name
  `make lint`, `scripts/checks.sh` or the app's visual tests do not
  apply to a koa unit.
- **A kow unit** changes only files under `kow/`, `docs/kow.md`, or
  both. Use `scripts/checks.sh` instead of `make lint` and a build
  (docs/verification.md, "The deployment"). If any other path
  changes, the usual rules apply.
- **Your last message is your report. Keep it under 4000 characters**.
  Start with the rule files that you read ("What to read first"), then
  what you built and the pre-fix failures. A subagent
  reports once for each unit, or when it is blocked, and sends no
  progress messages.
