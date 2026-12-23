# Agent workflow

How the top-level session and the managers divide, run and land the
work. AGENTS.md holds the rules for every agent.

## Units of work

- **The top-level session orchestrates.** It plans the work, gives
  each unit to one manager and creates the unit's worktree. It is the
  one integrator: only it commits, merges and pushes, and only it
  moves a submodule pin. It never runs test suites, builds or other
  long blocking commands itself, so it stays free to answer the user.
  When verification is missing after a demo or a late edit, it sends
  the work back to the manager. A verified unit that rebases onto
  `main` without conflicts is pushed at once, and CI checks the
  combination; only a rebase whose conflicts the session resolved
  goes back to the manager for a check. The session confirms the
  commit on `origin/main` before it stops the unit's agents and
  removes the worktree, each a separate step, never in parallel with
  the commit. macOS and Linux are both first-class: a failure on
  either CI runner gets a unit, and a failure that occurs only on
  Linux is reproduced with `scripts/ci-like.sh`. The session reads
  CI's result for each head that it pushes.
- **`main` stays installable at any time.** Work that breaks something
  that works on `main`, even for a time between two units of one plan,
  lives on a branch until it is whole; the top-level session pushes
  the branch, so CI runs on it, and merges it into `main` when an
  install of it breaks nothing. A feature with several units lands
  on such a branch and merges into `main` whole, after the user
  approves its closing demo ("Demos").
- **Models.** Name a model by its fully qualified name in every
  `spawn_agent` call without `resume_from`: without `model`, the
  agent takes the caller's model. A `resume_from`, also with `fork`,
  and a `message_agent` that revives an ended agent keep the model
  and thinking level of the saved session; name a model only to
  change it.
  - A manager: `claude-bridge/claude-opus-5-6`.
  - An implementer, a builder, and investigation or reproduction
    work: `openai-codex/gpt-6.2-sol:low`.
  - Every reviewer (the four simplify reviewers, the correctness
    reviewer and the modules reviewer):
    `openai-codex/gpt-6.3-astra:medium`.
  - The planner of a unit: `openai-codex/gpt-6.3-astra`.
  - Design work (a plan in `plans/`, a design in `docs/`):
    `claude-bridge/claude-fable-5-2`, never Sol. Fable also takes a
    complex task or review when the user asks for it.
- **Size the process to what the change is for,** not to its line
  count. A finding outside the request (a defect seen on the way, a
  reviewer's idea) goes to the user as a follow-up item, not into the
  same unit.
  - Local tooling (the pi extensions in `.pi/`, a script that only
    agents use, a brief, a plan or other prose) gets one agent, a
    quick check such as `scripts/lint.sh` (`scripts/lint.sh docs` for
    prose alone), and no tests, reviewers or full verification.
  - The small track, for a small product change (one behaviour, a few
    files): no planner, one implementer and one correctness reviewer,
    and the manager says that it chose it. Its final check narrows
    visual with `KO_CHECKS_VISUAL`.
  - The trivial track, for a trivial visual change (a colour, a
    spacing, a font or a text, with an exact rule from
    `@kido-app-design` in the brief): no manager, no planner and no
    reviewer. The top-level session spawns one implementer in the
    quick worktree ("Worktrees"). It makes the change, runs the tests
    of the package that it changed, records only the affected visual
    tests (`make -C app visual ONLY="<class>[/<test>] ..."
    RECORD=1`) with no run without `RECORD` before it, because a
    recording costs the same and `git diff` shows its differences,
    opens the changed snapshots and reports. It does not run
    `scripts/checks.sh`, `ko-test` or the full visual stage; CI runs
    the rest.
  - The MVP track, only when the user asks for it by name: one
    implementer on `claude-bridge/claude-opus-5-6` writes the code in
    its own worktree, with no tests, no reviewers and no manager,
    runs one smoke test of the real flow and tells the user how to
    try it. An MVP is never merged. The user can promote it to a
    normal unit, which adds the reviews and the tests that it needs.
- **One manager for each unit of work.** The manager does not write
  code. Its steps:
  1. For a fix or a feature that is not trivial, it first spawns one
     read-only planner; a trivial change goes to the implementer
     directly. The planner reads the code path end to end and reports
     one design: the rule for each part, the existing abstractions that
     the change extends or replaces (code-rules.md, "A feature fits the
     model"), each place that dispatches on them, what to delete, and
     the tests: for a fix whose cause is not clear from the code, the
     tests that must fail first; for a feature, tests that only pass
     (test-rules.md, "Verify what you touched"). It names each place to
     change as file and line, with the shape of the new code (the types,
     the signatures, the match arms), so the implementer does not
     explore the code again. The manager checks the design against the
     code, then spawns one implementer with it. For a big feature, the
     planner stays alive as an advisor, named in the brief; a manager
     stops the planner of its one unit with the implementer. For a
     feature with several units, the top-level session spawns the
     planner, which designs the whole feature before a manager exists
     and advises every unit; the top-level session stops it after the
     feature merges into `main`. The planner and the design agent
     (`@kido-app-design`) are the advisors: the manager and its
     implementers ask them directly with `message_agent`. A question
     that the plan and the design notes do not answer goes to an
     advisor; no agent invents the answer. The planner stays read-only,
     answers only, and reports a change of the design to the manager.
  2. When the change builds and its new tests pass, the implementer
     reports, before any full verification. The manager itself writes
     the docs that the change needs, in `docs/`, AGENTS.md and
     READMEs. The implementer reports the facts that the docs need
     and never writes them, so a smart model writes every doc.
  3. The manager spawns the four read-only reviewers of a simplify
     pass, one angle each, one correctness reviewer and one modules
     reviewer, so that review has fresh context. They review the code
     and the docs (review.md). Review does not wait for the full
     verification: that runs once, after the findings are applied.
  4. The manager merges their findings, decides which to apply, and
     changes the docs that the findings affect.
  5. It gives the findings to apply to the same implementer with
     `message_agent`, which keeps its context. The implementer's
     final verification runs after the last docs edit, because
     `scripts/lint.sh` checks the references in the docs.
  6. The manager reads the diff of every fix itself before it hands
     the fix back or starts a demo. For a visual change, it opens the
     images of the changed views (the recorded snapshots, or the
     output of the named visual runs), crops and zooms the affected
     area, and compares it with the reference state (windowed and
     fullscreen, light and dark) for seams, missing or extra lines
     and steps. The implementer's own inspection is not sufficient.
     It sends the key light and dark screenshots of a UI change
     directly to the design agent for approval; only a question that
     needs the user goes to the top-level session. The user must
     never be the first to find a visible bug in a demo.
  7. It owns the final verification. It reports to the top-level
     session: the result of the verification, and each finding with
     the reason it was applied or rejected. Then it stops the
     implementer.
- **Subagents.** Only a manager spawns subagents, for its own unit:
  its implementer, its reviewers, and parallel workers only when the
  work has a real parallelization opportunity. The one exception is
  the planner of a feature with several units (step 1). By default
  one implementer edits the code in the unit's worktree and builds in
  its normal `target/`. Implementers that run in parallel each get
  their own worktree. Read-only reviewers and researchers can share a
  checkout.
- **Mockups.** When the work follows a mockup, the implementer adds
  visual snapshot tests for every state of the mockup; tests that
  only read state or frames are not sufficient. The manager reads the
  image of each state, compares it with the screenshots of the
  mockup's states and sends every difference to the implementer. The
  work is not complete until the images agree with the mockup; their
  recording follows test-rules.md, "Record the snapshots
  once, at the end".
- **Demos.** The user can ask for an interim demo of a committed
  unit. The final approval of a feature is the closing demo of its
  whole branch. A demo runs through `async_bash` with `service:
  true`, not under `quiet-limit`: it runs until the user closes it,
  and no one stops it. A demo that exits was closed by the user:
  never start it again on your own, attached or detached. Start it
  again only when asked. A crash is a new crash
  report for the demo's pid in `~/Library/Logs/DiagnosticReports` or
  a crash or panic in the lines of the demo's pid in
  `~/Library/Logs/Kido/app.log` (docs/design-app.md, "The log").
  Report a crash.
- **Worktrees.** Each unit works in its own worktree
  `~/Workspace/kido-<unit>`, which the top-level session creates (`git
  worktree add --detach`, with the built GhosttyKit of the pin cloned
  for a unit that does not change Ghostty) and removes only after every
  agent that ran in it has stopped. The quick worktree
  `~/Workspace/kido-quick` is permanent; the top-level session resets it
  to `origin/main` before each trivial unit (docs/build.md,
  "Worktrees").

## Briefs

A spawned agent knows only its brief and AGENTS.md. It follows the
rules of its role only when the brief names the role and the files. So
the top-level session and each manager start every `spawn_agent` task
with the line of the role, as it stands here:

- Manager: `You are the manager of <unit>. First read
  docs/agent-workflow.md, docs/code-rules.md, docs/test-rules.md and
  docs/review.md. Start each brief that you write with the line of its
  role in docs/agent-workflow.md, "Briefs".`
- Planner: `You are the planner of <unit>, read-only. First read
  docs/code-rules.md and docs/test-rules.md.`
- Implementer: `You are the implementer of <unit>. First read
  docs/code-rules.md and docs/test-rules.md.`
- Reviewer: `You are the <simplification, correctness, ...> reviewer
  of <unit>, read-only. First read docs/review.md, docs/code-rules.md
  and docs/test-rules.md.`
- Investigator: `You investigate <question>, and you change no product
  code. First read docs/test-rules.md.`

For a koa unit, add docs/dev-koa.md to the line. When the agent starts
outside a Kido worktree, give the paths as absolute paths and add
AGENTS.md, because its session does not load it.

Then the brief gives, in this order:

1. The goal, with the user's own words and decisions, and what is out
   of scope.
2. The worktree, the branch and the base commit; the files that the
   agent owns, and what other agents or the user have open there.
3. The design, or the finding with its evidence (file and line, log,
   commit), and the docs of the mechanism.
4. The track ("Size the process"), the checks that this unit runs, and
   the advisors by name.
5. What the report must contain.

A brief does not repeat the rules of the files. It names each
exception from them, with the reason. The report of each agent starts
with the names of the rule files that it read; when they are missing,
the agent that spawned it asks before it accepts the work.

## Releasing

ko, koa, kodiff, kow and Kido.app ship from `main`, each with its own
formula and tags (docs/release.md). ko, ko-bin and Kido.app do not
ship koa or kodiff. `/release` (`.pi/prompts/release.md`) is the
whole sequence for an agent: Kido.app first when the schemas or the
Ghostty pin changed, then ko, koa and kodiff when they changed, and
kow last, because kow pins the ko and koa releases that it installs.
After the change is on `main`, run `scripts/release.sh
ko|koa|kodiff|kow VERSION`; `--dry-run` inspects its actions. It
requires HEAD equal to origin/main and green CI, and a removed or
renamed command (ko) or tool (koa) requires a minor bump. It never
runs `brew upgrade`.

## Commit style

Use one imperative sentence, usually with no prefix and no trailing
period. The body explains *why*, in hard-wrapped prose. For a subtle
change, it also explains why the test has that design. Use recent
history as the reference:

    Send a prompt as a paste, so its newlines survive
    Quitting an editor no longer flashes the row green
    A program that has taken the terminal is not a running job
    One status vocabulary for agents and shells
