---
release: patch
---

### Fixed

- A dispatched pickup the wrapper stopped at its deadline was counted as
  `interrupted` in the dispatcher's per-pass usage, so a pass that ran out
  its `pass_timeout` could not be told from one the host stopped. It is now
  counted as `timed-out`.
- A dispatched pickup could spend its whole deadline re-running the full
  gates after each small fix and end with no result. Its prompt now bounds
  validation: at most two full gate runs for each validation the
  repository's plan and the skill's workflow require, in the foreground,
  the failing checks alone rerun between them, and a clean `failed` with a
  `gates-failed` diagnosis once the retries make no progress. A pre-push
  hook's full run counts toward the two, and the final push keeps one of
  them: a successful hook run satisfies the validation it pushed for, so a
  recovered validation can still push and open the pull request. A fixed
  batch's per-member staged validation and its final whole-batch
  validation are required runs, never retries. Each run, targeted check
  and push whose pre-push hook may run the full gates has a timeout that
  ends before the deadline, and once two
  thirds of the deadline have passed it starts none that cannot finish and
  records `failed` with what remains. A pickup that records `gates-failed`
  is handed off with its diagnosis and never relaunched for a fresh
  allowance, through the immediate retry or the ordinary stall relaunch.
  `/jig:do-item`'s dispatched-pass rules and its push step state the
  same bound.
