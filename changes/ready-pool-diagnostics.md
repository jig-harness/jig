---
release: patch
---

### Fixed

- The dispatcher lists ready pool items it cannot check because their labels are incomplete. It also reports when Jira has to search more broadly because it cannot read type metadata, even if the search finds no items. A warning collected before a failed or rate-limited read is kept.
