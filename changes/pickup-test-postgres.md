---
release:
  plugin: minor
  harness: minor
  hub: minor
---

### Added

- Hosted Hub pickups can start a private, disposable PostgreSQL database for
  tests. Declare the required major and connection variables in
  [Jig configuration](../plugin/CONFIGURATION.md#dispatch).
  The Hub holds pickups when no eligible host provides that major.
