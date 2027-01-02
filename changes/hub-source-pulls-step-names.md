---
release:
  hub: patch
---

### Fixed

- Hub loop-stall logs for `source-pulls` now name the specific slow step (`source-pulls.targets`, `source-pulls.first-reads`, `source-pulls.read`, `source-pulls.refresh`, or `source-pulls.skipped-readiness`).
