---
release: patch
---

### Fixed

- The spec resolver's deadline test starts its clock inside the adapter call, where the deadline's timer is already running, so a machine pause from before the timer was armed can no longer satisfy the bound it checks.
