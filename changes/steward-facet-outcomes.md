---
release: patch
---

### Fixed

- The dispatcher accepts steward facet proposals only for fields offered in the digest backlog and records whether each proposal was applied, skipped, or refused.
- A repository waits an hour after its last steward pass before starting another pass solely to review runs without closing reports, preserving hourly capacity for other repositories.
