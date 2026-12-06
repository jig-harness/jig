---
release: patch
---

### Fixed

- A drive can push a repair without the CI hold when completed skips hide a failed required check after the hold was released. The new head runs full CI. If a drive stalls waiting for the hold with commits ready to push while a required check has already failed on the head, the stop and dispatcher explain how to recover; a wait on checks still queued or running stays an ordinary re-drivable stall.
