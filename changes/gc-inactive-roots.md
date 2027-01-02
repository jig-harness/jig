---
release:
  plugin: patch
  harness: patch
---

### Added

- The resource collector can remove eligible worktrees under confirmed roots
  whose workspace manager no longer opens sessions there.
- A worktree the resource collector keeps loses dependency directories,
  declared regenerable paths and cache-tagged directories once idle, and
  keeps its checkout and every other file. The machine's
  `gc.prune_idle_days` sets the idle guard or turns pruning off.
- Collection receipts measure the space kept worktrees hold, counting
  hard-linked files once and separating shared space from what pruning
  would free.

### Changed

- The drive refuses to drive an existing worktree under an inactive
  collection root.
