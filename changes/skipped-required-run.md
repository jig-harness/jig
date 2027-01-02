---
release:
  plugin: patch
  harness: patch
---

### Fixed

- A drive under a CI hold no longer stalls on a required check whose runs on
  the head are all skips, as on a repository whose workflow skips the required
  job on label events. Before the hold is first added, before it is re-added
  after a release, and in the final-CI wait after a release, a required check
  whose runs that count are all completed skips, with nothing newer queued or
  running, now stops the drive under the `skipped-required-run` parked finding
  instead of `CI_HOLD_WAIT` rounds ending in `STALLED`. The stop names the
  check, its newest skipped run and the event behind it, and gives M13's
  mirror run and a command that fetches and runs the workflow-convention lint
  that reports the shape. The drive keeps waiting while a workflow run on the
  head is still to finish or the head's evidence does not read, repairs a
  required check that failed by a check run or a commit status, and pushes
  without the hold when the commits about to be pushed change the workflows.
