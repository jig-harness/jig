---
release: minor
---

### Added

- Use `tracker.ts start` to put existing tracker items in a dispatcher
  pickup state and assign them to the factory identity or a served person.
  It accepts multiple keys and checks tracker history for the assigner.
  Filing, orchestration and operator instructions use the same command. **Consumer action:** none.
