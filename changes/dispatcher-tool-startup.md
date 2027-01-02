---
release:
  harness: patch
  hub: patch
---

### Fixed

- When a coding tool cannot start, the Hub returns the issue's pickup attempt.
  The dispatcher remembers the five-minute hold across restarts and shows the
  runner or blocked installation tool in Health.
