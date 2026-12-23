---
release: patch
---

### Fixed

- A drive no longer stalls on an ordinary cancelled job that a successful
  replacing run or successful re-run attempt skipped by design (by exact name
  or matching expanded legs of an unexpanded matrix template), as on a
  path-filtered workflow. The cancelled job now counts as replaced in the
  status verdict, so the drive converges instead of waiting at `cancelled: …`.
  A failed job, a timed-out job, a post-request cancellation, a retained skip
  from an earlier attempt of a partial re-run, and a cancelled job whose
  replacing run failed, was cancelled or never started still stay as evidence.
