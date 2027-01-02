---
release:
  hub: patch
---

### Added

- The hosted Hub's Relay app displays issues, epic dependencies and pull
  requests together. Search and filters narrow the list, and Work and Merge
  show when readiness needs to be checked again.

### Fixed

- Worktree collection's pull request deadline tests no longer time out on
  loaded CI runners: the deadline's grace is shortened for the test lookups and
  the spawn bound allows 15s.
  **Consumer action:** none.
