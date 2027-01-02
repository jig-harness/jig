---
release:
  plugin: minor
  harness: minor
---

A person can drive a pull request with no dispatcher and no hub through a
small local loop that runs the same round tasks a dispatcher runs.

### Added

- The harness's `skill drive-pr drive-local <PR>` drives an unmanaged pull request
  from your own machine: each round it reads the pull request, runs the one
  round task it needs (conflict repair first, then CI repair, then review
  comments), pushes the result and posts the replies with your own `gh` and
  `git` credentials, and updates the drive ledger comment and the session
  lease. It stops when nothing is left (exit `0`), when the pull request is
  merged or closed (`5`), when the round budget is spent (`6`, default
  `drive.max_rounds`), when a round task refuses, a round changes nothing or
  a review round leaves threads to a person (`8`), and at the next round
  boundary on a mailbox `stop` (`18`), using the driver's exit codes. Exit `0`
  means no conflict, no failed or pending check and no unresolved thread on
  the head it last read, not the driver's certified convergence. It takes the
  session lease as a driver session does
  and verifies forge ledger ownership before running round tasks, pushing,
  replying or resolving threads. A refused ledger write stops the loop.
  The loop attempts to mark the ledger stopped while it still owns the
  session lease and the forge ledger.
  It honours the mailbox's `hold-push` and `pause`, fetches the base branch from the configured remote before each round, and runs
  the agent with `drive.pass_args` (or `--pass-args`) and no permission mode
  of its own. `--dry-run` prints the next round task and changes nothing.
- The harness's `skill drive-pr round-task` runs one round task from a
  `conflict.resolve`, `review.respond` or `ci.repair` work order on stdin and
  prints its proposal or refusal, with the worker exit codes of the hub
  protocol: the entry point a dispatcher calls, shared with the local loop.
- `do-item`'s arm step says that a pickup with no dispatcher or hub hands its
  pull request to the local loop once any human checkpoint has clearance.
