---
release: patch
---

### Fixed

- A pickup's background drive keeps running after the pickup session exits.
  The drive records its rounds and final outcome in the ledger, and its
  console output is kept to a bounded size.
- A pickup with no dispatcher or hub starts only the local loop, and
  `drive-local --detach` reports whether the loop was admitted or why it ended.
- `drives --stop <PR>` stops a local loop at its next round boundary.
  **Consumer action:** none.
