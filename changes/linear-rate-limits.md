---
release:
  harness: patch
  hub: patch
---

### Fixed

- A throttled Linear pickup waits and checks the issue again before writing. When its claim window ends, the Hub can offer the pickup again. A follow-up that the limit keeps from starting costs none of its tries.
- The publisher retries Linear comments and state changes after an explicit rate refusal. The Hub honors Retry-After on Linear reads and otherwise backs off within the quota window, for an hour at most.
