---
release:
  harness: patch
---

### Fixed

- Cancelling a conditional or paged GitHub read now stops repository probes,
  budget waits and running requests. A cancelled read never counts as complete.
