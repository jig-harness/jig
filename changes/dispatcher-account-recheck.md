---
release:
  harness: patch
---

### Fixed

- A launch that the dispatcher already admitted honors an account wait learned before its first order: it ends without sending an order and gives the pickup back so the work can be offered again. A provider order that is already running keeps its own outcome. If the dispatcher stops before it returns a claimed issue, the next one returns that claim for it.
