---
release: patch
---

### Fixed

- On Linux, a review drive no longer stops with `LIVENESS_READ_FAILED` over the sandboxed helpers of a desktop app whose service restarted during the pass. An unreadable process is ruled out when, before reaching any of the driver's own ancestors, its parent chain reaches a live process whose readable, well-formed environment lacks the pass token and which is outside the pass's process group and cgroup. Re-arming a drive stopped this way applies the same check, so it is admitted while those helpers keep running.
