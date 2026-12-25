---
release: patch
---

### Fixed

- A driver that keeps its locks while its heartbeat cannot be written no longer has them recovered by a competing driver: a holder whose recorded process identity is confirmed alive stays live past the heartbeat window.
- A repair pass's leftover processes are stopped and witnessed gone before any post-pass `pause` wait, retry or lock release, and a task that cannot be witnessed gone keeps the locks; this now applies to repair passes whether or not their push was held.
- On Windows, what a review or repair pass leaves running is found in the process tree the driver follows from the pass's start until that tree is gone, and stopped. Only a process proven to descend from the pass is ended; one that may descend from it keeps the driver's locks and stops the drive.
