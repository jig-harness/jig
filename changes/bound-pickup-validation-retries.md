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
  validation: at most two full gate runs in the foreground, the failing
  checks alone rerun between them, and a clean `failed` with a
  `gates-failed` diagnosis once the retries make no progress. Each run and
  targeted check has a timeout that ends before the deadline, and once two
  thirds of the deadline have passed it starts none that cannot finish and
  records `failed` with what remains. `/jig:do-item`'s dispatched-pass
  rules state the same bound.
