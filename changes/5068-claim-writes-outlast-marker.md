---
release:
  harness: patch
---

### Fixed

- With `do_item.claim_marker`, a claim whose own writes took longer than the
  ten minutes its marker holds the item, on a host suspended meanwhile for
  example, no longer reports `claimed` when a later claim took the item after
  a person reset it. Both claims used to start a worker. The late one now
  stands down: `held` when the other claim recorded that it has the item,
  `unresolved` when that claim recorded no outcome yet. With no such later
  claim it still reports `claimed`, so the item it started keeps its worker.
