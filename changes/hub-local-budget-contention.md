---
release: patch
---

### Fixed

- Hub reads briefly wait for the local request budget lock. If the lock
  stays busy, the tick can read directly and the outbound ledger counts
  local contention separately from hub reachability.
