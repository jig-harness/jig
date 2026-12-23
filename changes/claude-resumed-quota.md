---
release: patch
---

### Fixed

- Drives that resume a Claude session distinguish newly appended records from
  older records with the same timestamp. When a sign-in retry succeeds, the
  drive still reports the latest usage limit recorded during the pass.
- A stop, pause or takeover that arrives while a drive scans existing agent
  sessions now prevents the next review or repair pass from starting.
