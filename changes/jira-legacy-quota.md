---
release: patch
---

### Fixed

- When Jira app quotas move to identity-specific records, requests honor
  active legacy holds even for sites with a tenant quota. Migrated windows
  keep the later reset, count the identity's reservations made after the
  legacy reading, and keep them in flight.
