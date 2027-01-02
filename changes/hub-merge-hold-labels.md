---
release:
  hub: patch
---

### Fixed

- The Hub counts a custom dispatch hold label toward merge readiness only
  when dispatch labels are enabled. A prefix with a comma or whitespace at
  either end, or an `enabled` value that is not `true` or `false`, makes the
  merge policy unavailable.
