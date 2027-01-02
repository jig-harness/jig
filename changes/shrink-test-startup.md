---
unreleased: "internal test-harness startup optimization, no user-facing behavior changed"
---

### Changed

- The shared SQLite records helper registers its connection closer on a global
  symbol when loaded by an active test harness, letting test harnesses close
  the cached connection to the scoped default budget database at teardown
  without importing the records module at startup. **Consumer action:** none.
