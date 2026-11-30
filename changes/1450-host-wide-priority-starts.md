---
release: minor
---

### Changed

- Under the machine file's `priorities.enforce`, a host that dispatches several
  repositories now starts their pickups in one host-wide order instead of
  repository by repository: an Urgent issue in any owned repository starts
  before weighted-lane work in any other, then High bugs, then the weighted
  lanes in one walk across every repository, so a start one repository's
  ranking takes counts toward the lane the next repository's work is owed.
  With the setting off, the repositories' turns are unchanged.
