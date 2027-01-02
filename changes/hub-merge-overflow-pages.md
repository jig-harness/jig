---
release:
  harness: patch
  hub: patch
---

### Fixed

- Merge readiness and the merge publisher read checks and review threads beyond the first page within the request budget. A late failed check or unresolved thread blocks the merge. If a repeat read of checks disagrees or a required page cannot be read, the merge state stays unknown.
