---
release:
  harness: patch
---

### Fixed

- When Jira app quotas move to identity-specific records, requests honor
  active legacy holds even for sites with a tenant quota. Migrated windows
  keep the later reset, count the identity's reservations from the
  legacy request's send time onward, and keep them in flight until settlement.
