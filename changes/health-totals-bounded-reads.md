---
release:
  hub: patch
---

### Fixed

- Reading Health totals (`health.totals`) now runs in bounded slices inside a
  pinned viewer read, re-checking viewer access, authority, purges, and moved
  items after every pause, batches launch and boundary lookups, skips unused
  measures on unsettled days, keeps an incremental per-Hub `pr-open` map
  instead of rescanning the whole effect history, and uses the covering
  `trimmed_day` index for `firstMergeSeen` (Refs #5487).
