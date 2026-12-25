---
release: patch
---

### Fixed

- The changelog skill's check and its release step no longer start one `git`
  process for each change note to find the merge that added it. One process
  answers for all of them, so the check of a repository with several hundred
  waiting notes takes under a second instead of about ten. The order of the
  notes is the same. **Consumer action:** none.
