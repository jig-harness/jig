---
release: patch
---

### Fixed

- The changelog skill's check and its release step no longer start one `git`
  process for each ordinary change note to find the merge that added it. One
  process answers for all plain-named notes while any unusual path falls back
  to the per-path lookup, so checking a repository with several hundred waiting
  notes takes under a second instead of about ten. The order of the notes is
  the same. **Consumer action:** none.
