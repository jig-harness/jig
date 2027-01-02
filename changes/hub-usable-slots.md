---
release:
  harness: minor
  hub: minor
---

### Added

- The Hub schedules work within each dispatcher's reported usable slots.
  A result awaiting approval still holds an attempt and frees its agent
  slot. Fleet Health shows whether a host is paused, draining or limited
  by its accounts.
