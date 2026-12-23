---
release: patch
---

### Fixed

- When Jira app quotas move to identity-specific records, requests honor
  active legacy holds even for sites with a tenant quota. Migrated windows
  keep the later reset and preserve the identity's in-flight reservations.
