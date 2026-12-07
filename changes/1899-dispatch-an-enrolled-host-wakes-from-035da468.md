---
release: minor
---

### Added

- Enrolled dispatchers wake repositories from the hub’s change feed. When the
  hub is unreachable, each configured service probe resumes within its
  existing request budget.
