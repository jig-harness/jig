---
release: patch
---

### Fixed

- On Linux, a review drive can continue when a desktop service restarts during the pass and starts sandboxed processes whose environments cannot be read. The original clone applies the same process check when re-arming a stopped drive.
