---
release: minor
---

A person can drive a pull request with no dispatcher and no hub through a
small local loop that runs the same round tasks a dispatcher runs.

### Added

- `drive-pr`'s `scripts/drive-local.ts <PR>` drives an unmanaged pull request
  from your own machine: each round it reads the pull request, runs the one
  round task it needs (conflict repair first, then CI repair, then review
  comments), pushes the result and posts the replies with your own `gh` and
  `git` credentials, and updates the drive ledger comment and the session
  lease. It stops when nothing is left (exit `0`), when the pull request is
  merged or closed (`5`), when the round budget is spent (`6`, default
  `drive.max_rounds`), when a round task refuses or a round changes nothing
  (`8`), and at the next round boundary on a mailbox `stop` (`18`), using the
  driver's exit codes. `--dry-run` prints the next round task and changes
  nothing.
- `drive-pr`'s `scripts/round-task.ts` runs one round task from a
  `conflict.resolve`, `review.respond` or `ci.repair` work order on stdin and
  prints its proposal or refusal, with the worker exit codes of the hub
  protocol: the entry point a dispatcher calls, shared with the local loop.
- `do-item`'s arm step says that a pickup with no dispatcher or hub hands its
  pull request to the local loop.
