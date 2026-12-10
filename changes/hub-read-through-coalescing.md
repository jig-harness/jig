---
release: patch
---

### Fixed

- A hub-served read of a pull request, GitHub issue or repository that
  already waits on the hub's background read no longer starts another
  read-through inside the call. Before, a stale copy whose GitHub requests
  could not finish inside the reply bound spent installation REST quota on
  every host tick and discarded the partial result; the answer now returns
  the held copy with `refresh-pending` as its `failures` entry's `cause`
  while the scheduled background read refreshes it.
- A mark no longer moves a target's next read earlier than a pending mark,
  a claim or a failed read's backoff, and `world:marked` waits for the reset
  time GitHub names when it rate-limits a read instead of retrying every 30
  seconds until the window resets. Without a reset time it backs off like a
  timed-out read.
