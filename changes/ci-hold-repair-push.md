---
release: patch
---

### Fixed

- A drive can push a repair without the CI hold when completed skips hide a failed required check after the hold was released. The new head runs full CI. If a drive stalls while waiting for the hold with commits ready to push, the stop and dispatcher explain how to recover.
