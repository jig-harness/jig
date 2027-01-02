---
release:
  harness: patch
---

### Fixed

- A pickup keeps its tracker claim and runner while the host retries an unanswered launch reservation. If the lease cutoff interrupts reservation status or cleanup, the host can undo the tracker claim before giving the lease back.
