---
release: patch
---

### Fixed

- Dispatch releases the memory reservations of unknown launches whose recorded processes are gone and whose workspace has no live memory usage. Load reports show the memory still reserved by launches from earlier ticks.
