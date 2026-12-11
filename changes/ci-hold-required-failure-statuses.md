---
release: patch
---

### Fixed

- A drive under a CI hold no longer stops with `CI_HOLD_DEADLOCK` (exit 14)
  when a required check has already failed on the pull request's head and the
  drive holds a local fix. `ci-hold.ts ensure` now lets the repair push go out
  unheld (`required-check-failed`) when any one required check failed on the
  head, read from its check runs (`failure`, `timed_out`, `action_required`,
  `startup_failure`) or from its commit status (`failure`, `error`), whether
  or not the hold was released before and whether or not the other required
  checks have finished. A newer queued or running run of the failed check
  still waits, and a cancelled run's recovery and a missing run's park still
  come first.
