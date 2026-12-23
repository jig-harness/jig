---
release: patch
---

### Fixed

- A drive no longer stalls on a cancelled job that a successful replacing run
  or successful re-run attempt skipped by design, as on a path-filtered
  workflow. The cancelled job now counts as replaced in the status verdict, so
  the drive converges instead of waiting at `cancelled: …`. A failed job, and a
  cancelled job whose replacing run failed, was cancelled or never started,
  still stays as evidence.
