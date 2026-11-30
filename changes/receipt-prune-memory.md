---
release: patch
---

### Fixed

- `jig dispatch` no longer takes memory in proportion to its receipts each
  time it prunes them. The prune read every receipt in the retention window
  and held them all at once, so a busy host's tick peaked near 30 gigabytes. It now
  reads one receipt at a time, reads newer receipts only until no older one
  can still be the latest of anything, and keeps only the repository names
  its choice needs. Its memory no longer grows with the receipts, and it
  keeps and removes the same receipts as before.
