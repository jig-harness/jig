---
release: patch
---

### Added

- The resource collector can remove eligible worktrees under confirmed roots
  whose workspace manager no longer opens sessions there. It can also run a
  confirmed cache pruning command on its collection schedule and record the
  result in the receipt.
