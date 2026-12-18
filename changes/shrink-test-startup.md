---
release: patch
---

### Changed

- The shared SQLite records helper registers its connection closer on a global
  symbol when loaded, letting test harnesses close scoped databases at teardown
  without importing the records module at startup. **Consumer action:** none.
