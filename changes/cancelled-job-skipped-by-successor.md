---
release:
  plugin: patch
  harness: patch
---

### Fixed

- A drive no longer stalls on an ordinary cancelled job that a successful
  replacing run or successful re-run attempt skipped by design (by exact name
  or matching expanded legs of an unexpanded matrix template), as on a
  path-filtered workflow. The cancelled job now counts as replaced in the
  status verdict, so the drive converges instead of waiting at `cancelled: …`.
  The verdict keeps failed jobs, timed-out jobs, post-request cancellations,
  and jobs whose timeout evidence is unreadable or still being checked. A partial re-run
  needs a report for every known matrix leg, including legs that share a
  name. A skipped job in a failed, cancelled or unstarted run gives no result.
  A result that a partial re-run carried from an earlier attempt still counts
  when its job started no earlier than the cancelled run.
