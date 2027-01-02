---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- Hosted Hub storage appends authorized decisions to its independent recovery log before committing SQLite. A fenced coordinator restores missing decisions, returns keyed claim receipts under current access and keeps consumed admissions spent across crashes.
- Hosted Hub storage verifies retained burn anchors and preserves unresolved effect locks during restore. Purging settlement evidence removes the independent payload and keeps a marker that also applies to older Hub backups.
