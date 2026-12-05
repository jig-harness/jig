---
release: patch
---

### Fixed

- When the hub database is busy, hosts receive the held copies for targets that could not be refreshed. A busy lease release leaves the completed refresh available.
- Hosts retry reports that the hub asks them to resend after database contention.
