---
release:
  hub: minor
---

### Added

- The hosted Hub reads merge readiness for pull requests opened by its attempts.
  Relay shows the exact comparison and whether it is Ready, Checking, Waiting
  or On hold. Open pulls are refreshed in regular, budgeted passes. Readiness
  expires unless GitHub confirms it again.
