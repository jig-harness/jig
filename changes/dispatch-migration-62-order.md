---
release: patch
---

### Fixed

- Restore the dispatcher state database's migration 62 (`account_rotation_cursors`) ahead of the two state-retention migrations added in `v0.379.0`, so hosts upgrading from `v0.377.5` through `v0.378.2` migrate forward to schema version 64 instead of failing with a migration history mismatch.
