---
release:
  harness: minor
  hub: minor
---

### Added

- The Hub now records merge timestamps and commit ranges (`landed`), `cycle-time-ms` (from an item's first launch to merge), and `attempt-duration-ms` (from terminal results with proposal and launch fallbacks) so daily Health totals collect automatically.
