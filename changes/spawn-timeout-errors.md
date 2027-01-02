---
release:
  harness: patch
---

### Fixed

- Worktree collection keeps the checkout if extracting its base hooks times
  out. The audit reports a sweep guarded by the default branch as unconfirmed
  if Git times out while resolving that branch.
