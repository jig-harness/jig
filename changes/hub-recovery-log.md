---
release:
  hub: minor
---

### Added

- The hosted hub can keep recovery decisions and their payloads in a separate PostgreSQL database. A new coordinator can fence out an old writer and verify the missing decisions before replay. PostgreSQL recovery reads report when a tail exceeds the configured byte limit.
- PostgreSQL recovery operations capture request fields and payload bytes before waiting for a database connection.
