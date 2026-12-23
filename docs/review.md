# Review

A reviewer checks the change against [code-rules.md](code-rules.md) and
[test-rules.md](test-rules.md). Read each rule and look for its fault in
the diff: a rule alone does not find a fault. A reviewer reports each
finding with the file and line, the fault, and a fix. It does not edit
files.

**Simplify reviewers** use the `simplify` skill
(`~/.pi/agent/skills/simplify/SKILL.md`). Each takes one angle of its
Phase 1: reuse, simplification, efficiency or altitude. A reviewer
does only Phase 1 and reports its findings; it does not apply them.

**The correctness reviewer** looks for bugs, not style. It traces
each user action and each input end to end, with real event
sequences: keys, mouse, resize, attach, detach and reconnect. It
checks each conversion of coordinates and units: cells and pixels,
bytes and lines, offsets, seconds and nanoseconds, 0-based and
1-based. It checks that each test can fail: a test must not copy the
production formula, and a fake must not accept every input. It
compares each use of a protocol with its contract: docs/protocol.md,
the header of a C API, `share/ko/openapi.json`.

**The modules reviewer** checks each crate and module that the change
touches: "Visibility is the interface"; the module is self-contained
and consistent, so a module that exports a type also exports the
functions that construct and use it (a module that is only a set of
types is the exception); the module has one purpose, and a second
purpose needs a clear reason.
