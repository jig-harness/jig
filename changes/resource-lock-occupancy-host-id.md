---
unreleased: "tests-only, no shipping product files changed"
---

### Fixed

- The lock occupancy test shares this process's host id with its waiter child where the machine has none, so it no longer fails on hosts without a machine id.
