---
release: patch
---

### Fixed

- Restore the dispatcher state database's migration 62 (`account_rotation_cursors`) ahead of the two state-retention migrations added in `v0.379.0`, and accept databases already created or upgraded by `v0.379.0` through `v0.380.0` once their live schema is verified while preserving their recorded `db_migrations` rows so already-running processes of those releases remain compatible across upgrades.
