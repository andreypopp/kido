# Test rules

The rules for tests and for verification: what to test, what to run
and when. [verification.md](verification.md) describes each check.

## The suites

docs/verification.md describes every check, and README.md,
"Development", lists the make targets. Agents use `make checks`
(`DRY=1` prints the plan), `make test`, `make e2e E2E=name`, `make
cargo ARGS='test -p ko_server'`, `make lint`, `make schemas` and
`make prompts`. Kido.app has its own checks in `app/`
(docs/design-app.md, "Testing").

**GUI test hosts run only in the VM.** Locally, nothing in a check
starts Kido.app or an XCTest host on the user's Mac: it would open
windows and take focus. The app's test targets run their tests in
the visual-test VM through `app/scripts/guest-test.sh` (docs/build.md,
"The visual-test VM"), and a new target that launches the app uses
the same runner. Only CI passes `GUEST=0`; an agent never does. koa's
page visual checks start no app: they run only on the host.

**Visual snapshots belong to the guest.** Never record snapshots on
the host. A visual test never asserts a position that AppKit decides:
it reads the live view or checks the rule.

**Record the snapshots once, at the end.** A visual run costs minutes,
whatever the number of tests. A unit that is a whole feature records
after the last code change, after the review findings are applied,
before the final `scripts/checks.sh`. A feature with several units
records for the whole feature, at its end, after the user approves the
closing demo (agent-workflow.md, "Demos"), with one run of the full
visual stage; none of its units records. The final `scripts/checks.sh`
of such a unit still runs the visual stage: a snapshot difference in a
view that the feature changes is expected, and the manager lists each
one in its report; an assertion failure, an error, or a difference in a
view that the feature does not change is a fault. Before the recording,
the page or the view is checked through its DOM and unit tests, the
mockup and named visual runs without `RECORD`. A difference that the
manager finds in the recorded snapshots goes back in one batch, and only
the tests that batch changes are recorded again. The trivial track
records its own few tests.

**Which verification.** Agents verify a unit with `scripts/checks.sh`
(`make checks`; `BASE=ref` sets the base), which selects the checks
from the paths that the unit changed and stops at the first failing
stage (docs/verification.md, "make verify"). A small unit narrows the
visual stage to the tests that it changed with
`KO_CHECKS_VISUAL="Class/test ..."`. Full `make verify` runs on CI,
on Ubuntu and macOS for every push and PR. A release, a move of the
Ghostty pin and a rebase with resolved conflicts also run full `make
verify` and the app's full `make visual`. Agents run `make fuzz` only
when the user asks; long fuzz runs occur only in CI.

**Test speed.** Tests stay very fast, because fast tests give fast
iterations. A change that makes a stage slower needs a reason
(docs/verification.md, "Test speed").

- Wait for the event, not for a time. A test that only waits longer
  than necessary is a defect.
- Do not add an absence check where a positive assertion shows the
  same fact.
- Shorten a product timer through the server's knobs or its
  configuration file. Put cases that need the same setup in one e2e
  test, on one server.
- Test pure logic in a unit test, not through a server.
- A TypeScript fixture waits for a gate of the test action, not for
  elapsed time.
- A test earns its time. Do not keep a test that repeats another
  test, the prompt snapshot or the compiler, or that only repeats a
  constant or a one-line function.

**Prefer e2e tests.** Use `ko_e2e/` to test behaviour that a user or
agent can observe through the binary: a subcommand's output, exit
code, and effects on the server or its state. Unit tests check pure
logic that e2e cannot reach or test precisely: parsers, formats and
ordering.

**Reproducing a CI-only failure.** Use `make ci-like`
(docs/verification.md, "Reproducing a CI-only failure"). Use
contention for one named failure, not a whole suite. Never saturate
the host's cores: other agents work in parallel.

**Fuzzing.** A bug that a fuzzer finds gets a regression test with
that case: the explicit input or operation list, not a seed. A corpus
changes only through `make fuzz MERGE=1`, and only with a code change
that needs the new inputs. A test that pins a libghostty-vt bug fails
when the bug is fixed, so the workaround for it can be removed. Many
tests have a comment that identifies their check or their important
assertion. Before you weaken or simplify such a test, read its
comment.

## While you work

- **Fast gates first.** After every edit, before it reports or runs
  `scripts/checks.sh`, an implementer runs the fast gates of what it
  changed: `make lint` (a koa unit: `docs/dev-koa.md`). For a kow
  unit (AGENTS.md), `scripts/checks.sh` is both the fast gate and
  the final check. Run it once per batch of changes. A slow stage
  never runs on a tree that fails a fast gate.
- **Verify what you touched; CI runs the whole.** If a bug's cause is
  not clear from the code, write the test first. This includes a
  race or an incorrect assumption about libghostty-vt, pi or Claude
  Code. Watch the test fail. Quote that failure. A simple
  fix or a feature needs tests that only pass. Test in proportion to
  the change: for a trivial change (a character of spacing, a word of
  text), update the expected strings that it breaks and add no new
  tests. Make sure that each test checks the intended behaviour:
  assert the specific effect of the change, not a fact that is also
  true without it. For timing, races, deduplication or polling,
  assert the result that a defect would change. Do not break the code
  to prove that a test can fail.

  Batch the work and verify once at the end. Make all edits without
  intermediate suite runs: no repeated `make test`, `make verify` or
  the app's `make visual-fast` while you iterate. Run only the
  specific tests that you add or change. After the last edit, and
  after the review findings are applied and the last docs edit, run
  `scripts/checks.sh` once ("Which verification"). Do not also run
  the top-level `make test`, `make e2e` or `make verify`. Report
  PASS/FAIL/SKIP as printed. An unrelated failure gets one run of
  that test alone, not a suite rerun. If a failure is in a file you
  do not own, report it. Do not fix it.

  The visual tests run in one shared VM, which serialises runs, so
  every visual run of one unit delays the others. While you iterate,
  run only the named tests that your change affects (`make -C app
  visual ONLY="<Class>/<test> ..."`), never a whole class. When the
  recording is due, record only those (`RECORD=1` with `ONLY`). A
  whole class runs at most once, at the end. The full visual stage
  runs only through the final `scripts/checks.sh`. A whole suite,
  class or stage never runs again: after a failure and its fix, only
  the failing tests and the tests that the fix touches run, by name.
  A manager states in its report how many visual runs the unit made,
  and the reason for each run of a whole class or stage beyond the
  one at the end. Revert a snapshot that a run rewrote without an
  intended change (identical, or not the unit's change) before the
  report.
- **No repeated test runs.** A test runs again only after a change
  that can change its result. Do not run the same test or suite on
  the same code again, alone or in a loop, to reproduce a failure, to
  learn whether it was a flake, or to verify a fix. A fix is verified
  by a test that fails before it and passes after it.
- **Updating tests has a time box of 15 minutes.** A unit spends at
  most 15 minutes on updates to existing tests (fixtures, waits,
  expected strings, snapshot recordings) after its change works. When
  the time is used, stop and report what is left and why. The manager
  sends the report to the top-level session, which decides: re-record
  with a list of reasons, defer, or change the test design. A test
  that costs more to update than the change is a test-design problem
  for the user, not for the unit.
- **A flaky test gets one look, then a fix or a deletion (user
  decision).** When a test fails only sometimes, read the failure
  once: its output, the logs and the test's waits. Do not run it
  again. If the look shows an obvious fault in the test (a race in
  its waits, a read that discards what it waits for later, a
  wall-clock bound), make it wait for the event. If the look shows
  an obvious fault in the product, fix it with a test that forces
  the bad order. Else, and also when the test is flaky by its nature
  (it depends on load, timing or the host), delete the test and name
  it in the report. Do not add diagnostics or spend more time on it.
  A fuzz run or a long property-test run that an agent starts has a
  time box of 5 minutes.
