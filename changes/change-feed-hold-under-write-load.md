---
release: patch
---

### Fixed

- The hub's change feed no longer answers a `changes` call 503 when another
  writer briefly holds its database: the call waits up to a second for the
  write lock to take its hold, and a lock that outlasts that is answered 409
  `changes-busy` with a one-second retry. A drive pass waiting on the feed
  keeps its cursor on that answer and asks again after the retry, instead of
  polling the forge for a minute and starting over from a fresh cursor. A
  database lock a hub job meets outside a storage call now fails the run
  `busy`, retried by the next run, instead of reporting a defect. See [the
  hub's README](../plugin/hub/README.md). **Consumer action:** none.
