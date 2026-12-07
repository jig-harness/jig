---
release: patch
---

### Fixed

- Restore the dispatcher state database's migration 62 (`account_rotation_cursors`) ahead of the two state-retention migrations added in `v0.379.0`, and accept and reconcile databases already created or upgraded by `v0.379.0` through `v0.380.0` once their full schema is verified, so hosts upgrading from either `v0.377.5`–`v0.378.2` or `v0.379.0`–`v0.380.0` open cleanly at schema version 64 without a migration history mismatch.
