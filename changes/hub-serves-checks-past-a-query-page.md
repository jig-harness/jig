---
release: patch
---

### Fixed

- An enrolled dispatcher tick serves an open pull request from the hub's copy
  even when its head carries more than 100 check runs and status contexts, or
  it has more than 100 review threads. The hub reads them all, so the tick
  now counts the latest run of each check name in each suite — as the query
  does — and every status context of the head and every unresolved thread.
  Before, such a pull request was read again on the forge, which reads only
  the first 100 checks and threads. Past five such pull requests, the tick read the whole repository on
  the forge on every tick. A copy the hub could only read in part is still
  read on the forge.
