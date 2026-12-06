---
release: patch
---

### Fixed

- On Linux, a review drive keeps its locks when it cannot read a process environment and that process shares the pass's ancestry, even if it moved to a separate control group. The original clone applies the same process check when re-arming a stopped drive.
