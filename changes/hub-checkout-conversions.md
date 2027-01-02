---
release:
  harness: patch
  hub: patch
---

### Fixed

- Hub workers accept clean checkouts with Git line-ending, ident, and working-tree encoding conversions. They verify the exact bytes from committed attributes and report changed files in the dashboard. The check never runs an external filter: a path that names one is accepted with its committed bytes, and refused by name when a filter changed them.
- Isolated agents keep the checkout's line-ending settings when staging patches for publication.
