---
release:
  plugin: patch
  harness: patch
---

### Fixed

- A pickup's background drive keeps running after the pickup session exits.
  The drive records its rounds and final outcome in the ledger, and its
  console output is kept to a bounded size.
- An unmanaged individual or batch pickup arms the local loop using
  `do_item.arm_drive` and the pickup's harness. A later local arm can
  settle an interrupted ledger after the previous drive and round end.
- `drives --stop <PR>` stops a local loop at its next round boundary.
  **Consumer action:** none.
