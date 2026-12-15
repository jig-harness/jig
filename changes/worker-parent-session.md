---
release: minor
---

Worker telemetry now records which session started each worker, so a
delegated run can be traced back to the pass that ordered it.

### Added

- `jig worker run --parent-session <id>` records that id as the worker's
  parent session, for a caller or skill that knows which session the worker
  belongs to. **Consumer action:** none.

### Fixed

- Worker telemetry recorded `parent_session: null` outside Codex, losing the
  link between a delegated run and the pass that started it. A dispatched
  stage now hands on the session its launch record minted, and the worker
  records the parent from the explicit option, then the harness's own session
  variable, then the session the dispatcher minted for the stage, then the
  launch the process runs under.
- Drive passes on hosts that guard the process boundary (the `gh` shims
  the driver installs ahead of the real binary for a pass) could not post
  review-thread replies: the guard cannot read a request document on
  stdin, so it refused the reply's `gh api graphql --input` call as though
  it were a forge merge, leaving a round's threads untriaged and its work
  unpushed. The reply now runs the real `gh` by absolute path, the
  authorized route the guarded push already uses. **Consumer action:**
  none.
